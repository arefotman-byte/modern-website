import { z } from 'zod';
import { cartSchema, parseOrThrow, turnstileTokenSchema } from '@/lib/core/cart.ts';
import { AppError } from '@/lib/core/errors.ts';
import { startCardCheckout } from '@/lib/core/orders.ts';
import { enforceRateLimit } from '@/lib/core/ratelimit.ts';
import { getDeps } from '@/lib/server/deps.ts';
import { clientIp, errorResponse, json, readJson } from '@/lib/server/http.ts';

export async function POST(req: Request): Promise<Response> {
  try {
    const deps = getDeps();
    const { config } = deps;
    const body = parseOrThrow(
      z.strictObject({ items: cartSchema(config.maxLines, config.maxQtyPerItem), turnstileToken: turnstileTokenSchema }),
      await readJson(req),
    );
    const ip = clientIp(req);
    await enforceRateLimit(deps.pool, `checkout:ip:${ip ?? 'unknown'}`, config.limits.checkoutPerIpPerHour, 3600, deps.now());
    if (!(await deps.botCheck.verify(body.turnstileToken, ip))) {
      throw new AppError('bot_check_failed', 'Please complete the check and try again.');
    }
    const { orderId, url } = await startCardCheckout(deps, { items: body.items, clientIp: ip });
    return json({ orderId, url });
  } catch (err) {
    return errorResponse(err);
  }
}
