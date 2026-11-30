import { WebhookVerificationError } from '@/lib/payments/types.ts';
import { handleProviderEvent } from '@/lib/core/webhooks.ts';
import { getDeps } from '@/lib/server/deps.ts';
import { json } from '@/lib/server/http.ts';

const MAX_WEBHOOK_BYTES = 512 * 1024;

export async function POST(req: Request): Promise<Response> {
  const deps = getDeps();
  // Signature is computed over the exact bytes Stripe sent: read the raw text, never parsed JSON.
  const raw = await req.text();
  if (Buffer.byteLength(raw) > MAX_WEBHOOK_BYTES) return json({ error: 'payload_too_large' }, 413);

  let event;
  try {
    event = deps.provider.parseWebhook(raw, req.headers);
  } catch (err) {
    if (err instanceof WebhookVerificationError) {
      deps.log.warn('webhook rejected', { reason: err.message }); // ASVS 16.3.3: log control bypass attempts
      return json({ error: 'invalid_signature' }, 400);
    }
    throw err;
  }

  try {
    const result = await handleProviderEvent(deps, event);
    return json({ received: true, result });
  } catch (err) {
    // Non-2xx makes Stripe retry later (up to three days in live mode).
    deps.log.error('webhook handling failed', { eventId: event.id, kind: event.kind, error: err instanceof Error ? err.message : String(err) });
    return json({ error: 'processing_failed' }, 500);
  }
}
