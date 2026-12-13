/**
 * `outputSchema` of every MCP tool (server/mcp.ts applies them by name; a
 * test fails if a tool has none). The schemas are loose objects: they name
 * the keys a client can rely on and let records carry more fields, so adding
 * a field never breaks a client that validates structured content. Error
 * results (`isError`) carry `{ error: { code, message, next?, appUrl?,
 * retryAfter?, requiredScopes? } }` and are not validated (MCP spec).
 */
import { z } from 'zod';

const loose = z.looseObject;
const str = z.string();
const strOrNull = z.string().nullable();

const invoice = loose({ id: str, invoiceNumber: str, status: str, total: z.number(), currency: str, issueDate: str });
const client = loose({ id: str, name: str, email: str });
const template = loose({ id: str, name: str });
const recurring = loose({ id: str, name: str, status: str, nextRunDate: strOrNull });
const page = { nextCursor: strOrNull, truncated: z.boolean() };
const placeholders = loose({ unknown: z.array(str), unresolved: z.array(str) });
const deleted = loose({ deleted: z.boolean(), id: str });
const email = loose({ id: str, status: str });
const preview = loose({ upcoming: z.array(str), nextInvoice: loose({ total: z.number(), lineItems: z.array(loose({})) }).nullable(), placeholders, warnings: z.array(str) });
const scopeInfo = loose({ scope: str, description: str });
const approval = loose({ id: str, kind: str, status: str, summary: str, expiresAt: str });
const pending = {
  status: z.literal('pending_approval'),
  approvalId: str,
  approvalUrl: str,
  kind: str,
  summary: str,
  expiresAt: str,
  deduplicated: z.boolean(),
  message: str,
};

export const OUTPUT_SCHEMAS: Record<string, z.ZodType<Record<string, unknown>>> = {
  // Invoices
  list_invoices: loose({ invoices: z.array(invoice), ...page }),
  get_invoice: loose({ invoice }),
  create_invoice: loose({ invoice }),
  update_invoice: loose({ invoice }),
  delete_invoice: deleted,
  duplicate_invoice: loose({ invoice, duplicateOf: loose({ id: str, invoiceNumber: str }), warnings: z.array(str) }),
  get_next_invoice_number: loose({ invoiceNumber: str }),
  get_invoice_pdf: loose({ invoice: loose({ id: str, invoiceNumber: str }), url: str, filename: str, bytes: z.number().int(), embedded: z.boolean() }),
  set_invoice_status: loose({ invoice, changed: z.boolean() }),
  get_invoice_summary: loose({ asOf: str, currencies: z.array(loose({})), oldestOverdue: z.array(loose({})) }),
  search: loose({ results: z.array(loose({ type: z.enum(['invoice', 'client', 'template']), id: str, score: z.number() })), ...page, skipped: z.array(loose({})) }),
  list_currencies: loose({ currencies: z.array(loose({ code: str, name: str, symbol: str })) }),
  get_settings: loose({ settings: loose({}), updatedAt: strOrNull }),
  update_settings: loose({ settings: loose({}), updatedAt: str }),
  // Email
  send_invoice_email: loose({ email, invoice, statusChanged: z.boolean(), replayed: z.boolean() }),
  preview_invoice_email: loose({
    ready: z.boolean(),
    to: strOrNull,
    cc: z.array(str),
    subject: str,
    text: str,
    invoice: loose({ id: str, invoiceNumber: str }),
    blockers: z.array(loose({ code: str, message: str, fix: str, approvable: z.boolean() })),
  }),
  list_invoice_emails: loose({ emails: z.array(email), delivery: loose({ configured: z.boolean() }) }),
  list_pending_reviews: loose({ invoices: z.array(loose({ id: str, invoiceNumber: str, fields: z.array(str) })), note: str }),
  // Clients
  list_clients: loose({ clients: z.array(client), ...page }),
  get_client: loose({ client }),
  create_client: loose({ client }),
  update_client: loose({ client }),
  delete_client: deleted,
  import_clients_from_invoices: loose({ clients: z.array(client), candidates: z.array(loose({ name: str })), skippedExisting: z.number().int(), dryRun: z.boolean(), truncated: z.boolean() }),
  // Templates
  list_templates: loose({ templates: z.array(template), ...page }),
  get_template: loose({ template }),
  create_template: loose({ template }),
  update_template: loose({ template }),
  delete_template: deleted,
  create_invoice_from_template: loose({ invoice, template: loose({ id: str, name: str }), placeholders, warnings: z.array(str) }),
  create_template_from_invoice: loose({ template, fromInvoice: loose({ id: str, invoiceNumber: str }), warnings: z.array(str) }),
  preview_template: loose({
    template: loose({ id: str, name: str }),
    invoice: loose({ total: z.number(), lineItems: z.array(loose({})) }),
    placeholders: placeholders.extend({ available: z.array(loose({ name: str, description: str })) }),
    warnings: z.array(str),
  }),
  // Recurring
  list_recurring: loose({ recurring: z.array(recurring), email: loose({ configured: z.boolean() }), ...page }),
  get_recurring: loose({ recurring }),
  preview_recurring: preview.extend({ problem: loose({ code: str, message: str }).nullable() }),
  create_recurring: loose({ recurring }),
  update_recurring: loose({ recurring }),
  pause_recurring: loose({ recurring }),
  resume_recurring: loose({ recurring }),
  run_recurring_now: loose({ period: str, generated: z.boolean(), invoice: invoice.nullable(), recurring }),
  delete_recurring: deleted,
  // Activity and access
  get_my_activity: loose({ activity: z.array(loose({ id: str, time: str, action: str })), ...page }),
  get_my_access: loose({
    principal: z.enum(['agent', 'user']),
    connection: z.enum(['api_key', 'oauth']).nullable(),
    workspaceId: str,
    scopes: z.array(scopeInfo),
    missingScopes: z.array(scopeInfo),
    email: loose({ configured: z.boolean(), canSend: z.boolean(), limits: loose({}) }),
    userDecisions: str,
    links: loose({ agents: str, approvals: str }),
  }),
  disconnect_me: loose({ disconnected: z.literal(true), agentId: str }),
  // Approvals (server/approvals/mcp.ts)
  request_approval: loose(pending),
  get_approval: loose({ approval }),
  list_my_approvals: loose({ approvals: z.array(approval), pendingCount: z.number().int(), ...page }),
  cancel_approval: loose({ approval }),
};

/**
 * Tools whose call may become an approval request (they take
 * `request_approval`) answer either their normal result or
 * `{ status: "pending_approval", approvalId, approvalUrl, … }` (or, on the
 * retry of a URL-elicitation round trip, `{ approval }`). Their schema keeps
 * the same keys, all optional, plus the pending ones, so both validate and
 * the root stays an object.
 */
export function approvable(schema: z.ZodType<Record<string, unknown>>): z.ZodType<Record<string, unknown>> {
  const shape = (schema as unknown as z.ZodObject).partial().shape;
  return z.looseObject({
    ...shape,
    status: z.string().optional().describe('"pending_approval" when the call became an approval request (nothing was done yet)'),
    approvalId: str.optional(),
    approvalUrl: str.optional(),
    approval: approval.optional(),
  });
}

/** Fallback for a tool added without an entry (the tool test fails on it). */
export const ANY_OUTPUT = loose({});
