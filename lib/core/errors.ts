export type ErrorCode =
  | 'invalid_request'
  | 'unknown_product'
  | 'out_of_stock'
  | 'rate_limited'
  | 'bot_check_failed'
  | 'invalid_phone'
  | 'otp_invalid'
  | 'otp_expired'
  | 'otp_locked'
  | 'not_found'
  | 'provider_error'
  | 'invalid_transition';

const STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  unknown_product: 400,
  out_of_stock: 409,
  rate_limited: 429,
  bot_check_failed: 403,
  invalid_phone: 400,
  otp_invalid: 400,
  otp_expired: 410,
  otp_locked: 429,
  not_found: 404,
  provider_error: 502,
  invalid_transition: 409,
};

/** An error that is safe to show to the client (no internals in the message). */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
    this.status = STATUS[code];
  }
}

export class OutOfStockError extends AppError {
  readonly productId: string;
  constructor(productId: string) {
    super('out_of_stock', 'One of the items is no longer available.');
    this.productId = productId;
  }
}
