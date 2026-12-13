/**
 * Remote MCP endpoint (POST /api/mcp), built on the official MCP TypeScript
 * SDK v2 (`@modelcontextprotocol/server`). `createMcpHandler` is web-standard
 * (Request → Response) and builds a fresh McpServer per request from the
 * factory below, so it is stateless and runs per request in a Worker. It
 * serves the 2026-07-28 protocol; 2025-era clients (initialize handshake) are
 * routed with the SDK's `isLegacyRequest` to a per-request stateless
 * `WebStandardStreamableHTTPServerTransport` with `enableJsonResponse`, so both
 * eras get plain JSON responses (no SSE, no sessions).
 *
 * Authentication happens before the SDK (same Bearer tokens as REST); the
 * resolved principal is handed to the factory via `authInfo`, which registers
 * only the tools the credential has scopes for (server/mcpTool.ts). Each tool
 * re-checks its scope; a call to a tool the credential lacks answers a
 * structured insufficient_scope error. POST /api/mcp/readonly builds the same
 * server with read-only tools only. Resources and prompts: server/mcpExtras.ts.
 */
import {
  createMcpHandler,
  isJsonContentType,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
  type CallToolResult,
  type ScopeChallengeHandler,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ApiInvoice, Scope, SearchSort } from '../shared/api';
import { API_BASE_PATH } from '../shared/api';
import { INVOICE_STATUSES } from '../shared/invoice-status';
import { invoiceBrief, linkResult } from './agentViews';
import { hasScope, requireScope, type Principal } from './auth';
import { AGENT_PAGE } from './cursor';
import type { AppDeps } from './deps';
import type { Repository } from './db/repository';
import { ApiError, errors } from './errors';
import { pdfFilename } from './pdf/render';
import { DEFAULT_INVOICE_THEME, INVOICE_THEMES } from '@/components/invoice/invoiceTheme';
import { invoiceInputSchema, invoicePatchSchema, isoDate, isoDateTime, LIMITS } from './schemas';
import { duplicateInvoice, listCurrencies } from './services/agentCore';
import { parseIdempotencyKey, withIdempotency } from './services/idempotency';
import * as invoices from './services/invoices';
import { getInvoiceByNumber, listInvoicesSorted, search, SEARCH_SORTS } from './services/search';
import { registerAccessTools, registerResourcesAndPrompts } from './mcpExtras';
import { ANY_OUTPUT, approvable, OUTPUT_SCHEMAS } from './mcpOutputs';
import { detailArg, IDEMPOTENCY_KEY_DOC, json, keysetFrom, keysetNext, pageArgs, type ToolRegistrar } from './mcpTool';
import { registerClientTools } from './mcpClients';
import { registerTemplateTools } from './mcpTemplates';
import { registerStatusTools, statusListFilters } from './mcpStatusTools';
import { registerEmailTools } from './mcpEmailTools';
import { registerActivityTools } from './mcpActivity';
import { registerRecurringTools } from './recurring/mcp';
import { approvalRetry, pendingToolResult, registerApprovalTools, requestApprovalArg, type ToolCallContext } from './approvals/mcp';
import { patchSettings } from './services/settings';
import { isApprovalPending } from './approvals/pending';
import { MCP_TOOL_NAMES } from './mcpToolNames';
import type { ActivityRequest } from './services/activity';
import { downloadInvoicePdf } from './services/invoicePdf';
import { APP_VERSION } from '../shared/version';

export const MCP_SERVER_INFO = { name: 'midnight-invoice', version: APP_VERSION };

const FIELD_DOCS: Record<string, string> = {
  invoiceNumber: 'Invoice number, e.g. "INV-0042". Omit on create to allocate the next number automatically.',
  invoiceName: 'Optional human-friendly title for the invoice.',
  issueDate: 'Issue date, YYYY-MM-DD. Defaults to today (UTC).',
  dueDate: 'Due date, YYYY-MM-DD, or "" for none.',
  fromName: 'Sender name/company. Defaults to workspace settings.',
  fromAddress: 'Sender address (multi-line allowed). Defaults to workspace settings.',
  fromEmail: 'Sender email. Defaults to workspace settings.',
  toName: 'Client name/company. Omit when clientId is given to use the saved client’s name.',
  toAddress: 'Client address (multi-line allowed). Omit when clientId is given to use the saved client’s address.',
  toEmail: 'Client email. Omit when clientId is given to use the saved client’s email.',
  lineItems: `Line items (1-${LIMITS.maxLineItems}). Each: description, quantity >= 0, unit price >= 0; id is generated if omitted.`,
  taxRate: 'Tax rate in percent (0-100). Defaults to workspace settings.',
  notes: 'Free-text notes printed on the invoice.',
  paymentDetails: 'Payment instructions (bank, IBAN, …). Defaults to workspace settings.',
  currency: 'ISO 4217 currency code, e.g. USD or EUR. Defaults to workspace settings.',
  clientId:
    'Id of a saved client to bill (from list_clients / get_client; requires clients:read). Look the client up first — never invent an address. ' +
    'Omitted toName/toAddress/toEmail are filled from the client, and omitted currency/taxRate/dueDate from its defaults before the workspace settings. ' +
    'null unlinks (update only).',
  status: 'Invoice status: draft (default), sent, paid or void. To change the status of an existing invoice prefer set_invoice_status.',
  sentAt: 'Date the invoice was sent, YYYY-MM-DD. Defaults to today when status is sent.',
  paidAt: 'Date the invoice was paid, YYYY-MM-DD. Defaults to today when status is paid.',
};

function describeShape<T extends z.ZodRawShape>(shape: T): T {
  return Object.fromEntries(
    Object.entries(shape).map(([key, schema]) => [key, FIELD_DOCS[key] ? (schema as z.ZodType).describe(FIELD_DOCS[key]) : schema]),
  ) as T;
}

const createInput = z.object({
  ...describeShape(invoiceInputSchema.omit({ createdAt: true, id: true, templateId: true }).shape),
  idempotencyKey: z.string().min(1).max(255).optional().describe(IDEMPOTENCY_KEY_DOC),
});
const updateInput = z.object({
  id: z.string().describe('Invoice id (UUID).'),
  expected_revision: z
    .number()
    .int()
    .optional()
    .describe('Optional optimistic-concurrency check: fail if the invoice revision changed since you read it.'),
  ...describeShape(invoicePatchSchema.omit({ id: true, templateId: true }).shape),
});
const idInput = z.object({ id: z.string().describe('Invoice id (UUID).') });
const uuidArg = (what: string) =>
  z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, `Must be a ${what} id (UUID)`)
    .transform((v) => v.toLowerCase());
const INVOICE_LIST_SORTS = ['updated', '-updated', 'issue_date', '-issue_date', 'due_date', '-due_date', 'total', '-total'] as const;
const listInput = z.object({
  ...statusListFilters,
  client_id: uuidArg('client').optional().describe('Only invoices billed to this saved client (id from list_clients).'),
  recurring_id: uuidArg('recurring schedule').optional().describe('Only invoices generated by this recurring schedule (id from list_recurring).'),
  invoice_number: z.string().trim().min(1).max(LIMITS.invoiceNumber).optional().describe('Only the invoice(s) with exactly this number (case-insensitive).'),
  sort: z
    .enum(INVOICE_LIST_SORTS)
    .optional()
    .describe('Order: "updated" (default: oldest change first, the sync order), "-updated" (newest change first), issue_date / due_date / total ascending, or with "-" descending.'),
  ...pageArgs,
  ...detailArg,
  updated_since: isoDateTime.optional().describe('Only invoices changed at or after this ISO timestamp (sort "updated" only).'),
  include_deleted: z.boolean().optional().describe('Include soft-deleted invoices (tombstones). Default false (sort "updated" only).'),
});

/** Tool error: `{ error: { code, message, next?, appUrl?, retryAfter?, requiredScopes? } }` as text and structured content. */
function toolError(error: unknown, deps: AppDeps, baseUrl: string): CallToolResult {
  const body =
    error instanceof ApiError ? error.toBody(baseUrl) : (deps.logError?.('MCP tool failed', error), errors.internal().toBody(baseUrl));
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body as unknown as Record<string, unknown> };
}

/** Adds `appUrl` links to a successful result (and keeps its text in step). */
function withLinks(result: CallToolResult, baseUrl: string): CallToolResult {
  if (result.isError || !result.structuredContent) return result;
  const linked = linkResult(result.structuredContent, baseUrl);
  const content = result.content.length === 1 && result.content[0].type === 'text' ? [{ type: 'text' as const, text: JSON.stringify(linked) }] : result.content;
  return { ...result, content, structuredContent: linked };
}

export interface McpRequestEnv {
  principal: Principal;
  baseUrl: string;
  activity?: ActivityRequest;
  /** POST /api/mcp/readonly: only read-only tools, whatever the grant. */
  readOnly?: boolean;
}

const INSTRUCTIONS = [
  'Midnight Invoice: invoices, clients, templates and recurring schedules in the workspace that approved this agent.',
  'Find things with search (free text over numbers, clients, emails, notes, with filters) rather than paging through lists; lists and search return compact summaries with ids and appUrl links (detail "full" for whole records, get_* for one).',
  'Amounts are numbers in the invoice currency; totals are computed by the server. To invoice a saved client, find it and pass its id as clientId instead of typing its details.',
  'Create drafts first and let the user review them (give them the appUrl); change the status or send only when the user asks.',
  'When the user mentions a template or a recurring invoice, use preview_template / create_invoice_from_template; for automatic billing every period, preview_recurring with the schedule first, confirm cadence, start date and time zone with the user, then create_recurring.',
  'Before emailing, show the user the invoice number, recipient and total and wait for a yes (preview_invoice_email shows the email and anything that would hold it).',
  'Some actions are the user’s decision (emailing an address or sender details an agent wrote, changing sender settings, automatic recurring email, more permissions): such a call does nothing and returns status "pending_approval" with an approvalUrl. Tell the user, and check the outcome later with get_approval instead of repeating the call.',
  'Errors carry a stable code, a "next" hint and sometimes an appUrl for the user. On insufficient_scope, tell the user which scope is needed: they must re-authorise this agent (get_my_access shows what you have).',
  'Pass idempotencyKey on creates so a retry never makes a duplicate. Only tools allowed by your scopes are listed.',
].join(' ');

/** Every tool's scopes (main + also) and whether it only reads, filled as servers are built (docs and access listing). */
export const MCP_TOOL_SCOPES = new Map<string, { scopes: Scope[]; readOnly: boolean }>();

function buildServer(deps: AppDeps, repo: Repository, env: McpRequestEnv): McpServer {
  const { principal, baseUrl } = env;
  // One server per request; `activity.tool` is set per tool call for the activity log.
  const ctx: invoices.ServiceContext = { repo, deps, principal, appUrl: baseUrl, activity: env.activity ? { ...env.activity, source: 'mcp' } : undefined };
  const server = new McpServer(MCP_SERVER_INFO, { instructions: INSTRUCTIONS });
  /** Tools this credential may not call here, with why (answered with a structured error instead of "unknown tool"). */
  const locked = new Map<string, { requiredScopes: Scope[]; readOnly: boolean }>();

  const tool: ToolRegistrar = (name, scope, config, run) => {
    MCP_TOOL_NAMES.add(name);
    const scopes = [...(scope ? [scope] : []), ...(config.also ?? [])];
    const readOnlyTool = config.annotations.readOnlyHint === true;
    MCP_TOOL_SCOPES.set(name, { scopes, readOnly: readOnlyTool });
    const missing = scopes.filter((s) => !hasScope(principal, s));
    if (missing.length || (env.readOnly && !readOnlyTool)) {
      locked.set(name, { requiredScopes: missing, readOnly: !!env.readOnly && !readOnlyTool });
      return; // hidden from tools/list; a call gets a structured error (see interceptLocked)
    }
    const needs = scopes.length ? ` Requires scope ${scopes.join(' + ')}.` : '';
    server.registerTool(
      name,
      {
        title: config.title,
        description: `${config.description}${needs}`,
        inputSchema: config.inputSchema,
        outputSchema: 'request_approval' in config.inputSchema.shape ? approvable(OUTPUT_SCHEMAS[name] ?? ANY_OUTPUT) : (OUTPUT_SCHEMAS[name] ?? ANY_OUTPUT),
        annotations: { title: config.title, openWorldHint: false, ...config.annotations },
        ...(config.scopeChallenge ? { scopeChallenge: config.scopeChallenge } : {}),
      },
      (async (args: Record<string, unknown>, call?: ToolCallContext) => {
        try {
          for (const s of scopes) requireScope(principal, s);
          if (ctx.activity) ctx.activity.tool = name;
          // `request_approval: false` (tools that may need the user): answer with the error instead of an approval request.
          ctx.requestApproval = args.request_approval !== false;
          // The retry of a URL-elicitation round trip: report the request's state, never re-run the action (server/approvals/mcp.ts).
          const retried = await approvalRetry(ctx, call);
          if (retried) return retried;
          return withLinks(await run(args as never), baseUrl);
        } catch (error) {
          // An agent's call that needs the user: a normal result (status "pending_approval"), not an error.
          if (isApprovalPending(error)) return pendingToolResult(error.response, call);
          return toolError(error, deps, baseUrl);
        }
      }) as never,
    );
  };

  tool(
    'list_invoices',
    'invoices:read',
    {
      title: 'List invoices',
      description:
        'List invoices as compact summaries (number, name, client, status, total + currency, dates, appUrl), oldest change first unless sort says otherwise. ' +
        'Filter with status (e.g. ["overdue"] for unpaid invoices past their due date, ["sent","overdue"] for everything unpaid), due_before, due_after, client, client_id, invoice_number. ' +
        'Pages of 50 by default: pass nextCursor back as cursor. To find a specific invoice prefer search.',
      inputSchema: listInput,
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const filters = invoices.listFiltersOf(args);
      const size = args.limit ?? AGENT_PAGE.default;
      const sort = args.sort ?? 'updated';
      let page: ApiInvoice[];
      let nextCursor: string | null;
      if (sort === 'updated') {
        const at = keysetFrom(args.cursor, 'invoices');
        const res = await invoices.listInvoices(ctx, {
          updatedSince: at.updatedSince ?? args.updated_since,
          afterId: at.afterId,
          includeDeleted: args.include_deleted,
          limit: size,
          filters,
        });
        page = res.invoices;
        nextCursor = keysetNext('invoices', res.next);
      } else {
        if (args.updated_since || args.include_deleted) throw errors.badRequest('updated_since and include_deleted only work with sort "updated"');
        const res = await listInvoicesSorted(ctx, { sort, limit: size, cursor: args.cursor, filters });
        page = res.invoices;
        nextCursor = res.nextCursor;
      }
      return json({
        invoices: args.detail === 'full' ? page : page.map((inv) => invoiceBrief(inv, baseUrl)),
        nextCursor,
        truncated: nextCursor !== null,
      });
    },
  );

  tool(
    'get_invoice',
    'invoices:read',
    {
      title: 'Get invoice',
      description: 'Get one whole invoice, including line items and computed totals, by id or by its number (e.g. "INV-0042"; several invoices with the same number → conflict listing their ids).',
      inputSchema: z.object({
        id: z.string().optional().describe('Invoice id (UUID).'),
        number: z.string().trim().min(1).max(LIMITS.invoiceNumber).optional().describe('Invoice number, e.g. "INV-0042" (case-insensitive). Use instead of id.'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ id, number }) => {
      if (!!id === !!number) throw errors.badRequest('Pass either id or number');
      return json({ invoice: id ? await invoices.getInvoice(ctx, id) : await getInvoiceByNumber(ctx, number!) });
    },
  );

  tool(
    'search',
    null,
    {
      title: 'Search',
      description:
        'Find invoices, clients and templates in one call: free text (all words must match) over invoice number, name, client, email, line items and notes, client name/email/address/notes and template name/description/lines, ' +
        'plus filters (type, status including "overdue", client_id, issue-date range from/to, due_before/due_after, min_total/max_total, currency) and sort. ' +
        'Returns compact ranked results with ids, the matched fields and app links; open one with get_invoice / get_client / get_template. ' +
        'Each type is searched only with its read scope (invoices:read, clients:read, templates:read); others are listed in skipped.',
      inputSchema: z.object({
        q: z.string().max(200).optional().describe('Search text, e.g. "globex march" or "INV-0042".'),
        types: z.array(z.enum(['invoice', 'client', 'template'])).min(1).optional().describe('Kinds of results (default: all you can read; invoice-only filters imply invoice).'),
        status: z.array(z.enum([...INVOICE_STATUSES, 'overdue'])).min(1).optional().describe('Invoice statuses; "overdue" = sent and past due.'),
        client_id: uuidArg('client').optional().describe('Only invoices/templates of this saved client.'),
        from: isoDate.optional().describe('Invoices issued on or after this date (YYYY-MM-DD).'),
        to: isoDate.optional().describe('Invoices issued on or before this date (YYYY-MM-DD).'),
        due_before: isoDate.optional().describe('Invoices due strictly before this date.'),
        due_after: isoDate.optional().describe('Invoices due strictly after this date.'),
        min_total: z.number().min(0).optional().describe('Invoices with a total of at least this amount (in their own currency).'),
        max_total: z.number().min(0).optional().describe('Invoices with a total of at most this amount.'),
        currency: z.string().regex(/^[A-Z]{3}$/).optional().describe('Invoices in this currency (ISO 4217).'),
        sort: z.enum(SEARCH_SORTS as [SearchSort, ...SearchSort[]]).optional().describe('relevance (default with q), updated / -updated (default without q: newest first), issue_date, due_date, total (prefix "-" for descending).'),
        ...pageArgs,
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      json(
        await search(ctx, {
          q: args.q,
          types: args.types,
          status: args.status,
          clientId: args.client_id,
          from: args.from,
          to: args.to,
          dueBefore: args.due_before,
          dueAfter: args.due_after,
          minTotal: args.min_total,
          maxTotal: args.max_total,
          currency: args.currency,
          sort: args.sort,
          limit: args.limit,
          cursor: args.cursor,
        }),
      ),
  );

  tool(
    'create_invoice',
    'invoices:write',
    {
      title: 'Create invoice',
      description:
        'Create a draft invoice. Only lineItems and the client are required: pass clientId of a saved client (look it up with list_clients first, or search; do not invent an address) or toName. ' +
        'Sender fields, currency, tax rate and payment details default to the client’s defaults and then the workspace settings, issueDate to today, and the invoice number is allocated automatically when omitted. ' +
        'Give the user the appUrl to review it.',
      inputSchema: createInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ idempotencyKey, ...args }) => {
      const r = await withIdempotency(ctx, { endpoint: 'mcp:create_invoice', key: parseIdempotencyKey(idempotencyKey), request: args }, async () => ({
        status: 201,
        body: { invoice: await invoices.createInvoice(ctx, args) },
      }));
      return json(r.replayed ? { ...r.body, replayed: true } : r.body);
    },
  );

  tool(
    'duplicate_invoice',
    'invoices:write',
    {
      title: 'Duplicate invoice',
      description:
        'Create a new draft copying an invoice’s parties, line items and terms (like the app’s “Duplicate”), with the next number, today’s issue date and no due date unless you pass them. Also requires invoices:read.',
      inputSchema: z.object({
        id: z.string().describe('Id of the invoice to copy (UUID).'),
        issueDate: isoDate.optional().describe('Issue date of the copy, YYYY-MM-DD (default today, UTC).'),
        dueDate: z.union([isoDate, z.literal('')]).optional().describe('Due date of the copy, YYYY-MM-DD or "" (default none).'),
        invoiceNumber: z.string().trim().min(1).max(LIMITS.invoiceNumber).optional().describe('Number of the copy (default: the next number).'),
        idempotencyKey: z.string().min(1).max(255).optional().describe(IDEMPOTENCY_KEY_DOC),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      also: ['invoices:read'],
    },
    async ({ id, idempotencyKey, ...body }) => {
      const r = await withIdempotency(ctx, { endpoint: 'mcp:duplicate_invoice', key: parseIdempotencyKey(idempotencyKey), request: { id, body } }, async () => ({
        status: 201,
        body: await duplicateInvoice(ctx, id, body),
      }));
      return json(r.replayed ? { ...r.body, replayed: true } : r.body);
    },
  );

  tool(
    'update_invoice',
    'invoices:write',
    {
      title: 'Update invoice',
      description:
        'Update some fields of an invoice; fields you omit are kept. lineItems, if given, replaces the whole list. Setting clientId to another saved client (look it up first) also refills toName/toAddress/toEmail you omit. Pass expected_revision to avoid overwriting concurrent changes.',
      inputSchema: updateInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id, expected_revision, ...patch }) =>
      json({ invoice: await invoices.patchInvoice(ctx, id, patch, { ifMatch: expected_revision }) }),
  );

  tool(
    'delete_invoice',
    'invoices:delete',
    {
      title: 'Delete invoice',
      description: 'Delete an invoice (soft delete: it disappears from the app and listings). Deleting an already deleted invoice succeeds.',
      inputSchema: idInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      await invoices.deleteInvoice(ctx, id, {});
      return json({ deleted: true, id });
    },
  );

  tool(
    'get_next_invoice_number',
    'invoices:read',
    {
      title: 'Next invoice number',
      description: 'Return the next sequential invoice number (e.g. INV-0007), as the app would suggest it.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => json({ invoiceNumber: await invoices.nextInvoiceNumber(ctx) }),
  );

  tool(
    'get_settings',
    'settings:read',
    {
      title: 'Get default settings',
      description: 'Return the workspace default sender settings (name, email, address, payment details, notes, tax rate, currency) used to prefill new invoices.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => json(await invoices.getSettings(ctx)),
  );

  tool(
    'list_currencies',
    null,
    {
      title: 'List currencies',
      description: 'The currency codes invoices, clients and templates accept (ISO 4217), with names and symbols.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => json(listCurrencies()),
  );

  tool(
    'update_settings',
    'settings:write',
    {
      title: 'Update default settings',
      description:
        'Change some default settings; omitted fields are kept. currency, taxRate and notes change directly. ' +
        'Changes to fromName, fromEmail, fromAddress or paymentDetails (who invoices come from and where clients pay) are only proposed: nothing changes and you get status "pending_approval" with an approvalUrl for the user. ' +
        'Existing invoices never change.',
      inputSchema: z.object({
        fromName: z.string().max(LIMITS.shortText).optional().describe('Sender name/company (needs the user’s approval).'),
        fromEmail: z.string().max(LIMITS.email).optional().describe('Sender email (needs the user’s approval).'),
        fromAddress: z.string().max(LIMITS.address).optional().describe('Sender address (needs the user’s approval).'),
        paymentDetails: z.string().max(LIMITS.longText).optional().describe('Payment instructions (needs the user’s approval).'),
        notes: z.string().max(LIMITS.longText).optional().describe('Default notes for new invoices.'),
        taxRate: z.number().min(0).max(100).optional().describe('Default tax rate in percent (0-100).'),
        currency: z.string().max(8).optional().describe('Default ISO 4217 currency code, e.g. EUR.'),
        request_approval: requestApprovalArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ request_approval: _ask, ...changes }) => json(await patchSettings(ctx, changes)),
  );

  tool(
    'get_invoice_pdf',
    'invoices:read',
    {
      title: 'Get invoice PDF',
      description:
        'Link to an invoice’s PDF, styled like the app’s preview: a resource_link (read the resource invoice://{id}/pdf to get the bytes) plus the REST download URL (GET with an agent API key; OAuth tokens only work on this MCP endpoint). ' +
        'Pass embed true to get the PDF inline as base64 instead (large).',
      inputSchema: idInput.extend({
        theme: z
          .enum(INVOICE_THEMES)
          .optional()
          .describe(`Colour theme of the PDF, as in the app's light/dark preview. Default: ${DEFAULT_INVOICE_THEME}.`),
        embed: z.boolean().optional().describe('Embed the PDF as a base64 resource in the result (default false).'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ id, theme, embed }) => {
      const query = theme ? `?theme=${theme}` : '';
      const link = (invoice: { id: string; invoiceNumber: string }) => ({
        url: `${baseUrl}${API_BASE_PATH}/invoices/${invoice.id}/pdf${query}`,
        uri: `invoice://${invoice.id}/pdf${query}`,
        filename: pdfFilename(invoice.invoiceNumber),
      });
      if (!embed) {
        const invoice = await invoices.getInvoice(ctx, id);
        const l = link(invoice);
        return {
          content: [
            { type: 'text', text: `PDF of ${invoice.invoiceNumber}: read the resource ${l.uri}, or download ${l.url} with an agent API key.` },
            { type: 'resource_link', uri: l.uri, name: l.filename, mimeType: 'application/pdf', title: `PDF of ${invoice.invoiceNumber}` },
          ],
          structuredContent: { invoice: { id: invoice.id, invoiceNumber: invoice.invoiceNumber }, url: l.url, uri: l.uri, filename: l.filename, bytes: 0, embedded: false },
        };
      }
      const { invoice, bytes } = await downloadInvoicePdf(ctx, id, theme ?? DEFAULT_INVOICE_THEME);
      const l = link(invoice);
      return {
        content: [
          { type: 'text', text: `PDF of ${invoice.invoiceNumber} (${bytes.length} bytes, ${l.filename}), embedded below.` },
          { type: 'resource', resource: { uri: l.uri, mimeType: 'application/pdf', blob: toBase64(bytes) } },
        ],
        structuredContent: { invoice: { id: invoice.id, invoiceNumber: invoice.invoiceNumber }, url: l.url, uri: l.uri, filename: l.filename, bytes: bytes.length, embedded: true },
      };
    },
  );

  registerClientTools(tool, ctx);
  registerTemplateTools(tool, ctx);
  registerStatusTools(tool, ctx);
  registerEmailTools(tool, ctx);
  registerActivityTools(tool, ctx);
  registerRecurringTools(tool, ctx);
  registerApprovalTools(tool, ctx);
  registerAccessTools(tool, ctx, () => [...locked].map(([name, l]) => ({ name, requiredScopes: l.requiredScopes })), !!env.readOnly);
  registerResourcesAndPrompts(server, ctx, !!env.readOnly);
  interceptLocked(server, locked, (name, l) => {
    const error = l.readOnly
      ? new ApiError(403, 'forbidden', `${name} changes data; this is the read-only MCP endpoint`).withHint({
          next: 'Use the full endpoint POST /api/mcp (same credential) for changes, if the user wants you to make them.',
        })
      : errors.insufficientScope(l.requiredScopes[0], l.requiredScopes.slice(1)).withHint({
          next: `You were not granted ${l.requiredScopes.join(' + ')}, which ${name} needs. Tell the user: they must re-authorise this agent with that permission (reconnect it and approve the scope). Call get_my_access to see what you have.`,
        });
    return toolError(error, deps, baseUrl);
  });
  return server;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * A call to a tool this credential lacks the scope for (or a write tool on
 * the read-only endpoint) gets a structured tool error naming the scopes,
 * instead of the SDK's "Tool not found". The tools stay out of tools/list.
 */
function interceptLocked(
  server: McpServer,
  locked: Map<string, { requiredScopes: Scope[]; readOnly: boolean }>,
  answer: (name: string, l: { requiredScopes: Scope[]; readOnly: boolean }) => CallToolResult,
): void {
  if (!locked.size) return;
  const proto = server.server as unknown as { _getRequestHandler?: (method: string) => ((request: unknown, ctx: unknown) => Promise<unknown>) | undefined };
  const original = proto._getRequestHandler?.('tools/call');
  if (!original) return;
  server.server.removeRequestHandler('tools/call');
  server.server.setRequestHandler('tools/call', async (request, extra) => {
    const l = locked.get(request.params.name);
    if (l) return answer(request.params.name, l);
    return (await original(request, extra)) as CallToolResult;
  });
}

export function createMcpEndpoint(deps: AppDeps, repo: Repository) {
  const onerror = (error: Error) => deps.logError?.('MCP transport error', error);
  const envOf = (authInfo: AuthInfo | undefined): McpRequestEnv => {
    const env = authInfo?.extra?.mcpEnv as McpRequestEnv | undefined;
    if (!env) throw new Error('MCP request reached the SDK without an authenticated principal');
    return env;
  };
  // 2026-07-28 ("modern") requests: the SDK's per-request handler, JSON responses only.
  const modern = createMcpHandler((reqCtx) => buildServer(deps, repo, envOf(reqCtx.authInfo)), {
    legacy: 'reject',
    responseMode: 'json',
    maxRequestBodySize: LIMITS.invoiceBodyBytes,
    onerror,
  });

  return async (request: Request, principal: Principal, baseUrl: string, activity?: ActivityRequest, opts: { readOnly?: boolean } = {}): Promise<Response> => {
    const authInfo: AuthInfo = {
      token: 'redacted',
      clientId: principal.type === 'agent' ? principal.agentId : `workspace:${principal.workspaceId}`,
      scopes: [...principal.scopes],
      extra: { mcpEnv: { principal, baseUrl, activity, readOnly: opts.readOnly } satisfies McpRequestEnv },
    };
    if (!isJsonContentType(request.headers.get('content-type'))) {
      return Response.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Content-Type must be application/json' } },
        { status: 415 },
      );
    }
    if (await isLegacyRequest(request, undefined, { maxRequestBodySize: LIMITS.invoiceBodyBytes })) {
      // 2025-era clients (initialize handshake): a fresh stateless server +
      // transport per request, answering with plain JSON instead of SSE (the
      // SDK's built-in legacy fallback always streams).
      const server = buildServer(deps, repo, envOf(authInfo));
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: LIMITS.invoiceBodyBytes,
      });
      transport.onerror = onerror;
      await server.connect(transport);
      try {
        return await transport.handleRequest(request, { authInfo });
      } finally {
        void server.close();
      }
    }
    return modern.fetch(request, { authInfo });
  };
}
