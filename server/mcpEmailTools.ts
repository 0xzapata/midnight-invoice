/**
 * MCP tools for sending an invoice by email (registered by server/mcp.ts):
 * `send_invoice_email` (invoices:send) and `preview_invoice_email`
 * (invoices:read). Same rules as POST /invoices/:id/send(/preview): an agent's
 * email goes out directly only to the client email the user entered, cc only
 * the workspace's own email, with sender details the user approved; anything
 * else becomes an approval request (server/approvals) unless
 * request_approval is false.
 */
import { z } from 'zod';
import { EMAIL_LIMITS, maskEmail } from '../shared/email-template';
import { INVOICE_THEMES } from '@/components/invoice/invoiceTheme';
import { json, type ToolRegistrar } from './mcpTool';
import { listInvoiceEmails, previewInvoiceEmail, sendInvoiceEmail } from './services/invoiceEmail';
import { requestApprovalArg } from './approvals/mcp';
import type { ServiceContext } from './services/invoices';

const preview = z.object({
  id: z.string().describe('Invoice id (UUID).'),
  to: z
    .string()
    .max(EMAIL_LIMITS.address)
    .optional()
    .describe('Recipient instead of the invoice’s toEmail. For an agent this always needs the user’s approval (agent_recipient_override).'),
  cc: z
    .array(z.string().max(EMAIL_LIMITS.address))
    .max(EMAIL_LIMITS.cc)
    .optional()
    .describe('Copies to other addresses. For an agent anything but the workspace’s own email needs the user’s approval (agent_cc_not_allowed).'),
  cc_me: z.boolean().optional().describe('Also send a copy to the workspace owner’s own email (from the default settings).'),
  subject: z
    .string()
    .max(EMAIL_LIMITS.subject)
    .optional()
    .describe(`Optional one-line plain-text subject (max ${EMAIL_LIMITS.subject} characters). Default: "Invoice <number> from <sender>".`),
  message: z
    .string()
    .max(EMAIL_LIMITS.message)
    .optional()
    .describe(
      `Optional plain-text message (max ${EMAIL_LIMITS.message} characters, no HTML) replacing the default greeting. The invoice number, amount due and due date are always included.`,
    ),
  theme: z.enum(INVOICE_THEMES).optional().describe('Colour theme of the attached PDF. Default: the server setting (light).'),
  idempotency_key: z
    .string()
    .min(1)
    .max(EMAIL_LIMITS.idempotencyKey)
    .optional()
    .describe('Optional key that makes retries safe: repeating the call with the same key never sends a second email (and returns the same approval request while it is pending).'),
});
const input = preview.extend({ request_approval: requestApprovalArg });
const { idempotency_key: _k, ...previewShape } = preview.shape;
const previewInput = z.object(previewShape);

type EmailArgs = { to?: string; cc?: string[]; cc_me?: boolean; subject?: string; message?: string; theme?: (typeof INVOICE_THEMES)[number] };
const bodyOf = ({ to, cc, cc_me, subject, message, theme }: EmailArgs) => ({
  ...(to !== undefined ? { to } : {}),
  ...(cc !== undefined ? { cc } : {}),
  ...(cc_me ? { ccMe: true } : {}),
  ...(subject !== undefined ? { subject } : {}),
  ...(message !== undefined ? { message } : {}),
  ...(theme ? { theme } : {}),
});

export function registerEmailTools(tool: ToolRegistrar, ctx: ServiceContext) {
  tool(
    'send_invoice_email',
    'invoices:send',
    {
      title: 'Email invoice to client',
      description:
        'Email an invoice, with its PDF attached, to the client email on file (the invoice’s toEmail) — a real email to a real person, sent on the user’s behalf. ' +
        'Before calling, confirm with the user: show the invoice number, the recipient address and the total, and wait for an explicit yes. Never send unprompted or in bulk. ' +
        'It goes out directly only to the invoice’s toEmail when the user entered that address, with sender and payment details that are the user’s own (settings, or values the user entered or approved). ' +
        'Otherwise (another recipient, extra cc, an address or sender details an agent wrote) nothing is sent and you get status "pending_approval" with an approvalUrl: tell the user, and check the outcome with get_approval (do not call this again). ' +
        'Call preview_invoice_email first to see the email and anything that would hold it. A draft is marked as sent; sending a sent or paid invoice again is a resend (status unchanged). ' +
        'Void invoices cannot be sent. Limits: a cooldown per invoice and hourly/daily caps (429 with retryAfterSeconds).',
      inputSchema: input,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ id, idempotency_key, request_approval: _ask, ...rest }) => json(await sendInvoiceEmail(ctx, id, bodyOf(rest), { idempotencyKey: idempotency_key })),
  );

  tool(
    'preview_invoice_email',
    'invoices:read',
    {
      title: 'Preview invoice email',
      description:
        'Show the email send_invoice_email would send with the same arguments — subject, plain-text body, recipients, attachment name — and every rule that would stop or hold it ' +
        '(blockers: code, message, fix; approvable = the user can approve it). Nothing is sent or asked. Use it to show the user the email before asking them to confirm.',
      inputSchema: previewInput,
      annotations: { readOnlyHint: true },
    },
    async ({ id, ...rest }) => json(await previewInvoiceEmail(ctx, id, bodyOf(rest))),
  );

  tool(
    'list_invoice_emails',
    'invoices:read',
    {
      title: 'List emails of an invoice',
      description:
        'The emails sent (or attempted) for one invoice, newest first: status (queued, sent, failed), when, the recipient masked, and whether this server can send email right now. ' +
        'Check it before send_invoice_email so you do not send twice.',
      inputSchema: z.object({ id: z.string().describe('Invoice id (UUID).') }),
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const res = await listInvoiceEmails(ctx, id);
      // Addresses masked, as in the activity log: the history is for "was it sent?", not a list of confirmed recipients.
      return json({ ...res, emails: res.emails.map((e) => ({ ...e, to: maskEmail(e.to), cc: e.cc.map(maskEmail) })) });
    },
  );
}
