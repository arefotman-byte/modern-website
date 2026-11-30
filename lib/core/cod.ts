import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';
import { AppError } from './errors.ts';
import type { CartItem, CodCustomer } from './cart.ts';
import { createOrder, transition } from './orders.ts';
import { enforceRateLimit } from './ratelimit.ts';
import { withTx, type Deps } from './types.ts';

/**
 * Only numbers in the shop's own country are accepted, so the code form can
 * never be used to send texts abroad (Twilio's SMS-pumping guidance: "disable
 * all countries that you do not plan to send messages to").
 */
export function normalizePhone(raw: string, country: string): string {
  const parsed = parsePhoneNumberFromString(raw, country as CountryCode);
  if (!parsed || !parsed.isValid() || parsed.country !== country) {
    throw new AppError('invalid_phone', 'Please enter a valid phone number in this country.');
  }
  return parsed.number; // E.164
}

/** HMAC binds the code to its order (ASVS 6.6.2) and keeps plaintext codes out of the database. */
export function hashCode(pepper: string, orderId: string, code: string): string {
  return createHmac('sha256', pepper).update(`${orderId}:${code}`).digest('hex');
}

/** 6 digits from a CSPRNG: about 20 bits (ASVS 6.5.3, 6.5.4). */
export function generateCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export async function startCodOrder(
  deps: Deps,
  input: { items: readonly CartItem[]; customer: CodCustomer; clientIp: string | null },
): Promise<{ orderId: string; expiresAt: Date }> {
  const { config } = deps;
  const now = deps.now();
  const phone = normalizePhone(input.customer.phone, config.country);
  // Per-phone limit stops one attacker from flooding a victim (or a premium number) with texts.
  await enforceRateLimit(deps.pool, `cod-start:phone:${phone}`, config.limits.codStartPerPhonePerDay, 86_400, now);

  const expiresAt = new Date(now.getTime() + config.codOtpTtlMinutes * 60_000);
  const { orderId } = await createOrder(deps, {
    method: 'cod',
    items: input.items,
    customer: { ...input.customer, phone },
    clientIp: input.clientIp,
    expiresAt,
  });

  const code = generateCode();
  await deps.pool.query(
    'INSERT INTO otp_challenges (order_id, phone, code_hash, expires_at) VALUES ($1, $2, $3, $4)',
    [orderId, phone, hashCode(config.otpPepper, orderId, code), expiresAt],
  );
  try {
    await deps.sms.send(phone, `Your order code is ${code}. It expires in ${config.codOtpTtlMinutes} minutes. Do not share it.`);
  } catch (err) {
    deps.log.error('code delivery failed', { orderId, error: String(err) });
    await withTx(deps.pool, (c) => transition(c, orderId, 'expired', { reason: 'code could not be delivered' }));
    throw new AppError('provider_error', 'We could not send the code. Please try again.');
  }
  return { orderId, expiresAt };
}

export type VerifyOutcome = 'confirmed';

/**
 * ASVS 6.5.1 single use, 6.5.5 lifetime <= 10 min, 6.6.3 attempt limit.
 * Every attempt is counted and committed BEFORE the code is compared, so a
 * failed guess can never be rolled back by an error later in the request.
 */
export async function verifyCodOrder(deps: Deps, input: { orderId: string; code: string }): Promise<VerifyOutcome> {
  const { config } = deps;
  const now = deps.now();
  if (!/^\d{6}$/.test(input.code)) throw new AppError('otp_invalid', 'The code is not correct.');

  const attempt = await withTx(deps.pool, async (client) => {
    const { rows } = await client.query<{ code_hash: string; expires_at: Date; attempts: number; consumed_at: Date | null }>(
      'SELECT code_hash, expires_at, attempts, consumed_at FROM otp_challenges WHERE order_id = $1 FOR UPDATE',
      [input.orderId],
    );
    const ch = rows[0];
    if (!ch) return { kind: 'invalid' as const };
    if (ch.consumed_at) return { kind: 'invalid' as const };
    if (ch.expires_at.getTime() <= now.getTime()) return { kind: 'expired' as const };
    if (ch.attempts >= config.codMaxAttempts) return { kind: 'locked' as const };
    await client.query('UPDATE otp_challenges SET attempts = attempts + 1 WHERE order_id = $1', [input.orderId]);
    return { kind: 'check' as const, codeHash: ch.code_hash };
  });

  if (attempt.kind === 'expired') throw new AppError('otp_expired', 'The code has expired. Please place the order again.');
  if (attempt.kind === 'locked') throw new AppError('otp_locked', 'Too many wrong codes. Please place the order again.');
  if (attempt.kind === 'invalid') throw new AppError('otp_invalid', 'The code is not correct.');

  const expected = Buffer.from(attempt.codeHash, 'hex');
  const given = Buffer.from(hashCode(config.otpPepper, input.orderId, input.code), 'hex');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw new AppError('otp_invalid', 'The code is not correct.');
  }

  const confirmed = await withTx(deps.pool, async (client) => {
    // Consume only if still unused: two correct submissions racing cannot both succeed.
    const res = await client.query(
      'UPDATE otp_challenges SET consumed_at = $2 WHERE order_id = $1 AND consumed_at IS NULL',
      [input.orderId, now],
    );
    if (res.rowCount !== 1) return false;
    const t = await transition(client, input.orderId, 'cod_confirmed', { reason: 'phone verified' }, { quiet: true });
    if (!t) throw new AppError('otp_expired', 'The order has expired. Please place it again.');
    return true;
  });
  if (!confirmed) throw new AppError('otp_invalid', 'The code is not correct.');

  await deps.notifier.notify({ kind: 'cod_confirmed', orderId: input.orderId, detail: 'New cash-on-delivery order, phone verified.' });
  return 'confirmed';
}
