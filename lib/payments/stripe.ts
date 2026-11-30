import Stripe from 'stripe';
import {
  WebhookVerificationError,
  type CheckoutState,
  type CreateCheckoutInput,
  type PaymentProvider,
  type ProviderEvent,
  type ProviderProduct,
} from './types.ts';

export interface StripeProviderOptions {
  secretKey: string;
  webhookSecret: string;
  /** Test-only override (local mock of the Stripe API). Refused in production by lib/server/config.ts. */
  apiBase?: string;
}

export function createStripeProvider(opts: StripeProviderOptions): PaymentProvider {
  const base = opts.apiBase ? new URL(opts.apiBase) : null;
  const stripe = new Stripe(opts.secretKey, {
    maxNetworkRetries: 2,
    timeout: 15_000,
    ...(base
      ? { host: base.hostname, port: base.port, protocol: base.protocol.replace(':', '') as 'http' | 'https' }
      : {}),
  });

  return {
    async createCheckout(input: CreateCheckoutInput) {
      const session = await stripe.checkout.sessions.create(
        {
          mode: 'payment',
          // Price IDs only, never price_data: Stripe charges the Price the owner set
          // in the dashboard, whatever the browser sent (invariant I1).
          line_items: input.lines.map((l) => ({ price: l.priceId, quantity: l.quantity })),
          client_reference_id: input.orderId,
          metadata: { order_id: input.orderId },
          payment_intent_data: { metadata: { order_id: input.orderId } },
          expires_at: Math.floor(input.expiresAt.getTime() / 1000),
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
          // Filter to cards. Apple Pay and Google Pay are card wallets and need no
          // extra setup on Stripe-hosted Checkout. Delayed methods (bank debits)
          // are excluded, so "paid" is known when the session completes.
          allowed_payment_method_types: ['card'],
          shipping_address_collection: {
            allowed_countries: [input.shippingCountry as Stripe.Checkout.SessionCreateParams.ShippingAddressCollection.AllowedCountry],
          },
          phone_number_collection: { enabled: true },
        },
        { idempotencyKey: `checkout-${input.orderId}` },
      );
      if (!session.url) throw new Error('Stripe returned a session without a URL');
      return { sessionId: session.id, url: session.url };
    },

    async getCheckout(sessionId) {
      return toCheckoutState(await stripe.checkout.sessions.retrieve(sessionId));
    },

    async expireCheckout(sessionId) {
      try {
        return toCheckoutState(await stripe.checkout.sessions.expire(sessionId));
      } catch {
        // Already complete or expired: report the real state instead.
        return toCheckoutState(await stripe.checkout.sessions.retrieve(sessionId));
      }
    },

    parseWebhook(rawBody, headers) {
      const signature = headers.get('stripe-signature');
      if (!signature) throw new WebhookVerificationError('missing signature');
      let event: Stripe.Event;
      try {
        // Raw body + endpoint secret + default 5-minute timestamp tolerance (replay protection).
        event = stripe.webhooks.constructEvent(rawBody, signature, opts.webhookSecret);
      } catch {
        throw new WebhookVerificationError('signature verification failed');
      }
      return toProviderEvent(event);
    },

    async getProduct(productId) {
      try {
        const p = await stripe.products.retrieve(productId, { expand: ['default_price'] });
        return toProviderProduct(p);
      } catch (err) {
        if (err instanceof Stripe.errors.StripeInvalidRequestError && err.statusCode === 404) return null;
        throw err;
      }
    },

    async setProductStock(productId, value) {
      await stripe.products.update(productId, { metadata: { stock: value } });
    },
  };
}

function toCheckoutState(s: Stripe.Checkout.Session): CheckoutState {
  const shipping = s.collected_information?.shipping_details ?? null;
  return {
    sessionId: s.id,
    status: (s.status ?? 'open') as CheckoutState['status'],
    // Unknown future values are treated as not paid (fail closed).
    paymentStatus: s.payment_status === 'paid' ? 'paid' : s.payment_status === 'no_payment_required' ? 'no_payment_required' : 'unpaid',
    amountTotal: s.amount_total,
    currency: s.currency,
    orderId: s.metadata?.order_id ?? s.client_reference_id ?? null,
    paymentId: typeof s.payment_intent === 'string' ? s.payment_intent : (s.payment_intent?.id ?? null),
    customer: s.customer_details
      ? {
          name: shipping?.name ?? s.customer_details.name ?? null,
          email: s.customer_details.email ?? null,
          phone: s.customer_details.phone ?? null,
          address: (shipping?.address ?? s.customer_details.address ?? null) as Record<string, string | null> | null,
        }
      : null,
  };
}

function toProviderProduct(p: Stripe.Product): ProviderProduct | null {
  if ('deleted' in p && p.deleted) return null;
  const price = p.default_price && typeof p.default_price === 'object' ? p.default_price : null;
  return {
    id: p.id,
    active: p.active,
    name: p.name,
    description: p.description ?? null,
    images: p.images ?? [],
    metadata: p.metadata ?? {},
    defaultPrice: price
      ? { id: price.id, active: price.active, oneTime: price.type === 'one_time', unitAmount: price.unit_amount, currency: price.currency }
      : null,
  };
}

const idOf = (v: string | { id: string } | null | undefined): string | null => (v == null ? null : typeof v === 'string' ? v : v.id);

export function toProviderEvent(event: Stripe.Event): ProviderEvent {
  const id = event.id;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return { kind: 'checkout.completed', id, checkout: toCheckoutState(event.data.object) };
    case 'checkout.session.expired':
      return { kind: 'checkout.expired', id, checkout: toCheckoutState(event.data.object) };
    case 'checkout.session.async_payment_failed':
      return { kind: 'checkout.payment_failed', id, checkout: toCheckoutState(event.data.object) };
    case 'charge.refunded': {
      const charge = event.data.object;
      const paymentId = idOf(charge.payment_intent);
      if (!paymentId) return { kind: 'ignored', id, type: event.type };
      return { kind: 'payment.refunded', id, paymentId, fullyRefunded: charge.refunded };
    }
    case 'charge.dispute.created': {
      const d = event.data.object;
      const paymentId = idOf(d.payment_intent);
      if (!paymentId) return { kind: 'ignored', id, type: event.type };
      return { kind: 'dispute.opened', id, paymentId, disputeId: d.id, reason: d.reason };
    }
    case 'charge.dispute.closed': {
      const d = event.data.object;
      const paymentId = idOf(d.payment_intent);
      if (!paymentId) return { kind: 'ignored', id, type: event.type };
      const outcome = d.status === 'won' ? 'won' : d.status === 'lost' ? 'lost' : 'other';
      return { kind: 'dispute.closed', id, paymentId, disputeId: d.id, outcome };
    }
    case 'product.created':
    case 'product.updated':
    case 'product.deleted':
      return { kind: 'catalog.changed', id, productId: event.data.object.id };
    case 'price.created':
    case 'price.updated':
    case 'price.deleted': {
      const productId = idOf(event.data.object.product);
      return productId ? { kind: 'catalog.changed', id, productId } : { kind: 'ignored', id, type: event.type };
    }
    default:
      return { kind: 'ignored', id, type: event.type };
  }
}
