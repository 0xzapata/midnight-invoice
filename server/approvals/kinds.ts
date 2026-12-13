/**
 * Per-kind behaviour of approval requests: what an explicit request
 * (POST /approvals, MCP request_approval) needs and stores, what the user is
 * shown (`preview`), and what approving runs (`prepareApproval`).
 *
 * Asking needs the permissions the action itself would need, except the one
 * rule only the user may lift (asking can never be a way around a scope):
 * - invoice.send: `invoices:send` (and `invoices:read` to name the invoice)
 * - settings.update: `settings:write`
 * - recurring.auto_email: `recurring:write` + `invoices:send`
 * - scope.grant: nothing (API-key agents only; OAuth agents re-run consent)
 */
import { z } from 'zod';
import { SCOPES, type Scope } from '../../shared/api';
import {
  SETTINGS_APPROVAL_FIELDS,
  type ApprovalKind,
  type ApprovalPreview,
  type ApprovalRequest,
  type ApprovalResult,
  type InvoiceSendPayload,
  type RecurringAutoEmailPayload,
  type ScopeGrantPayload,
  type SettingsUpdatePayload,
} from '../../shared/approvals';
import { DEFAULT_SETTINGS, type DefaultSettings } from '../../shared/settings';
import { parseScopes, requireScope } from '../auth';
import { ApiError, errors } from '../errors';
import { activityWrite } from '../services/activity';
import type { ServiceContext } from '../services/invoices';
import { patchSettings, settingsSummary } from '../services/settings';
import { settingsSchema, zodDetails } from '../schemas';
import { configOf, recurringRepo } from '../recurring/generate';
import { parseRecurringId } from '../recurring/service';
import { buildSendRequest, prepareSend, previewSend } from './invoiceSend';
import { prepareRecurring, previewRecurringApproval, recurringRequest } from './recurring';
import type { NewRequest } from './service';

const SENSITIVE = new Set<string>(SETTINGS_APPROVAL_FIELDS);

// ---------------------------------------------------------------------------
// Explicit requests
// ---------------------------------------------------------------------------

const scopesParams = z.object({ scopes: z.array(z.enum(SCOPES)).min(1, 'Name at least one permission').max(SCOPES.length) }).strict();
const recurringParams = z
  .object({
    scheduleId: z.string(),
    action: z.enum(['resume', 'run_now', 'approve_email']),
    period: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a date (YYYY-MM-DD)').optional(),
  })
  .strict();

function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error).map((d) => ({ ...d, path: d.path ? `params.${d.path}` : 'params' })));
  return parsed.data;
}

export async function buildExplicitRequest(ctx: ServiceContext, kind: ApprovalKind, params: Record<string, unknown>): Promise<NewRequest> {
  const p = ctx.principal;
  if (p.type !== 'agent') throw errors.forbidden('Only agents ask for approval');
  switch (kind) {
    case 'invoice.send':
      requireScope(p, 'invoices:send');
      requireScope(p, 'invoices:read');
      return buildSendRequest(ctx, params);
    case 'settings.update': {
      requireScope(p, 'settings:write');
      const changes = parseParams(z.object({ changes: settingsSchema.partial().strict() }).strict(), params).changes;
      const before = (await ctx.repo.getSettings(p.workspaceId))?.settings ?? DEFAULT_SETTINGS;
      const fields = (Object.keys(changes) as (keyof DefaultSettings)[]).filter((f) => before[f] !== changes[f]).sort();
      if (fields.length === 0) throw errors.validation([{ path: 'params.changes', message: 'Nothing would change: these are the current settings' }]);
      return {
        kind,
        payload: { changes: Object.fromEntries(fields.map((f) => [f, changes[f]])) } satisfies SettingsUpdatePayload,
        summary: settingsSummary(fields),
        reasons: fields.some((f) => SENSITIVE.has(f)) ? ['sender_settings'] : ['agent_asked'],
        target: { type: 'settings', id: 'default', label: null },
      };
    }
    case 'recurring.auto_email': {
      requireScope(p, 'recurring:write');
      requireScope(p, 'invoices:send');
      const q = parseParams(recurringParams, params);
      const row = await recurringRepo(ctx.deps).get(p.workspaceId, parseRecurringId(q.scheduleId));
      if (!row) throw errors.notFound('Recurring schedule not found');
      if (row.deleted_at) throw errors.gone('Recurring schedule was deleted', { id: row.id, deletedAt: row.deleted_at });
      const cfg = configOf(row);
      if (cfg.autoAction !== 'send_email') {
        throw errors.conflict('This schedule does not email invoices automatically: change, resume or run it directly (no approval needed).', { autoAction: cfg.autoAction });
      }
      const payload: RecurringAutoEmailPayload =
        q.action === 'run_now'
          ? { op: 'run_now', scheduleId: row.id, period: q.period ?? row.next_run_date ?? undefined }
          : q.action === 'resume'
            ? { op: 'resume', scheduleId: row.id, revision: row.revision }
            : { op: 'approve_email', scheduleId: row.id };
      return recurringRequest({ name: cfg.name, payload });
    }
    case 'scope.grant': {
      const { scopes } = parseParams(scopesParams, params);
      if (p.credential === 'oauth' || (await ctx.repo.isOAuthAgent(p.workspaceId, p.agentId))) {
        throw new ApiError(
          400,
          'invalid_scope',
          'This agent was connected with OAuth: it gets more permissions by authorizing again with the larger scope (the MCP step-up flow), not by an approval request.',
          { requested: scopes },
        );
      }
      const added = [...new Set(scopes)].filter((s) => !p.scopes.includes(s)).sort((a, b) => SCOPES.indexOf(a) - SCOPES.indexOf(b));
      if (added.length === 0) throw errors.validation([{ path: 'params.scopes', message: 'This agent already has these permissions' }]);
      return {
        kind,
        payload: { scopes: added } satisfies ScopeGrantPayload,
        summary: `Give ${p.agentName} more permissions: ${added.join(', ')}`,
        reasons: ['more_permissions'],
        target: { type: 'agent', id: p.agentId, label: p.agentName },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Preview (user only)
// ---------------------------------------------------------------------------

const asText = (v: unknown) => (v === undefined || v === null ? '' : String(v));

async function agentScopes(ctx: ServiceContext, agentId: string): Promise<{ scopes: Scope[]; raw: string } | null> {
  const agent = (await ctx.repo.listAgents(ctx.principal.workspaceId)).find((a) => a.id === agentId);
  if (!agent || agent.revoked_at) return null;
  return { scopes: parseScopes(agent.scopes), raw: agent.scopes };
}

export async function previewApproval(ctx: ServiceContext, approval: ApprovalRequest): Promise<ApprovalPreview> {
  switch (approval.kind) {
    case 'invoice.send':
      return previewSend(ctx, approval.payload as InvoiceSendPayload);
    case 'settings.update': {
      const { changes } = approval.payload as SettingsUpdatePayload;
      const before = (await ctx.repo.getSettings(ctx.principal.workspaceId))?.settings ?? DEFAULT_SETTINGS;
      const settings = (Object.keys(changes) as (keyof DefaultSettings)[]).map((field) => ({ field, current: asText(before[field]), proposed: asText(changes[field]) }));
      const unchanged = settings.every((s) => s.current === s.proposed);
      return { problem: unchanged ? { code: 'no_change', message: 'The settings already have these values.' } : null, settings };
    }
    case 'recurring.auto_email':
      return previewRecurringApproval(ctx, approval.payload as RecurringAutoEmailPayload);
    case 'scope.grant': {
      const current = await agentScopes(ctx, approval.agent.id);
      if (!current) return { problem: { code: 'agent_revoked', message: 'The agent was disconnected.' } };
      const added = (approval.payload as ScopeGrantPayload).scopes.filter((s) => !current.scopes.includes(s));
      return { problem: added.length ? null : { code: 'no_change', message: 'The agent already has these permissions.' }, scopes: { current: current.scopes, added } };
    }
  }
}

// ---------------------------------------------------------------------------
// Approve (user only)
// ---------------------------------------------------------------------------

const approveBody = z
  .object({
    revision: z.number().int().min(0).optional(),
    scopes: z.array(z.enum(SCOPES)).min(1).max(SCOPES.length).optional(),
  })
  .strict();

/**
 * Validates the approve call and returns the runner, which executes as the
 * user (`exec` carries the approval in its activity context).
 */
export async function prepareApproval(
  ctx: ServiceContext,
  approval: ApprovalRequest,
  rawBody: unknown,
  pre: { ifMatch?: number | '*'; clientIp?: string | null },
): Promise<(exec: ServiceContext) => Promise<ApprovalResult>> {
  const parsed = approveBody.safeParse(rawBody ?? {});
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error));
  const body = parsed.data;
  switch (approval.kind) {
    case 'invoice.send': {
      const revision = body.revision ?? (typeof pre.ifMatch === 'number' ? pre.ifMatch : undefined);
      return prepareSend(ctx, approval.id, approval.payload as InvoiceSendPayload, revision, pre.clientIp ?? null);
    }
    case 'settings.update': {
      const { changes } = approval.payload as SettingsUpdatePayload;
      return async (exec) => {
        await patchSettings(exec, changes);
        return { fields: Object.keys(changes).sort() };
      };
    }
    case 'recurring.auto_email':
      return prepareRecurring(approval.payload as RecurringAutoEmailPayload);
    case 'scope.grant': {
      const requested = (approval.payload as ScopeGrantPayload).scopes;
      const chosen = body.scopes ?? requested;
      const outside = chosen.filter((s) => !requested.includes(s));
      if (outside.length) throw errors.validation([{ path: 'scopes', message: `Not requested by the agent: ${outside.join(', ')}` }]);
      return async (exec) => {
        const current = await agentScopes(exec, approval.agent.id);
        if (!current) throw new ApiError(409, 'conflict', 'The agent was disconnected; there is nothing to grant.', { reason: 'agent_revoked' });
        const added = chosen.filter((s) => !current.scopes.includes(s));
        const next = SCOPES.filter((s) => current.scopes.includes(s) || added.includes(s));
        if (added.length) {
          const ok = await exec.repo.setAgentScopes(
            exec.principal.workspaceId,
            approval.agent.id,
            current.raw,
            JSON.stringify(next),
            activityWrite(exec, {
              action: 'agent.scopes_granted',
              entity: { type: 'agent', id: approval.agent.id, label: approval.agent.name },
              changes: { scopes: added, previousScopes: current.scopes },
            }),
          );
          if (!ok) throw new ApiError(409, 'conflict', 'The agent’s permissions changed meanwhile (or it was disconnected); look at the request again.', { reason: 'agent_changed' });
        }
        return { scopes: next };
      };
    }
  }
}
