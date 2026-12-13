/**
 * Idempotent creates (migration 0014). REST POST creates accept an
 * `Idempotency-Key` header and the matching MCP tools an `idempotencyKey`
 * argument. Per (workspace, caller, endpoint, key):
 * - first request: the key is reserved, the create runs, its answer is stored;
 * - a replay of the same request within 24 h returns the stored answer
 *   (`replayed: true`), nothing is written and no activity is recorded;
 * - the same key with a different request → 409 idempotency_conflict;
 * - while the first request is still running → 409 idempotency_conflict with
 *   Retry-After (a request abandoned for more than 2 minutes is taken over);
 * - a failed request frees the key (the error is not stored), so it can be retried.
 * Keys starting with `internal:` are reserved for the server (security fix L1).
 */
import { IDEMPOTENCY } from '../../shared/api';
import { sha256Hex } from '../crypto';
import { createIdempotencyRepository, type IdempotencySlot } from '../db/idempotencyRepository';
import { ApiError, errors } from '../errors';
import { IDEMPOTENCY_KEY_RE, isReservedIdempotencyKey } from './invoiceEmail';
import type { ServiceContext } from './invoices';

const TTL_MS = IDEMPOTENCY.ttlHours * 3_600_000;
const STALE_PENDING_MS = 2 * 60_000;

/** Validates a client-supplied key; undefined/empty = no idempotency. */
export function parseIdempotencyKey(raw: string | undefined | null): string | null {
  const key = raw?.trim() ?? '';
  if (key === '') return null;
  if (!IDEMPOTENCY_KEY_RE.test(key)) throw errors.badRequest(`${IDEMPOTENCY.header} must be 1-${IDEMPOTENCY.maxKeyLength} printable ASCII characters`);
  if (isReservedIdempotencyKey(key)) throw errors.badRequest(`${IDEMPOTENCY.header} must not start with "${IDEMPOTENCY.reservedPrefix}" (reserved for the server)`);
  return key;
}

/** JSON with sorted object keys, so the same request always hashes the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export interface IdempotentResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

/**
 * Runs `create` at most once per key. `endpoint` names the operation (e.g.
 * `rest:POST /invoices`, `mcp:create_invoice`); `request` is everything that
 * defines the request (body and path parameters).
 */
export async function withIdempotency<T>(
  ctx: ServiceContext,
  opts: { endpoint: string; key: string | null; request: unknown },
  create: () => Promise<{ status: number; body: T }>,
): Promise<IdempotentResult<T>> {
  if (!opts.key) return { ...(await create()), replayed: false };
  const repo = createIdempotencyRepository(ctx.deps.db);
  const p = ctx.principal;
  const slot: IdempotencySlot = { workspaceId: p.workspaceId, caller: p.type === 'agent' ? `agent:${p.agentId}` : 'user', endpoint: opts.endpoint, key: opts.key };
  const hash = await sha256Hex(stable(opts.request));
  const nowMs = ctx.deps.clock().getTime();
  const existing = await repo.reserve(slot, hash, new Date(nowMs).toISOString(), new Date(nowMs + TTL_MS).toISOString(), new Date(nowMs - STALE_PENDING_MS).toISOString());
  if (existing) {
    if (existing.request_hash !== hash) {
      throw new ApiError(409, 'idempotency_conflict', `This ${IDEMPOTENCY.header} was already used for a different request in the last ${IDEMPOTENCY.ttlHours} hours`);
    }
    if (existing.state === 'pending') {
      throw new ApiError(409, 'idempotency_conflict', 'A request with this idempotency key is still running; retry in a moment', undefined, { 'retry-after': '5' });
    }
    return { status: existing.status_code ?? 200, body: JSON.parse(existing.response ?? 'null') as T, replayed: true };
  }
  let result: { status: number; body: T };
  try {
    result = await create();
  } catch (error) {
    await repo.release(slot, hash).catch((e) => ctx.deps.logError?.('Failed to release idempotency key', e));
    throw error;
  }
  await repo.complete(slot, hash, result.status, JSON.stringify(result.body)).catch((e) => ctx.deps.logError?.('Failed to store idempotent result', e));
  return { ...result, replayed: false };
}
