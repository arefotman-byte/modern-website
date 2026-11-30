// I2: stock never goes below zero; the last bottle is sold once, however many buyers race for it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCardCheckout } from '../../lib/core/orders.ts';
import { startCodOrder } from '../../lib/core/cod.ts';
import { OutOfStockError } from '../../lib/core/errors.ts';
import { addProducts, setupTestEnv, stockOf, type TestEnv } from '../helpers/env.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupTestEnv();
  await addProducts(env, [
    { id: 'prod_last', name: 'Last bottle', unitAmount: 45000, currency: 'aed', stock: '1' },
    { id: 'prod_three', name: 'Three bottles', unitAmount: 30000, currency: 'aed', stock: '3' },
    { id: 'prod_a', name: 'A', unitAmount: 100, currency: 'aed', stock: '20' },
    { id: 'prod_b', name: 'B', unitAmount: 100, currency: 'aed', stock: '20' },
  ]);
});
afterAll(() => env.close());

const settle = <T,>(ps: Promise<T>[]) => Promise.allSettled(ps);

describe('I2 atomic stock reservation', () => {
  it('20 buyers, 1 bottle: exactly one checkout succeeds', async () => {
    const results = await settle(
      Array.from({ length: 20 }, (_, i) => startCardCheckout(env.deps, { items: [{ productId: 'prod_last', quantity: 1 }], clientIp: `10.0.0.${i}` })),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const soldOut = results.filter((r) => r.status === 'rejected' && r.reason instanceof OutOfStockError);
    expect(ok).toHaveLength(1);
    expect(soldOut).toHaveLength(19);
    expect(await stockOf(env, 'prod_last')).toEqual({ available: 0, reserved: 1 });
  });

  it('20 buyers, 3 bottles, card and cash mixed: exactly three succeed', async () => {
    const attempts = Array.from({ length: 20 }, (_, i): Promise<unknown> =>
      i % 2
        ? startCardCheckout(env.deps, { items: [{ productId: 'prod_three', quantity: 1 }], clientIp: null })
        : startCodOrder(env.deps, {
            items: [{ productId: 'prod_three', quantity: 1 }],
            customer: { name: 'Buyer', phone: `+97150123${String(4000 + i)}`, address: 'Street 1', city: 'Dubai' },
            clientIp: null,
          }),
    );
    const results = await settle(attempts);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(await stockOf(env, 'prod_three')).toEqual({ available: 0, reserved: 3 });
  });

  it('opposite lock order across carts does not deadlock and never oversells', async () => {
    const results = await settle(
      Array.from({ length: 20 }, (_, i) =>
        startCardCheckout(env.deps, {
          items: i % 2 ? [{ productId: 'prod_a', quantity: 1 }, { productId: 'prod_b', quantity: 1 }] : [{ productId: 'prod_b', quantity: 1 }, { productId: 'prod_a', quantity: 1 }],
          clientIp: null,
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(20);
    expect(await stockOf(env, 'prod_a')).toEqual({ available: 0, reserved: 20 });
    expect(await stockOf(env, 'prod_b')).toEqual({ available: 0, reserved: 20 });
  });

  it('the database itself refuses negative stock even if application code is wrong', async () => {
    await expect(env.deps.pool.query("UPDATE inventory SET available = -1 WHERE product_id = 'prod_last'")).rejects.toThrow(/check constraint/);
  });
});
