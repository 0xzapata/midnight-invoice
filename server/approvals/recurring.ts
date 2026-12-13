/**
 * Approval kind `recurring.auto_email`: automatic emailing of a recurring
 * schedule is the user's decision only (server/recurring/service.ts). An
 * agent that creates, changes, resumes or runs such a schedule, or asks to
 * re-approve its held email, gets a request instead of a 403; approving runs
 * the same use-case as the user (If-Match on the revision the agent saw, so
 * a schedule changed meanwhile fails the request and changes nothing).
 */
import type { ApprovalPreview, ApprovalResult, RecurringAutoEmailPayload } from '../../shared/approvals';
import { errors } from '../errors';
import type { ServiceContext } from '../services/invoices';
import { configOf, recurringRepo } from '../recurring/generate';
import * as svc from '../recurring/service';
import { parseRecurringId, toApiRecurring } from '../recurring/service';
import { raisePending, type NewRequest } from './service';

/** What the recurring use-case hands over when an agent's call needs the user. */
export interface RecurringAsk {
  payload: RecurringAutoEmailPayload;
  name: string;
}

const strip = <T extends object>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function recurringRequest(ask: RecurringAsk): NewRequest {
  const { payload, name } = ask;
  const quoted = `“${name}”`;
  const emails = payload.config?.autoAction === 'send_email';
  const summary =
    payload.op === 'create'
      ? `Create the recurring schedule ${quoted} that emails invoices automatically`
      : payload.op === 'update'
        ? payload.config?.autoAction && !emails
          ? `Change the recurring schedule ${quoted} and stop its automatic emails`
          : `Change the recurring schedule ${quoted} that emails invoices automatically`
        : payload.op === 'resume'
          ? `Resume the recurring schedule ${quoted} (emails invoices automatically)`
          : payload.op === 'run_now'
            ? `Generate and email the ${payload.period ?? 'next'} invoice of ${quoted} now`
            : `Re-approve automatic emailing for ${quoted}`;
  return {
    kind: 'recurring.auto_email',
    payload: strip(payload),
    summary,
    reasons: [payload.op === 'approve_email' ? 'auto_email_reapproval' : 'auto_email_user_only'],
    target: payload.scheduleId ? { type: 'recurring', id: payload.scheduleId, label: name } : null,
  };
}

/** Called by the recurring use-cases for an agent: creates the request and signals pending. */
export async function requestRecurringApproval(ctx: ServiceContext, ask: RecurringAsk): Promise<never> {
  return raisePending(ctx, recurringRequest(ask));
}

const show = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : typeof v === 'string' ? v : JSON.stringify(v));

export async function previewRecurringApproval(ctx: ServiceContext, payload: RecurringAutoEmailPayload): Promise<ApprovalPreview> {
  let schedule: NonNullable<ApprovalPreview['recurring']>['schedule'] = null;
  let current: Record<string, unknown> = {};
  if (payload.scheduleId) {
    const row = await recurringRepo(ctx.deps).get(ctx.principal.workspaceId, payload.scheduleId);
    if (!row || row.deleted_at) return { problem: { code: 'recurring_deleted', message: 'The schedule was deleted; approving would fail.' } };
    const api = toApiRecurring(row);
    schedule = { id: api.id, name: api.name, revision: api.revision, summary: api.summary, autoAction: api.autoAction, status: api.status };
    current = configOf(row) as unknown as Record<string, unknown>;
    if (payload.revision !== undefined && payload.revision !== row.revision) {
      return {
        problem: { code: 'recurring_changed', message: 'The schedule changed after the agent asked; approving would fail. Deny it and let the agent ask again.' },
        recurring: { op: payload.op, schedule, changes: [] },
      };
    }
  }
  const changes: NonNullable<ApprovalPreview['recurring']>['changes'] = [];
  for (const [field, value] of Object.entries(payload.config ?? {})) {
    if (field === 'id') continue;
    const before = show(current[field]);
    const after = show(value) ?? '';
    if (payload.op === 'create' || before !== (after || null)) changes.push({ field, current: payload.op === 'create' ? null : before, proposed: after });
  }
  return { problem: null, recurring: { op: payload.op, schedule, changes } };
}

/** Runs the stored action as the user. */
export function prepareRecurring(payload: RecurringAutoEmailPayload): (exec: ServiceContext) => Promise<ApprovalResult> {
  return async (exec) => {
    const id = payload.scheduleId ? parseRecurringId(payload.scheduleId) : null;
    const need = () => {
      if (!id) throw errors.badRequest('The request names no schedule');
      return id;
    };
    const pre = { ifMatch: payload.revision };
    let schedule;
    switch (payload.op) {
      case 'create':
        schedule = await svc.createRecurring(exec, payload.config ?? {});
        break;
      case 'update':
        schedule = payload.replace ? await svc.putRecurring(exec, need(), payload.config ?? {}, pre) : await svc.patchRecurring(exec, need(), payload.config ?? {}, pre);
        break;
      case 'resume':
        schedule = await svc.resumeRecurring(exec, need(), pre);
        break;
      case 'run_now':
        schedule = (await svc.runRecurringNow(exec, need(), payload.period ? { period: payload.period } : {})).recurring;
        break;
      case 'approve_email':
        schedule = (await svc.approveRecurringEmail(exec, need())).recurring;
        break;
      default:
        throw errors.badRequest('Unknown recurring action');
    }
    return { recurring: { id: schedule.id, name: schedule.name, autoAction: schedule.autoAction } };
  };
}
