// I4: abandoned reservations release their stock exactly once, and never while a payment may have completed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCardCheckout } from '../../lib/core/orders.ts';
import { startCodOrder } from '../../lib/core/cod.ts';
import { sweep } from '../../lib/core/sweeper.ts';
import { handleProviderEvent } from '../../lib/core/webhooks.ts';
import { completeSession, expireSessionNow } from '../mock-services/server.ts';
import { addProducts, orderStatus, setupTestEnv, signedEvent, stockOf, type TestEnv } from '../helpers/env.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupTestEnv();
  await addProducts(env, [
    { id: 'prod_rose', name: 'Rose', unitAmount: 30000, currency: 'aed', stock: '1' },
    { id: 'prod_amber', name: 'Amber', unitAmount: 30000, currency: 'aed', stock: '1' },
    { id: 'prod_musk', name: 'Musk', unitAmount: 30000, currency: 'aed', stock: '1' },
    { id: 'prod_vetiver', name: 'Vetiver', unitAmount: 30000, currency: 'aed', stock: '1' },
  ]);
});
afterAll(() => env.close());

const sessionOf = async (orderId: string) =>
  (await env.deps.pool.query<{ provider_session_id: string }>('SELECT provider_session_id FROM orders WHERE id = $1', [orderId])).rows[0]!.provider_session_id;
const later = (minutes: number) => void (env.clock.now = new Date(env.clock.now.getTime() + minutes * 60_000));

describe('I4 reservation expiry', () => {
  it('Stripe "expired" webhook releases the bottle, once', async () => {
    const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_rose', quantity: 1 }], clientIp: null });
    expect(await stockOf(env, 'prod_rose')).toEqual({ available: 0, reserved: 1 });
    const event = signedEvent('checkout.session.expired', expireSessionNow(env.mock, await sessionOf(orderId)));
    const parsed = env.deps.provider.parseWebhook(event.payload, event.headers);
    await handleProviderEvent(env.deps, parsed);
    await handleProviderEvent(env.deps, parsed); // duplicate delivery
    expect(await orderStatus(env, orderId)).toBe('expired');
    expect(await stockOf(env, 'prod_rose')).toEqual({ available: 1, reserved: 0 });
  });

  it('sweeper expires an open session at Stripe first, then releases', async () => {
    const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_amber', quantity: 1 }], clientIp: null });
    later(29);
    expect((await sweep(env.deps)).cardExpired).toBe(0); // not yet expired: nothing released
    later(5);
    const report = await sweep(env.deps);
    expect(report.cardExpired).toBe(1);
    expect(env.mock.sessions.get(await sessionOf(orderId))!.status).toBe('expired');
    expect(await stockOf(env, 'prod_amber')).toEqual({ available: 1, reserved: 0 });
  });

  it('sweeper never releases a bottle whose payment completed but whose webhook is late', async () => {
    const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_musk', quantity: 1 }], clientIp: null });
    completeSession(env.mock, await sessionOf(orderId)); // paid at Stripe, webhook not delivered yet
    later(40);
    const report = await sweep(env.deps);
    expect(report.cardPaidLate).toBe(1);
    expect(await orderStatus(env, orderId)).toBe('paid');
    expect(await stockOf(env, 'prod_musk')).toEqual({ available: 0, reserved: 0 });
  });

  it('sweeper leaves the order alone when the provider cannot be reached', async () => {
    const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_vetiver', quantity: 1 }], clientIp: null });
    env.mock.sessions.delete(await sessionOf(orderId)); // provider now answers 404
    later(40);
    await sweep(env.deps);
    expect(await orderStatus(env, orderId)).toBe('awaiting_payment');
    expect(await stockOf(env, 'prod_vetiver')).toEqual({ available: 0, reserved: 1 });
  });

  it('unconfirmed cash orders release their bottle when the code expires', async () => {
    await env.deps.pool.query("UPDATE inventory SET available = 1, reserved = 0 WHERE product_id = 'prod_rose'");
    const { orderId } = await startCodOrder(env.deps, {
      items: [{ productId: 'prod_rose', quantity: 1 }],
      customer: { name: 'Buyer', phone: '0501234567', address: 'Street 1', city: 'Dubai' },
      clientIp: null,
    });
    expect(await stockOf(env, 'prod_rose')).toEqual({ available: 0, reserved: 1 });
    later(11);
    expect((await sweep(env.deps)).codExpired).toBe(1);
    expect(await orderStatus(env, orderId)).toBe('expired');
    expect(await stockOf(env, 'prod_rose')).toEqual({ available: 1, reserved: 0 });
  });

  it('an abandoned cash order frees its bottle for the next buyer even if the sweeper never runs', async () => {
    await env.deps.pool.query("UPDATE inventory SET available = 1, reserved = 0 WHERE product_id = 'prod_rose'");
    const prank = await startCodOrder(env.deps, {
      items: [{ productId: 'prod_rose', quantity: 1 }],
      customer: { name: 'Prank', phone: '0507654321', address: 'Street 9', city: 'Dubai' },
      clientIp: null,
    });
    await expect(startCardCheckout(env.deps, { items: [{ productId: 'prod_rose', quantity: 1 }], clientIp: null })).rejects.toMatchObject({ code: 'out_of_stock' });
    later(11); // code window over; no sweep() call anywhere in this test
    const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_rose', quantity: 1 }], clientIp: null });
    expect(await orderStatus(env, prank.orderId)).toBe('expired');
    expect(await orderStatus(env, orderId)).toBe('awaiting_payment');
    // Clean up: expire this checkout so the next test starts with the bottle available.
    const expired = signedEvent('checkout.session.expired', expireSessionNow(env.mock, await sessionOf(orderId)));
    await handleProviderEvent(env.deps, env.deps.provider.parseWebhook(expired.payload, expired.headers));
    expect(await stockOf(env, 'prod_rose')).toEqual({ available: 1, reserved: 0 });
  });

  it('a single provider hiccup is retried with the same idempotency key: one session, one reservation', async () => {
    const sessionsBefore = env.mock.sessions.size;
    env.mock.failures.set('checkout.create', 1);
    const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_rose', quantity: 1 }], clientIp: null });
    expect(env.mock.sessions.size).toBe(sessionsBefore + 1);
    expect(await stockOf(env, 'prod_rose')).toEqual({ available: 0, reserved: 1 });
    // Clean up: let it expire so the next test starts with the bottle available.
    const expired = signedEvent('checkout.session.expired', expireSessionNow(env.mock, await sessionOf(orderId)));
    await handleProviderEvent(env.deps, env.deps.provider.parseWebhook(expired.payload, expired.headers));
    expect(await orderStatus(env, orderId)).toBe('expired');
  });

  it('a lasting provider outage releases the reservation immediately', async () => {
    env.mock.failures.set('checkout.create', 10);
    await expect(startCardCheckout(env.deps, { items: [{ productId: 'prod_rose', quantity: 1 }], clientIp: null })).rejects.toThrow(/Payment is unavailable/);
    expect(await stockOf(env, 'prod_rose')).toEqual({ available: 1, reserved: 0 });
  });
});
