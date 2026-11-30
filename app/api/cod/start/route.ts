import { z } from 'zod';
import { cartSchema, codCustomerSchema, parseOrThrow, turnstileTokenSchema } from '@/lib/core/cart.ts';
import { startCodOrder } from '@/lib/core/cod.ts';
import { AppError } from '@/lib/core/errors.ts';
import { enforceRateLimit } from '@/lib/core/ratelimit.ts';
import { getDeps } from '@/lib/server/deps.ts';
import { clientIp, errorResponse, json, readJson } from '@/lib/server/http.ts';

export async function POST(req: Request): Promise<Response> {
  try {
    const deps = getDeps();
    const { config } = deps;
    const body = parseOrThrow(
      z.strictObject({
        items: cartSchema(config.maxLines, config.maxQtyPerItem),
        customer: codCustomerSchema,
        turnstileToken: turnstileTokenSchema,
      }),
      await readJson(req),
    );
    const ip = clientIp(req);
    await enforceRateLimit(deps.pool, `cod-start:ip:${ip ?? 'unknown'}`, config.limits.codStartPerIpPerHour, 3600, deps.now());
    if (!(await deps.botCheck.verify(body.turnstileToken, ip))) {
      throw new AppError('bot_check_failed', 'Please complete the check and try again.');
    }
    const { orderId, expiresAt } = await startCodOrder(deps, { items: body.items, customer: body.customer, clientIp: ip });
    return json({ orderId, expiresAt: expiresAt.toISOString() });
  } catch (err) {
    return errorResponse(err);
  }
}
