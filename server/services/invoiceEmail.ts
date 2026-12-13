/**
 * Sending an invoice by email (REST `POST /invoices/:id/send`, MCP
 * `send_invoice_email`) and its history (`GET /invoices/:id/emails`).
 *
 * Rules (AGENT_API.md "Sending invoices by email"):
 * - From is always the operator-configured address; the invoice's fromName is
 *   the display name ("<fromName> via <service>") and its fromEmail the Reply-To.
 * - Recipient defaults to the invoice's toEmail. The workspace token may
 *   override `to` and add up to 3 cc. Agents may only send to the invoice's
 *   toEmail, only when the user entered that address themselves (a saved
 *   client or an invoice last written by the user), and may only cc the
 *   workspace's own fromEmail (settings, which agents cannot change).
 * - Subject/message are plain text (subject: one line), length-capped; the
 *   HTML part escapes them (shared/email-template.ts).
 * - Limits: per-invoice cooldown, per-workspace and per-agent hourly/daily
 *   windows and a site-wide daily cap (D1 counters, settings-driven).
 * - Idempotency-Key: a retry with the same key never sends twice (the key is
 *   also forwarded to the provider, derived from the message id).
 * - Void invoices cannot be sent. A draft becomes `sent` (existing status
 *   transition, sentAt = today UTC); sent/paid invoices are resent unchanged.
 */
import { z } from 'zod';
import type { ApiInvoice, EmailBlocker, EmailPreviewResponse, InvoiceEmail, ListInvoiceEmailsResponse, SendInvoiceEmailResponse } from '../../shared/api';
import { statusOf } from '../../shared/invoice-status';
import {
  EMAIL_LIMITS,
  composeInvoiceEmail,
  formatMailbox,
  hasBodyUnsafeChars,
  hasHeaderUnsafeChars,
  isDeliverableEmail,
  maskEmail,
  normalizeEmail,
  senderDisplayName,
} from '../../shared/email-template';
import type { Actor } from '../../shared/types/invoice';
import type { ActivityActor } from '../../shared/activity';
import { INVOICE_THEMES } from '@/components/invoice/invoiceTheme';
import { actorOf, hasScope, requireScope, type Principal } from '../auth';
import { sha256Hex } from '../crypto';
import { createEmailRepository, SENDER_FIELDS, type CounterReservation, type EmailMessageRow, type SenderField } from '../db/emailRepository';
import { emailPublicConfig, loadEmailConfig, type EmailLimits } from '../email/config';
import { EmailProviderError } from '../email/sender';
import { APP_PATHS } from '../../shared/appLinks';
import { ApiError, errors } from '../errors';
import { pdfFilename, renderInvoicePdf } from '../pdf/render';
import { zodDetails } from '../schemas';
import { recordActivity, type ActivityInput } from './activity';
import { changeInvoiceStatus } from './invoiceStatus';
import { parseInvoiceId, today, toApiInvoice, type ServiceContext } from './invoices';
import { approvalForSendKey, requestSendApproval } from '../approvals/invoiceSend';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A queued attempt older than this is considered abandoned (Worker died mid-send) and may be retried with its key. */
const STALE_QUEUED_MS = 2 * 60_000;
const HISTORY_LIMIT = 50;

export const sendEmailRequestSchema = z
  .object({
    to: z.string().trim().max(EMAIL_LIMITS.address).optional(),
    cc: z.array(z.string().trim().max(EMAIL_LIMITS.address)).max(EMAIL_LIMITS.cc).optional(),
    ccMe: z.boolean().optional(),
    subject: z
      .string()
      .max(EMAIL_LIMITS.subject, `Must be at most ${EMAIL_LIMITS.subject} characters`)
      .refine((v) => !hasHeaderUnsafeChars(v), 'Must be a single line of text (no line breaks or control characters)')
      .optional(),
    message: z
      .string()
      .max(EMAIL_LIMITS.message, `Must be at most ${EMAIL_LIMITS.message} characters`)
      .refine((v) => !hasBodyUnsafeChars(v), 'Must be plain text (no control characters)')
      .optional(),
    theme: z.enum(INVOICE_THEMES).optional(),
  })
  .strict();

export type SendEmailRequest = z.infer<typeof sendEmailRequestSchema>;

export const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,255}$/;

/**
 * Prefix of the idempotency keys the server uses for its own sends (a
 * recurring schedule's period email). Client keys share the per-workspace
 * key space, so a client key with this prefix is refused: an agent could
 * otherwise pre-claim a future period's key and block the scheduled email.
 */
export const INTERNAL_KEY_PREFIX = 'internal:';
export const isReservedIdempotencyKey = (key: string) => key.toLowerCase().startsWith(INTERNAL_KEY_PREFIX);

/**
 * An unattended send on the workspace's behalf (a recurring schedule's
 * `send_email` auto action): nobody reviews it, so the agent rules apply —
 * only the invoice's toEmail, only an address the user entered, and the
 * sender details must be the user's (settings, or a template the user saved
 * last). It counts against the workspace's own windows and the site cap,
 * never an agent's. `actor` is stored on the message and the status change,
 * `activityActor` / `recurring` on the activity entries.
 */
export interface UnattendedSend {
  actor: Actor;
  activityActor: ActivityActor;
  recurring: { id: string; label: string | null };
}

export function toApiEmail(row: EmailMessageRow): InvoiceEmail {
  return {
    id: row.id,
    invoiceId: row.invoice_id,
    to: row.to_address,
    cc: JSON.parse(row.cc) as string[],
    subject: row.subject,
    status: row.status,
    error: row.status === 'failed' && row.error_code ? { code: row.error_code, message: row.error_message ?? '' } : null,
    sentBy: JSON.parse(row.actor) as Actor,
    statusChanged: row.status_changed === 1,
    createdAt: row.created_at,
    sentAt: row.sent_at,
  };
}

const recipientNotAllowed = (message: string, details: Record<string, unknown>) => new ApiError(403, 'recipient_not_allowed', message, details);

/**
 * An agent's refused send is worth the user's attention: one
 * `invoice.email_blocked` entry per agent, invoice and reason per hour.
 */
function noteBlocked(ctx: ServiceContext, invoice: ApiInvoice, to: string, code: string): void {
  if (ctx.principal.type !== 'agent') return;
  const hour = Math.floor(ctx.deps.clock().getTime() / 3_600_000);
  void recordActivity(ctx, {
    action: 'invoice.email_blocked',
    entity: { type: 'invoice', id: invoice.id, label: invoice.invoiceNumber },
    changes: { email: { to: maskEmail(to), code } },
    dedupe: { key: `email-blocked:${ctx.principal.agentId}:${invoice.id}:${code}:${hour}`, mode: 'ignore' },
  });
}

export type SenderSettings = { fromName: string; fromEmail: string; paymentDetails: string } | null;

/**
 * Sender fields of the invoice that are neither the workspace settings nor a
 * value the user entered or approved (`sender_approved_values`). Provenance
 * does not matter: an invoice an agent wrote, one generated by a recurring
 * schedule from an agent's template, or one restored from anywhere all pass
 * or fail on their values alone.
 */
export async function unreviewedSenderFields(
  emails: ReturnType<typeof createEmailRepository>,
  workspaceId: string,
  invoice: Pick<ApiInvoice, SenderField>,
  settings: SenderSettings,
): Promise<SenderField[]> {
  const candidates = SENDER_FIELDS.filter((f) => (invoice[f] ?? '').trim() !== (settings?.[f] ?? '').trim());
  if (candidates.length === 0) return [];
  const approved = await emails.approvedSenderFields(workspaceId, Object.fromEntries(candidates.map((f) => [f, invoice[f] ?? ''])));
  return candidates.filter((f) => !approved.has(f));
}

/**
 * Fraud guard for unattended sends (a recurring schedule's email): each of the
 * invoice's sender details (name, email, payment details) must equal the
 * workspace defaults or be a value the user entered themselves (an invoice or
 * template they created or whose field they changed) or approved with the
 * review action. Agents get the same rule through `assessRestrictedSend`
 * (with the option of asking the user). The workspace token is never blocked.
 */
async function requireUnattendedSenderReview(
  ctx: ServiceContext,
  invoice: ApiInvoice,
  settings: SenderSettings,
  emails: ReturnType<typeof createEmailRepository>,
): Promise<void> {
  const differing = await unreviewedSenderFields(emails, ctx.principal.workspaceId, invoice, settings);
  if (differing.length === 0) return;
  throw new ApiError(
    403,
    'invoice_needs_review',
    `The invoice’s ${differing.join(', ')} ${differing.length === 1 ? 'differs' : 'differ'} from your default settings and ${differing.length === 1 ? 'was' : 'were'} not entered or approved by you (the template was changed by an agent). Review the invoice in the app (“Looks right — approve”), or send it yourself.`,
    { fields: differing },
  ).withHint({ appPath: APP_PATHS.invoice(invoice.id) });
}
const invalidAddress = (path: string, value: string) =>
  errors.validation([{ path, message: `"${value.slice(0, 80)}" is not a deliverable email address` }], 'Invalid recipient');

function limitedFor(retryAfterSeconds: number, message: string, details: Record<string, unknown>) {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  return new ApiError(429, 'rate_limited', message, { ...details, retryAfterSeconds: seconds }, { 'retry-after': String(seconds) });
}

const windowStart = (now: number, size: number) => new Date(Math.floor(now / size) * size).toISOString();

/**
 * Counters this send is checked against (security fix M2: every recipient,
 * to + cc, counts). Interactive sends (the app, agents) stop at
 * (100 − scheduledReservePercent)% of the site cap, so they cannot use up the
 * day for recurring emails; young workspaces have a lower daily cap; the
 * app's own sends also count per client IP (hashed).
 */
function reservationsFor(
  principal: Principal,
  limits: EmailLimits,
  now: number,
  opts: { recipients: number; unattended: boolean; young: boolean; ipKey: string | null },
) {
  const hour = windowStart(now, HOUR_MS);
  const day = windowStart(now, DAY_MS);
  const amount = Math.max(1, opts.recipients);
  const globalLimit = opts.unattended ? limits.globalDaily : Math.max(1, Math.floor((limits.globalDaily * (100 - limits.scheduledReservePercent)) / 100));
  const workspaceDaily = opts.young ? Math.min(limits.workspaceDaily, limits.newWorkspaceDaily) : limits.workspaceDaily;
  const list: (CounterReservation & { label: string; size: number })[] = [
    { scope: 'global:d', windowStart: day, limit: globalLimit, label: 'site_daily_cap', size: DAY_MS, amount },
    { scope: `ws:${principal.workspaceId}:h`, windowStart: hour, limit: limits.workspaceHourly, label: 'workspace_hourly_limit', size: HOUR_MS, amount },
    { scope: `ws:${principal.workspaceId}:d`, windowStart: day, limit: workspaceDaily, label: opts.young ? 'new_workspace_daily_cap' : 'workspace_daily_cap', size: DAY_MS, amount },
  ];
  if (principal.type === 'agent') {
    list.push(
      { scope: `agent:${principal.agentId}:h`, windowStart: hour, limit: limits.agentHourly, label: 'agent_hourly_limit', size: HOUR_MS, amount },
      { scope: `agent:${principal.agentId}:d`, windowStart: day, limit: limits.agentDaily, label: 'agent_daily_cap', size: DAY_MS, amount },
    );
  }
  if (opts.ipKey) list.push({ scope: `ip:${opts.ipKey}:h`, windowStart: hour, limit: limits.ipHourly, label: 'ip_hourly_limit', size: HOUR_MS, amount });
  return list;
}

const LIMIT_MESSAGES: Record<string, string> = {
  site_daily_cap: 'This server has reached its daily email limit. Try again tomorrow (UTC).',
  workspace_hourly_limit: 'Too many emails (recipients) sent from this workspace in the last hour.',
  workspace_daily_cap: 'This workspace has reached its daily email limit (recipients). Try again tomorrow (UTC).',
  new_workspace_daily_cap: 'New workspaces can email fewer recipients per day for their first days. Try again tomorrow (UTC).',
  agent_hourly_limit: 'This agent has sent too many emails in the last hour.',
  agent_daily_cap: 'This agent has reached its daily email limit. Try again tomorrow (UTC).',
  ip_hourly_limit: 'Too many emails were sent from your network in the last hour. Try again later.',
};

/** Refuses (403 account_required_for_email) when the server only lets account-backed workspaces send and this one is anonymous. */
export async function requireSendingAccount(ctx: Pick<ServiceContext, 'deps' | 'principal'>): Promise<void> {
  if (!ctx.deps.settings.get('email.requireAccount')) return;
  if (!(await createEmailRepository(ctx.deps.db).sendingProfile(ctx.principal.workspaceId)).hasAccount) throw accountRequired();
}

/** Error for a workspace that may not send because it has no signed-in account (operator setting `email.requireAccount`). */
const accountRequired = () =>
  new ApiError(
    403,
    'account_required_for_email',
    'Sending email from this server needs a signed-in account: anonymous cloud-sync workspaces cannot send. The workspace owner can sign in under Settings → Cloud sync & agents (or download the PDF and send it themselves).',
    { reason: 'account_required' },
  );

interface Recipients {
  to: string;
  cc: string[];
}

/**
 * A rule that stops an agent's send but that the user may lift by approving
 * it (server/approvals kind `invoice.send`). `error` is the exact 403 the send
 * answers when no approval is requested; `noteTo` the address for the
 * `invoice.email_blocked` entry.
 */
export interface SendBlocker {
  code: 'agent_recipient_override' | 'agent_cc_not_allowed' | 'address_not_confirmed_by_user' | 'invoice_needs_review';
  error: ApiError;
  noteTo: string;
  fields?: SenderField[];
}

const NEXT_HINT =
  'To ask the user instead, call again without request_approval=false (or use request_approval with kind "invoice.send"): the user then approves or denies it in the app.';

/** Recipient checks. Validation errors always throw; agent-only restrictions throw too unless `collect` gathers them. */
async function resolveRecipients(
  ctx: ServiceContext,
  invoice: ApiInvoice,
  req: SendEmailRequest,
  workspaceFromEmail: string,
  emails: ReturnType<typeof createEmailRepository>,
  restricted = ctx.principal.type === 'agent',
  collect?: SendBlocker[],
): Promise<Recipients> {
  const { principal } = ctx;
  const invoiceTo = invoice.toEmail.trim();
  const to = (req.to?.trim() || invoiceTo).trim();
  if (!to) {
    throw errors.validation([{ path: 'to', message: 'The invoice has no client email (toEmail). Add one to the invoice first.' }], 'No recipient');
  }
  if (!isDeliverableEmail(to)) throw invalidAddress(req.to ? 'to' : 'toEmail', to);

  const ownEmail = workspaceFromEmail.trim() || (principal.type === 'user' ? invoice.fromEmail.trim() : '');
  let cc = [...(req.cc ?? [])];
  if (req.ccMe) {
    if (!ownEmail) throw errors.validation([{ path: 'ccMe', message: 'Set your email in the default settings to receive a copy.' }], 'No address to copy');
    cc.push(ownEmail);
  }
  cc.forEach((address, i) => {
    if (!isDeliverableEmail(address)) throw invalidAddress(`cc.${i}`, address);
  });
  const seen = new Set([normalizeEmail(to)]);
  cc = cc.filter((address) => {
    const key = normalizeEmail(address);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (cc.length > EMAIL_LIMITS.cc) throw errors.validation([{ path: 'cc', message: `At most ${EMAIL_LIMITS.cc} cc recipients` }]);

  if (restricted) {
    const block = (b: SendBlocker) => {
      if (!collect) {
        noteBlocked(ctx, invoice, b.noteTo, b.code);
        throw b.error;
      }
      collect.push(b);
    };
    if (normalizeEmail(to) !== normalizeEmail(invoiceTo)) {
      block({
        code: 'agent_recipient_override',
        noteTo: to,
        error: recipientNotAllowed('Agents can only email an invoice to the client email on the invoice (toEmail).', { reason: 'agent_recipient_override', next: NEXT_HINT }),
      });
    }
    const own = normalizeEmail(workspaceFromEmail);
    if (cc.some((address) => normalizeEmail(address) !== own)) {
      block({
        code: 'agent_cc_not_allowed',
        noteTo: cc.find((address) => normalizeEmail(address) !== own) ?? to,
        error: recipientNotAllowed('Agents can only copy (cc) the workspace’s own email from the default settings.', { reason: 'agent_cc_not_allowed', next: NEXT_HINT }),
      });
    }
    if (!(await emails.isUserEnteredAddress(principal.workspaceId, normalizeEmail(to)))) {
      block({
        code: 'address_not_confirmed_by_user',
        noteTo: to,
        error: recipientNotAllowed(
          'This client email was not entered by the user. Ask the user to confirm it in the app (save the client or edit the invoice), or to send this invoice themselves.',
          { reason: 'address_not_confirmed_by_user', next: NEXT_HINT },
        ).withHint({ appPath: APP_PATHS.invoice(invoice.id) }),
      });
    }
  }
  return { to, cc };
}

/**
 * Everything that would stop an agent's (restricted) send of `invoice`
 * with `req`, in the order the send checks them, without sending, noting or
 * reserving anything. Used by the send itself, the email preview and the
 * approval screen. Validation errors (no or undeliverable address) throw.
 */
export async function assessRestrictedSend(
  ctx: ServiceContext,
  invoice: ApiInvoice,
  req: SendEmailRequest,
  settings: SenderSettings,
  emails: ReturnType<typeof createEmailRepository>,
): Promise<Recipients & { blockers: SendBlocker[] }> {
  const blockers: SendBlocker[] = [];
  const recipients = await resolveRecipients(ctx, invoice, req, settings?.fromEmail ?? '', emails, true, blockers);
  const differing = await unreviewedSenderFields(emails, ctx.principal.workspaceId, invoice, settings);
  if (differing.length) {
    const flag = await emails.senderReviewFlag(ctx.principal.workspaceId, invoice.id);
    blockers.push({
      code: 'invoice_needs_review',
      noteTo: invoice.toEmail,
      fields: differing,
      error: new ApiError(
        403,
        'invoice_needs_review',
        `${flag ? `An agent${flag.agent_name ? ` (${flag.agent_name})` : ''} set` : 'The user did not enter or approve'} this invoice’s sender details (${differing.join(', ')})${flag ? ' and the user has not reviewed them' : ''}. Ask the user to open the invoice in the app and approve it (“Needs your review”), or to send it themselves.`,
        { fields: differing, next: NEXT_HINT },
      ),
    });
  }
  return { ...recipients, blockers };
}

async function loadSendableInvoice(ctx: ServiceContext, id: string): Promise<ApiInvoice> {
  const row = await ctx.repo.getInvoice(ctx.principal.workspaceId, id);
  if (!row) throw errors.notFound('Invoice not found. If it was just created in the app, wait until it has synced.');
  if (row.deleted_at) throw errors.gone('Invoice was deleted', { id, deletedAt: row.deleted_at });
  return toApiInvoice(row, today(ctx.deps));
}

/** Marks a draft as sent through the shared transition rules (invoices:send implies this one transition). */
async function markDraftSent(ctx: ServiceContext, invoice: ApiInvoice, activity: ActivityInput, actor?: Actor): Promise<{ invoice: ApiInvoice; changed: boolean }> {
  if (statusOf(invoice) !== 'draft') return { invoice, changed: false };
  const elevated: ServiceContext = { ...ctx, principal: { ...ctx.principal, scopes: [...ctx.principal.scopes, 'invoices:write'] } };
  try {
    // One activity entry for the send and the status change (recorded atomically with the status write).
    return await changeInvoiceStatus(elevated, invoice.id, { action: 'mark_sent' }, {
      activity: { ...activity, changes: { ...activity.changes, status: { from: 'draft', to: 'sent' } } },
      actor,
    });
  } catch (error) {
    // The email went out; a concurrent status change must not turn that into an error.
    ctx.deps.logError?.('Could not mark the emailed invoice as sent', error);
    return { invoice: await loadSendableInvoice(ctx, invoice.id), changed: false };
  }
}

export interface SendOptions {
  idempotencyKey?: string | null;
  unattended?: UnattendedSend;
  clientIp?: string | null;
  /** The key is the server's own (`internal:approval/<id>`, an approved request); never set from client input. */
  serverKey?: boolean;
}

/** Error codes reported to telemetry as-is; anything else is `client_error` (fixed labels only). */
const TELEMETRY_CODES = new Set(['email_send_failed', 'email_not_configured', 'rate_limited', 'recipient_not_allowed', 'invoice_needs_review', 'account_required_for_email']);

export async function sendInvoiceEmail(
  ctx: ServiceContext,
  rawId: string,
  body: unknown,
  opts: SendOptions = {},
): Promise<SendInvoiceEmailResponse> {
  try {
    return await send(ctx, rawId, body, opts);
  } catch (error) {
    // Over MCP a failure is a tool result with HTTP 200: report it so operator telemetry counts it like REST does.
    if (error instanceof ApiError && ctx.activity?.source === 'mcp') {
      ctx.activity.telemetry?.({ status: error.status, errorCode: TELEMETRY_CODES.has(error.code) ? error.code : 'client_error' });
    }
    throw error;
  }
}

async function send(
  ctx: ServiceContext,
  rawId: string,
  body: unknown,
  opts: SendOptions,
): Promise<SendInvoiceEmailResponse> {
  const { principal, deps } = ctx;
  const unattended = opts.unattended;
  requireScope(principal, 'invoices:send');
  const id = parseInvoiceId(rawId);
  const parsed = sendEmailRequestSchema.safeParse(body ?? {});
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error));
  const req = parsed.data;
  const key = opts.idempotencyKey?.trim() || null;
  if (key !== null && !IDEMPOTENCY_KEY_RE.test(key)) {
    throw errors.badRequest('Idempotency-Key must be 1-255 printable ASCII characters');
  }
  // Keys the server uses itself (recurring sends) live in a namespace clients cannot claim (security fix L1).
  if (key !== null && !unattended && !opts.serverKey && isReservedIdempotencyKey(key)) {
    throw errors.badRequest(`Idempotency-Key must not start with "${INTERNAL_KEY_PREFIX}" (reserved for the server)`);
  }

  const config = await loadEmailConfig(deps);
  if (!config.configured) {
    throw new ApiError(503, 'email_not_configured', `Email is not available: ${config.reason}`, { reason: config.reason });
  }

  const emails = createEmailRepository(deps.db);
  // Security fix M2: by default only workspaces owned by a signed-in account may send (operator setting).
  const profile = await emails.sendingProfile(principal.workspaceId);
  if (config.requireAccount && !profile.hasAccount) throw accountRequired();
  const invoice = await loadSendableInvoice(ctx, id);
  if (statusOf(invoice) === 'void') {
    throw new ApiError(409, 'invalid_status_transition', 'Void invoices cannot be sent', { from: 'void', action: 'send' });
  }
  if (hasHeaderUnsafeChars(invoice.fromName)) {
    throw errors.validation([{ path: 'fromName', message: 'The invoice’s sender name contains line breaks or control characters; edit the invoice first.' }]);
  }
  const workspaceSettings = (await ctx.repo.getSettings(principal.workspaceId))?.settings ?? null;
  const workspaceFromEmail = workspaceSettings?.fromEmail ?? '';
  let to: string;
  let cc: string[];
  if (unattended) {
    ({ to, cc } = await resolveRecipients(ctx, invoice, req, workspaceFromEmail, emails, true));
    await requireUnattendedSenderReview(ctx, invoice, workspaceSettings, emails);
  } else if (principal.type === 'agent') {
    const assessed = await assessRestrictedSend(ctx, invoice, req, workspaceSettings, emails);
    ({ to, cc } = assessed);
    // A retry with the Idempotency-Key of a send that became an approval request answers with that request.
    if (key) {
      const earlier = await approvalForSendKey(ctx, key, id, req, assessed);
      if (earlier) return earlier;
    }
    if (assessed.blockers.length) {
      if (ctx.requestApproval !== false) await requestSendApproval(ctx, invoice, req, assessed, assessed.blockers, key);
      const first = assessed.blockers[0];
      noteBlocked(ctx, invoice, first.noteTo, first.code);
      throw first.error;
    }
  } else {
    ({ to, cc } = await resolveRecipients(ctx, invoice, req, workspaceFromEmail, emails, false));
  }
  const theme = req.theme ?? config.pdfTheme;
  const filename = pdfFilename(invoice.invoiceNumber);
  const composed = composeInvoiceEmail(invoice, { subject: req.subject, message: req.message, attachmentName: filename });
  if (hasHeaderUnsafeChars(composed.subject)) throw errors.validation([{ path: 'subject', message: 'Must be a single line of text' }]);

  const requestHash = key
    ? await sha256Hex(JSON.stringify({ id, to: normalizeEmail(to), cc: cc.map(normalizeEmail), subject: req.subject ?? null, message: req.message ?? null, theme }))
    : null;
  const nowMs = deps.clock().getTime();
  const now = new Date(nowMs).toISOString();

  // --- Idempotent replay / retry --------------------------------------------
  let retryOf: EmailMessageRow | null = null;
  if (key) {
    const existing = await emails.findByIdempotencyKey(principal.workspaceId, key);
    if (existing) {
      if (existing.request_hash !== requestHash || existing.invoice_id !== id) {
        throw new ApiError(409, 'idempotency_conflict', 'This Idempotency-Key was already used for a different request', { emailId: existing.id });
      }
      if (existing.status === 'sent') {
        const current = await loadSendableInvoice(ctx, id);
        return { email: toApiEmail(existing), invoice: current, statusChanged: existing.status_changed === 1, replayed: true };
      }
      if (existing.status === 'queued' && nowMs - Date.parse(existing.updated_at) < STALE_QUEUED_MS) {
        throw new ApiError(409, 'idempotency_conflict', 'This email is still being sent; retry in a moment', { emailId: existing.id }, { 'retry-after': '5' });
      }
      retryOf = existing; // failed (nothing was delivered) or abandoned: try again under the same provider key
    }
  }

  // --- Cooldown and limits ----------------------------------------------------
  const cooldownMs = config.limits.cooldownMinutes * 60_000;
  if (cooldownMs > 0) {
    const last = await emails.lastDeliveredAt(principal.workspaceId, id, retryOf?.id ?? null);
    if (last && nowMs - Date.parse(last) < cooldownMs) {
      throw limitedFor((Date.parse(last) + cooldownMs - nowMs) / 1000, `This invoice was emailed less than ${config.limits.cooldownMinutes} minutes ago.`, {
        reason: 'invoice_cooldown',
        lastSentAt: last,
      });
    }
  }
  const days = config.limits.newWorkspaceDays;
  const young = days > 0 && !!profile.createdAt && nowMs - Date.parse(profile.createdAt) < days * DAY_MS;
  const ipKey = principal.type === 'user' && !unattended && opts.clientIp ? (await sha256Hex(`email-ip:${opts.clientIp}`)).slice(0, 24) : null;
  const reservations = reservationsFor(principal, config.limits, nowMs, { recipients: 1 + cc.length, unattended: !!unattended, young, ipKey });
  const reserved = await emails.reserve(reservations, windowStart(nowMs - 2 * DAY_MS, DAY_MS));
  if (!reserved.ok) {
    const hit = reservations.find((r) => r.scope === reserved.exceeded.scope)!;
    const resetsAt = Date.parse(hit.windowStart) + hit.size;
    throw limitedFor((resetsAt - nowMs) / 1000, LIMIT_MESSAGES[hit.label], { reason: hit.label, limit: hit.limit });
  }

  // --- Record the attempt -------------------------------------------------------
  const actor = unattended?.actor ?? actorOf(principal);
  let messageId: string;
  if (retryOf) {
    if (!(await emails.requeue(principal.workspaceId, retryOf.id, retryOf.updated_at, now))) {
      await emails.release(reservations);
      throw new ApiError(409, 'idempotency_conflict', 'This email is still being sent; retry in a moment', { emailId: retryOf.id }, { 'retry-after': '5' });
    }
    messageId = retryOf.id;
  } else {
    messageId = deps.ids.uuid();
    const inserted = await emails.insertQueued({
      workspaceId: principal.workspaceId,
      id: messageId,
      invoiceId: id,
      to,
      cc,
      subject: composed.subject,
      provider: config.sender.provider,
      actor,
      idempotencyKey: key,
      requestHash,
      now,
    });
    if (!inserted) {
      await emails.release(reservations);
      throw new ApiError(409, 'idempotency_conflict', 'A request with this Idempotency-Key is already in progress', undefined, { 'retry-after': '5' });
    }
  }

  // "Sent again" in the activity log: this invoice was emailed before. Its status says nothing
  // about that (users often mark an invoice sent and email it afterwards).
  const resend = (await emails.lastDeliveredAt(principal.workspaceId, id, messageId)) !== null;
  const entity = { type: 'invoice', id, label: invoice.invoiceNumber };
  const fail = async (code: string, message: string, status: number, retryable: boolean): Promise<never> => {
    const at = deps.clock().toISOString();
    await emails.markFailed(principal.workspaceId, messageId, code, message, at);
    void recordActivity(ctx, {
      action: 'invoice.email_failed',
      entity,
      changes: { email: { to: maskEmail(to), cc: cc.length, resend, code }, ...(unattended ? { recurring: unattended.recurring } : {}) },
      ...(unattended ? { actor: unattended.activityActor } : {}),
    });
    const row = await emails.get(principal.workspaceId, messageId);
    throw new ApiError(status, 'email_send_failed', message, { reason: code, retryable, email: row ? toApiEmail(row) : null });
  };

  // --- Render and send ------------------------------------------------------------
  let pdf: Uint8Array;
  try {
    pdf = await renderInvoicePdf(invoice, deps.readAsset, theme);
  } catch (error) {
    deps.logError?.('Invoice PDF for email failed to render', error);
    await emails.release(reservations);
    return fail('pdf_render_failed', 'The invoice PDF could not be generated, so nothing was sent.', 500, true);
  }

  const displayName = senderDisplayName(invoice.fromName, config.fromName);
  const replyTo = config.replyTo === 'sender' && isDeliverableEmail(invoice.fromEmail.trim()) ? invoice.fromEmail.trim() : undefined;
  try {
    const { providerMessageId } = await config.sender.send({
      from: formatMailbox(displayName, config.fromAddress),
      replyTo,
      to,
      cc,
      subject: composed.subject,
      text: composed.text,
      html: composed.html,
      attachments: [{ filename, contentType: 'application/pdf', content: pdf }],
      // Stable across retries of this attempt, so the provider never delivers it twice.
      idempotencyKey: `invoice-email/${messageId}`,
    });
    await emails.markSent(principal.workspaceId, messageId, providerMessageId, deps.clock().toISOString());
  } catch (error) {
    if (error instanceof EmailProviderError) {
      deps.logError?.(`Email provider error (${error.code}, HTTP ${error.providerStatus ?? '-'})`, error.message);
      return fail(error.code, error.message, 502, error.retryable);
    }
    deps.logError?.('Email send failed', error);
    return fail('provider_unavailable', 'Sending failed unexpectedly. Nothing is known to have been delivered.', 502, true);
  }

  const emailed: ActivityInput = {
    action: 'invoice.emailed',
    entity,
    changes: { email: { to: maskEmail(to), cc: cc.length, resend }, ...(unattended ? { recurring: unattended.recurring } : {}) },
    ...(unattended ? { actor: unattended.activityActor } : {}),
  };
  const { invoice: finalInvoice, changed } = await markDraftSent(ctx, invoice, emailed, unattended?.actor);
  if (!changed) void recordActivity(ctx, emailed);
  if (changed) await emails.markStatusChanged(principal.workspaceId, messageId);
  const row = (await emails.get(principal.workspaceId, messageId))!;
  return { email: toApiEmail(row), invoice: finalInvoice, statusChanged: changed, replayed: false };
}

export async function listInvoiceEmails(ctx: ServiceContext, rawId: string): Promise<ListInvoiceEmailsResponse> {
  requireScope(ctx.principal, 'invoices:read');
  const id = parseInvoiceId(rawId);
  const row = await ctx.repo.getInvoice(ctx.principal.workspaceId, id);
  if (!row) throw errors.notFound('Invoice not found');
  if (row.deleted_at) throw errors.gone('Invoice was deleted', { id, deletedAt: row.deleted_at });
  const emails = createEmailRepository(ctx.deps.db);
  const rows = await emails.listForInvoice(ctx.principal.workspaceId, id, HISTORY_LIMIT);
  const config = await loadEmailConfig(ctx.deps);
  const pub = emailPublicConfig(ctx.deps);
  const accountRequired = pub.requireAccount && !(await emails.sendingProfile(ctx.principal.workspaceId)).hasAccount;
  return {
    emails: rows.map(toApiEmail),
    delivery: {
      configured: config.configured,
      fromAddress: pub.fromAddress || null,
      fromName: pub.fromName,
      pdfTheme: pub.pdfTheme,
      accountRequired,
      cooldownMinutes: pub.limits.cooldownMinutes,
    },
  };
}

const FIXES: Record<SendBlocker['code'], string> = {
  invoice_needs_review:
    'Call send_invoice_email anyway (it then asks the user, who approves in the app), or ask the user to review the invoice (“Needs your review”) first.',
  address_not_confirmed_by_user:
    'Call send_invoice_email anyway (the user confirms the address when approving), or ask the user to save the client or edit the invoice address themselves.',
  agent_recipient_override: 'Leave `to` out to email the invoice’s own address, or send anyway and let the user approve the other address.',
  agent_cc_not_allowed: 'Only cc the workspace’s own email (ccMe), or send anyway and let the user approve the copy.',
};

/**
 * POST /invoices/:id/send/preview (MCP `preview_invoice_email`): the email as
 * it would go out with this body, and every rule that would stop or hold it,
 * without sending, reserving, noting or asking anything. Needs
 * `invoices:read` only. Shows no address the caller did not already have:
 * the recipient is the invoice's own (or the one supplied) and a ccMe copy
 * is masked unless the caller may read the settings.
 */
export async function previewInvoiceEmail(ctx: ServiceContext, rawId: string, body: unknown): Promise<EmailPreviewResponse> {
  const { principal, deps } = ctx;
  requireScope(principal, 'invoices:read');
  const id = parseInvoiceId(rawId);
  const parsed = sendEmailRequestSchema.safeParse(body ?? {});
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error));
  const req = parsed.data;
  const invoice = await loadSendableInvoice(ctx, id);
  const blockers: EmailBlocker[] = [];
  const add = (code: string, message: string, fix: string, approvable = false, fields?: string[]) =>
    blockers.push({ code, message, fix, approvable, ...(fields ? { fields } : {}) });

  if (!hasScope(principal, 'invoices:send')) {
    add('insufficient_scope', 'This agent may not send email (it lacks the "invoices:send" permission).', 'Ask for it with request_approval kind "scope.grant" (scopes ["invoices:send"]), or ask the user to send it.');
  }
  const config = await loadEmailConfig(deps);
  if (!config.configured) add('email_not_configured', `Email is not available: ${config.reason}`, 'The site operator has to set up email; meanwhile download the PDF and send it another way.');
  const emails = createEmailRepository(deps.db);
  if (config.requireAccount && !(await emails.sendingProfile(principal.workspaceId)).hasAccount) {
    add('account_required_for_email', accountRequired().message, 'The workspace owner signs in under Settings → Cloud sync & agents. An approval cannot lift this.');
  }
  if (statusOf(invoice) === 'void') add('invalid_status_transition', 'Void invoices cannot be sent.', 'Reopen the invoice first (or create a new one).');
  if (hasHeaderUnsafeChars(invoice.fromName)) add('validation_failed', 'The invoice’s sender name contains line breaks or control characters.', 'Edit the invoice’s fromName.');

  const settings = (await ctx.repo.getSettings(principal.workspaceId))?.settings ?? null;
  let to: string | null = null;
  let cc: string[] = [];
  try {
    if (principal.type === 'agent') {
      const assessed = await assessRestrictedSend(ctx, invoice, req, settings, emails);
      ({ to, cc } = assessed);
      for (const b of assessed.blockers) add(b.code, b.error.message, FIXES[b.code], true, b.fields);
    } else {
      ({ to, cc } = await resolveRecipients(ctx, invoice, req, settings?.fromEmail ?? '', emails, false));
    }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const detail = Array.isArray(error.details) ? (error.details as { message?: string }[])[0]?.message : undefined;
    add(error.code, detail ?? error.message, 'Fix the recipient (the invoice’s toEmail, or `to` / `cc`) and preview again.');
  }
  // A copy to the workspace's own address is only shown in full to callers that can read the settings anyway.
  const own = normalizeEmail(settings?.fromEmail ?? '');
  if (!hasScope(principal, 'settings:read')) cc = cc.map((address) => (normalizeEmail(address) === own ? maskEmail(address) : address));

  const theme = req.theme ?? config.pdfTheme;
  const filename = pdfFilename(invoice.invoiceNumber);
  const composed = composeInvoiceEmail(invoice, { subject: req.subject, message: req.message, attachmentName: filename });
  return {
    ready: blockers.length === 0,
    to,
    cc,
    subject: composed.subject,
    text: composed.text,
    attachment: { filename, theme },
    invoice: { id: invoice.id, invoiceNumber: invoice.invoiceNumber, status: statusOf(invoice), total: invoice.total, currency: invoice.currency },
    blockers,
  };
}
