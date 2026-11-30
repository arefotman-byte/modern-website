// Local stand-ins for the three external APIs, so tests run offline and the
// REAL adapters (stripe-node SDK, Turnstile and Twilio HTTP clients) are exercised.
// Only the endpoints the shop uses are implemented.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';

interface MockPrice {
  id: string;
  object: 'price';
  active: boolean;
  type: 'one_time' | 'recurring';
  unit_amount: number | null;
  currency: string;
  product: string;
}
interface MockProduct {
  id: string;
  object: 'product';
  active: boolean;
  name: string;
  description: string | null;
  images: string[];
  metadata: Record<string, string>;
  default_price: string | null;
}
type Json = Record<string, unknown>;

export interface MockState {
  products: Map<string, MockProduct>;
  prices: Map<string, MockPrice>;
  sessions: Map<string, Json>;
  sessionCreateBodies: Json[];
  sms: { to: string; body: string }[];
  /** Number of upcoming calls to fail with a 500, per operation. */
  failures: Map<string, number>;
  productUpdates: { id: string; metadata: Record<string, string> }[];
}

export interface SeedProduct {
  id: string;
  name: string;
  unitAmount: number;
  currency: string;
  stock?: string;
  active?: boolean;
  priceActive?: boolean;
  metadata?: Record<string, string>;
}

const rid = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;

/** Parses Stripe's form encoding (a[b][0][c]=v) into nested objects/arrays. */
export function parseStripeForm(text: string): Json {
  const out: Json = {};
  for (const [rawKey, value] of new URLSearchParams(text)) {
    const parts = rawKey.split(/\[|\]\[|\]/).filter((p) => p !== '');
    let node: Record<string, unknown> = out;
    parts.forEach((part, i) => {
      if (i === parts.length - 1) {
        node[part] = value;
      } else {
        node[part] ??= /^\d+$/.test(parts[i + 1] ?? '') ? [] : {};
        node = node[part] as Record<string, unknown>;
      }
    });
  }
  return out;
}

function takeFailure(state: MockState, op: string): boolean {
  const n = state.failures.get(op) ?? 0;
  if (n <= 0) return false;
  state.failures.set(op, n - 1);
  return true;
}

function stripeError(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export function createMockState(): MockState {
  return { products: new Map(), prices: new Map(), sessions: new Map(), sessionCreateBodies: [], sms: [], failures: new Map(), productUpdates: [] };
}

export function seedProducts(state: MockState, items: SeedProduct[]) {
  for (const p of items) {
    const priceId = rid('price');
    state.prices.set(priceId, { id: priceId, object: 'price', active: p.priceActive ?? true, type: 'one_time', unit_amount: p.unitAmount, currency: p.currency, product: p.id });
    state.products.set(p.id, {
      id: p.id,
      object: 'product',
      active: p.active ?? true,
      name: p.name,
      description: null,
      images: [],
      metadata: { ...(p.stock !== undefined ? { stock: p.stock } : {}), ...p.metadata },
      default_price: priceId,
    });
  }
}

/** Simulates the buyer paying on Stripe's page. Returns the session as Stripe would send it in the webhook. */
export function completeSession(state: MockState, sessionId: string, overrides: Json = {}): Json {
  const s = state.sessions.get(sessionId);
  if (!s) throw new Error(`no session ${sessionId}`);
  Object.assign(s, {
    status: 'complete',
    payment_status: 'paid',
    payment_intent: rid('pi'),
    customer_details: { name: 'Test Buyer', email: 'buyer@example.test', phone: '+10000000000', address: null },
    collected_information: { shipping_details: { name: 'Test Buyer', address: { line1: '1 Test St', city: 'Test', country: 'AE', postal_code: null, state: null, line2: null } } },
    ...overrides,
  });
  return s;
}

export function expireSessionNow(state: MockState, sessionId: string): Json {
  const s = state.sessions.get(sessionId);
  if (!s) throw new Error(`no session ${sessionId}`);
  s.status = 'expired';
  return s;
}

function productView(state: MockState, p: MockProduct, expand: boolean) {
  return { ...p, default_price: expand && p.default_price ? state.prices.get(p.default_price) ?? null : p.default_price };
}

export function createMockHandler(state: MockState, opts: { turnstileHostname: string }) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    const body = req.method === 'POST' ? await readBody(req) : '';
    let m: RegExpMatchArray | null;

    // --- Stripe -----------------------------------------------------------
    if (req.method === 'POST' && path === '/v1/checkout/sessions') {
      if (takeFailure(state, 'checkout.create')) return stripeError(res, 500, 'simulated outage');
      const params = parseStripeForm(body);
      state.sessionCreateBodies.push(params);
      const items = (params.line_items as Json[] | undefined) ?? [];
      let total = 0;
      let currency: string | null = null;
      for (const li of items) {
        if (li.price_data) return stripeError(res, 400, 'mock: price_data is not used by this shop');
        const price = state.prices.get(String(li.price));
        if (!price || !price.active) return stripeError(res, 400, 'The price specified is inactive. This field only accepts active prices.');
        total += (price.unit_amount ?? 0) * Number(li.quantity);
        currency = price.currency;
      }
      const id = rid('cs_test');
      const session: Json = {
        id,
        object: 'checkout.session',
        url: `https://checkout.stripe.test/c/pay/${id}`,
        status: 'open',
        payment_status: 'unpaid',
        amount_total: total,
        currency,
        metadata: params.metadata ?? {},
        client_reference_id: params.client_reference_id ?? null,
        expires_at: Number(params.expires_at),
        payment_intent: null,
        customer_details: null,
        collected_information: null,
      };
      state.sessions.set(id, session);
      return send(res, 200, session);
    }
    if ((m = path.match(/^\/v1\/checkout\/sessions\/([^/]+)$/)) && req.method === 'GET') {
      const s = state.sessions.get(m[1]!);
      return s ? send(res, 200, s) : stripeError(res, 404, 'No such checkout.session');
    }
    if ((m = path.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/)) && req.method === 'POST') {
      const s = state.sessions.get(m[1]!);
      if (!s) return stripeError(res, 404, 'No such checkout.session');
      if (s.status !== 'open') return stripeError(res, 400, 'Only Checkout Sessions with a status of open can be expired.');
      s.status = 'expired';
      return send(res, 200, s);
    }
    if ((m = path.match(/^\/v1\/products\/([^/]+)$/))) {
      const p = state.products.get(m[1]!);
      if (!p) return stripeError(res, 404, 'No such product');
      if (req.method === 'GET') {
        const expand = [...url.searchParams.entries()].some(([k, v]) => k.startsWith('expand') && v === 'default_price');
        return send(res, 200, productView(state, p, expand));
      }
      if (req.method === 'POST') {
        if (takeFailure(state, 'product.update')) return stripeError(res, 500, 'simulated outage');
        const params = parseStripeForm(body);
        const metadata = (params.metadata as Record<string, string> | undefined) ?? {};
        Object.assign(p.metadata, metadata);
        state.productUpdates.push({ id: p.id, metadata });
        return send(res, 200, productView(state, p, false));
      }
    }

    // --- Cloudflare Turnstile --------------------------------------------
    if (req.method === 'POST' && path === '/turnstile/siteverify') {
      const form = new URLSearchParams(body);
      const ok = form.get('response') === 'pass' && !!form.get('secret');
      return send(res, 200, { success: ok, hostname: opts.turnstileHostname, 'error-codes': ok ? [] : ['invalid-input-response'] });
    }

    // --- Twilio --------------------------------------------------------------
    if (req.method === 'POST' && /^\/twilio\/2010-04-01\/Accounts\/[^/]+\/Messages\.json$/.test(path)) {
      if (!req.headers.authorization?.startsWith('Basic ')) return send(res, 401, { message: 'auth required' });
      const form = new URLSearchParams(body);
      state.sms.push({ to: form.get('To') ?? '', body: form.get('Body') ?? '' });
      return send(res, 201, { sid: rid('SM') });
    }

    // --- Test control (only exists in this mock) ------------------------------
    if (path === '/__seed' && req.method === 'POST') {
      seedProducts(state, JSON.parse(body) as SeedProduct[]);
      return send(res, 200, { products: [...state.products.values()] });
    }
    if (path === '/__complete' && req.method === 'POST') {
      const { sessionId, overrides } = JSON.parse(body) as { sessionId: string; overrides?: Json };
      return send(res, 200, completeSession(state, sessionId, overrides));
    }
    if (path === '/__state' && req.method === 'GET') {
      return send(res, 200, { sessions: [...state.sessions.values()], sessionCreateBodies: state.sessionCreateBodies, sms: state.sms, products: [...state.products.values()] });
    }
    send(res, 404, { error: `mock: no route for ${req.method} ${path}` });
  };
}

export async function startMockServices(port = 0, opts = { turnstileHostname: 'localhost' }): Promise<{ server: Server; state: MockState; url: string }> {
  const state = createMockState();
  const server = createServer((req, res) => {
    createMockHandler(state, opts)(req, res).catch((err) => send(res, 500, { error: String(err) }));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return { server, state, url: `http://127.0.0.1:${actualPort}` };
}
