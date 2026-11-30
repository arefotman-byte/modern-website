// I8: the owner edits stock in the dashboard; the database stays the single source of truth.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncProduct, writeBackStock } from '../../lib/core/catalog.ts';
import { startCardCheckout } from '../../lib/core/orders.ts';
import { handleProviderEvent } from '../../lib/core/webhooks.ts';
import { completeSession } from '../mock-services/server.ts';
import { addProducts, setupTestEnv, signedEvent, stockOf, type TestEnv } from '../helpers/env.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupTestEnv();
  await addProducts(env, [
    { id: 'prod_s', name: 'Sync', unitAmount: 1000, currency: 'aed', stock: '2' },
    { id: 'prod_nostock', name: 'No stock field', unitAmount: 1000, currency: 'aed' },
    { id: 'prod_usd', name: 'Dollar price', unitAmount: 1000, currency: 'usd', stock: '5' },
    { id: 'prod_arch', name: 'Archived', unitAmount: 1000, currency: 'aed', stock: '5', active: false },
  ]);
});
afterAll(() => env.close());

const setDashboardStock = (id: string, v: string) => void (env.mock.products.get(id)!.metadata.stock = v);
const sellable = async (id: string) => (await env.deps.pool.query('SELECT sellable FROM products WHERE product_id = $1', [id])).rows[0]?.sellable ?? false;

describe('I8 stock sync with the dashboard', () => {
  it('only products with a stock number, an active price in shop currency, and not archived are sellable', async () => {
    expect(await sellable('prod_s')).toBe(true);
    expect(await sellable('prod_nostock')).toBe(false);
    expect(await sellable('prod_usd')).toBe(false);
    expect(await sellable('prod_arch')).toBe(false);
  });

  it('a sale is written back to the dashboard and the echo is not mistaken for an owner edit', async () => {
    const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_s', quantity: 1 }], clientIp: null });
    const sid = (await env.deps.pool.query('SELECT provider_session_id FROM orders WHERE id = $1', [orderId])).rows[0].provider_session_id;
    const e = signedEvent('checkout.session.completed', completeSession(env.mock, sid));
    await handleProviderEvent(env.deps, env.deps.provider.parseWebhook(e.payload, e.headers));
    expect(await writeBackStock(env.deps)).toBe(1);
    expect(env.mock.products.get('prod_s')!.metadata.stock).toBe('1');
    await syncProduct(env.deps, 'prod_s'); // product.updated caused by our own write
    expect(await stockOf(env, 'prod_s')).toEqual({ available: 1, reserved: 0 });
  });

  it('a late echo of our own write-back cannot resurrect a bottle sold in between', async () => {
    // Dashboard shows "1" (written by us above). Sell that last bottle now.
    const { orderId } = await startCardCheckout(env.deps, { items: [{ productId: 'prod_s', quantity: 1 }], clientIp: null });
    const sid = (await env.deps.pool.query('SELECT provider_session_id FROM orders WHERE id = $1', [orderId])).rows[0].provider_session_id;
    const e = signedEvent('checkout.session.completed', completeSession(env.mock, sid));
    await handleProviderEvent(env.deps, env.deps.provider.parseWebhook(e.payload, e.headers));
    expect(await stockOf(env, 'prod_s')).toEqual({ available: 0, reserved: 0 });
    // The product.updated echo of the earlier "1" arrives only now.
    await syncProduct(env.deps, 'prod_s');
    expect(await stockOf(env, 'prod_s')).toEqual({ available: 0, reserved: 0 });
    expect(await writeBackStock(env.deps)).toBe(1);
    expect(env.mock.products.get('prod_s')!.metadata.stock).toBe('0');
    setDashboardStock('prod_s', '1'); // owner restocks one bottle for the next tests
    await syncProduct(env.deps, 'prod_s');
    expect(await stockOf(env, 'prod_s')).toEqual({ available: 1, reserved: 0 });
  });

  it('an owner edit resets the count, minus bottles held by open checkouts', async () => {
    await startCardCheckout(env.deps, { items: [{ productId: 'prod_s', quantity: 1 }], clientIp: null });
    setDashboardStock('prod_s', '4'); // owner received 3 more bottles: 4 unsold in total
    await syncProduct(env.deps, 'prod_s');
    expect(await stockOf(env, 'prod_s')).toEqual({ available: 3, reserved: 1 });
  });

  it('setting stock below what open checkouts hold sells nothing more and alerts the owner', async () => {
    setDashboardStock('prod_s', '0');
    await syncProduct(env.deps, 'prod_s');
    expect(await stockOf(env, 'prod_s')).toEqual({ available: 0, reserved: 1 });
    expect(env.notices.some((n) => n.kind === 'stock_conflict' && n.productId === 'prod_s')).toBe(true);
  });

  it('a product.updated webhook re-reads the product, so event order does not matter', async () => {
    setDashboardStock('prod_s', '3');
    const stale = signedEvent('product.updated', { id: 'prod_s', object: 'product', metadata: { stock: '99' } }, { previous: { metadata: { stock: '0' } } });
    await handleProviderEvent(env.deps, env.deps.provider.parseWebhook(stale.payload, stale.headers));
    // The event body said 99, but the dashboard really says 3 now: 3 unsold, 1 held.
    expect(await stockOf(env, 'prod_s')).toEqual({ available: 2, reserved: 1 });
  });

  it('a malformed stock value makes the product unsellable instead of guessing', async () => {
    setDashboardStock('prod_s', 'lots');
    await syncProduct(env.deps, 'prod_s');
    expect(await sellable('prod_s')).toBe(false);
  });
});
