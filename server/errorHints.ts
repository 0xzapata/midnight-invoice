/**
 * Recoverable errors for agents: what to do next (`next`), where the user
 * must act (`appUrl`), when to retry (`retryAfter`, seconds) and which scopes
 * are missing (`requiredScopes`). One table per error code, overridable by a
 * hint set where the error is raised (`ApiError.withHint`). Used for REST
 * error bodies and MCP tool errors alike (server/errors.ts `toBody`).
 *
 * Hints never add information the agent does not already have: no values,
 * and nothing about which email addresses the user confirmed.
 */
import type { ApiErrorCode } from '../shared/api';
import { APP_PATHS } from '../shared/appLinks';
import { appUrl } from './appLinks';

export interface ErrorHint {
  /** One sentence: what the agent should do now. */
  next?: string;
  /** App page (path) where the user must act; becomes `appUrl`. */
  appPath?: string;
}

export interface ErrorGuidance {
  next?: string;
  appUrl?: string;
  retryAfter?: number;
  requiredScopes?: string[];
}

const NEXT: Partial<Record<ApiErrorCode, string>> = {
  bad_request: 'Fix the request as the message says and retry.',
  invalid_json: 'Send a valid JSON body.',
  validation_failed: 'Fix the fields listed in details and retry.',
  unauthorized: 'The credential is invalid, expired or revoked: reconnect the agent (the user approves it again in the app).',
  forbidden: 'Only the user can do this, in the app. Tell the user what to do and give them the link.',
  insufficient_scope:
    'You were not granted this permission. Tell the user which scope is needed; they must re-authorise this agent (reconnect it and approve the scope). Call get_my_access to see what you have.',
  not_found: 'Check the id; find the record with search or a list tool.',
  gone: 'This record was deleted; do not retry. Find another one with search.',
  conflict: 'Retry the request.',
  precondition_failed: 'The record changed since you read it: read it again, reapply your change and retry with the new revision.',
  rate_limited: 'Wait retryAfter seconds, then retry once. Do not loop.',
  internal_error: 'Retry later; tell the user if it keeps failing.',
  invalid_status_transition: 'Read the invoice and pick a status change that is allowed from its current status.',
  limit_reached: 'Ask the user to delete or archive records they no longer need.',
  recurring_disabled: 'Recurring generation is switched off on this server; tell the user.',
  maintenance: 'The site is in maintenance: pause and retry after retryAfter seconds.',
  workspace_suspended: 'This workspace is suspended by the site operator: stop and tell the user.',
  registration_closed: 'Registration is closed on this server; tell the user.',
  email_not_configured: 'Email is not available here: offer the user the PDF (get_invoice_pdf) to send themselves.',
  email_send_failed: 'The email provider failed; nothing was delivered. Retry later with the same idempotency key.',
  recipient_not_allowed: 'Agents can only email the invoice’s client address once the user entered or confirmed it. Ask the user to check the invoice in the app, or to send it themselves.',
  invoice_needs_review: 'Ask the user to open the invoice in the app and approve it ("Needs your review"), then retry.',
  account_required_for_email: 'Ask the user to sign in under Settings → Cloud sync & agents, or to download the PDF and send it themselves.',
  account_required: 'A signed-in account is required on this server; tell the user.',
  idempotency_conflict: 'This idempotency key was used for a different request (or that request is still running): use a new key for a new request, or retry the same request later.',
};

const DEFAULT_APP_PATH: Partial<Record<ApiErrorCode, string>> = {
  insufficient_scope: APP_PATHS.agents,
  forbidden: APP_PATHS.home,
  account_required_for_email: APP_PATHS.settings,
};

export function errorGuidance(
  error: { code: ApiErrorCode; details?: unknown; headers?: Record<string, string>; hint?: ErrorHint },
  baseUrl?: string,
): ErrorGuidance {
  const out: ErrorGuidance = {};
  // A refusal that names its own next step in details.next (e.g. `request_approval: false` refusals) keeps it.
  const detailNext = (error.details as { next?: unknown } | undefined)?.next;
  const next = error.hint?.next ?? (typeof detailNext === 'string' && detailNext ? detailNext : undefined) ?? NEXT[error.code];
  if (next) out.next = next;
  const path = error.hint?.appPath ?? DEFAULT_APP_PATH[error.code];
  const url = path ? appUrl(baseUrl, path) : undefined;
  if (url) out.appUrl = url;
  const details = (error.details ?? {}) as { retryAfterSeconds?: unknown; requiredScope?: unknown; requiredScopes?: unknown };
  const retryHeader = error.headers?.['retry-after'];
  const retry = typeof details.retryAfterSeconds === 'number' ? details.retryAfterSeconds : retryHeader ? Number(retryHeader) : NaN;
  if (Number.isFinite(retry) && retry > 0) out.retryAfter = Math.ceil(retry);
  if (error.code === 'insufficient_scope') {
    const scopes = Array.isArray(details.requiredScopes) ? details.requiredScopes : typeof details.requiredScope === 'string' ? [details.requiredScope] : [];
    if (scopes.length) out.requiredScopes = scopes as string[];
  }
  return out;
}
