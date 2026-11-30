import { defineConfig } from '@playwright/test';

// HTTP-level tests against the production build (`next build` first), with the
// external APIs replaced by tests/mock-services. Uses only Playwright's request
// client: no browser download needed.
export const E2E = {
  port: 3100,
  mockPort: 4010,
  db: process.env.E2E_DATABASE_URL ?? 'postgres://shop:shop@127.0.0.1:5432/shop_e2e',
  webhookSecret: 'whsec_e2esecret0123456789',
  cronSecret: 'cron-secret-for-e2e-tests-only-0123456789',
};

export default defineConfig({
  testDir: 'tests/e2e',
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  use: { baseURL: `http://localhost:${E2E.port}`, trace: 'off' },
  webServer: [
    {
      command: 'node tests/mock-services/main.ts',
      url: `http://127.0.0.1:${E2E.mockPort}/__state`,
      env: { MOCK_PORT: String(E2E.mockPort), MOCK_TURNSTILE_HOSTNAME: 'localhost' },
      reuseExistingServer: false,
    },
    {
      command: `npx next start -p ${E2E.port}`,
      url: `http://localhost:${E2E.port}/`,
      reuseExistingServer: false,
      env: {
        DEPLOY_ENV: 'ci',
        SITE_URL: `http://localhost:${E2E.port}`,
        DATABASE_URL: E2E.db,
        SHOP_COUNTRY: 'AE',
        SHOP_CURRENCY: 'aed',
        STRIPE_SECRET_KEY: 'sk_test_e2e',
        STRIPE_WEBHOOK_SECRET: E2E.webhookSecret,
        STRIPE_API_BASE: `http://127.0.0.1:${E2E.mockPort}`,
        TURNSTILE_SECRET_KEY: 'turnstile-test-secret',
        TURNSTILE_VERIFY_URL: `http://127.0.0.1:${E2E.mockPort}/turnstile/siteverify`,
        OTP_PEPPER: 'e2e-pepper-e2e-pepper-e2e-pepper-000000',
        CRON_SECRET: E2E.cronSecret,
        SMS_PROVIDER: 'twilio',
        TWILIO_ACCOUNT_SID: 'AC_e2e',
        TWILIO_AUTH_TOKEN: 'e2e-token',
        TWILIO_FROM: '+10000000000',
        TWILIO_API_BASE: `http://127.0.0.1:${E2E.mockPort}/twilio`,
        CLIENT_IP_HEADER: 'x-forwarded-for',
      },
    },
  ],
});
