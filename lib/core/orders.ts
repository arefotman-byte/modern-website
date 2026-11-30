import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { AppError } from './errors.ts';
import type { CartItem, CodCustomer } from './cart.ts';
import { priceCart, type PricedCart } from './pricing.ts';
import { loadCatalog } from './catalog.ts';
import { commitSale, release, reserve, resell, restock, type StockLine } from './inventory.ts';
import { withTx, type Deps } from './types.ts';

export const ORDER_STATUSES = [
  'awaiting_payment', // card: reserved, Stripe Checkout open
  'cod_unverified', // cash: reserved, waiting for the phone code
  'paid', // card: verified webhook says paid
  'cod_confirmed', // cash: phone verified, bottle committed
  'shipped',
  'delivered', // cash: money collected
  'refused', // cash: refused at the door, bottle back in stock
  'canceled', // cash: canceled before shipping, bottle back in stock
  'expired', // reservation released, nothing sold
  'refunded',
  'disputed',
  'dispute_won',
  'dispute_lost',
  'needs_review', // money and order disagree: owner must look before shipping
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * Every allowed status change. Anything not listed is refused (ASVS 2.3.1:
 * steps happen in order and cannot be skipped). Duplicate or out-of-order
 * webhooks therefore cannot move an order backwards.
 */
export const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  awaiting_payment: ['paid', 'expired', 'needs_review'],
  cod_unverified: ['cod_confirmed', 'expired'],
  paid: ['shipped', 'refunded', 'disputed'],
  cod_confirmed: ['shipped', 'canceled'],
  shipped: ['delivered', 'refused', 'refunded', 'disputed'],
  delivered: ['refunded', 'disputed'],
  refused: [],
  canceled: [],
  expired: ['paid', 'needs_review'], // only a late payment can revive an expired order
  refunded: ['disputed'],
  disputed: ['dispute_won', 'dispute_lost'],
  dispute_won: [],
  dispute_lost: [],
  needs_review: ['refunded', 'disputed'],
};

type StockEffect = 'release' | 'commit' | 'restock' | 'resell' | null;

function stockEffect(method: 'card' | 'cod', from: OrderStatus, to: OrderStatus): StockEffect {
  if ((from === 'awaiting_payment' || from === 'cod_unverified') && to === 'expired') return 'release';
  if (from === 'awaiting_payment' && (to === 'paid' || to === 'needs_review')) return 'commit';
  if (from === 'cod_unverified' && to === 'cod_confirmed') return 'commit';
  if (from === 'expired' && to === 'paid') return 'resell';
  if (method === 'cod' && (to === 'refused' || to === 'canceled')) return 'restock';
  return null;
}

export interface TransitionMeta {
  reason: string;
  sourceEventId?: string;
}

export interface TransitionResult {
  orderId: string;
  from: OrderStatus;
  to: OrderStatus;
}

export async function orderLines(client: pg.PoolClient, orderId: string): Promise<StockLine[]> {
  const { rows } = await client.query<{ product_id: string; quantity: number }>(
    'SELECT product_id, quantity FROM order_items WHERE order_id = $1',
    [orderId],
  );
  return rows.map((r) => ({ productId: r.product_id, quantity: r.quantity }));
}

/**
 * The single place an order changes status. Locks the order row, refuses
 * transitions not in TRANSITIONS, applies the stock effect in the same
 * database transaction (ASVS 2.3.3: all or nothing), and appends to the audit log.
 * Returns null when the transition is not allowed and `quiet` is set.
 */
export async function transition(
  client: pg.PoolClient,
  orderId: string,
  to: OrderStatus,
  meta: TransitionMeta,
  opts: { quiet?: boolean } = {},
): Promise<TransitionResult | null> {
  const { rows } = await client.query<{ status: OrderStatus; method: 'card' | 'cod' }>(
    'SELECT status, method FROM orders WHERE id = $1 FOR UPDATE',
    [orderId],
  );
  const order = rows[0];
  if (!order) throw new AppError('not_found', 'Order not found.');
  const from = order.status;
  if (!TRANSITIONS[from].includes(to)) {
    if (opts.quiet) return null;
    throw new AppError('invalid_transition', `Order cannot move from ${from} to ${to}.`);
  }

  const effect = stockEffect(order.method, from, to);
  if (effect) {
    const lines = await orderLines(client, orderId);
    if (effect === 'release') await release(client, lines);
    if (effect === 'commit') await commitSale(client, lines);
    if (effect === 'restock') await restock(client, lines);
    if (effect === 'resell' && !(await resell(client, lines))) {
      // The bottle was sold to someone else meanwhile: take the money, hold the order.
      return transition(client, orderId, 'needs_review', {
        ...meta,
        reason: `${meta.reason}; paid after expiry but stock is gone, refund or source a bottle`,
      }, opts);
    }
  }

  await client.query(
    `UPDATE orders SET status = $2, updated_at = now(),
            review_reason = CASE WHEN $2 = 'needs_review' THEN $3 ELSE review_reason END
      WHERE id = $1`,
    [orderId, to, meta.reason],
  );
  await client.query(
    'INSERT INTO order_events (order_id, from_status, to_status, reason, source_event_id) VALUES ($1, $2, $3, $4, $5)',
    [orderId, from, to, meta.reason, meta.sourceEventId ?? null],
  );
  return { orderId, from, to };
}

export interface CreateOrderInput {
  method: 'card' | 'cod';
  items: readonly CartItem[];
  customer?: (CodCustomer & { phone: string }) | null;
  clientIp: string | null;
  expiresAt: Date;
}

/**
 * Releases cash orders whose code window has passed. Called before every new
 * reservation so an abandoned cash order never blocks a bottle until the next
 * scheduled sweep (Vercel's free plan runs cron jobs at most once a day).
 */
export async function expireOverdueCodOrders(deps: Deps, limit = 50): Promise<number> {
  const { rows } = await deps.pool.query<{ id: string }>(
    "SELECT id FROM orders WHERE status = 'cod_unverified' AND expires_at <= $1 ORDER BY expires_at LIMIT $2",
    [deps.now(), limit],
  );
  let expired = 0;
  for (const { id } of rows) {
    const t = await withTx(deps.pool, (c) => transition(c, id, 'expired', { reason: 'phone code not confirmed in time' }, { quiet: true }));
    if (t) expired++;
  }
  return expired;
}

/** Prices the cart from the server catalog, reserves stock and records the order, atomically. */
export async function createOrder(deps: Deps, input: CreateOrderInput): Promise<{ orderId: string; priced: PricedCart }> {
  await expireOverdueCodOrders(deps);
  const catalog = await loadCatalog(deps.pool, input.items.map((i) => i.productId));
  const priced = priceCart(input.items, catalog, deps.config.currency);
  const orderId = randomUUID();
  const status: OrderStatus = input.method === 'card' ? 'awaiting_payment' : 'cod_unverified';

  await withTx(deps.pool, async (client) => {
    await reserve(client, priced.lines);
    await client.query(
      `INSERT INTO orders (id, method, status, currency, amount_total, customer, client_ip, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [orderId, input.method, status, priced.currency, priced.total, input.customer ? JSON.stringify(input.customer) : null, input.clientIp, input.expiresAt],
    );
    for (const line of priced.lines) {
      await client.query(
        `INSERT INTO order_items (order_id, product_id, price_id, quantity, unit_amount, listing_snapshot)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orderId, line.productId, line.priceId, line.quantity, line.unitAmount, JSON.stringify(line.snapshot)],
      );
    }
    await client.query(
      'INSERT INTO order_events (order_id, from_status, to_status, reason) VALUES ($1, NULL, $2, $3)',
      [orderId, status, 'created'],
    );
  });
  return { orderId, priced };
}

/** Card path: reserve, then open a Stripe Checkout Session that charges the Stripe Price IDs. */
export async function startCardCheckout(
  deps: Deps,
  input: { items: readonly CartItem[]; clientIp: string | null },
): Promise<{ orderId: string; url: string }> {
  const { config } = deps;
  const expiresAt = new Date(deps.now().getTime() + config.checkoutTtlMinutes * 60_000);
  const { orderId, priced } = await createOrder(deps, { method: 'card', items: input.items, clientIp: input.clientIp, expiresAt });

  let session: { sessionId: string; url: string };
  try {
    // Network call happens outside any database transaction: no locks held while waiting.
    session = await deps.provider.createCheckout({
      orderId,
      lines: priced.lines.map((l) => ({ priceId: l.priceId, quantity: l.quantity })),
      expiresAt,
      successUrl: `${config.siteUrl}/order/complete`,
      cancelUrl: `${config.siteUrl}/order/canceled`,
      shippingCountry: config.country,
    });
  } catch (err) {
    deps.log.error('checkout session creation failed', { orderId, error: String(err) });
    await withTx(deps.pool, (c) => transition(c, orderId, 'expired', { reason: 'checkout session could not be created' }));
    throw new AppError('provider_error', 'Payment is unavailable right now. Please try again.');
  }
  await deps.pool.query('UPDATE orders SET provider_session_id = $2, updated_at = now() WHERE id = $1', [orderId, session.sessionId]);
  return { orderId, url: session.url };
}
