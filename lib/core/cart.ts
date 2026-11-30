import { z } from 'zod';
import { AppError } from './errors.ts';

// ASVS 2.2.1 / 2.2.2: positive validation at the trusted server layer.
// The client sends WHICH bottles and HOW MANY. Nothing else. Strict objects
// reject any extra field (price, amount, unitAmount, currency...) outright, so
// a tampered request fails loudly instead of being silently "fixed".

export const productIdSchema = z.string().regex(/^prod_[A-Za-z0-9]{1,64}$/);

export interface CartItem {
  productId: string;
  quantity: number;
}

export function cartSchema(maxLines: number, maxQtyPerItem: number) {
  return z
    .array(
      z.strictObject({
        productId: productIdSchema,
        quantity: z.number().int().min(1).max(maxQtyPerItem),
      }),
    )
    .min(1)
    .max(maxLines)
    .refine((items) => new Set(items.map((i) => i.productId)).size === items.length, {
      message: 'Each product may appear once.',
    });
}

const noControlChars = (allowNewline: boolean) => (s: string) =>
  // eslint-disable-next-line no-control-regex
  !(allowNewline ? /[\u0000-\u0009\u000B-\u001F\u007F]/ : /[\u0000-\u001F\u007F]/).test(s);

export const codCustomerSchema = z.strictObject({
  name: z.string().trim().min(2).max(100).refine(noControlChars(false)),
  phone: z.string().trim().min(5).max(32).refine(noControlChars(false)),
  address: z.string().trim().min(5).max(300).refine(noControlChars(true)),
  city: z.string().trim().min(2).max(100).refine(noControlChars(false)),
  notes: z.string().trim().max(500).refine(noControlChars(true)).optional(),
});
export type CodCustomer = z.infer<typeof codCustomerSchema>;

export const turnstileTokenSchema = z.string().min(1).max(4096);

export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError('invalid_request', 'The request is not valid.');
  }
  return result.data;
}
