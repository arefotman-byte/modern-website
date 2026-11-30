import 'server-only';
import pg from 'pg';
import { consoleLogger, type Deps } from '../core/types.ts';
import { createStripeProvider } from '../payments/stripe.ts';
import { createTurnstile } from '../integrations/turnstile.ts';
import { createLogSms, createTwilioSms } from '../integrations/sms.ts';
import { createLogNotifier } from '../integrations/notify.ts';
import { coreConfig, serverEnv } from './config.ts';

let deps: Deps | undefined;

export function getDeps(): Deps {
  if (deps) return deps;
  const env = serverEnv();
  const log = consoleLogger;
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });
  deps = {
    pool,
    provider: createStripeProvider({ secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET, apiBase: env.STRIPE_API_BASE }),
    notifier: createLogNotifier(log),
    sms:
      env.SMS_PROVIDER === 'twilio'
        ? createTwilioSms({ accountSid: env.TWILIO_ACCOUNT_SID!, authToken: env.TWILIO_AUTH_TOKEN!, from: env.TWILIO_FROM!, apiBase: env.TWILIO_API_BASE })
        : createLogSms(log),
    botCheck: createTurnstile({ secretKey: env.TURNSTILE_SECRET_KEY, verifyUrl: env.TURNSTILE_VERIFY_URL, expectedHostname: new URL(env.SITE_URL).hostname }),
    now: () => new Date(),
    config: coreConfig(env),
    log,
  };
  return deps;
}
