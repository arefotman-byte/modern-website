import type { BotCheck } from '../core/types.ts';

/**
 * Cloudflare Turnstile server-side check, required before any stock is
 * reserved or any text is sent (ASVS 2.4.1; Stripe card-testing guidance
 * "Implement CAPTCHA"; Twilio SMS-pumping guidance).
 */
export function createTurnstile(opts: { secretKey: string; verifyUrl: string; expectedHostname: string }): BotCheck {
  return {
    async verify(token, clientIp) {
      const body = new URLSearchParams({ secret: opts.secretKey, response: token });
      if (clientIp) body.set('remoteip', clientIp);
      try {
        const res = await fetch(opts.verifyUrl, { method: 'POST', body, signal: AbortSignal.timeout(8_000) });
        if (!res.ok) return false;
        const data = (await res.json()) as { success?: boolean; hostname?: string };
        // Fail closed; and reject tokens solved on another site.
        return data.success === true && data.hostname === opts.expectedHostname;
      } catch {
        return false;
      }
    },
  };
}
