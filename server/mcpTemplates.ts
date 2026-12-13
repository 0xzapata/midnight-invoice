/**
 * MCP tools for invoice templates, registered by server/mcp.ts through its
 * scope-gated `tool` helper (hidden unless the credential has the scope).
 */
import { z } from 'zod';
import { TEMPLATE_PLACEHOLDERS } from '../shared/template-placeholders';
import { TEMPLATE_LIMITS } from '../shared/types/template';
import { templateBrief } from './agentViews';
import { AGENT_PAGE } from './cursor';
import { detailArg, IDEMPOTENCY_KEY_DOC, json, keysetFrom, keysetNext, pageArgs, type ToolRegistrar } from './mcpTool';
import { saveInvoiceAsTemplate } from './services/agentCore';
import { parseIdempotencyKey, withIdempotency } from './services/idempotency';
import * as templates from './services/templates';
import type { ServiceContext } from './services/invoices';
import { instantiateTemplateSchema, templateInputSchema, templatePatchSchema } from './templateSchemas';

const PLACEHOLDER_LIST = TEMPLATE_PLACEHOLDERS.map((p) => `{{${p.name}}}`).join(', ');

const TEMPLATE_FIELD_DOCS: Record<string, string> = {
  name: 'Template name the user will recognise, e.g. "Monthly retainer – Globex".',
  description: 'What the template is for (not printed on invoices).',
  clientId: 'Saved client new invoices are billed to by default (id from list_clients; requires clients:read), or null for none.',
  lineItems: `Line items (0-${TEMPLATE_LIMITS.maxLineItems}). Each: description (may use placeholders), quantity >= 0, unit price >= 0.`,
  taxRate: 'Tax rate in percent (0-100), or null to use the client default / workspace setting.',
  currency: 'ISO 4217 code, or null to use the client default / workspace setting.',
  notes: 'Notes printed on invoices; may use placeholders. "" = none.',
  paymentDetails: 'Payment instructions; "" = workspace setting.',
  paymentTermsDays: 'Invoices are due this many days after their issue date, or null for the client terms / no due date.',
  invoiceNamePattern: `Invoice name; may use placeholders, e.g. "Retainer {{month_name}} {{year}}". Supported placeholders: ${PLACEHOLDER_LIST}.`,
  archivedAt: 'ISO timestamp to archive (hidden from the app’s template pickers), null to unarchive.',
};

const INSTANTIATE_FIELD_DOCS: Record<string, string> = {
  issueDate: 'Issue date, YYYY-MM-DD (default today, UTC). Placeholders such as {{month_name}} are resolved against it.',
  clientId: 'Bill this saved client instead of the template’s default client; null for no saved client.',
  lineItems: 'Replaces ALL of the template’s line items (used as given, no placeholders). Omit to use the template’s lines.',
  invoiceNumber: 'Omit to allocate the next number.',
  dueDate: 'YYYY-MM-DD or "". Omit to use issue date + the template’s payment terms.',
};

function describe<T extends z.ZodRawShape>(shape: T, docs: Record<string, string>): T {
  return Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, docs[k] ? (s as z.ZodType).describe(docs[k]) : s])) as T;
}

const idInput = z.object({ id: z.string().describe('Template id (UUID, from list_templates).') });

export function registerTemplateTools(tool: ToolRegistrar, ctx: ServiceContext): void {
  tool(
    'list_templates',
    'templates:read',
    {
      title: 'List invoice templates',
      description:
        'List the user’s saved invoice templates (reusable blueprints with line items, terms and an optional default client), optionally searching by name or description. ' +
        'When the user refers to a template or a recurring kind of invoice ("the usual retainer", "my monthly Globex invoice"), call this first and then create_invoice_from_template ' +
        'instead of building the invoice by hand. Archived templates are included with archivedAt set. Compact by default (detail "full" for whole templates); pages: pass nextCursor back as cursor.',
      inputSchema: z.object({
        query: z.string().max(TEMPLATE_LIMITS.name).optional().describe('Search text matched against template name and description, e.g. "retainer".'),
        ...pageArgs,
        ...detailArg,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit, cursor, detail }) => {
      const res = await templates.listTemplates(ctx, { q: query, limit: limit ?? AGENT_PAGE.default, ...keysetFrom(cursor, 'templates') });
      return json({
        templates: detail === 'full' ? res.templates : res.templates.map((t) => templateBrief(t, ctx.baseUrl)),
        nextCursor: keysetNext('templates', res.next),
        truncated: res.hasMore,
        hasMore: res.hasMore,
      });
    },
  );

  tool(
    'get_template',
    'templates:read',
    { title: 'Get invoice template', description: 'Get one invoice template by id.', inputSchema: idInput, annotations: { readOnlyHint: true } },
    async ({ id }) => json({ template: await templates.getTemplate(ctx, id) }),
  );

  tool(
    'create_template',
    'templates:write',
    {
      title: 'Create invoice template',
      description:
        `Save a new reusable invoice template. Only name is required. Check list_templates first so you do not create a duplicate. Text fields may use placeholders (${PLACEHOLDER_LIST}), resolved when an invoice is created from the template; unknown placeholders are left as typed.`,
      inputSchema: z.object({
        ...describe(templateInputSchema.omit({ createdAt: true, id: true }).shape, TEMPLATE_FIELD_DOCS),
        idempotencyKey: z.string().min(1).max(255).optional().describe(IDEMPOTENCY_KEY_DOC),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ idempotencyKey, ...args }) => {
      const r = await withIdempotency(ctx, { endpoint: 'mcp:create_template', key: parseIdempotencyKey(idempotencyKey), request: args }, async () => ({
        status: 201,
        body: { template: await templates.createTemplate(ctx, args) },
      }));
      return json(r.replayed ? { ...r.body, replayed: true } : r.body);
    },
  );

  tool(
    'update_template',
    'templates:write',
    {
      title: 'Update invoice template',
      description:
        'Update some fields of a template; omitted fields are kept, lineItems replaces the whole list. Invoices already created from it never change. Pass expected_revision to avoid overwriting concurrent changes.',
      inputSchema: z.object({
        id: z.string().describe('Template id (UUID).'),
        expected_revision: z.number().int().optional().describe('Optional optimistic-concurrency check: fail if the template changed since you read it.'),
        ...describe(templatePatchSchema.omit({ id: true }).shape, TEMPLATE_FIELD_DOCS),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id, expected_revision, ...patch }) => json({ template: await templates.patchTemplate(ctx, id, patch, { ifMatch: expected_revision }) }),
  );

  tool(
    'delete_template',
    'templates:write',
    {
      title: 'Delete invoice template',
      description:
        'Delete an invoice template (soft delete). Invoices created from it are not affected. Prefer update_template with archivedAt to hide a template the user may need again. Deleting an already deleted template succeeds.',
      inputSchema: idInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      await templates.deleteTemplate(ctx, id, {});
      return json({ deleted: true, id });
    },
  );

  tool(
    'create_invoice_from_template',
    'invoices:write',
    {
      title: 'Create invoice from template',
      description:
        'Create a new draft invoice from a saved template (find it with list_templates or search). This is the preferred way to create an invoice whenever the user mentions a template or a recurring invoice. ' +
        'Values you pass win over the template, the template wins over the client’s defaults and the workspace settings; omit what the template already has. ' +
        'Placeholders in the template are resolved for the issue date; the result lists any unknown or unresolved ones and warnings to relay to the user. ' +
        'Use preview_template first to show the user what will be created. ' +
        'The invoice is an independent copy (later template edits do not change it). Also requires templates:read (and clients:read when billed to a saved client).',
      inputSchema: z.object({
        id: z.string().describe('Template id (UUID, from list_templates).'),
        ...describe(instantiateTemplateSchema.shape, INSTANTIATE_FIELD_DOCS),
        idempotencyKey: z.string().min(1).max(255).optional().describe(IDEMPOTENCY_KEY_DOC),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      also: ['templates:read'],
    },
    async ({ id, idempotencyKey, ...overrides }) => {
      const r = await withIdempotency(
        ctx,
        { endpoint: 'mcp:create_invoice_from_template', key: parseIdempotencyKey(idempotencyKey), request: { id, overrides } },
        async () => ({ status: 201, body: await templates.instantiateTemplate(ctx, id, overrides) }),
      );
      return json(r.replayed ? { ...r.body, replayed: true } : r.body);
    },
  );

  tool(
    'preview_template',
    'templates:read',
    {
      title: 'Preview invoice from template',
      description:
        'Show the invoice create_invoice_from_template would create now (same arguments and precedence: placeholders resolved for the issue date, totals computed), without saving anything. ' +
        `Also lists the supported placeholders (${PLACEHOLDER_LIST}) with examples, so you can check a template’s text before saving it.`,
      inputSchema: z.object({
        id: z.string().describe('Template id (UUID, from list_templates).'),
        ...describe(instantiateTemplateSchema.shape, INSTANTIATE_FIELD_DOCS),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ id, ...overrides }) => json(await templates.previewTemplate(ctx, id, overrides)),
  );

  tool(
    'create_template_from_invoice',
    'templates:write',
    {
      title: 'Save invoice as template',
      description:
        'Save an existing invoice as a reusable template (like the app’s “Save as template”): its line items, tax rate, currency, notes, payment details, client and payment terms (due date − issue date). ' +
        'Check list_templates first so you do not create a duplicate. Also requires invoices:read.',
      inputSchema: z.object({
        id: z.string().describe('Invoice id (UUID).'),
        name: z.string().min(1).max(TEMPLATE_LIMITS.name).describe('Template name the user will recognise, e.g. "Monthly retainer – Globex".'),
        description: z.string().max(TEMPLATE_LIMITS.description).optional().describe('What the template is for (not printed).'),
        idempotencyKey: z.string().min(1).max(255).optional().describe(IDEMPOTENCY_KEY_DOC),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      also: ['invoices:read'],
    },
    async ({ id, idempotencyKey, ...body }) => {
      const r = await withIdempotency(ctx, { endpoint: 'mcp:create_template_from_invoice', key: parseIdempotencyKey(idempotencyKey), request: { id, body } }, async () => ({
        status: 201,
        body: await saveInvoiceAsTemplate(ctx, id, body),
      }));
      return json(r.replayed ? { ...r.body, replayed: true } : r.body);
    },
  );
}
