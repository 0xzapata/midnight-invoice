/**
 * MCP beyond the CRUD tools (registered by server/mcp.ts per request):
 * - access tools: `get_my_access` (any credential), `list_pending_reviews`
 *   (invoices:read, read-only), `disconnect_me` (the agent revokes itself);
 * - resource templates `invoice://{id}`, `invoice://{id}/pdf{?theme}`,
 *   `client://{id}`, `template://{id}`, `recurring://{id}`: each registered
 *   only with its read scope; the JSON ones list the 50 most recently
 *   changed records;
 * - prompts `month_end_invoicing`, `chase_overdue`,
 *   `bill_client_from_template`, with completions for client and template
 *   names (only with clients:read / templates:read).
 */
import { completable, McpServer, ProtocolError, ProtocolErrorCode, ResourceTemplate, type ReadResourceResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Scope } from '../shared/api';
import { DEFAULT_INVOICE_THEME, INVOICE_THEMES, type InvoiceTheme } from '@/components/invoice/invoiceTheme';
import { linkClient, linkInvoice, linkRecurring, linkTemplate } from './agentViews';
import { hasScope } from './auth';
import { ApiError } from './errors';
import { json, type ToolRegistrar } from './mcpTool';
import { pdfFilename } from './pdf/render';
import * as recurring from './recurring/service';
import { describeAccess, listPendingReviews } from './services/agentCore';
import { disconnectSelf } from './services/agents';
import * as clients from './services/clients';
import { downloadInvoicePdf } from './services/invoicePdf';
import * as invoices from './services/invoices';
import { listInvoicesSorted } from './services/search';
import * as templates from './services/templates';

type Ctx = invoices.ServiceContext;

export function registerAccessTools(tool: ToolRegistrar, ctx: Ctx, lockedTools: () => { name: string; requiredScopes: Scope[] }[], readOnly: boolean): void {
  tool(
    'get_my_access',
    null,
    {
      title: 'My access',
      description:
        'Who you are in this workspace and what you may do: agent name, how you connected (API key or OAuth), granted scopes, scopes you lack (with what each allows), tools you cannot call and why, ' +
        'the email limits you are subject to and how much you used, and links to give the user (the Agents page to change your access). Call it when unsure what you can do, or after an insufficient_scope error.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => json(await describeAccess(ctx, { lockedTools: lockedTools(), readOnly })),
  );

  // The two below are about an agent itself; the workspace token (the user) has the app for them.
  if (ctx.principal.type !== 'agent') return;
  tool(
    'list_pending_reviews',
    'invoices:read',
    {
      title: 'My invoices waiting for review',
      description:
        'Invoices you created or changed last whose sender details (fromName, fromEmail, paymentDetails) the user has not approved yet: they cannot be emailed by an agent until the user reviews them in the app. ' +
        'Lists field names and the appUrl to give the user; you cannot approve them yourself.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => json(await listPendingReviews(ctx)),
  );

  tool(
    'disconnect_me',
    null,
    {
      title: 'Disconnect this agent',
      description:
        'Revoke your own access to this workspace (your API key or OAuth grant stops working immediately; recurring schedules you set up are paused). Only when the user asks you to disconnect. It cannot be undone: the user would have to connect you again.',
      inputSchema: z.object({ confirm: z.literal(true).describe('Must be true: the user asked you to disconnect.') }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async () => json(await disconnectSelf(ctx, ctx.principal)),
  );
}

/** ApiErrors from a resource read become JSON-RPC errors with the same body as tool errors. */
async function guarded(ctx: Ctx, read: () => Promise<ReadResourceResult>): Promise<ReadResourceResult> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ApiError) throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message, error.toBody(ctx.baseUrl).error);
    throw error;
  }
}

const jsonContents = (uri: URL, value: unknown): ReadResourceResult => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(value) }] });
const variable = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';
const LIST_SIZE = 50;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function registerResourcesAndPrompts(server: McpServer, ctx: Ctx, _readOnly: boolean): void {
  const p = ctx.principal;
  const base = ctx.baseUrl;

  if (hasScope(p, 'invoices:read')) {
    server.registerResource(
      'invoice',
      new ResourceTemplate('invoice://{id}', {
        list: async () => {
          const res = await listInvoicesSorted(ctx, { sort: '-updated', limit: LIST_SIZE });
          return { resources: res.invoices.map((inv) => ({ uri: `invoice://${inv.id}`, name: inv.invoiceNumber, title: `${inv.invoiceNumber} – ${inv.toName}`, mimeType: 'application/json' })) };
        },
      }),
      { title: 'Invoice', description: 'One invoice as JSON (same as get_invoice). Needs invoices:read.', mimeType: 'application/json' },
      async (uri, vars) => guarded(ctx, async () => jsonContents(uri, { invoice: linkInvoice(await invoices.getInvoice(ctx, variable(vars.id)), base) })),
    );
    server.registerResource(
      'invoice-pdf',
      new ResourceTemplate('invoice://{id}/pdf{?theme}', { list: undefined }),
      { title: 'Invoice PDF', description: 'The invoice rendered as PDF (theme light or dark). Needs invoices:read.', mimeType: 'application/pdf' },
      async (uri, vars) =>
        guarded(ctx, async () => {
          const raw = variable(vars.theme);
          const theme: InvoiceTheme = (INVOICE_THEMES as readonly string[]).includes(raw) ? (raw as InvoiceTheme) : DEFAULT_INVOICE_THEME;
          const { invoice, bytes } = await downloadInvoicePdf(ctx, variable(vars.id), theme);
          return { contents: [{ uri: uri.href, mimeType: 'application/pdf', blob: toBase64(bytes), _meta: { filename: pdfFilename(invoice.invoiceNumber) } }] };
        }),
    );
  }

  if (hasScope(p, 'clients:read')) {
    server.registerResource(
      'client',
      new ResourceTemplate('client://{id}', {
        list: async () => {
          const res = await clients.listClients(ctx, { limit: LIST_SIZE });
          return { resources: res.clients.map((c) => ({ uri: `client://${c.id}`, name: c.name, mimeType: 'application/json' })) };
        },
        complete: { id: completeClientIds(ctx) },
      }),
      { title: 'Client', description: 'One saved client as JSON (same as get_client). Needs clients:read.', mimeType: 'application/json' },
      async (uri, vars) => guarded(ctx, async () => jsonContents(uri, { client: linkClient(await clients.getClient(ctx, variable(vars.id)), base) })),
    );
  }

  if (hasScope(p, 'templates:read')) {
    server.registerResource(
      'template',
      new ResourceTemplate('template://{id}', {
        list: async () => {
          const res = await templates.listTemplates(ctx, { limit: LIST_SIZE });
          return { resources: res.templates.map((t) => ({ uri: `template://${t.id}`, name: t.name, mimeType: 'application/json' })) };
        },
      }),
      { title: 'Invoice template', description: 'One invoice template as JSON (same as get_template). Needs templates:read.', mimeType: 'application/json' },
      async (uri, vars) => guarded(ctx, async () => jsonContents(uri, { template: linkTemplate(await templates.getTemplate(ctx, variable(vars.id)), base) })),
    );
  }

  if (hasScope(p, 'recurring:read')) {
    server.registerResource(
      'recurring',
      new ResourceTemplate('recurring://{id}', {
        list: async () => {
          const res = await recurring.listRecurring(ctx);
          return { resources: res.recurring.slice(0, LIST_SIZE).map((r) => ({ uri: `recurring://${r.id}`, name: r.name, description: r.summary, mimeType: 'application/json' })) };
        },
      }),
      { title: 'Recurring schedule', description: 'One recurring invoice schedule as JSON (same as get_recurring). Needs recurring:read.', mimeType: 'application/json' },
      async (uri, vars) => guarded(ctx, async () => jsonContents(uri, { recurring: linkRecurring(await recurring.getRecurring(ctx, variable(vars.id)), base) })),
    );
  }

  registerPrompts(server, ctx);
}

/** Completion of client names (clients:read), best matches first. */
const completeClientNames = (ctx: Ctx) => async (value: string | undefined) => {
  if (!hasScope(ctx.principal, 'clients:read')) return [];
  const res = await clients.listClients(ctx, { q: value?.trim() || undefined, limit: 20 });
  return [...new Set(res.clients.filter((c) => !c.archivedAt).map((c) => c.name))];
};
const completeClientIds = (ctx: Ctx) => async (value: string) => {
  const res = await clients.listClients(ctx, { q: value.trim() || undefined, limit: 20 });
  return res.clients.map((c) => c.id).filter((id) => id.startsWith(value) || !value);
};
const completeTemplateNames = (ctx: Ctx) => async (value: string | undefined) => {
  if (!hasScope(ctx.principal, 'templates:read')) return [];
  const res = await templates.listTemplates(ctx, { q: value?.trim() || undefined, limit: 20 });
  return [...new Set(res.templates.filter((t) => !t.archivedAt).map((t) => t.name))];
};

const user = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });

function registerPrompts(server: McpServer, ctx: Ctx): void {
  const p = ctx.principal;
  if (hasScope(p, 'invoices:read')) {
    server.registerPrompt(
      'month_end_invoicing',
      {
        title: 'Month-end invoicing',
        description: 'Walk through month-end: what is unpaid, which recurring invoices ran, and which drafts to finish and send.',
        argsSchema: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('Month to close, YYYY-MM (default: the current month).') }),
      },
      ({ month }) =>
        user(
          `Help me close ${month ? `the month ${month}` : 'this month'} in Midnight Invoice. ` +
            '1) Call get_invoice_summary and tell me what is outstanding and overdue, per currency. ' +
            '2) List the drafts (list_invoices with status ["draft"], sort "-issue_date") and, if recurring invoices are set up, which schedules ran (list_recurring). ' +
            '3) For each draft, show number, client and total and ask me whether to finish, send or leave it. ' +
            'Do not change or send anything without my explicit yes; give me the appUrl of anything I should look at.',
        ),
    );
    server.registerPrompt(
      'chase_overdue',
      {
        title: 'Chase overdue invoices',
        description: 'Find overdue invoices (optionally for one client) and prepare polite reminders, sending only after approval.',
        // completable() marks the schema instance: describe first, then optional() (the SDK unwraps optional).
        argsSchema: z.object({ client: completable(z.string().describe('Only this client (name).'), completeClientNames(ctx)).optional() }),
      },
      ({ client }) =>
        user(
          `Find my overdue invoices${client ? ` for ${client}` : ''} with search (status ["overdue"]${client ? `, q "${client}"` : ''}, sort "due_date"). ` +
            'Show me number, client, total and days overdue for each. For the ones I pick, draft a short, polite reminder message. ' +
            'Before any email, check list_invoice_emails for earlier sends and show me the recipient and total; send with send_invoice_email only after I say yes. ' +
            'If an invoice needs my review first, give me its appUrl.',
        ),
    );
  }
  if (hasScope(p, 'templates:read')) {
    server.registerPrompt(
      'bill_client_from_template',
      {
        title: 'Bill a client from a template',
        description: 'Create a draft invoice for a client from one of your templates, previewing it first.',
        argsSchema: z.object({
          client: completable(z.string().describe('Client to bill (name).'), completeClientNames(ctx)).optional(),
          template: completable(z.string().describe('Template to use (name).'), completeTemplateNames(ctx)),
        }),
      },
      ({ client, template }) =>
        user(
          `Bill ${client ? `the client "${client}"` : 'the template’s default client'} using my template "${template}". ` +
            'Find the template (and the client) with search, then call preview_template and show me the lines, total and due date. ' +
            'If it looks right to me, create the draft with create_invoice_from_template (pass an idempotencyKey) and give me its appUrl. Do not send it.',
        ),
    );
  }
}
