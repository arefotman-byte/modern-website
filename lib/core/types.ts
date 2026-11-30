import type pg from 'pg';
import type { PaymentProvider } from '../payments/types.ts';

export interface CoreConfig {
  siteUrl: string;
  /** ISO 3166-1 alpha-2. Shipping and cash-on-delivery phones are limited to this country. */
  country: string;
  /** ISO 4217, lowercase. Every sellable price must use it. */
  currency: string;
  maxQtyPerItem: number;
  maxLines: number;
  /** Stripe accepts 30 minutes to 24 hours. */
  checkoutTtlMinutes: number;
  /** ASVS 6.5.5: out-of-band codes live at most 10 minutes. */
  codOtpTtlMinutes: number;
  /** ASVS 6.6.3: brute-force limit per code. */
  codMaxAttempts: number;
  otpPepper: string;
  limits: {
    checkoutPerIpPerHour: number;
    codStartPerIpPerHour: number;
    codStartPerPhonePerDay: number;
    codVerifyPerIpPerHour: number;
  };
}

export type OwnerNoticeKind =
  | 'order_paid'
  | 'cod_confirmed'
  | 'needs_review'
  | 'dispute_opened'
  | 'dispute_closed'
  | 'stock_conflict';

export interface OwnerNotice {
  kind: OwnerNoticeKind;
  orderId?: string;
  productId?: string;
  detail: string;
}

/** How the owner hears about orders. Channel (email / WhatsApp) is pending the owner's answer. */
export interface Notifier {
  notify(notice: OwnerNotice): Promise<void>;
}

export interface SmsSender {
  send(toE164: string, body: string): Promise<void>;
}

export interface BotCheck {
  verify(token: string, clientIp: string | null): Promise<boolean>;
}

export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface Deps {
  pool: pg.Pool;
  provider: PaymentProvider;
  notifier: Notifier;
  sms: SmsSender;
  botCheck: BotCheck;
  now: () => Date;
  config: CoreConfig;
  log: Logger;
}

export const consoleLogger: Logger = {
  info: (msg, fields) => console.log(JSON.stringify({ level: 'info', msg, ...fields })),
  warn: (msg, fields) => console.warn(JSON.stringify({ level: 'warn', msg, ...fields })),
  error: (msg, fields) => console.error(JSON.stringify({ level: 'error', msg, ...fields })),
};

export async function withTx<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
