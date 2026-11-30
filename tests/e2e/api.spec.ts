// Invariants checked over real HTTP against the production build: tampered
// requests (I1), concurrency (I2), webhooks (I3), cash codes (I6), headers.
import { expect, test, type APIRequestContext } from '@playwright/test';
import pg from 'pg';
import Stripe from 'stripe';
import { migrate } from '../../lib/core/migrate.ts';
import { syncProduct } from '../../lib/core/catalog.ts';
import { createStripeProvider } from '../../lib/payments/stripe.ts';
import type { Deps } from '../../lib/core/types.ts';
import { E2E } from '../../playwright.config.ts';

test.describe.configure({ mode: 'serial' });

const MOCK = `http://127.0.0.1:${E2E.mockPort}`;
const ORIGIN = `http://localhost:${E2E.port}`;
let pool: pg.Pool;
let ipSeq = 1;
const nextIp = () => `198.51.100.${ipSeq++ % 250}`;

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  data: body,
  headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': nextIp(), ...headers },
});

async function mockState(request: APIRequestContext) {
  return (await (await request.get(`${MOCK}/__state`)).json()) as {
    sessions: Record<string, unknown>[];
    sessionCreateBodies: { line_items: Record<string, unknown>[] }[];
    sms: { to: string; body: string }[];
  };
}

function sign(payload: string, secret = E2E.webhookSecret) {
  return Stripe.webhooks.generateTestHeaderString({ payload, secret });
}

test.beforeAll(async ({ request }) => {
  pool = new pg.Pool({ connectionString: E2E.db });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  const seed = [
    { id: 'prod_e2eOne', name: 'Single bottle', unitAmount: 45000, currency: 'aed', stock: '1' },
    { id: 'prod_e2eMany', name: 'Many bottles', unitAmount: 30000, currency: 'aed', stock: '500' },
    { id: 'prod_e2eNostock', name: 'Not for sale', unitAmount: 100, currency: 'aed' },
  ];
  expect((await request.post(`${MOCK}/__seed`, { data: seed })).ok()).toBe(true);
  const provider = createStripeProvider({ secretKey: 'sk_test_e2e', webhookSecret: E2E.webhookSecret, apiBase: MOCK });
  const deps = { pool, provider, notifier: { notify: async () => {} }, log: { info() {}, warn() {}, error() {} }, config: { currency: 'aed' } } as unknown as Deps;
  for (const p of seed) await syncProduct(deps, p.id);
});
test.afterAll(async () => pool?.end());

test.describe('security headers', () => {
  test('pages get a nonce CSP, HSTS and no framing; API gets deny-all CSP', async ({ request }) => {
    const page = await request.get('/');
    const h = page.headers();
    expect(h['content-security-policy']).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]{20,}' 'strict-dynamic'/);
    expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(h['content-security-policy']).not.toContain('unsafe-eval');
    expect(h['strict-transport-security']).toContain('max-age=63072000');
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['cross-origin-opener-policy']).toBe('same-origin');
    expect(h['x-powered-by']).toBeUndefined();
    const again = (await request.get('/')).headers()['content-security-policy'];
    expect(again).not.toBe(h['content-security-policy']); // fresh nonce per request

    const api = await request.post('/api/checkout', json({}));
    expect(api.headers()['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(api.headers()['cache-control']).toContain('no-store');
  });
});

test.describe('I1 tampered checkout requests', () => {
  const good = { items: [{ productId: 'prod_e2eMany', quantity: 1 }], turnstileToken: 'pass' };

  test('extra price fields are rejected, not ignored', async ({ request }) => {
    // Control: the untampered request succeeds, so each 400 below is caused by the tampering.
    expect((await request.post('/api/checkout', json(good))).status()).toBe(200);
    for (const extra of [{ price: 1 }, { unitAmount: 1 }, { amount: 1 }, { currency: 'usd' }]) {
      const res = await request.post('/api/checkout', json({ ...good, items: [{ ...good.items[0], ...extra }] }));
      expect(res.status()).toBe(400);
    }
    const top = await request.post('/api/checkout', json({ ...good, total: 1 }));
    expect(top.status()).toBe(400);
  });

  test('bad quantities, unknown and unsellable products are rejected', async ({ request }) => {
    expect((await request.post('/api/checkout', json(good))).status()).toBe(200); // control
    for (const quantity of [0, -1, 1.5, 3, 1e9, '1']) {
      expect((await request.post('/api/checkout', json({ ...good, items: [{ productId: 'prod_e2eMany', quantity }] }))).status()).toBe(400);
    }
    for (const productId of ['prod_doesnotexist', 'prod_e2eNostock', 'price_123', '../etc/passwd']) {
      expect((await request.post('/api/checkout', json({ ...good, items: [{ productId, quantity: 1 }] }))).status()).toBe(400);
    }
  });

  test('wrong content type, foreign origin, oversized body and failed bot check are refused', async ({ request }) => {
    expect((await request.post('/api/checkout', json(good))).status()).toBe(200); // control
    expect((await request.post('/api/checkout', { data: JSON.stringify(good), headers: { 'content-type': 'text/plain' } })).status()).toBe(415);
    expect((await request.post('/api/checkout', json(good, { origin: 'https://evil.example' }))).status()).toBe(403);
    expect((await request.post('/api/checkout', json({ ...good, pad: 'x'.repeat(20_000) }))).status()).toBe(413);
    expect((await request.post('/api/checkout', json({ ...good, turnstileToken: 'fail' }))).status()).toBe(403);
  });

  test('a valid request charges exactly the dashboard price, by Price ID', async ({ request }) => {
    const res = await request.post('/api/checkout', json({ ...good, items: [{ productId: 'prod_e2eMany', quantity: 2 }] }));
    expect(res.status()).toBe(200);
    expect((await res.json()).url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const state = await mockState(request);
    const last = state.sessionCreateBodies.at(-1)!;
    expect(Object.keys(last.line_items[0]!).sort()).toEqual(['price', 'quantity']);
    expect(state.sessions.at(-1)!.amount_total).toBe(60000);
  });

  test('per-IP rate limit on checkout', async ({ request }) => {
    const ip = '203.0.113.77';
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await request.post('/api/checkout', json(good, { 'x-forwarded-for': ip }))).status());
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

test.describe('I2 concurrency over HTTP', () => {
  test('20 buyers race for the last bottle: one checkout URL, nineteen sold-out', async ({ request }) => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => request.post('/api/checkout', json({ items: [{ productId: 'prod_e2eOne', quantity: 1 }], turnstileToken: 'pass' }))),
    );
    const statuses = responses.map((r) => r.status()).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(19);
    const { rows } = await pool.query("SELECT available, reserved FROM inventory WHERE product_id = 'prod_e2eOne'");
    expect(rows[0]).toEqual({ available: 0, reserved: 1 });
  });
});

test.describe('I3 webhooks over HTTP', () => {
  test('unsigned and forged webhooks are rejected; the real one pays the order once', async ({ request }) => {
    const res = await request.post('/api/checkout', json({ items: [{ productId: 'prod_e2eMany', quantity: 1 }], turnstileToken: 'pass' }));
    const { orderId } = await res.json();
    const { rows } = await pool.query('SELECT provider_session_id FROM orders WHERE id = $1', [orderId]);
    const session = await (await request.post(`${MOCK}/__complete`, { data: { sessionId: rows[0].provider_session_id } })).json();
    const payload = JSON.stringify({ id: `evt_e2e_${Date.now()}`, object: 'event', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000), data: { object: session } });

    const unsigned = await request.post('/api/webhooks/stripe', { data: payload, headers: { 'content-type': 'application/json' } });
    expect(unsigned.status()).toBe(400);
    const forged = await request.post('/api/webhooks/stripe', { data: payload, headers: { 'content-type': 'application/json', 'stripe-signature': sign(payload, 'whsec_attacker0000') } });
    expect(forged.status()).toBe(400);

    // The thank-you page must not mark anything paid.
    await request.get(`/order/complete?session_id=${session.id}&paid=true`);
    expect((await pool.query('SELECT status FROM orders WHERE id = $1', [orderId])).rows[0].status).toBe('awaiting_payment');

    const real = await request.post('/api/webhooks/stripe', { data: payload, headers: { 'content-type': 'application/json', 'stripe-signature': sign(payload) } });
    expect(real.status()).toBe(200);
    expect((await pool.query('SELECT status FROM orders WHERE id = $1', [orderId])).rows[0].status).toBe('paid');

    const replay = await request.post('/api/webhooks/stripe', { data: payload, headers: { 'content-type': 'application/json', 'stripe-signature': sign(payload) } });
    expect((await replay.json()).result).toBe('duplicate');
    const paid = await pool.query("SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND to_status = 'paid'", [orderId]);
    expect(paid.rows[0].n).toBe(1);
  });
});

test.describe('I6 cash on delivery over HTTP', () => {
  const customer = { name: 'Buyer One', phone: '0501112233', address: 'Villa 1, Street 2', city: 'Dubai' };

  test('code brute force locks the order; the right code confirms a fresh one', async ({ request }) => {
    const start = await request.post('/api/cod/start', json({ items: [{ productId: 'prod_e2eMany', quantity: 1 }], customer, turnstileToken: 'pass' }));
    expect(start.status()).toBe(200);
    const { orderId } = await start.json();
    const code = (await mockState(request)).sms.at(-1)!.body.match(/\b(\d{6})\b/)![1]!;
    const wrong = String((Number(code) + 1) % 1e6).padStart(6, '0');
    for (let i = 0; i < 5; i++) expect((await request.post('/api/cod/verify', json({ orderId, code: wrong }))).status()).toBe(400);
    expect((await request.post('/api/cod/verify', json({ orderId, code }))).status()).toBe(429);

    const again = await request.post('/api/cod/start', json({ items: [{ productId: 'prod_e2eMany', quantity: 1 }], customer: { ...customer, phone: '0504445566' }, turnstileToken: 'pass' }));
    const second = await again.json();
    const code2 = (await mockState(request)).sms.at(-1)!.body.match(/\b(\d{6})\b/)![1]!;
    const ok = await request.post('/api/cod/verify', json({ orderId: second.orderId, code: code2 }));
    expect(ok.status()).toBe(200);
    expect((await pool.query('SELECT status FROM orders WHERE id = $1', [second.orderId])).rows[0].status).toBe('cod_confirmed');
  });

  test('foreign phone numbers are refused without sending a text', async ({ request }) => {
    const before = (await mockState(request)).sms.length;
    const res = await request.post('/api/cod/start', json({ items: [{ productId: 'prod_e2eMany', quantity: 1 }], customer: { ...customer, phone: '+447700900123' }, turnstileToken: 'pass' }));
    expect(res.status()).toBe(400);
    expect((await mockState(request)).sms.length).toBe(before);
  });
});

test.describe('scheduled sweep endpoint', () => {
  test('requires the cron secret', async ({ request }) => {
    expect((await request.get('/api/cron/sweep')).status()).toBe(401);
    expect((await request.get('/api/cron/sweep', { headers: { authorization: 'Bearer wrong' } })).status()).toBe(401);
    expect((await request.get('/api/cron/sweep', { headers: { authorization: `Bearer ${E2E.cronSecret}` } })).status()).toBe(200);
  });
});
