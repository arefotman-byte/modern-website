import type pg from 'pg';
import type { CheckoutState, ProviderEvent } from '../payments/types.ts';
import { syncProduct } from './catalog.ts';
import { transition, type OrderStatus } from './orders.ts';
import { withTx, type Deps, type OwnerNotice } from './types.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type HandleResult = 'processed' | 'duplicate' | 'ignored';

/**
 * Invariant I3: an order becomes paid only here, only for an event whose
 * signature was verified (provider.parseWebhook), only once per event id, and
 * only when the amount and currency equal what the server priced.
 * Stripe: "Webhook endpoints might occasionally receive the same event more than
 * once" and "Stripe doesn't guarantee the delivery of events in the order that
 * they're generated" (docs.stripe.com/webhooks).
 */
export async function handleProviderEvent(deps: Deps, event: ProviderEvent): Promise<HandleResult> {
  if (event.kind === 'catalog.changed') {
    const r = await syncProduct(deps, event.productId, event.id);
    return r.reason === 'duplicate event' ? 'duplicate' : 'processed';
  }

  const notices: OwnerNotice[] = [];
  const result = await withTx(deps.pool, async (client): Promise<HandleResult> => {
    const objectId = 'checkout' in event ? event.checkout.sessionId : 'paymentId' in event ? event.paymentId : null;
    const fresh = await client.query(
      'INSERT INTO webhook_events (event_id, type, object_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [event.id, event.kind, objectId],
    );
    if (fresh.rowCount === 0) return 'duplicate';

    switch (event.kind) {
      case 'checkout.completed':
        return onCheckoutCompleted(client, event.id, event.checkout, notices);
      case 'checkout.expired':
      case 'checkout.payment_failed': {
        const orderId = ourOrderId(event.checkout);
        if (!orderId) return 'ignored';
        const t = await transition(client, orderId, 'expired', { reason: event.kind, sourceEventId: event.id }, { quiet: true }).catch(notFoundToNull);
        return t ? 'processed' : 'ignored';
      }
      case 'payment.refunded': {
        if (!event.fullyRefunded) return 'ignored';
        return moveByPayment(client, event.paymentId, 'refunded', 'refunded in dashboard', event.id);
      }
      case 'dispute.opened': {
        const r = await moveByPayment(client, event.paymentId, 'disputed', `dispute opened: ${event.reason}`, event.id);
        if (r === 'processed') {
          const orderId = await orderIdByPayment(client, event.paymentId);
          notices.push({ kind: 'dispute_opened', orderId: orderId ?? undefined, detail: `Dispute opened (${event.reason}). Gather the evidence listed in docs/security.md.` });
        }
        return r;
      }
      case 'dispute.closed': {
        const to: OrderStatus | null = event.outcome === 'won' ? 'dispute_won' : event.outcome === 'lost' ? 'dispute_lost' : null;
        if (!to) return 'ignored';
        const r = await moveByPayment(client, event.paymentId, to, `dispute ${event.outcome}`, event.id);
        if (r === 'processed') notices.push({ kind: 'dispute_closed', detail: `Dispute ${event.outcome}.` });
        return r;
      }
      case 'ignored':
        return 'ignored';
    }
  });
  for (const n of notices) await deps.notifier.notify(n);
  return result;
}

function ourOrderId(checkout: CheckoutState): string | null {
  return checkout.orderId && UUID.test(checkout.orderId) ? checkout.orderId : null;
}

function notFoundToNull(err: unknown): null {
  if (err instanceof Error && 'code' in err && (err as { code: string }).code === 'not_found') return null;
  throw err;
}

async function orderIdByPayment(client: pg.PoolClient, paymentId: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>('SELECT id FROM orders WHERE provider_payment_id = $1', [paymentId]);
  return rows[0]?.id ?? null;
}

async function moveByPayment(client: pg.PoolClient, paymentId: string, to: OrderStatus, reason: string, eventId: string): Promise<HandleResult> {
  const orderId = await orderIdByPayment(client, paymentId);
  if (!orderId) return 'ignored';
  const t = await transition(client, orderId, to, { reason, sourceEventId: eventId }, { quiet: true });
  return t ? 'processed' : 'ignored';
}

/** Shared by the webhook and by the sweeper's reconciliation with the provider. */
export async function onCheckoutCompleted(
  client: pg.PoolClient,
  eventId: string,
  checkout: CheckoutState,
  notices: OwnerNotice[],
): Promise<HandleResult> {
  if (checkout.paymentStatus !== 'paid') return 'ignored';
  const orderId = ourOrderId(checkout);
  if (!orderId) return 'ignored';

  const { rows } = await client.query<{
    status: OrderStatus;
    method: string;
    amount_total: number;
    currency: string;
    provider_session_id: string | null;
  }>('SELECT status, method, amount_total, currency, provider_session_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  const order = rows[0];
  if (!order || order.method !== 'card') return 'ignored';
  if (order.status !== 'awaiting_payment' && order.status !== 'expired') return 'ignored'; // already handled

  await client.query(
    `UPDATE orders SET provider_payment_id = COALESCE(provider_payment_id, $2),
            customer = COALESCE(customer, $3), updated_at = now() WHERE id = $1`,
    [orderId, checkout.paymentId, checkout.customer ? JSON.stringify(checkout.customer) : null],
  );

  const problems: string[] = [];
  if (order.provider_session_id && order.provider_session_id !== checkout.sessionId) problems.push('session id does not match the order');
  if (checkout.amountTotal !== order.amount_total) problems.push(`charged ${checkout.amountTotal} but order total is ${order.amount_total}`);
  if (checkout.currency !== order.currency) problems.push(`charged in ${checkout.currency} but order is in ${order.currency}`);

  if (problems.length > 0) {
    const reason = `payment does not match order: ${problems.join('; ')}`;
    await transition(client, orderId, 'needs_review', { reason, sourceEventId: eventId });
    notices.push({ kind: 'needs_review', orderId, detail: `Do not ship yet: ${reason}.` });
    return 'processed';
  }

  const t = await transition(client, orderId, 'paid', { reason: 'payment confirmed by verified webhook', sourceEventId: eventId });
  if (t?.to === 'needs_review') {
    notices.push({ kind: 'needs_review', orderId, detail: 'Paid after the reservation expired and the bottle is gone. Refund or source a bottle.' });
  } else {
    notices.push({ kind: 'order_paid', orderId, detail: 'New paid card order.' });
  }
  return 'processed';
}
