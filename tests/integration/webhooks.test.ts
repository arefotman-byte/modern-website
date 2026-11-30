// I3: an order is paid only after a verified, de-duplicated webhook whose amount matches.
// I1: the Checkout Session charges the dashboard's Price IDs; a mismatch is never shipped.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startCardCheckout } from '../../lib/core/orders.ts';
import { handleProviderEvent } from '../../lib/core/webhooks.ts';
import { WebhookVerificationError } from '../../lib/payments/types.ts';
import { completeSession, expireSessionNow } from '../mock-services/server.ts';
import { addProducts, orderStatus, setupTestEnv, signedEvent, stockOf, type TestEnv } from '../helpers/env.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupTestEnv();
  await addProducts(env, [{ id: 'prod_oud', name: 'Oud 100ml', unitAmount: 52000, currency: 'aed', stock: '50' }]);
});
afterAll(() => env.close());
beforeEach(() => void env.notices.splice(0));

async function newCheckout() {
  const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_oud', quantity: 1 }], clientIp: null });
  const { rows } = await env.deps.pool.query<{ provider_session_id: string }>('SELECT provider_session_id FROM orders WHERE id = $1', [orderId]);
  return { orderId, sessionId: rows[0]!.provider_session_id };
}

const deliver = (e: { payload: string; headers: Headers }) => handleProviderEvent(env.deps, env.deps.provider.parseWebhook(e.payload, e.headers));

const paidEvents = async (orderId: string) =>
  (await env.deps.pool.query("SELECT 1 FROM order_events WHERE order_id = $1 AND to_status = 'paid'", [orderId])).rowCount;

describe('I1 checkout session uses dashboard prices only', () => {
  it('sends Price IDs and quantities, never amounts', async () => {
    await newCheckout();
    const sent = env.mock.sessionCreateBodies.at(-1) as { line_items: Record<string, unknown>[] };
    expect(sent.line_items).toHaveLength(1);
    expect(Object.keys(sent.line_items[0]!).sort()).toEqual(['price', 'quantity']);
    expect(String(sent.line_items[0]!.price)).toMatch(/^price_/);
  });
});

describe('I3 signature verification', () => {
  it('accepts a correctly signed event and marks the order paid', async () => {
    const { orderId, sessionId } = await newCheckout();
    expect(await deliver(signedEvent('checkout.session.completed', completeSession(env.mock, sessionId)))).toBe('processed');
    expect(await orderStatus(env, orderId)).toBe('paid');
    expect(env.notices.map((n) => n.kind)).toEqual(['order_paid']);
  });

  it('rejects an event signed with another secret', async () => {
    const { orderId, sessionId } = await newCheckout();
    const forged = signedEvent('checkout.session.completed', completeSession(env.mock, sessionId), { secret: 'whsec_attacker000000' });
    expect(() => env.deps.provider.parseWebhook(forged.payload, forged.headers)).toThrow(WebhookVerificationError);
    expect(await orderStatus(env, orderId)).toBe('awaiting_payment');
  });

  it('rejects a body changed after signing', async () => {
    const { orderId, sessionId } = await newCheckout();
    const real = signedEvent('checkout.session.completed', completeSession(env.mock, sessionId));
    const tampered = real.payload.replace('"amount_total":52000', '"amount_total":1');
    expect(tampered).not.toBe(real.payload);
    expect(() => env.deps.provider.parseWebhook(tampered, real.headers)).toThrow(WebhookVerificationError);
    expect(await orderStatus(env, orderId)).toBe('awaiting_payment');
  });

  it('rejects a missing signature header', () => {
    expect(() => env.deps.provider.parseWebhook('{}', new Headers())).toThrow(WebhookVerificationError);
  });

  it('rejects a validly signed event older than the 5-minute tolerance (replay)', async () => {
    const { sessionId } = await newCheckout();
    const old = signedEvent('checkout.session.completed', completeSession(env.mock, sessionId), { timestamp: Math.floor(Date.now() / 1000) - 600 });
    expect(() => env.deps.provider.parseWebhook(old.payload, old.headers)).toThrow(WebhookVerificationError);
  });
});

describe('I3 duplicates and ordering', () => {
  it('the same event delivered twice is processed once', async () => {
    const { orderId, sessionId } = await newCheckout();
    const event = signedEvent('checkout.session.completed', completeSession(env.mock, sessionId));
    expect(await deliver(event)).toBe('processed');
    expect(await deliver(event)).toBe('duplicate');
    expect(await paidEvents(orderId)).toBe(1);
    expect(env.notices).toHaveLength(1);
  });

  it('two distinct events for the same session still pay once (Stripe: "two separate Event objects")', async () => {
    const { orderId, sessionId } = await newCheckout();
    const session = completeSession(env.mock, sessionId);
    await deliver(signedEvent('checkout.session.completed', session));
    expect(await deliver(signedEvent('checkout.session.completed', session))).toBe('ignored');
    expect(await paidEvents(orderId)).toBe(1);
  });

  it('a late "expired" event cannot undo a payment or release its stock', async () => {
    const { orderId, sessionId } = await newCheckout();
    const session = completeSession(env.mock, sessionId);
    await deliver(signedEvent('checkout.session.completed', session));
    const before = await stockOf(env, 'prod_oud');
    expect(await deliver(signedEvent('checkout.session.expired', { ...session, status: 'expired' }))).toBe('ignored');
    expect(await orderStatus(env, orderId)).toBe('paid');
    expect(await stockOf(env, 'prod_oud')).toEqual(before);
  });

  it('payment after expiry re-takes the bottle when still available', async () => {
    const { orderId, sessionId } = await newCheckout();
    await deliver(signedEvent('checkout.session.expired', expireSessionNow(env.mock, sessionId)));
    expect(await orderStatus(env, orderId)).toBe('expired');
    const before = await stockOf(env, 'prod_oud');
    await deliver(signedEvent('checkout.session.completed', completeSession(env.mock, sessionId)));
    expect(await orderStatus(env, orderId)).toBe('paid');
    expect((await stockOf(env, 'prod_oud'))!.available).toBe(before!.available - 1);
  });

  it('unpaid completion (payment still processing) does not mark paid', async () => {
    const { orderId, sessionId } = await newCheckout();
    await deliver(signedEvent('checkout.session.completed', completeSession(env.mock, sessionId, { payment_status: 'unpaid' })));
    expect(await orderStatus(env, orderId)).toBe('awaiting_payment');
  });
});

describe('I1 amount must match what the server priced', () => {
  it('a different amount puts the order on hold instead of paid', async () => {
    const { orderId, sessionId } = await newCheckout();
    await deliver(signedEvent('checkout.session.completed', completeSession(env.mock, sessionId, { amount_total: 100 })));
    expect(await orderStatus(env, orderId)).toBe('needs_review');
    expect(env.notices.map((n) => n.kind)).toEqual(['needs_review']);
  });

  it('a different currency puts the order on hold', async () => {
    const { orderId, sessionId } = await newCheckout();
    await deliver(signedEvent('checkout.session.completed', completeSession(env.mock, sessionId, { currency: 'usd' })));
    expect(await orderStatus(env, orderId)).toBe('needs_review');
  });

  it('a session that is not the one created for the order puts it on hold', async () => {
    const a = await newCheckout();
    const b = await newCheckout();
    // Session B, but claiming order A in its metadata.
    const session = completeSession(env.mock, b.sessionId, { metadata: { order_id: a.orderId } });
    await deliver(signedEvent('checkout.session.completed', session));
    expect(await orderStatus(env, a.orderId)).toBe('needs_review');
  });
});

describe('disputes and refunds follow the state machine', () => {
  it('dispute opened then lost', async () => {
    const { orderId, sessionId } = await newCheckout();
    const session = completeSession(env.mock, sessionId);
    await deliver(signedEvent('checkout.session.completed', session));
    const pi = session.payment_intent as string;
    await deliver(signedEvent('charge.dispute.created', { id: 'dp_1', object: 'dispute', payment_intent: pi, reason: 'product_unacceptable', status: 'needs_response' }));
    expect(await orderStatus(env, orderId)).toBe('disputed');
    await deliver(signedEvent('charge.dispute.closed', { id: 'dp_1', object: 'dispute', payment_intent: pi, reason: 'product_unacceptable', status: 'lost' }));
    expect(await orderStatus(env, orderId)).toBe('dispute_lost');
    expect(env.notices.map((n) => n.kind)).toEqual(['order_paid', 'dispute_opened', 'dispute_closed']);
  });

  it('full refund moves a paid order to refunded; partial refund changes nothing', async () => {
    const { orderId, sessionId } = await newCheckout();
    const session = completeSession(env.mock, sessionId);
    await deliver(signedEvent('checkout.session.completed', session));
    await deliver(signedEvent('charge.refunded', { id: 'ch_1', object: 'charge', payment_intent: session.payment_intent, refunded: false }));
    expect(await orderStatus(env, orderId)).toBe('paid');
    await deliver(signedEvent('charge.refunded', { id: 'ch_1', object: 'charge', payment_intent: session.payment_intent, refunded: true }));
    expect(await orderStatus(env, orderId)).toBe('refunded');
  });
});

describe('dispute evidence is captured at purchase time', () => {
  it('stores the listing exactly as the buyer saw it', async () => {
    const { orderId } = await newCheckout();
    const { rows } = await env.deps.pool.query('SELECT listing_snapshot FROM order_items WHERE order_id = $1', [orderId]);
    expect(rows[0].listing_snapshot).toMatchObject({ name: 'Oud 100ml', unitAmount: 52000, currency: 'aed' });
  });
});
