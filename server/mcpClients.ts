/**
 * MCP tools for saved clients, registered by server/mcp.ts through its
 * scope-gated `tool` helper (server/mcpTool.ts).
 */
import { z } from 'zod';
import { CLIENT_LIMITS } from '../shared/types/client';
import { clientBrief } from './agentViews';
import { clientInputSchema, clientPatchSchema } from './clientSchemas';
import { AGENT_PAGE } from './cursor';
import { detailArg, IDEMPOTENCY_KEY_DOC, json, keysetFrom, keysetNext, pageArgs, type ToolRegistrar } from './mcpTool';
import { importClientsFromInvoices } from './services/agentCore';
import * as clients from './services/clients';
import { parseIdempotencyKey, withIdempotency } from './services/idempotency';
import type { ServiceContext } from './services/invoices';

export type { ToolRegistrar } from './mcpTool';

const CLIENT_FIELD_DOCS: Record<string, string> = {
  name: 'Client name or company, as printed on invoices.',
  email: 'Billing email.',
  address: 'Postal address (multi-line allowed).',
  defaultCurrency: 'ISO 4217 code used for new invoices for this client, or null for the workspace default.',
  defaultTaxRate: 'Tax rate in percent (0-100) for new invoices for this client, or null for the workspace default.',
  paymentTermsDays: 'New invoices are due this many days after their issue date (e.g. 30), or null for no due date.',
  notes: 'Private notes about the client (not printed on invoices).',
  archivedAt: 'ISO timestamp to archive the client (hidden from the app’s client picker), null to unarchive.',
};

function describe<T extends z.ZodRawShape>(shape: T): T {
  return Object.fromEntries(
    Object.entries(shape).map(([k, s]) => [k, CLIENT_FIELD_DOCS[k] ? (s as z.ZodType).describe(CLIENT_FIELD_DOCS[k]) : s]),
  ) as T;
}

const idInput = z.object({ id: z.string().describe('Client id (UUID).') });

export function registerClientTools(tool: ToolRegistrar, ctx: ServiceContext): void {
  tool(
    'list_clients',
    'clients:read',
    {
      title: 'List clients',
      description:
        'List saved clients (compact: id, name, email, defaults, invoiceCount, appUrl), optionally searching by name or email (case-insensitive substring). ' +
        'Use this (or search) to find a client before creating an invoice for it; archived clients are included with archivedAt set. Pages: pass nextCursor back as cursor.',
      inputSchema: z.object({
        query: z.string().max(CLIENT_LIMITS.name).optional().describe('Search text matched against client name and email, e.g. "globex".'),
        ...pageArgs,
        ...detailArg,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit, cursor, detail }) => {
      const res = await clients.listClients(ctx, { q: query, limit: limit ?? AGENT_PAGE.default, ...keysetFrom(cursor, 'clients') });
      const nextCursor = keysetNext('clients', res.next);
      return json({
        clients: detail === 'full' ? res.clients : res.clients.map((c) => clientBrief(c, ctx.baseUrl)),
        nextCursor,
        truncated: res.hasMore,
        hasMore: res.hasMore,
      });
    },
  );

  tool(
    'get_client',
    'clients:read',
    { title: 'Get client', description: 'Get one saved client by id.', inputSchema: idInput, annotations: { readOnlyHint: true } },
    async ({ id }) => json({ client: await clients.getClient(ctx, id) }),
  );

  tool(
    'create_client',
    'clients:write',
    {
      title: 'Create client',
      description: 'Save a new client. Only name is required. Check list_clients or search first so you do not create a duplicate.',
      inputSchema: z.object({
        ...describe(clientInputSchema.omit({ createdAt: true, id: true }).shape),
        idempotencyKey: z.string().min(1).max(255).optional().describe(IDEMPOTENCY_KEY_DOC),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ idempotencyKey, ...args }) => {
      const r = await withIdempotency(ctx, { endpoint: 'mcp:create_client', key: parseIdempotencyKey(idempotencyKey), request: args }, async () => ({
        status: 201,
        body: { client: await clients.createClient(ctx, args) },
      }));
      return json(r.replayed ? { ...r.body, replayed: true } : r.body);
    },
  );

  tool(
    'update_client',
    'clients:write',
    {
      title: 'Update client',
      description:
        'Update some fields of a saved client; omitted fields are kept. Existing invoices are not changed (they keep their own copy of the client details). Pass expected_revision to avoid overwriting concurrent changes.',
      inputSchema: z.object({
        id: z.string().describe('Client id (UUID).'),
        expected_revision: z.number().int().optional().describe('Optional optimistic-concurrency check: fail if the client changed since you read it.'),
        ...describe(clientPatchSchema.omit({ id: true }).shape),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id, expected_revision, ...patch }) => json({ client: await clients.patchClient(ctx, id, patch, { ifMatch: expected_revision }) }),
  );

  tool(
    'delete_client',
    'clients:write',
    {
      title: 'Delete client',
      description:
        'Delete a saved client (soft delete). Invoices billed to it keep their copy of its details. Prefer update_client with archivedAt to hide a client you may need again. Deleting an already deleted client succeeds.',
      inputSchema: idInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      await clients.deleteClient(ctx, id, {});
      return json({ deleted: true, id });
    },
  );

  tool(
    'import_clients_from_invoices',
    'clients:write',
    {
      title: 'Import clients from invoices',
      description:
        'Save the distinct Bill To parties of existing invoices as clients (like the app’s “Import from invoices”): de-duplicated by name + email, skipping ones that already match a saved client; invoices are not changed. ' +
        'Run with dry_run true first and show the user the candidates. At most 50 per call (truncated = call again). Also requires invoices:read.',
      inputSchema: z.object({
        dry_run: z.boolean().optional().describe('Only report what would be imported (default false).'),
        limit: z.number().int().min(1).max(50).optional().describe('Most clients to create in this call (default 50).'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      also: ['invoices:read'],
    },
    async (args) => json(await importClientsFromInvoices(ctx, args)),
  );
}
