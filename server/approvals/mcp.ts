/**
 * MCP side of "agent requests, user approves" (registered by server/mcp.ts):
 * - request_approval, get_approval, list_my_approvals, cancel_approval
 *   (listed for every credential; only agents can use them).
 * - The pending signal of any tool (`ApprovalPending`) becomes a normal,
 *   non-error structured result (`status: "pending_approval"`). When the
 *   client declared URL-mode elicitation on the request (2026-07-28 era), the
 *   result is an input-required round trip that opens the approval screen
 *   (`inputRequired.elicitUrl`), with `requestState = approval:<id>`.
 * - The retry of that round trip never re-runs the action and never reads
 *   the client's answer: whatever the client sends back (accept, decline,
 *   form content), only the request's stored status counts, and only the
 *   user's own token can change it. The state only picks which of the
 *   calling agent's own requests to report (ownership is checked).
 * - request_approval with kind "scope.grant" from an OAuth-connected agent
 *   answers with the SDK's scope challenge (HTTP 403 insufficient_scope with
 *   the larger scope set), so the client re-runs consent for the added scopes.
 */
import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  type CallToolResult,
  type ScopeChallengeHandler,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { SCOPES, type Scope } from '../../shared/api';
import { APPROVAL_KINDS, APPROVAL_LIMITS, APPROVAL_STATUSES, type ApprovalWithPreview, type PendingApprovalResponse } from '../../shared/approvals';
import { decodeCursor, encodeCursor, queryFingerprint } from '../cursor';
import { errors } from '../errors';
import { pageArgs, type ToolRegistrar } from '../mcpTool';
import type { ServiceContext } from '../services/invoices';
import { cancelApproval, getApproval, listApprovals, parseListApprovalsQuery, requestApprovalExplicitly } from './service';

export type ToolCallContext = ServerContext;

/** The optional argument of every tool whose call may need the user. */
export const requestApprovalArg = z
  .boolean()
  .optional()
  .describe(
    'Default true: when this call needs the user’s approval, nothing is done and you get status "pending_approval" with an approvalUrl to give the user. ' +
      'false: get the error instead (e.g. 403) and decide yourself.',
  );

function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> };
}

const STATE_PREFIX = 'approval:';

function supportsUrlElicitation(call?: ToolCallContext): boolean {
  const envelope = call?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { url?: unknown } } | undefined;
  return !!caps?.elicitation?.url;
}

/** A tool call that became an approval request. */
export function pendingToolResult(pending: PendingApprovalResponse, call?: ToolCallContext): CallToolResult {
  if (supportsUrlElicitation(call)) {
    return inputRequired({
      inputRequests: {
        approval: inputRequired.elicitUrl({
          message: `${pending.summary}. This needs your approval in Midnight Invoice (nothing was done yet).`,
          url: pending.approvalUrl,
        }),
      },
      requestState: `${STATE_PREFIX}${pending.approvalId}`,
    }) as unknown as CallToolResult;
  }
  return json(pending);
}

const asPending = (a: ApprovalWithPreview): PendingApprovalResponse => ({
  status: 'pending_approval',
  approvalId: a.id,
  approvalUrl: a.approvalUrl,
  kind: a.kind,
  summary: a.summary,
  reasons: a.reasons,
  expiresAt: a.expiresAt,
  deduplicated: true,
  message: `Still waiting for the user. Ask them to review it at ${a.approvalUrl}; check again with get_approval.`,
});

/** The retry of a URL-elicitation round trip: the stored state of the request, or null for a normal call. */
export async function approvalRetry(ctx: ServiceContext, call?: ToolCallContext): Promise<CallToolResult | null> {
  let state: unknown;
  try {
    state = call?.mcpReq && 'requestState' in call.mcpReq && typeof call.mcpReq.requestState === 'function' ? call.mcpReq.requestState() : undefined;
  } catch {
    state = undefined;
  }
  if (typeof state !== 'string' || !state.startsWith(STATE_PREFIX)) return null;
  const approval = await getApproval(ctx, state.slice(STATE_PREFIX.length));
  return json(approval.status === 'pending' ? asPending(approval) : { approval });
}

const KIND_DOCS =
  'kind "invoice.send": params = { invoiceId, to?, cc?, ccMe?, subject?, message?, theme? } (the body of send_invoice_email; needs invoices:send). ' +
  'kind "settings.update": params = { changes: { fromName?, fromEmail?, fromAddress?, paymentDetails?, notes?, taxRate?, currency? } } (needs settings:write). ' +
  'kind "recurring.auto_email": params = { scheduleId, action: "resume" | "run_now" | "approve_email", period? } for a schedule that emails automatically (needs recurring:write and invoices:send; to create or change one, call create_recurring / update_recurring, which ask by themselves). ' +
  'kind "scope.grant": params = { scopes: [...] }, permissions you need in addition to yours (OAuth-connected clients are asked to re-authorize instead).';

export function registerApprovalTools(tool: ToolRegistrar, ctx: ServiceContext): void {
  const principal = ctx.principal;
  // OAuth agents get more permissions through consent: the SDK answers insufficient_scope with the union.
  const scopeChallenge: ScopeChallengeHandler | undefined =
    principal.type === 'agent' && principal.credential === 'oauth'
      ? ({ request }) => {
          const args = (request.params as { arguments?: { kind?: unknown; params?: { scopes?: unknown } } } | undefined)?.arguments;
          if (args?.kind !== 'scope.grant' || !Array.isArray(args.params?.scopes)) return undefined;
          const wanted = (args.params.scopes as unknown[]).filter((s): s is Scope => typeof s === 'string' && (SCOPES as readonly string[]).includes(s));
          if (wanted.length === 0 || wanted.every((s) => principal.scopes.includes(s))) return undefined;
          const union = SCOPES.filter((s) => principal.scopes.includes(s) || wanted.includes(s));
          return { scopes: union as unknown as readonly [string, ...string[]], errorDescription: 'Additional permissions need the consent of the user' };
        }
      : undefined;

  tool(
    'request_approval',
    null,
    {
      title: 'Ask the user to approve an action',
      description:
        'Ask the user to approve something only they may decide. Nothing happens until the user approves it in the app; you get status "pending_approval", an approvalUrl to give the user and an approvalId for get_approval. ' +
        'Calls that need approval (send_invoice_email, update_settings, recurring tools with automatic email) already ask by themselves; use this to ask up front or for more permissions. ' +
        `${KIND_DOCS} Identical open requests are reused; at most ${APPROVAL_LIMITS.maxOpenPerAgent} open requests per agent; requests expire after ${APPROVAL_LIMITS.ttlDays} days.`,
      inputSchema: z.object({
        kind: z.enum(APPROVAL_KINDS).describe('What to ask for.'),
        params: z.record(z.string(), z.unknown()).describe('Kind-specific parameters (see the tool description).'),
        note: z.string().max(APPROVAL_LIMITS.note).optional().describe('Optional short reason shown to the user (plain text).'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      ...(scopeChallenge ? { scopeChallenge } : {}),
    },
    async ({ kind, params, note }) => {
      const pending = await requestApprovalExplicitly(ctx, { kind, params, ...(note !== undefined ? { note } : {}) });
      return json(pending);
    },
  );

  tool(
    'get_approval',
    null,
    {
      title: 'Check an approval request',
      description:
        'Read one of your approval requests: status pending, approved (result says what was done), denied, expired, cancelled or failed (result.error says why). ' +
        'Poll sparingly (every few minutes at most); after "approved", do not repeat the action yourself — it was done.',
      inputSchema: z.object({ id: z.string().describe('approvalId from a pending_approval result.') }),
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => json({ approval: await getApproval(ctx, id) }),
  );

  tool(
    'list_my_approvals',
    null,
    {
      title: 'List your approval requests',
      description: 'List the approval requests you made, newest first, with pendingCount. Pages of 50 by default: pass nextCursor back as cursor.',
      inputSchema: z.object({
        status: z.array(z.enum(APPROVAL_STATUSES)).optional().describe('Only these statuses (default: all).'),
        target_id: z.string().optional().describe('Only requests about this invoice, schedule or agent id.'),
        ...pageArgs,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ status, target_id, limit, cursor }) => {
      const size = limit ?? APPROVAL_LIMITS.listDefault;
      const fingerprint = queryFingerprint({ status: status ?? null, target_id: target_id ?? null });
      const offset = cursor ? decodeCursor(cursor, 'approvals', 'offset') : null;
      if (offset && offset.q !== fingerprint) throw errors.badRequest('This cursor belongs to a different query; start again without cursor');
      const start = offset?.o ?? 0;
      const query = parseListApprovalsQuery({ ...(status?.length ? { status: status.join(',') } : {}), ...(target_id ? { target_id } : {}) });
      // One row more than the page tells whether another page exists.
      const res = await listApprovals(ctx, { ...query, limit: size + 1 }, { offset: start });
      const more = res.approvals.length > size;
      const nextCursor = more ? encodeCursor({ k: 'offset', l: 'approvals', o: start + size, q: fingerprint }) : null;
      return json({ ...res, approvals: res.approvals.slice(0, size), nextCursor, truncated: more });
    },
  );

  tool(
    'cancel_approval',
    null,
    {
      title: 'Cancel an approval request',
      description: 'Withdraw one of your pending approval requests (e.g. the user changed their mind in the conversation). Nothing is done.',
      inputSchema: z.object({ id: z.string().describe('approvalId of the pending request.') }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ id }) => json({ approval: await cancelApproval(ctx, id) }),
  );
}
