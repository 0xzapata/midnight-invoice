/**
 * Approval kind `invoice.send`: an agent's email that a user-only rule held
 * (sender details not reviewed, an address the user never entered, a
 * recipient or cc override). The request stores the resolved recipients, so
 * the user approves exactly the addresses shown; approving reviews the
 * invoice's sender details and address with the existing review action and
 * sends as the user (idempotency key `internal:approval/<id>`).
 *
 * `account_required_for_email`, missing configuration, void invoices and
 * rate limits are not approvable: they answer as before.
 */
import type { ApiInvoice, SendInvoiceEmailResponse } from '../../shared/api';
import type { ApprovalPreview, ApprovalReason, ApprovalResult, InvoiceSendPayload } from '../../shared/approvals';
import { composeInvoiceEmail, maskEmail, normalizeEmail } from '../../shared/email-template';
import { statusOf } from '../../shared/invoice-status';
import { createEmailRepository } from '../db/emailRepository';
import { ApiError, errors } from '../errors';
import { pdfFilename } from '../pdf/render';
import {
  assessRestrictedSend,
  sendEmailRequestSchema,
  sendInvoiceEmail,
  toApiEmail,
  unreviewedSenderFields,
  type SendBlocker,
  type SendEmailRequest,
} from '../services/invoiceEmail';
import { parseInvoiceId, today, toApiInvoice, type ServiceContext } from '../services/invoices';
import { reviewInvoice } from '../services/review';
import { zodDetails } from '../schemas';
import { ApprovalPending } from './pending';
import { approvalRepo, createApprovalRequest, pendingFromRow, stableJson, type NewRequest } from './service';

/** The idempotency key of the send an approval runs (server namespace, see INTERNAL_KEY_PREFIX). */
export const approvalSendKey = (approvalId: string) => `internal:approval/${approvalId}`;

/** What is stored: the resolved recipients instead of `ccMe`, and no undefined members (stable hash). */
function pinned(invoiceId: string, req: SendEmailRequest, to: string, cc: string[]): InvoiceSendPayload {
  const payload: InvoiceSendPayload = { invoiceId, to };
  if (cc.length) payload.cc = cc;
  if (req.subject !== undefined) payload.subject = req.subject;
  if (req.message !== undefined) payload.message = req.message;
  if (req.theme !== undefined) payload.theme = req.theme;
  return payload;
}

function sendRequest(ctx: ServiceContext, invoice: ApiInvoice, payload: InvoiceSendPayload, reasons: ApprovalReason[], key: string | null): NewRequest {
  const cc = payload.cc?.length ? ` (+${payload.cc.length} cc)` : '';
  return {
    kind: 'invoice.send',
    payload,
    summary: `Email invoice ${invoice.invoiceNumber} to ${maskEmail(payload.to ?? invoice.toEmail)}${cc}`,
    reasons,
    target: { type: 'invoice', id: invoice.id, label: invoice.invoiceNumber },
    idempotencyKey: key,
  };
}

/**
 * Called by the send when an agent's email is held by approvable rules:
 * creates (or finds) the request and signals `pending_approval`.
 */
export async function requestSendApproval(
  ctx: ServiceContext,
  invoice: ApiInvoice,
  req: SendEmailRequest,
  recipients: { to: string; cc: string[] },
  blockers: SendBlocker[],
  key: string | null,
): Promise<never> {
  const payload = pinned(invoice.id, req, recipients.to, recipients.cc);
  const reasons = [...new Set(blockers.map((b) => b.code))] as ApprovalReason[];
  throw new ApprovalPending(await createApprovalRequest(ctx, sendRequest(ctx, invoice, payload, reasons, key)));
}

/**
 * An agent retrying a send with the Idempotency-Key of an earlier call that
 * became an approval request: still pending → the same pending answer;
 * approved → the email that was sent (replayed); otherwise 409. Null when the
 * key was never used for a request.
 */
export async function approvalForSendKey(
  ctx: ServiceContext,
  key: string,
  invoiceId: string,
  req: SendEmailRequest,
  recipients: { to: string; cc: string[] },
): Promise<SendInvoiceEmailResponse | null> {
  if (ctx.principal.type !== 'agent') return null;
  const row = await approvalRepo(ctx).findByIdempotencyKey(ctx.principal.workspaceId, ctx.principal.agentId, key);
  if (!row) return null;
  if (row.payload !== stableJson(pinned(invoiceId, req, recipients.to, recipients.cc))) {
    throw new ApiError(409, 'idempotency_conflict', 'This Idempotency-Key was already used for a different request', { approvalId: row.id });
  }
  const now = ctx.deps.clock().toISOString();
  if (row.status === 'pending' && row.expires_at > now) throw new ApprovalPending(pendingFromRow(ctx, row, true));
  if (row.status === 'approved') {
    const emails = createEmailRepository(ctx.deps.db);
    const sent = await emails.findByIdempotencyKey(ctx.principal.workspaceId, approvalSendKey(row.id));
    const invoiceRow = await ctx.repo.getInvoice(ctx.principal.workspaceId, invoiceId);
    if (sent && sent.status === 'sent' && invoiceRow) {
      return { email: toApiEmail(sent), invoice: toApiInvoice(invoiceRow, today(ctx.deps)), statusChanged: sent.status_changed === 1, replayed: true };
    }
  }
  const status = row.status === 'pending' ? 'expired' : row.status;
  throw errors.conflict(`This Idempotency-Key belongs to approval request ${row.id}, which is ${status}. Use a new key to ask again.`, { approvalId: row.id, status });
}

/** request_approval / POST /approvals with kind `invoice.send` (params = the send body plus `invoiceId`). */
export async function buildSendRequest(ctx: ServiceContext, params: Record<string, unknown>): Promise<NewRequest> {
  const { invoiceId, ...rest } = params;
  if (typeof invoiceId !== 'string') throw errors.validation([{ path: 'params.invoiceId', message: 'Required: the invoice to email' }]);
  const id = parseInvoiceId(invoiceId);
  const parsed = sendEmailRequestSchema.safeParse(rest);
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error).map((d) => ({ ...d, path: `params.${d.path}` })));
  const invoice = await loadInvoice(ctx, id);
  if (statusOf(invoice) === 'void') throw new ApiError(409, 'invalid_status_transition', 'Void invoices cannot be sent', { from: 'void', action: 'send' });
  const settings = (await ctx.repo.getSettings(ctx.principal.workspaceId))?.settings ?? null;
  const assessed = await assessRestrictedSend(ctx, invoice, parsed.data, settings, createEmailRepository(ctx.deps.db));
  const reasons = assessed.blockers.length ? ([...new Set(assessed.blockers.map((b) => b.code))] as ApprovalReason[]) : (['agent_asked'] as ApprovalReason[]);
  return sendRequest(ctx, invoice, pinned(id, parsed.data, assessed.to, assessed.cc), reasons, null);
}

async function loadInvoice(ctx: ServiceContext, id: string): Promise<ApiInvoice> {
  const row = await ctx.repo.getInvoice(ctx.principal.workspaceId, id);
  if (!row) throw errors.notFound('Invoice not found');
  if (row.deleted_at) throw errors.gone('Invoice was deleted', { id, deletedAt: row.deleted_at });
  return toApiInvoice(row, today(ctx.deps));
}

/** What the user is shown: the email as it would go out now and what approving also approves. */
export async function previewSend(ctx: ServiceContext, payload: InvoiceSendPayload): Promise<ApprovalPreview> {
  const ws = ctx.principal.workspaceId;
  const row = await ctx.repo.getInvoice(ws, payload.invoiceId);
  if (!row || row.deleted_at) return { problem: { code: 'invoice_deleted', message: 'The invoice was deleted; approving would fail.' } };
  const invoice = toApiInvoice(row, today(ctx.deps));
  const filename = pdfFilename(invoice.invoiceNumber);
  const composed = composeInvoiceEmail(invoice, { subject: payload.subject, message: payload.message, attachmentName: filename });
  const emails = createEmailRepository(ctx.deps.db);
  const settings = (await ctx.repo.getSettings(ws))?.settings ?? null;
  const approves: NonNullable<ApprovalPreview['email']>['approves'] = [];
  for (const field of await unreviewedSenderFields(emails, ws, invoice, settings)) {
    approves.push({ field, value: invoice[field] ?? '', current: settings?.[field] ?? null });
  }
  const to = payload.to ?? invoice.toEmail;
  if (normalizeEmail(to) === normalizeEmail(invoice.toEmail) && !(await emails.isUserEnteredAddress(ws, normalizeEmail(to)))) {
    approves.push({ field: 'toEmail', value: invoice.toEmail, current: null });
  }
  return {
    problem: statusOf(invoice) === 'void' ? { code: 'invoice_void', message: 'The invoice is void; it cannot be sent.' } : null,
    email: {
      invoice: { id: invoice.id, invoiceNumber: invoice.invoiceNumber, revision: invoice.revision, toName: invoice.toName, total: invoice.total, currency: invoice.currency, status: statusOf(invoice) },
      to,
      cc: payload.cc ?? [],
      subject: composed.subject,
      attachment: filename,
      approves,
    },
  };
}

/**
 * Approve: checks the revision the user looked at, reviews the invoice's
 * unreviewed sender details (and its address when that is the recipient),
 * then sends as the user. Returns the runner for the claimed request.
 */
export function prepareSend(
  ctx: ServiceContext,
  approvalId: string,
  payload: InvoiceSendPayload,
  revision: number | undefined,
  clientIp: string | null,
): (exec: ServiceContext) => Promise<ApprovalResult> {
  if (revision === undefined) {
    throw errors.badRequest('Send the invoice revision you reviewed: body { "revision": n } or If-Match (preview.email.invoice.revision)');
  }
  return async (exec) => {
    const ws = exec.principal.workspaceId;
    const row = await exec.repo.getInvoice(ws, payload.invoiceId);
    if (!row) throw errors.notFound('Invoice not found');
    if (row.deleted_at) throw errors.gone('Invoice was deleted', { id: row.id, deletedAt: row.deleted_at });
    if (row.revision !== revision) throw errors.preconditionFailed('The invoice changed since you looked at it; review it again', { id: row.id, currentRevision: row.revision });
    const invoice = toApiInvoice(row, today(exec.deps));
    const emails = createEmailRepository(exec.deps.db);
    const settings = (await exec.repo.getSettings(ws))?.settings ?? null;
    const to = payload.to ?? invoice.toEmail;
    const isInvoiceAddress = normalizeEmail(to) === normalizeEmail(invoice.toEmail);
    const needsReview =
      (await unreviewedSenderFields(emails, ws, invoice, settings)).length > 0 ||
      (isInvoiceAddress && !!invoice.toEmail.trim() && !(await emails.isUserEnteredAddress(ws, normalizeEmail(to))));
    if (needsReview) await reviewInvoice(exec, row.id, { ifMatch: revision }, { recipient: isInvoiceAddress });
    const { invoiceId, ...body } = payload;
    const sent = await sendInvoiceEmail(exec, invoiceId, body, { idempotencyKey: approvalSendKey(approvalId), serverKey: true, clientIp });
    return {
      email: { id: sent.email.id, to: maskEmail(sent.email.to), status: sent.email.status },
      invoice: { id: sent.invoice.id, invoiceNumber: sent.invoice.invoiceNumber, status: statusOf(sent.invoice) },
    };
  };
}
