// I1: the amount comes only from the server catalog; the client cannot influence it.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { cartSchema } from '../../lib/core/cart.ts';
import { priceCart, type CatalogEntry } from '../../lib/core/pricing.ts';
import { AppError } from '../../lib/core/errors.ts';

const productId = fc.stringMatching(/^prod_[A-Za-z0-9]{4,12}$/);
const entry = (id: string, unitAmount: number, extra: Partial<CatalogEntry> = {}): CatalogEntry => ({
  productId: id,
  priceId: `price_${id}`,
  name: id,
  description: null,
  images: [],
  attributes: {},
  unitAmount,
  currency: 'aed',
  sellable: true,
  ...extra,
});

describe('I1 server-side pricing', () => {
  it('total is always the sum of catalog price x quantity', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.record({ id: productId, price: fc.integer({ min: 1, max: 10_000_000 }), qty: fc.integer({ min: 1, max: 2 }) }), {
          minLength: 1,
          maxLength: 10,
          selector: (r) => r.id,
        }),
        (rows) => {
          const catalog = new Map(rows.map((r) => [r.id, entry(r.id, r.price)]));
          const priced = priceCart(rows.map((r) => ({ productId: r.id, quantity: r.qty })), catalog, 'aed');
          expect(priced.total).toBe(rows.reduce((s, r) => s + r.price * r.qty, 0));
          expect(priced.lines.every((l) => l.priceId === `price_${l.productId}`)).toBe(true);
        },
      ),
    );
  });

  it('rejects any cart line carrying a client-supplied price-like field', () => {
    const schema = cartSchema(10, 2);
    fc.assert(
      fc.property(
        productId,
        fc.constantFrom('price', 'unitAmount', 'unit_amount', 'amount', 'currency', 'priceId', 'total', 'discount'),
        fc.oneof(fc.integer(), fc.string()),
        (id, key, value) => {
          expect(schema.safeParse([{ productId: id, quantity: 1, [key]: value }]).success).toBe(false);
        },
      ),
    );
  });

  it('rejects quantities that are zero, negative, fractional, huge or not numbers', () => {
    const schema = cartSchema(10, 2);
    for (const quantity of [0, -1, 1.5, 3, 999, Number.MAX_SAFE_INTEGER, '1', null, NaN, Infinity]) {
      expect(schema.safeParse([{ productId: 'prod_abc', quantity }]).success).toBe(false);
    }
  });

  it('rejects duplicate lines, empty carts and too many lines', () => {
    const schema = cartSchema(3, 2);
    expect(schema.safeParse([{ productId: 'prod_a', quantity: 1 }, { productId: 'prod_a', quantity: 1 }]).success).toBe(false);
    expect(schema.safeParse([]).success).toBe(false);
    expect(schema.safeParse(['a', 'b', 'c', 'd'].map((x) => ({ productId: `prod_${x}`, quantity: 1 }))).success).toBe(false);
  });

  it('refuses unknown, unsellable and wrong-currency products', () => {
    const catalog = new Map([
      ['prod_ok', entry('prod_ok', 100)],
      ['prod_off', entry('prod_off', 100, { sellable: false })],
      ['prod_usd', entry('prod_usd', 100, { currency: 'usd' })],
    ]);
    for (const id of ['prod_missing', 'prod_off', 'prod_usd']) {
      expect(() => priceCart([{ productId: id, quantity: 1 }], catalog, 'aed')).toThrow(AppError);
    }
  });
});
