import 'server-only';
import { timingSafeEqual } from 'node:crypto';
import { AppError } from '../core/errors.ts';
import { serverEnv } from './config.ts';
import { getDeps } from './deps.ts';

const MAX_BODY_BYTES = 16 * 1024;

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

/** First address in the header the hosting proxy overwrites (Vercel overwrites x-forwarded-for). */
export function clientIp(req: Request): string | null {
  const value = req.headers.get(serverEnv().CLIENT_IP_HEADER);
  const first = value?.split(',')[0]?.trim();
  return first && first.length <= 64 ? first : null;
}

/**
 * Shared guard for browser-facing JSON endpoints: JSON content type (forces a
 * CORS preflight for cross-site callers), same-origin Origin header when
 * present, and a small body limit.
 */
export async function readJson(req: Request): Promise<unknown> {
  const type = req.headers.get('content-type') ?? '';
  if (!type.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'unsupported_media_type');
  }
  const origin = req.headers.get('origin');
  if (origin && origin !== new URL(serverEnv().SITE_URL).origin) {
    throw new HttpError(403, 'forbidden_origin');
  }
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large');
  const text = await req.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** Maps errors to safe responses: client-caused errors get their code; everything else is a generic 500. */
export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) return json({ error: err.code }, err.status);
  if (err instanceof AppError) return json({ error: err.code, message: err.message }, err.status);
  getDeps().log.error('unhandled error', { error: err instanceof Error ? err.message : String(err) });
  return json({ error: 'internal_error' }, 500);
}

export function bearerMatches(req: Request, secret: string): boolean {
  const header = req.headers.get('authorization') ?? '';
  const given = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
