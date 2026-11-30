import { writeBackStock } from './catalog.ts';
import { expireOverdueCodOrders, transition } from './orders.ts';
import { withTx, type Deps, type OwnerNotice } from './types.ts';
import { onCheckoutCompleted } from './webhooks.ts';
import type { CheckoutState } from '../payments/types.ts';

export interface SweepReport {
  codExpired: number;
  cardExpired: number;
  cardPaidLate: number;
  stockWrittenBack: number;
}

/**
 * Runs on a schedule (Vercel Cron -> /api/cron/sweep). Releases reservations
 * whose checkout or code expired, reconciling card orders with the provider
 * FIRST so a payment that completed but whose webhook is late is never
 * mistaken for an abandoned checkout.
 */
export async function sweep(deps: Deps): Promise<SweepReport> {
  const now = deps.now();
  const report: SweepReport = { codExpired: 0, cardExpired: 0, cardPaidLate: 0, stockWrittenBack: 0 };

  report.codExpired = await expireOverdueCodOrders(deps, 1000);

  // Grace period: Stripe may still be delivering the completion webhook.
  const graceMs = 2 * 60_000;
  const card = await deps.pool.query<{ id: string; provider_session_id: string | null }>(
    "SELECT id, provider_session_id FROM orders WHERE status = 'awaiting_payment' AND expires_at <= $1",
    [new Date(now.getTime() - graceMs)],
  );
  for (const order of card.rows) {
    let state: CheckoutState | null = null;
    if (order.provider_session_id) {
      try {
        state = await deps.provider.getCheckout(order.provider_session_id);
        if (state.status === 'open') state = await deps.provider.expireCheckout(order.provider_session_id);
      } catch (err) {
        deps.log.warn('could not reconcile checkout; will retry', { orderId: order.id, error: String(err) });
        continue; // never release stock while the provider's answer is unknown
      }
    }
    const notices: OwnerNotice[] = [];
    await withTx(deps.pool, async (c) => {
      if (state && state.status === 'complete' && state.paymentStatus === 'paid') {
        const r = await onCheckoutCompleted(c, `sweep:${state.sessionId}`, state, notices);
        if (r === 'processed') report.cardPaidLate++;
        return;
      }
      if (state && state.status === 'complete') return; // completed but not paid yet: leave for the webhook
      const t = await transition(c, order.id, 'expired', { reason: 'checkout expired (confirmed with provider)' }, { quiet: true });
      if (t) report.cardExpired++;
    });
    for (const n of notices) await deps.notifier.notify(n);
  }

  report.stockWrittenBack = await writeBackStock(deps);

  // Housekeeping: old rate-limit windows, and client IPs after 30 days (data minimization).
  await deps.pool.query("DELETE FROM rate_limits WHERE window_start < $1::timestamptz - interval '2 days'", [now]);
  await deps.pool.query("UPDATE orders SET client_ip = NULL WHERE client_ip IS NOT NULL AND created_at < $1::timestamptz - interval '30 days'", [now]);
  return report;
}
