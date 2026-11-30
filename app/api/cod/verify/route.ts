import { z } from 'zod';
import { parseOrThrow } from '@/lib/core/cart.ts';
import { verifyCodOrder } from '@/lib/core/cod.ts';
import { enforceRateLimit } from '@/lib/core/ratelimit.ts';
import { getDeps } from '@/lib/server/deps.ts';
import { clientIp, errorResponse, json, readJson } from '@/lib/server/http.ts';

export async function POST(req: Request): Promise<Response> {
  try {
    const deps = getDeps();
    const body = parseOrThrow(
      z.strictObject({ orderId: z.uuid(), code: z.string().regex(/^\d{6}$/) }),
      await readJson(req),
    );
    const ip = clientIp(req);
    await enforceRateLimit(deps.pool, `cod-verify:ip:${ip ?? 'unknown'}`, deps.config.limits.codVerifyPerIpPerHour, 3600, deps.now());
    const status = await verifyCodOrder(deps, { orderId: body.orderId, code: body.code });
    return json({ status });
  } catch (err) {
    return errorResponse(err);
  }
}
