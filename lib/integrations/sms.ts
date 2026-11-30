import type { Logger, SmsSender } from '../core/types.ts';

/**
 * Twilio Programmable Messaging over plain HTTPS (no SDK). In the Twilio
 * console, also enable Geo Permissions for the shop's country only and
 * SMS Pumping Protection (see docs/security.md, owner checklist).
 */
export function createTwilioSms(opts: { accountSid: string; authToken: string; from: string; apiBase?: string }): SmsSender {
  const base = opts.apiBase ?? 'https://api.twilio.com';
  const auth = Buffer.from(`${opts.accountSid}:${opts.authToken}`).toString('base64');
  return {
    async send(to, body) {
      const res = await fetch(`${base}/2010-04-01/Accounts/${encodeURIComponent(opts.accountSid)}/Messages.json`, {
        method: 'POST',
        headers: { authorization: `Basic ${auth}` },
        body: new URLSearchParams({ To: to, From: opts.from, Body: body }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`SMS provider answered ${res.status}`);
    },
  };
}

/** Development only: prints that a code was sent (never the code). Refused in production by config. */
export function createLogSms(log: Logger): SmsSender {
  return {
    async send(to) {
      log.warn('SMS not sent (development sender)', { toSuffix: to.slice(-3) });
    },
  };
}
