// I6: a cash order is confirmed only by the right, unexpired, single-use code for that order,
// within the attempt limit; texts go only to numbers in the shop's country, and are rate limited.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCodOrder, verifyCodOrder } from '../../lib/core/cod.ts';
import { transition } from '../../lib/core/orders.ts';
import { withTx } from '../../lib/core/types.ts';
import { addProducts, orderStatus, setupTestEnv, stockOf, type TestEnv } from '../helpers/env.ts';

let env: TestEnv;
let phoneSeq = 1000;
beforeAll(async () => {
  env = await setupTestEnv();
  await addProducts(env, [{ id: 'prod_cod', name: 'Cash bottle', unitAmount: 20000, currency: 'aed', stock: '100' }]);
});
afterAll(() => env.close());

async function place(phone = `05012${phoneSeq++}0`) {
  const before = env.mock.sms.length;
  const { orderId } = await startCodOrder(env.deps, {
    items: [{ productId: 'prod_cod', quantity: 1 }],
    customer: { name: 'Buyer', phone, address: 'Street 1', city: 'Dubai' },
    clientIp: null,
  });
  const sms = env.mock.sms.slice(before);
  expect(sms).toHaveLength(1);
  const code = sms[0]!.body.match(/\b(\d{6})\b/)![1]!;
  return { orderId, code, to: sms[0]!.to };
}
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

describe('I6 phone code', () => {
  it('right code confirms the order and commits the bottle', async () => {
    const { orderId, code, to } = await place('050 123 4567');
    expect(to).toBe('+971501234567'); // normalized to E.164
    const before = await stockOf(env, 'prod_cod');
    expect(await verifyCodOrder(env.deps, { orderId, code })).toBe('confirmed');
    expect(await orderStatus(env, orderId)).toBe('cod_confirmed');
    expect(await stockOf(env, 'prod_cod')).toEqual({ available: before!.available, reserved: before!.reserved - 1 });
    expect(env.notices.at(-1)?.kind).toBe('cod_confirmed');
  });

  it('a code works once', async () => {
    const { orderId, code } = await place();
    await verifyCodOrder(env.deps, { orderId, code });
    await expect(verifyCodOrder(env.deps, { orderId, code })).rejects.toMatchObject({ code: 'otp_invalid' });
  });

  it('a code is bound to its own order', async () => {
    const a = await place();
    const b = await place();
    if (a.code !== b.code) await expect(verifyCodOrder(env.deps, { orderId: b.orderId, code: a.code })).rejects.toMatchObject({ code: 'otp_invalid' });
    await expect(verifyCodOrder(env.deps, { orderId: b.orderId, code: b.code })).resolves.toBe('confirmed');
  });

  it('after 5 wrong guesses even the right code is refused', async () => {
    const { orderId, code } = await place();
    for (let i = 0; i < 5; i++) await expect(verifyCodOrder(env.deps, { orderId, code: wrong(code) })).rejects.toMatchObject({ code: 'otp_invalid' });
    await expect(verifyCodOrder(env.deps, { orderId, code })).rejects.toMatchObject({ code: 'otp_locked' });
    expect(await orderStatus(env, orderId)).toBe('cod_unverified');
  });

  it('parallel guesses cannot exceed the attempt limit', async () => {
    const { orderId, code } = await place();
    const guesses = Array.from({ length: 40 }, (_, i) => String(i).padStart(6, '0')).filter((g) => g !== code);
    await Promise.allSettled(guesses.map((g) => verifyCodOrder(env.deps, { orderId, code: g })));
    const { rows } = await env.deps.pool.query('SELECT attempts FROM otp_challenges WHERE order_id = $1', [orderId]);
    expect(rows[0].attempts).toBe(5);
    await expect(verifyCodOrder(env.deps, { orderId, code })).rejects.toMatchObject({ code: 'otp_locked' });
  });

  it('a code older than 10 minutes is refused', async () => {
    const { orderId, code } = await place();
    env.clock.now = new Date(env.clock.now.getTime() + 10 * 60_000 + 1000);
    await expect(verifyCodOrder(env.deps, { orderId, code })).rejects.toMatchObject({ code: 'otp_expired' });
  });

  it('only a hash of the code is stored', async () => {
    const { orderId, code } = await place();
    const { rows } = await env.deps.pool.query('SELECT code_hash FROM otp_challenges WHERE order_id = $1', [orderId]);
    expect(rows[0].code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].code_hash).not.toContain(code);
  });

  it('numbers outside the shop country never get a text and reserve nothing', async () => {
    const sent = env.mock.sms.length;
    const before = await stockOf(env, 'prod_cod');
    for (const phone of ['+447700900123', '+12025550123', '+882345678901', 'not a phone']) {
      await expect(
        startCodOrder(env.deps, { items: [{ productId: 'prod_cod', quantity: 1 }], customer: { name: 'X Y', phone, address: 'Street 1', city: 'Dubai' }, clientIp: null }),
      ).rejects.toMatchObject({ code: 'invalid_phone' });
    }
    expect(env.mock.sms.length).toBe(sent);
    expect(await stockOf(env, 'prod_cod')).toEqual(before);
  });

  it('one phone number gets at most 3 codes a day', async () => {
    const phone = '0559876543';
    for (let i = 0; i < 3; i++) await place(phone);
    await expect(
      startCodOrder(env.deps, { items: [{ productId: 'prod_cod', quantity: 1 }], customer: { name: 'X Y', phone, address: 'Street 1', city: 'Dubai' }, clientIp: null }),
    ).rejects.toMatchObject({ code: 'rate_limited' });
  });
});

describe('cash orders refused at the door return to stock', () => {
  it('shipped then refused restocks the bottle', async () => {
    const { orderId, code } = await place();
    await verifyCodOrder(env.deps, { orderId, code });
    const before = await stockOf(env, 'prod_cod');
    await withTx(env.deps.pool, (c) => transition(c, orderId, 'shipped', { reason: 'handed to courier' }));
    await withTx(env.deps.pool, (c) => transition(c, orderId, 'refused', { reason: 'customer refused at door' }));
    expect(await stockOf(env, 'prod_cod')).toEqual({ available: before!.available + 1, reserved: before!.reserved });
    await expect(withTx(env.deps.pool, (c) => transition(c, orderId, 'delivered', { reason: 'x' }))).rejects.toMatchObject({ code: 'invalid_transition' });
  });
});
