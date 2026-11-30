import { AppError } from './errors.ts';
import type { CartItem } from './cart.ts';

export interface CatalogEntry {
  productId: string;
  priceId: string;
  name: string;
  description: string | null;
  images: string[];
  attributes: Record<string, string>;
  unitAmount: number;
  currency: string;
  sellable: boolean;
}

export interface ListingSnapshot {
  name: string;
  description: string | null;
  images: string[];
  attributes: Record<string, string>;
  unitAmount: number;
  currency: string;
}

export interface PricedLine {
  productId: string;
  priceId: string;
  quantity: number;
  unitAmount: number;
  lineTotal: number;
  snapshot: ListingSnapshot;
}

export interface PricedCart {
  lines: PricedLine[];
  total: number;
  currency: string;
}

/**
 * Invariant I1: the amount is computed only from the server-side catalog.
 * Pure function: no I/O, so it is property-tested directly.
 */
export function priceCart(items: readonly CartItem[], catalog: ReadonlyMap<string, CatalogEntry>, currency: string): PricedCart {
  if (items.length === 0) throw new AppError('invalid_request', 'The cart is empty.');
  const lines: PricedLine[] = items.map((item) => {
    const entry = catalog.get(item.productId);
    if (!entry || !entry.sellable || entry.currency !== currency) {
      throw new AppError('unknown_product', 'One of the items is not for sale.');
    }
    if (!Number.isSafeInteger(entry.unitAmount) || entry.unitAmount <= 0) {
      throw new AppError('unknown_product', 'One of the items is not for sale.');
    }
    const lineTotal = entry.unitAmount * item.quantity;
    if (!Number.isSafeInteger(lineTotal)) throw new AppError('invalid_request', 'The cart total is too large.');
    return {
      productId: entry.productId,
      priceId: entry.priceId,
      quantity: item.quantity,
      unitAmount: entry.unitAmount,
      lineTotal,
      snapshot: {
        name: entry.name,
        description: entry.description,
        images: entry.images,
        attributes: entry.attributes,
        unitAmount: entry.unitAmount,
        currency: entry.currency,
      },
    };
  });
  const total = lines.reduce((sum, l) => sum + l.lineTotal, 0);
  if (!Number.isSafeInteger(total)) throw new AppError('invalid_request', 'The cart total is too large.');
  return { lines, total, currency };
}
