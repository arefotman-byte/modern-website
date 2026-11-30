import type pg from 'pg';
import { OutOfStockError } from './errors.ts';

export interface StockLine {
  productId: string;
  quantity: number;
}

// Lock rows in one global order (product_id) so two carts holding the same
// bottles in different orders cannot deadlock each other.
const sorted = (lines: readonly StockLine[]) => [...lines].sort((a, b) => (a.productId < b.productId ? -1 : 1));

/**
 * Invariant I2 / ASVS 2.3.4 + 15.4.2: check and decrement in ONE statement.
 * Postgres re-evaluates the WHERE clause after taking the row lock, so twenty
 * concurrent buyers of the last bottle cannot all pass the check.
 */
export async function reserve(client: pg.PoolClient, lines: readonly StockLine[]): Promise<void> {
  for (const line of sorted(lines)) {
    const res = await client.query(
      `UPDATE inventory
          SET available = available - $2, reserved = reserved + $2, updated_at = now()
        WHERE product_id = $1 AND available >= $2`,
      [line.productId, line.quantity],
    );
    if (res.rowCount !== 1) throw new OutOfStockError(line.productId);
  }
}

/** Reservation ends without a sale (checkout expired, code never confirmed). */
export async function release(client: pg.PoolClient, lines: readonly StockLine[]): Promise<void> {
  for (const line of sorted(lines)) {
    await client.query(
      `UPDATE inventory SET available = available + $2, reserved = reserved - $2, updated_at = now()
        WHERE product_id = $1`,
      [line.productId, line.quantity],
    );
  }
}

/** Reservation becomes a sale: the bottle leaves the unsold pool. */
export async function commitSale(client: pg.PoolClient, lines: readonly StockLine[]): Promise<void> {
  for (const line of sorted(lines)) {
    await client.query(
      `UPDATE inventory SET reserved = reserved - $2, needs_writeback = true, updated_at = now()
        WHERE product_id = $1`,
      [line.productId, line.quantity],
    );
  }
}

/** A sold bottle comes back (cash order refused at the door, or canceled before shipping). */
export async function restock(client: pg.PoolClient, lines: readonly StockLine[]): Promise<void> {
  for (const line of sorted(lines)) {
    await client.query(
      `UPDATE inventory SET available = available + $2, needs_writeback = true, updated_at = now()
        WHERE product_id = $1`,
      [line.productId, line.quantity],
    );
  }
}

/**
 * A payment arrived for an order whose reservation was already released.
 * Takes the bottles again only if ALL are still available; otherwise changes nothing.
 */
export async function resell(client: pg.PoolClient, lines: readonly StockLine[]): Promise<boolean> {
  await client.query('SAVEPOINT resell');
  try {
    for (const line of sorted(lines)) {
      const res = await client.query(
        `UPDATE inventory SET available = available - $2, needs_writeback = true, updated_at = now()
          WHERE product_id = $1 AND available >= $2`,
        [line.productId, line.quantity],
      );
      if (res.rowCount !== 1) throw new OutOfStockError(line.productId);
    }
    await client.query('RELEASE SAVEPOINT resell');
    return true;
  } catch (err) {
    if (!(err instanceof OutOfStockError)) throw err;
    await client.query('ROLLBACK TO SAVEPOINT resell');
    return false;
  }
}
