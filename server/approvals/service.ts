/**
 * "Agent requests, user approves" (contract: shared/approvals.ts, AGENT_API.md
 * "Approvals"). Shared by REST (server/approvals/routes.ts), MCP
 * (server/approvals/mcp.ts) and the use-cases that turn a user-only refusal
 * into a request (email sends, settings, recurring auto-email).
 *
 * Rules:
 * - Only agents create requests; only the user (workspace or device token)
 *   approves or denies them; an agent may cancel its own. Agents never
 *   approve, whatever their scopes (no scope grants it).
 * - Approving runs exactly the stored action, as the user, re-checked against
 *   the current data (kinds: server/approvals/kinds.ts). A temporary failure
 *   (rate limit, provider down) leaves the request pending; any other failure
 *   ends it as `failed` with the reason.
 * - One open request per agent and identical action (dedupe by payload
 *   hash); at most APPROVAL_LIMITS.maxOpenPerAgent open per agent; requests
 *   expire after APPROVAL_LIMITS.ttlDays (hourly job + checked on every read).
 * - Activity: approval.requested (agent), approval.approved / denied (user),
 *   approval.cancelled (agent, or system when the agent is revoked),
 *   approval.expired (system), approval.failed (user); entries recorded while
 *   carrying out an approval carry `changes.approval`.
 */
import { z } from 'zod';
import {
  APPROVAL_KINDS,
  APPROVAL_LIMITS,
  APPROVAL_STATUSES,
  type ApprovalKind,
  type ApprovalPayload,
  type ApprovalReason,
  type ApprovalRequest,
  type ApprovalResult,
  type ApprovalStatus,
  type ApprovalWithPreview,
  type ListApprovalsResponse,
  type PendingApprovalResponse,
} from '../../shared/approvals';
import { requireUser } from '../auth';
import { sha256Hex } from '../crypto';
import { ApiError, errors } from '../errors';
import { activityWrite, recordActivity, type ActivityInput } from '../services/activity';
import type { ServiceContext } from '../services/invoices';
import { zodDetails } from '../schemas';
import { emitApprovalEvent, type ApprovalEvent } from './events';
import { approvalUrl } from './links';
import { ApprovalPending } from './pending';
import { createApprovalRepository, type ApprovalRow } from './repository';
// Static on purpose (a module cycle that only meets at call time): a dynamic import would split the Worker bundle.
import { buildExplicitRequest, prepareApproval, previewApproval } from './kinds';

const DAY_MS = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const approvalRepo = (ctx: Pick<ServiceContext, 'deps'>) => createApprovalRepository(ctx.deps.db);

export function parseApprovalId(id: string): string {
  if (!UUID_RE.test(id)) throw errors.notFound('Approval request not found');
  return id.toLowerCase();
}

/** JSON with sorted object keys, so equal payloads hash equally. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const parse = <T>(text: string | null, fallback: T): T => (text ? (JSON.parse(text) as T) : fallback);

/** A request as the API returns it; pending rows past their expiry read as expired. */
export function toApiApproval(ctx: Pick<ServiceContext, 'appUrl' | 'deps'>, row: ApprovalRow): ApprovalRequest {
  const now = ctx.deps.clock().toISOString();
  const expired = row.status === 'pending' && row.expires_at <= now;
  return {
    id: row.id,
    kind: row.kind,
    status: expired ? 'expired' : row.status,
    summary: row.summary,
    note: row.note,
    reasons: parse<ApprovalReason[]>(row.reasons, []),
    target: row.target_type && row.target_id ? { type: row.target_type as NonNullable<ApprovalRequest['target']>['type'], id: row.target_id, label: row.target_label } : null,
    agent: { id: row.agent_id, name: row.agent_name },
    payload: parse<ApprovalPayload>(row.payload, {} as ApprovalPayload),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: expired ? row.expires_at : row.decided_at,
    decidedBy: expired ? 'system' : row.decided_by,
    result: parse<ApprovalResult | null>(row.result, null),
    approvalUrl: approvalUrl(ctx, row.id),
  };
}

const entityOf = (row: Pick<ApprovalRow, 'id' | 'summary'>) => ({ type: 'approval', id: row.id, label: row.summary });
const approvalChange = (row: Pick<ApprovalRow, 'id' | 'kind' | 'agent_name'>, reasons?: string[]) => ({
  approval: { id: row.id, kind: row.kind, requestedBy: row.agent_name, ...(reasons ? { reasons } : {}) },
});

function emit(ctx: Pick<ServiceContext, 'deps'>, type: ApprovalEvent['type'], row: ApprovalRow): void {
  emitApprovalEvent(
    { type, workspaceId: row.workspace_id, approvalId: row.id, kind: row.kind, agentId: row.agent_id, status: row.status, at: ctx.deps.clock().toISOString() },
    ctx.deps.logError,
  );
}

/** Marks a workspace's (or every workspace's) overdue requests expired, with one `approval.expired` entry each. */
export async function expireDueApprovals(ctx: Pick<ServiceContext, 'deps'> & Partial<Pick<ServiceContext, 'activity'>>, workspaceId?: string): Promise<number> {
  const rows = await approvalRepo(ctx).expireDue(ctx.deps.clock().toISOString(), { workspaceId });
  for (const row of rows) {
    await recordActivity(
      { deps: ctx.deps },
      { workspaceId: row.workspace_id, actor: { type: 'system' }, action: 'approval.expired', entity: entityOf(row), changes: approvalChange(row) },
    );
    emit(ctx, 'approval.expired', row);
  }
  return rows.length;
}

/** Cancels the open requests of a revoked agent (called by revokeAgent). */
export async function cancelApprovalsOfRevokedAgent(ctx: Pick<ServiceContext, 'deps'>, workspaceId: string, agentId: string): Promise<void> {
  const rows = await approvalRepo(ctx).cancelForAgent(workspaceId, agentId, ctx.deps.clock().toISOString());
  for (const row of rows) {
    await recordActivity({ deps: ctx.deps }, { workspaceId, actor: { type: 'system' }, action: 'approval.cancelled', entity: entityOf(row), changes: approvalChange(row) });
    emit(ctx, 'approval.cancelled', row);
  }
}

// ---------------------------------------------------------------------------
// Creating (agents)
// ---------------------------------------------------------------------------

export interface NewRequest {
  kind: ApprovalKind;
  payload: ApprovalPayload;
  summary: string;
  reasons: ApprovalReason[];
  target: { type: 'invoice' | 'settings' | 'recurring' | 'agent'; id: string; label: string | null } | null;
  note?: string | null;
  idempotencyKey?: string | null;
}

function pendingResponse(ctx: ServiceContext, row: ApprovalRow, deduplicated: boolean): PendingApprovalResponse {
  const url = approvalUrl(ctx, row.id);
  const until = row.expires_at.slice(0, 10);
  return {
    status: 'pending_approval',
    approvalId: row.id,
    approvalUrl: url,
    kind: row.kind,
    summary: row.summary,
    reasons: parse<ApprovalReason[]>(row.reasons, []),
    expiresAt: row.expires_at,
    deduplicated,
    message:
      `Nothing was done yet: this needs the user's approval. Ask the user to review it in the app at ${url} (it expires on ${until}). ` +
      `Then check the outcome with get_approval (GET /api/v1/approvals/${row.id}); do not repeat the call meanwhile.`,
  };
}

export const pendingFromRow = pendingResponse;

/**
 * Creates (or finds the identical open) request for the calling agent and
 * returns the 202 body. Records `approval.requested` with the insert.
 */
export async function createApprovalRequest(ctx: ServiceContext, input: NewRequest): Promise<PendingApprovalResponse> {
  const p = ctx.principal;
  if (p.type !== 'agent') throw errors.forbidden('Only agents ask for approval; the workspace token can do this directly');
  const repo = approvalRepo(ctx);
  await expireDueApprovals(ctx, p.workspaceId);
  const now = ctx.deps.clock();
  const payloadJson = stableJson(input.payload);
  const payloadHash = await sha256Hex(`${input.kind}\n${payloadJson}`);
  const id = ctx.deps.ids.uuid();
  const note = input.note?.trim() ? input.note.trim().slice(0, APPROVAL_LIMITS.note) : null;
  const row = await repo.insert(
    {
      workspaceId: p.workspaceId,
      id,
      agentId: p.agentId,
      agentName: p.agentName,
      kind: input.kind,
      payload: payloadJson,
      payloadHash,
      summary: input.summary.slice(0, 300),
      note,
      reasons: input.reasons,
      target: input.target,
      idempotencyKey: input.idempotencyKey ?? null,
      now: now.toISOString(),
      expiresAt: new Date(now.getTime() + APPROVAL_LIMITS.ttlDays * DAY_MS).toISOString(),
      maxOpen: APPROVAL_LIMITS.maxOpenPerAgent,
    },
    activityWrite(ctx, {
      action: 'approval.requested',
      entity: { type: 'approval', id, label: input.summary.slice(0, 300) },
      changes: { approval: { id, kind: input.kind, requestedBy: p.agentName, reasons: input.reasons } },
    }),
  );
  if (row) {
    emit(ctx, 'approval.requested', row);
    return pendingResponse(ctx, row, false);
  }
  const existing = await repo.findOpenByHash(p.workspaceId, p.agentId, payloadHash);
  if (existing) return pendingResponse(ctx, existing, true);
  throw new ApiError(
    429,
    'approval_limit_reached',
    `This agent already has ${APPROVAL_LIMITS.maxOpenPerAgent} requests waiting for the user. Ask the user to decide them (or cancel some with cancel_approval) before asking again.`,
    { limit: APPROVAL_LIMITS.maxOpenPerAgent },
  );
}

/** `createApprovalRequest`, then the pending signal (REST 202 / MCP structured result). */
export async function raisePending(ctx: ServiceContext, input: NewRequest): Promise<never> {
  throw new ApprovalPending(await createApprovalRequest(ctx, input));
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export const listApprovalsQuerySchema = z.object({
  status: z
    .string()
    .max(200)
    .transform((v) => [...new Set(v.split(',').map((s) => s.trim()).filter(Boolean))])
    .pipe(z.array(z.enum(APPROVAL_STATUSES)).max(APPROVAL_STATUSES.length))
    .optional(),
  agent_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid agent id').optional(),
  target_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid target id').optional(),
  limit: z.coerce.number().int().min(1).max(APPROVAL_LIMITS.listMax).optional(),
});

export function parseListApprovalsQuery(raw: unknown) {
  const parsed = listApprovalsQuerySchema.safeParse(raw);
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error), 'Invalid query parameters');
  return parsed.data;
}

/** Preview of each pending request for the user (kinds.ts). */
async function withPreview(ctx: ServiceContext, approval: ApprovalRequest): Promise<ApprovalWithPreview> {
  if (ctx.principal.type !== 'user' || approval.status !== 'pending') return approval;
  return { ...approval, preview: await previewApproval(ctx, approval) };
}

/**
 * GET /approvals: the user sees every request in the workspace (pending ones
 * with a live preview); an agent only its own.
 */
export async function listApprovals(
  ctx: ServiceContext,
  q: ReturnType<typeof parseListApprovalsQuery>,
  /** MCP paging (list_my_approvals cursor): rows to skip; REST lists the newest `limit`. */
  page: { offset?: number } = {},
): Promise<ListApprovalsResponse> {
  const p = ctx.principal;
  if (p.type === 'agent' && q.agent_id && q.agent_id !== p.agentId) throw errors.forbidden('An agent can only list its own approval requests');
  const now = ctx.deps.clock().toISOString();
  const agentId = p.type === 'agent' ? p.agentId : q.agent_id;
  const rows = await approvalRepo(ctx).list({ workspaceId: p.workspaceId, agentId, statuses: q.status, targetId: q.target_id, now, limit: q.limit ?? APPROVAL_LIMITS.listDefault, offset: page.offset });
  const approvals: ApprovalWithPreview[] = [];
  for (const row of rows) approvals.push(await withPreview(ctx, toApiApproval(ctx, row)));
  return { approvals, pendingCount: await approvalRepo(ctx).countPending(p.workspaceId, now, p.type === 'agent' ? p.agentId : undefined) };
}

async function load(ctx: ServiceContext, rawId: string): Promise<ApprovalRow> {
  const id = parseApprovalId(rawId);
  const row = await approvalRepo(ctx).get(ctx.principal.workspaceId, id);
  // An agent cannot tell another agent's request from a missing one.
  if (!row || (ctx.principal.type === 'agent' && row.agent_id !== ctx.principal.agentId)) throw errors.notFound('Approval request not found');
  return row;
}

export async function getApproval(ctx: ServiceContext, rawId: string): Promise<ApprovalWithPreview> {
  return withPreview(ctx, toApiApproval(ctx, await load(ctx, rawId)));
}

function requirePending(ctx: ServiceContext, row: ApprovalRow): void {
  const status = toApiApproval(ctx, row).status;
  if (status !== 'pending') throw errors.conflict(`This request is already ${status}.`, { status });
}

// ---------------------------------------------------------------------------
// Deciding (user) and cancelling (agent)
// ---------------------------------------------------------------------------

/** Errors after which the user may simply try again (nothing was done). */
const isTransient = (error: unknown, kind: ApprovalKind) =>
  error instanceof ApiError &&
  (error.status === 429 || error.status === 502 || error.status === 503 || error.code === 'idempotency_conflict' || (kind === 'invoice.send' && error.status === 412));

const failureOf = (error: unknown) =>
  error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'internal_error', message: 'The action could not be completed.' };

/**
 * POST /approvals/:id/approve (user only): re-checks and runs the stored
 * action as the user. Returns the request with its outcome (`approved` with
 * `result`, or `failed` with `result.error`). 412 (the invoice changed since
 * the user looked) and temporary failures leave it pending.
 */
export async function approveApproval(
  ctx: ServiceContext,
  rawId: string,
  body: unknown,
  pre: { ifMatch?: number | '*'; clientIp?: string | null } = {},
): Promise<ApprovalWithPreview> {
  requireUser(ctx.principal);
  const row = await load(ctx, rawId);
  requirePending(ctx, row);
  const run = await prepareApproval(ctx, toApiApproval(ctx, row), body, pre);
  const repo = approvalRepo(ctx);
  const now = ctx.deps.clock().toISOString();
  const claimed = await repo.decide({ workspaceId: row.workspace_id, id: row.id, to: 'approved', by: 'user', now });
  if (!claimed) {
    const latest = await load(ctx, rawId);
    requirePending(ctx, latest);
    throw errors.conflict('This request was decided meanwhile.');
  }
  // Everything recorded while carrying it out says which agent asked.
  const exec: ServiceContext = { ...ctx, activity: ctx.activity ? { ...ctx.activity, approval: approvalChange(row).approval } : { source: 'rest', requestId: null, approval: approvalChange(row).approval } };
  let result: ApprovalResult;
  try {
    result = await run(exec);
  } catch (error) {
    if (isTransient(error, row.kind)) {
      await repo.reopen(row.workspace_id, row.id);
      throw error;
    }
    if (!(error instanceof ApiError)) ctx.deps.logError?.('Approved request failed', error);
    const failed = await repo.finish({ workspaceId: row.workspace_id, id: row.id, status: 'failed', result: JSON.stringify({ error: failureOf(error) }) });
    await recordActivity(ctx, { action: 'approval.failed', entity: entityOf(row), changes: { ...approvalChange(row), reason: failureOf(error).code } });
    if (failed) emit(ctx, 'approval.failed', failed);
    return toApiApproval(ctx, failed ?? row);
  }
  const done = await repo.finish({ workspaceId: row.workspace_id, id: row.id, status: 'approved', result: JSON.stringify(result) });
  await recordActivity(ctx, { action: 'approval.approved', entity: entityOf(row), changes: approvalChange(row) });
  if (done) emit(ctx, 'approval.approved', done);
  return toApiApproval(ctx, done ?? claimed);
}

/** POST /approvals/:id/deny (user only). Nothing is done; the agent sees `denied`. */
export async function denyApproval(ctx: ServiceContext, rawId: string): Promise<ApprovalWithPreview> {
  requireUser(ctx.principal);
  const row = await load(ctx, rawId);
  requirePending(ctx, row);
  return decide(ctx, row, 'denied', 'user', 'approval.denied');
}

/** POST /approvals/:id/cancel (the requesting agent only). */
export async function cancelApproval(ctx: ServiceContext, rawId: string): Promise<ApprovalWithPreview> {
  if (ctx.principal.type !== 'agent') throw errors.forbidden('Only the agent that asked can cancel a request; deny it instead');
  const row = await load(ctx, rawId);
  requirePending(ctx, row);
  return decide(ctx, row, 'cancelled', 'agent', 'approval.cancelled');
}

async function decide(ctx: ServiceContext, row: ApprovalRow, to: ApprovalStatus, by: 'user' | 'agent', action: ActivityInput['action']): Promise<ApprovalWithPreview> {
  const updated = await approvalRepo(ctx).decide(
    { workspaceId: row.workspace_id, id: row.id, to, by, now: ctx.deps.clock().toISOString(), agentId: by === 'agent' ? row.agent_id : undefined },
    activityWrite(ctx, { action, entity: entityOf(row), changes: approvalChange(row) }),
  );
  if (!updated) {
    requirePending(ctx, (await approvalRepo(ctx).get(row.workspace_id, row.id)) ?? row);
    throw errors.conflict('This request was decided meanwhile.');
  }
  emit(ctx, action as ApprovalEvent['type'], updated);
  return toApiApproval(ctx, updated);
}

// ---------------------------------------------------------------------------
// Generic creation (POST /approvals, MCP request_approval)
// ---------------------------------------------------------------------------

export const createApprovalSchema = z
  .object({
    kind: z.enum(APPROVAL_KINDS),
    params: z.record(z.string(), z.unknown()).default({}),
    note: z.string().max(APPROVAL_LIMITS.note, `Must be at most ${APPROVAL_LIMITS.note} characters`).optional(),
  })
  .strict();

/** POST /approvals: an agent asks for something explicitly (kinds.ts validates the params per kind). */
export async function requestApprovalExplicitly(ctx: ServiceContext, body: unknown): Promise<PendingApprovalResponse> {
  if (ctx.principal.type !== 'agent') throw errors.forbidden('Only agents ask for approval; the workspace token can do this directly');
  const parsed = createApprovalSchema.safeParse(body ?? {});
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error));
  return createApprovalRequest(ctx, { ...(await buildExplicitRequest(ctx, parsed.data.kind, parsed.data.params)), note: parsed.data.note });
}
