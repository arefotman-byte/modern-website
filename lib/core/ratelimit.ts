import type pg from 'pg';
import { AppError } from './errors.ts';

/**
 * Fixed-window counter, atomic in Postgres (one upsert per hit), so it holds
 * across serverless instances. ASVS 2.4.1 anti-automation; Stripe card-testing
 * guidance "Add rate limits"; Twilio SMS-pumping guidance "Implement rate limits".
 */
export async function hitRateLimit(
  db: pg.Pool | pg.PoolClient,
  key: string,
  limit: number,
  windowSeconds: number,
  now: Date,
): Promise<boolean> {
  const windowMs = windowSeconds * 1000;
  const windowStart = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
  const { rows } = await db.query<{ count: number }>(
    `INSERT INTO rate_limits (key, window_start, count) VALUES ($1, $2, 1)
     ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
     RETURNING count`,
    [key, windowStart],
  );
  return (rows[0]?.count ?? Infinity) <= limit;
}

export async function enforceRateLimit(
  db: pg.Pool | pg.PoolClient,
  key: string,
  limit: number,
  windowSeconds: number,
  now: Date,
): Promise<void> {
  if (!(await hitRateLimit(db, key, limit, windowSeconds, now))) {
    throw new AppError('rate_limited', 'Too many attempts. Please try again later.');
  }
}
