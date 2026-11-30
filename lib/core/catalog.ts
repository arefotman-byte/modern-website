import type pg from 'pg';
import type { CatalogEntry } from './pricing.ts';
import { withTx, type Deps, type OwnerNotice } from './types.ts';
import type { ProviderProduct } from '../payments/types.ts';

export async function loadCatalog(db: pg.Pool | pg.PoolClient, productIds: readonly string[]): Promise<Map<string, CatalogEntry>> {
  const { rows } = await db.query<{
    product_id: string;
    price_id: string;
    name: string;
    description: string | null;
    images: string[];
    attributes: Record<string, string>;
    unit_amount: number;
    currency: string;
    sellable: boolean;
  }>('SELECT * FROM products WHERE product_id = ANY($1)', [productIds]);
  return new Map(
    rows.map((r) => [
      r.product_id,
      {
        productId: r.product_id,
        priceId: r.price_id,
        name: r.name,
        description: r.description,
        images: r.images,
        attributes: r.attributes,
        unitAmount: r.unit_amount,
        currency: r.currency,
        sellable: r.sellable,
      },
    ]),
  );
}

/** The owner types stock as a plain whole number in the product's `stock` metadata field. */
export function parseStock(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,4}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

const ATTRIBUTE_KEYS = ['brand', 'concentration', 'size', 'condition', 'fill_level', 'batch_code', 'notes_top', 'notes_heart', 'notes_base', 'box_included'];

export interface SellabilityResult {
  sellable: boolean;
  reason: string | null;
}

export function sellability(p: ProviderProduct, currency: string): SellabilityResult {
  if (!p.active) return { sellable: false, reason: 'product archived' };
  const price = p.defaultPrice;
  if (!price || !price.active || !price.oneTime) return { sellable: false, reason: 'no active one-time default price' };
  if (price.currency !== currency) return { sellable: false, reason: `price currency is not ${currency}` };
  if (!price.unitAmount || price.unitAmount <= 0) return { sellable: false, reason: 'price has no fixed amount' };
  if (parseStock(p.metadata.stock) === null) return { sellable: false, reason: 'stock metadata missing or not a whole number' };
  return { sellable: true, reason: null };
}

/**
 * Mirrors one product from the dashboard into the database (gap G1 in docs/security.md).
 *
 * Stock rule: the dashboard's `stock` field means "bottles not yet sold".
 * The database is authoritative. A dashboard value different from the last
 * value we saw or wrote is an owner edit and resets the count; a value equal
 * to it (including our own write-back echoing as a product.updated event) is ignored.
 * Always re-reads the product from the provider, so event order does not matter.
 */
export async function syncProduct(deps: Deps, productId: string, sourceEventId?: string): Promise<SellabilityResult> {
  const product = await deps.provider.getProduct(productId);
  return applyProductSnapshot(deps, productId, product, sourceEventId);
}

export async function applyProductSnapshot(
  deps: Deps,
  productId: string,
  product: ProviderProduct | null,
  sourceEventId?: string,
): Promise<SellabilityResult> {
  const notices: OwnerNotice[] = [];
  const result = await withTx(deps.pool, async (client) => {
    if (sourceEventId) {
      const fresh = await client.query(
        'INSERT INTO webhook_events (event_id, type, object_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [sourceEventId, 'catalog.changed', productId],
      );
      if (fresh.rowCount === 0) return { sellable: false, reason: 'duplicate event' };
    }
    if (!product) {
      await client.query('UPDATE products SET sellable = false, synced_at = now() WHERE product_id = $1', [productId]);
      return { sellable: false, reason: 'product deleted' };
    }

    const verdict = sellability(product, deps.config.currency);
    const price = product.defaultPrice;
    const existing = await client.query('SELECT 1 FROM products WHERE product_id = $1', [productId]);
    if (!price || price.unitAmount === null || price.unitAmount <= 0) {
      // Cannot be priced: keep any existing row but make it unsellable.
      await client.query('UPDATE products SET sellable = false, synced_at = now() WHERE product_id = $1', [productId]);
      return verdict;
    }
    if (existing.rowCount === 0 && !verdict.sellable) return verdict;

    const attributes = Object.fromEntries(
      Object.entries(product.metadata).filter(([k]) => ATTRIBUTE_KEYS.includes(k)),
    );
    await client.query(
      `INSERT INTO products (product_id, price_id, name, description, images, attributes, unit_amount, currency, sellable, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (product_id) DO UPDATE SET
         price_id = EXCLUDED.price_id, name = EXCLUDED.name, description = EXCLUDED.description,
         images = EXCLUDED.images, attributes = EXCLUDED.attributes, unit_amount = EXCLUDED.unit_amount,
         currency = EXCLUDED.currency, sellable = EXCLUDED.sellable, synced_at = now()`,
      [productId, price.id, product.name, product.description, JSON.stringify(product.images), JSON.stringify(attributes), price.unitAmount, price.currency, verdict.sellable],
    );

    const raw = product.metadata.stock?.trim();
    const stock = parseStock(raw);
    if (raw === undefined || stock === null) return verdict;

    const inv = await client.query<{ available: number; reserved: number; dashboard_value: string | null; needs_writeback: boolean }>(
      'SELECT available, reserved, dashboard_value, needs_writeback FROM inventory WHERE product_id = $1 FOR UPDATE',
      [productId],
    );
    const row = inv.rows[0];
    if (!row) {
      await client.query(
        'INSERT INTO inventory (product_id, available, reserved, dashboard_value) VALUES ($1, $2, 0, $3)',
        [productId, stock, raw],
      );
      return verdict;
    }
    if (raw === row.dashboard_value) return verdict; // unchanged, or our own write-back echoing

    // Owner edit: `stock` unsold bottles, some of which may be held by open checkouts.
    const available = stock - row.reserved;
    if (available < 0) {
      notices.push({
        kind: 'stock_conflict',
        productId,
        detail: `Stock set to ${stock} but ${row.reserved} bottle(s) are held by open checkouts. Nothing more will be sold; check the shelf.`,
      });
    }
    if (row.needs_writeback) {
      notices.push({
        kind: 'stock_conflict',
        productId,
        detail: `Stock was edited to ${stock} while a recent sale had not yet been shown in the dashboard. Please re-check this product's stock.`,
      });
    }
    await client.query(
      'UPDATE inventory SET available = $2, dashboard_value = $3, needs_writeback = false, updated_at = now() WHERE product_id = $1',
      [productId, Math.max(0, available), raw],
    );
    return verdict;
  });
  for (const n of notices) await deps.notifier.notify(n);
  return result;
}

/** Shows the current unsold count in the dashboard after sales and returns. Retried by the sweeper. */
export async function writeBackStock(deps: Deps): Promise<number> {
  const { rows } = await deps.pool.query<{ product_id: string; unsold: number }>(
    'SELECT product_id, available + reserved AS unsold FROM inventory WHERE needs_writeback',
  );
  let written = 0;
  for (const row of rows) {
    const value = String(row.unsold);
    // Record the value BEFORE writing it, so the product.updated event our own
    // write triggers is recognised as an echo and never treated as an owner edit.
    const claimed = await deps.pool.query(
      `UPDATE inventory SET dashboard_value = $2, needs_writeback = false, updated_at = now()
        WHERE product_id = $1 AND needs_writeback AND available + reserved = $3`,
      [row.product_id, value, row.unsold],
    );
    if (claimed.rowCount !== 1) continue; // count moved meanwhile; the next sweep writes the new value
    try {
      await deps.provider.setProductStock(row.product_id, value);
      written++;
    } catch (err) {
      deps.log.warn('stock write-back failed', { productId: row.product_id, error: String(err) });
      await deps.pool.query('UPDATE inventory SET needs_writeback = true WHERE product_id = $1', [row.product_id]);
    }
  }
  return written;
}
