import pg from 'pg';
import Stripe from 'stripe';
import { migrate } from '../../lib/core/migrate.ts';
import { syncProduct } from '../../lib/core/catalog.ts';
import type { CoreConfig, Deps, OwnerNotice } from '../../lib/core/types.ts';
import { createStripeProvider } from '../../lib/payments/stripe.ts';
import { createTurnstile } from '../../lib/integrations/turnstile.ts';
import { createTwilioSms } from '../../lib/integrations/sms.ts';
import { startMockServices, seedProducts, type MockState, type SeedProduct } from '../mock-services/server.ts';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgres://shop:shop@127.0.0.1:5432/shop_test';
export const WEBHOOK_SECRET = 'whsec_testsecret0123456789';

export const testConfig: CoreConfig = {
  siteUrl: 'http://localhost:3100',
  country: 'AE',
  currency: 'aed',
  maxQtyPerItem: 2,
  maxLines: 10,
  checkoutTtlMinutes: 30,
  codOtpTtlMinutes: 10,
  codMaxAttempts: 5,
  otpPepper: 'test-pepper-test-pepper-test-pepper-0000',
  limits: { checkoutPerIpPerHour: 1000, codStartPerIpPerHour: 1000, codStartPerPhonePerDay: 3, codVerifyPerIpPerHour: 1000 },
};

export interface TestEnv {
  deps: Deps;
  mock: MockState;
  notices: OwnerNotice[];
  clock: { now: Date };
  close: () => Promise<void>;
}

/** Fresh schema + fresh mock APIs for every test file. */
export async function setupTestEnv(): Promise<TestEnv> {
  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 30 });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  const { server, state, url } = await startMockServices(0, { turnstileHostname: 'localhost' });
  const notices: OwnerNotice[] = [];
  const clock = { now: new Date('2026-12-01T10:00:00Z') };
  const deps: Deps = {
    pool,
    provider: createStripeProvider({ secretKey: 'sk_test_mock', webhookSecret: WEBHOOK_SECRET, apiBase: url }),
    notifier: { notify: async (n) => void notices.push(n) },
    sms: createTwilioSms({ accountSid: 'AC_test', authToken: 'token', from: '+10000000000', apiBase: `${url}/twilio` }),
    botCheck: createTurnstile({ secretKey: 'x', verifyUrl: `${url}/turnstile/siteverify`, expectedHostname: 'localhost' }),
    now: () => clock.now,
    config: testConfig,
    log: { info() {}, warn() {}, error() {} },
  };
  return {
    deps,
    mock: state,
    notices,
    clock,
    close: async () => {
      await pool.end();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Creates products in the mock dashboard and mirrors them through the real sync path. */
export async function addProducts(env: TestEnv, products: SeedProduct[]): Promise<void> {
  seedProducts(env.mock, products);
  for (const p of products) await syncProduct(env.deps, p.id);
}

let counter = 0;
/** Builds a Stripe event exactly as Stripe sends it, signed with the given secret. */
export function signedEvent(type: string, object: object, opts: { secret?: string; id?: string; timestamp?: number; previous?: object } = {}) {
  const event = {
    id: opts.id ?? `evt_test_${Date.now()}_${counter++}`,
    object: 'event',
    api_version: '2026-11-18.endive',
    created: Math.floor(Date.now() / 1000),
    type,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    data: { object, ...(opts.previous ? { previous_attributes: opts.previous } : {}) },
  };
  const payload = JSON.stringify(event);
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? WEBHOOK_SECRET, timestamp: opts.timestamp });
  return { payload, headers: new Headers({ 'stripe-signature': header, 'content-type': 'application/json' }), id: event.id };
}

export async function stockOf(env: TestEnv, productId: string) {
  const { rows } = await env.deps.pool.query<{ available: number; reserved: number }>('SELECT available, reserved FROM inventory WHERE product_id = $1', [productId]);
  return rows[0];
}

export async function orderStatus(env: TestEnv, orderId: string) {
  const { rows } = await env.deps.pool.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [orderId]);
  return rows[0]?.status;
}
