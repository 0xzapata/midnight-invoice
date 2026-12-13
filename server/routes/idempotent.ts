/**
 * REST side of idempotent creates (server/services/idempotency.ts): reads the
 * `Idempotency-Key` header, runs the create at most once per key and marks a
 * replayed answer with `Idempotent-Replayed: true`. Response headers (ETag,
 * Location) are derived from the body by the caller, so a replay gets them too.
 */
import type { Context } from 'hono';
import type { AppEnv } from '../app';
import { parseIdempotencyKey, withIdempotency } from '../services/idempotency';
import type { ServiceContext } from '../services/invoices';

export async function idempotentCreate<T>(
  c: Context<AppEnv>,
  ctx: ServiceContext,
  endpoint: string,
  request: unknown,
  create: () => Promise<T>,
  status = 201,
): Promise<{ body: T; status: number }> {
  const key = parseIdempotencyKey(c.req.header('idempotency-key'));
  const result = await withIdempotency(ctx, { endpoint: `rest:${endpoint}`, key, request }, async () => ({ status, body: await create() }));
  if (result.replayed) c.header('idempotent-replayed', 'true');
  return { body: result.body, status: result.status };
}
