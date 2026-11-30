import 'server-only';
import { z } from 'zod';
import type { CoreConfig } from '../core/types.ts';

// Every secret is read here, on the server only. The `server-only` import makes
// the build fail if any client component ever imports this file (invariant I5).
const schema = z
  .object({
    DEPLOY_ENV: z.enum(['local', 'ci', 'preview', 'production']).default('local'),
    SITE_URL: z.url(),
    DATABASE_URL: z.string().min(1),
    // Pending the owner's answers (country, currency).
    SHOP_COUNTRY: z.string().regex(/^[A-Z]{2}$/),
    SHOP_CURRENCY: z.string().regex(/^[a-z]{3}$/),
    STRIPE_SECRET_KEY: z.string().regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/),
    STRIPE_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9+/=]+$/),
    STRIPE_API_BASE: z.url().optional(),
    TURNSTILE_SECRET_KEY: z.string().min(1),
    TURNSTILE_VERIFY_URL: z.url().default('https://challenges.cloudflare.com/turnstile/v0/siteverify'),
    OTP_PEPPER: z.string().min(32),
    CRON_SECRET: z.string().min(32),
    SMS_PROVIDER: z.enum(['twilio', 'log']).default('log'),
    TWILIO_ACCOUNT_SID: z.string().optional(),
    TWILIO_AUTH_TOKEN: z.string().optional(),
    TWILIO_FROM: z.string().optional(),
    TWILIO_API_BASE: z.url().optional(),
    // Name of the header the hosting proxy overwrites with the real client IP.
    CLIENT_IP_HEADER: z.string().default('x-forwarded-for'),
  })
  .superRefine((env, ctx) => {
    if (env.DEPLOY_ENV === 'production') {
      // Test seams must never be reachable in production.
      for (const key of ['STRIPE_API_BASE', 'TWILIO_API_BASE'] as const) {
        if (env[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'not allowed in production' });
      }
      if (env.TURNSTILE_VERIFY_URL !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
        ctx.addIssue({ code: 'custom', path: ['TURNSTILE_VERIFY_URL'], message: 'not allowed in production' });
      }
      if (env.SMS_PROVIDER !== 'twilio') ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'a real SMS provider is required' });
      if (!env.SITE_URL.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['SITE_URL'], message: 'must be https' });
      if (!env.STRIPE_SECRET_KEY.includes('_live_')) ctx.addIssue({ code: 'custom', path: ['STRIPE_SECRET_KEY'], message: 'live key expected' });
    }
    if (env.SMS_PROVIDER === 'twilio' && !(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM)) {
      ctx.addIssue({ code: 'custom', path: ['TWILIO_ACCOUNT_SID'], message: 'Twilio credentials required' });
    }
  });

export type ServerEnv = z.infer<typeof schema>;

let cached: ServerEnv | undefined;

/** Lazily validated so `next build` never needs secrets. Fails closed at first use. */
export function serverEnv(): ServerEnv {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      // Report which settings are wrong, never their values.
      const keys = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Invalid server configuration: ${keys}`);
    }
    cached = parsed.data;
  }
  return cached;
}

export function coreConfig(env: ServerEnv): CoreConfig {
  return {
    siteUrl: env.SITE_URL.replace(/\/$/, ''),
    country: env.SHOP_COUNTRY,
    currency: env.SHOP_CURRENCY,
    maxQtyPerItem: 2,
    maxLines: 10,
    checkoutTtlMinutes: 30, // Stripe's minimum: shortest hold on a single bottle
    codOtpTtlMinutes: 10,
    codMaxAttempts: 5,
    otpPepper: env.OTP_PEPPER,
    limits: {
      checkoutPerIpPerHour: 10,
      codStartPerIpPerHour: 5,
      codStartPerPhonePerDay: 3,
      codVerifyPerIpPerHour: 30,
    },
  };
}
