import { sweep } from '@/lib/core/sweeper.ts';
import { serverEnv } from '@/lib/server/config.ts';
import { getDeps } from '@/lib/server/deps.ts';
import { bearerMatches, errorResponse, json } from '@/lib/server/http.ts';

// Vercel Cron calls this with "Authorization: Bearer <CRON_SECRET>".
async function handle(req: Request): Promise<Response> {
  if (!bearerMatches(req, serverEnv().CRON_SECRET)) return json({ error: 'unauthorized' }, 401);
  try {
    return json(await sweep(getDeps()));
  } catch (err) {
    return errorResponse(err);
  }
}

export const GET = handle;
export const POST = handle;
