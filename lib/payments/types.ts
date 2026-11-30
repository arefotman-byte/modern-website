// The only surface the shop uses from a payment provider. Keeping it this small
// means a local provider (if the owner's country is not on Stripe) replaces
// one file: lib/payments/stripe.ts.

export interface CheckoutLine {
  priceId: string;
  quantity: number;
}

export interface CreateCheckoutInput {
  orderId: string;
  lines: CheckoutLine[];
  expiresAt: Date;
  successUrl: string;
  cancelUrl: string;
  shippingCountry: string;
}

export interface CheckoutCustomer {
  name: string | null;
  email: string | null;
  phone: string | null;
  address: Record<string, string | null> | null;
}

export interface CheckoutState {
  sessionId: string;
  status: 'open' | 'complete' | 'expired';
  paymentStatus: 'paid' | 'unpaid' | 'no_payment_required';
  amountTotal: number | null;
  currency: string | null;
  orderId: string | null;
  paymentId: string | null;
  customer: CheckoutCustomer | null;
}

export interface ProviderPrice {
  id: string;
  active: boolean;
  oneTime: boolean;
  unitAmount: number | null;
  currency: string;
}

export interface ProviderProduct {
  id: string;
  active: boolean;
  name: string;
  description: string | null;
  images: string[];
  metadata: Record<string, string>;
  defaultPrice: ProviderPrice | null;
}

export type ProviderEvent =
  | { kind: 'checkout.completed'; id: string; checkout: CheckoutState }
  | { kind: 'checkout.expired'; id: string; checkout: CheckoutState }
  | { kind: 'checkout.payment_failed'; id: string; checkout: CheckoutState }
  | { kind: 'payment.refunded'; id: string; paymentId: string; fullyRefunded: boolean }
  | { kind: 'dispute.opened'; id: string; paymentId: string; disputeId: string; reason: string }
  | { kind: 'dispute.closed'; id: string; paymentId: string; disputeId: string; outcome: 'won' | 'lost' | 'other' }
  | { kind: 'catalog.changed'; id: string; productId: string }
  | { kind: 'ignored'; id: string; type: string };

export class WebhookVerificationError extends Error {}

export interface PaymentProvider {
  createCheckout(input: CreateCheckoutInput): Promise<{ sessionId: string; url: string }>;
  getCheckout(sessionId: string): Promise<CheckoutState>;
  expireCheckout(sessionId: string): Promise<CheckoutState>;
  /** Verifies the signature over the raw body and returns a normalized event. Throws WebhookVerificationError. */
  parseWebhook(rawBody: string, headers: Headers): ProviderEvent;
  getProduct(productId: string): Promise<ProviderProduct | null>;
  setProductStock(productId: string, value: string): Promise<void>;
}
