/**
 * Agent-facing use-cases shared by REST and MCP:
 * - `describeAccess`: who the caller is, what it may do, what it lacks and
 *   the limits it is subject to (MCP `get_my_access`, GET /agents/me);
 * - `listPendingReviews`: this agent's invoices waiting for the user's
 *   review (read-only; approving stays in the app);
 * - `listCurrencies`, `duplicateInvoice`, `saveInvoiceAsTemplate`,
 *   `importClientsFromInvoices`.
 *
 * Privacy rule: nothing here reports which recipient addresses the user has
 * confirmed (that would let an agent probe the confirmation list); pending
 * reviews name sender fields only, never values.
 */
import type {
  AgentAccess,
  ApiClientRecord,
  ApiInvoice,
  ApiTemplate,
  ImportClientsResponse,
  ListCurrenciesResponse,
  PendingReviewsResponse,
  Scope,
} from '../../shared/api';
import { API_BASE_PATH, SCOPE_DESCRIPTIONS, SCOPES } from '../../shared/api';
import { APP_PATHS } from '../../shared/appLinks';
import { duplicateInvoiceData } from '../../shared/duplicateInvoice';
import { bestNameVariant, clientDedupeKey } from '../../shared/types/client';
import { templateDataFromInvoice, TEMPLATE_LIMITS } from '../../shared/types/template';
import { currencies } from '@/lib/currencies';
import { z } from 'zod';
import { hasScope, requireScope } from '../auth';
import { appUrl } from '../appLinks';
import { createAgentCoreRepository } from '../db/agentCoreRepository';
import { createEmailRepository } from '../db/emailRepository';
import { emailPublicConfig, loadEmailConfig } from '../email/config';
import { errors } from '../errors';
import { isoDate } from '../schemas';
import { clientRepo, createClient } from './clients';
import { unreviewedSenderFields } from './invoiceEmail';
import { createInvoice, getInvoice, parseOrThrow, today, type ServiceContext } from './invoices';
import { createTemplate } from './templates';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const windowStart = (now: number, size: number) => new Date(Math.floor(now / size) * size).toISOString();

const describeScopes = (scopes: readonly Scope[]) => scopes.map((scope) => ({ scope, description: SCOPE_DESCRIPTIONS[scope] }));

export async function describeAccess(
  ctx: ServiceContext,
  opts: { lockedTools?: { name: string; requiredScopes: Scope[] }[]; readOnly?: boolean } = {},
): Promise<AgentAccess> {
  const p = ctx.principal;
  const base = ctx.appUrl ?? '';
  const pub = emailPublicConfig(ctx.deps);
  const config = await loadEmailConfig(ctx.deps);
  let canSend = config.configured && hasScope(p, 'invoices:send') && !opts.readOnly;
  if (canSend && pub.requireAccount) canSend = (await createEmailRepository(ctx.deps.db).sendingProfile(p.workspaceId)).hasAccount;
  let used: AgentAccess['email']['used'] = null;
  if (p.type === 'agent') {
    const now = ctx.deps.clock().getTime();
    const [agentHour, agentDay] = await createAgentCoreRepository(ctx.deps.db).emailCounters([
      { scope: `agent:${p.agentId}:h`, windowStart: windowStart(now, HOUR_MS) },
      { scope: `agent:${p.agentId}:d`, windowStart: windowStart(now, DAY_MS) },
    ]);
    used = { agentHour, agentDay };
  }
  const granted = SCOPES.filter((s) => p.scopes.includes(s));
  return {
    principal: p.type,
    connection: p.type === 'agent' ? (p.credential === 'oauth' ? 'oauth' : 'api_key') : null,
    agent: p.type === 'agent' ? { id: p.agentId, name: p.agentName, description: p.agentDescription, createdAt: p.agentCreatedAt } : null,
    workspaceId: p.workspaceId,
    scopes: describeScopes(granted),
    missingScopes: describeScopes(SCOPES.filter((s) => !p.scopes.includes(s))),
    ...(opts.lockedTools ? { lockedTools: opts.lockedTools } : {}),
    ...(opts.readOnly ? { readOnly: true } : {}),
    email: {
      configured: config.configured,
      canSend,
      limits: {
        perInvoiceCooldownMinutes: pub.limits.cooldownMinutes,
        workspaceHourly: pub.limits.workspaceHourly,
        workspaceDaily: pub.limits.workspaceDaily,
        agentHourly: p.type === 'agent' ? pub.limits.agentHourly : null,
        agentDaily: p.type === 'agent' ? pub.limits.agentDaily : null,
      },
      used,
    },
    userDecisions:
      'Some actions are the user’s decision whatever your scopes: emailing an address or sender details an agent wrote, changing sender settings (settings:write), ' +
      'automatic recurring email, more permissions. Such a call does nothing and returns status "pending_approval" with an approvalUrl (REST: 202); ' +
      'tell the user and check the outcome with get_approval (GET /approvals/{id}). Pass request_approval: false to get the plain 403 instead.',
    links: {
      app: appUrl(base, APP_PATHS.home) ?? '/',
      agents: appUrl(base, APP_PATHS.agents) ?? APP_PATHS.agents,
      activity: appUrl(base, APP_PATHS.activity) ?? APP_PATHS.activity,
      settings: appUrl(base, APP_PATHS.settings) ?? APP_PATHS.settings,
      approvals: appUrl(base, APP_PATHS.approvals) ?? APP_PATHS.approvals,
      mcp: `${base}/api/mcp`,
      mcpReadOnly: `${base}/api/mcp/readonly`,
      openapi: `${base}${API_BASE_PATH}/openapi.json`,
    },
  };
}

const REVIEW_SCAN = 200;

/**
 * Invoices this agent created or changed last whose sender details (fromName,
 * fromEmail, paymentDetails) the user has not approved, so they cannot be
 * emailed by an agent until the user reviews them in the app. Field names
 * only; recipient confirmation is never reported.
 */
export async function listPendingReviews(ctx: ServiceContext): Promise<PendingReviewsResponse> {
  const p = ctx.principal;
  requireScope(p, 'invoices:read');
  if (p.type !== 'agent') throw errors.forbidden('This lists an agent’s own invoices waiting for review; the user sees every review in the app (GET /reviews)');
  const emails = createEmailRepository(ctx.deps.db);
  const candidates = await emails.reviewCandidateInvoices(p.workspaceId, REVIEW_SCAN);
  const mine = await createAgentCoreRepository(ctx.deps.db).invoicesTouchedByAgent(p.workspaceId, p.agentId, candidates.map((c) => c.id));
  const settings = (await ctx.repo.getSettings(p.workspaceId))?.settings ?? null;
  const invoices: PendingReviewsResponse['invoices'] = [];
  for (const row of candidates) {
    if (!mine.has(row.id)) continue;
    const values = { fromName: row.from_name, fromEmail: row.from_email, paymentDetails: row.payment_details };
    const fields = await unreviewedSenderFields(emails, p.workspaceId, values, settings);
    if (!fields.length) continue;
    const url = appUrl(ctx.appUrl, APP_PATHS.invoice(row.id));
    invoices.push({ id: row.id, invoiceNumber: row.invoice_number, fields, ...(url ? { appUrl: url } : {}) });
  }
  return {
    invoices,
    note:
      'The user approves these on the invoice page (“Needs your review”); agents cannot approve. ' +
      'Recipient addresses are not listed: sending to an address the user never entered answers recipient_not_allowed.',
  };
}

export function listCurrencies(): ListCurrenciesResponse {
  return {
    currencies: currencies.map((c) => ({ code: c.value, name: c.label.replace(/^[A-Z]{3} - /, ''), symbol: c.symbol })),
  };
}

// ---------------------------------------------------------------------------
// Duplicate an invoice / save it as a template
// ---------------------------------------------------------------------------

export const duplicateInvoiceSchema = z
  .object({
    issueDate: isoDate.optional(),
    dueDate: z.union([isoDate, z.literal('')]).optional(),
    invoiceNumber: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

/** A saved client reference the copy may keep: only a live client, and only with clients:read. */
async function keepClientRef(ctx: ServiceContext, clientId: string | null | undefined, warnings: string[]): Promise<string | undefined> {
  if (!clientId) return undefined;
  if (!hasScope(ctx.principal, 'clients:read')) {
    warnings.push('The original is linked to a saved client; the copy is not linked (that needs clients:read). Its Bill To details are copied.');
    return undefined;
  }
  const row = await clientRepo(ctx).getClient(ctx.principal.workspaceId, clientId);
  if (!row || row.deleted_at) {
    warnings.push('The original’s saved client was deleted, so the copy is not linked to a saved client.');
    return undefined;
  }
  return clientId;
}

/**
 * POST /invoices/:id/duplicate (MCP `duplicate_invoice`): a new draft with the
 * same parties, lines and terms (shared/duplicateInvoice.ts, as the app's
 * "Duplicate"), the next number, today's date and no due date unless given.
 * One `invoice.created` entry naming the original.
 */
export async function duplicateInvoice(ctx: ServiceContext, rawId: string, body: unknown): Promise<{ invoice: ApiInvoice; duplicateOf: { id: string; invoiceNumber: string }; warnings: string[] }> {
  requireScope(ctx.principal, 'invoices:read');
  requireScope(ctx.principal, 'invoices:write');
  const opts = parseOrThrow(duplicateInvoiceSchema, body ?? {});
  const source = await getInvoice(ctx, rawId);
  const warnings: string[] = [];
  const copy = duplicateInvoiceData(source, opts.invoiceNumber ?? '', opts.issueDate ?? today(ctx.deps), () => ctx.deps.ids.uuid());
  const input: Record<string, unknown> = {
    ...copy,
    dueDate: opts.dueDate ?? '',
    clientId: await keepClientRef(ctx, source.clientId, warnings),
  };
  if (!opts.invoiceNumber) delete input.invoiceNumber; // allocated atomically on insert
  for (const [k, v] of Object.entries(input)) if (v === undefined) delete input[k];
  const invoice = await createInvoice(ctx, input, { activityChanges: { duplicateOf: { id: source.id, label: source.invoiceNumber } } });
  return { invoice, duplicateOf: { id: source.id, invoiceNumber: source.invoiceNumber }, warnings };
}

export const saveAsTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(TEMPLATE_LIMITS.name),
    description: z.string().max(TEMPLATE_LIMITS.description).optional(),
  })
  .strict();

/**
 * POST /invoices/:id/save-as-template (MCP `create_template_from_invoice`):
 * a template with the invoice's lines, tax, currency, notes, payment details
 * and terms (shared/types/template.ts `templateDataFromInvoice`, as the app's
 * "Save as template"). One `template.created` entry naming the invoice.
 */
export async function saveInvoiceAsTemplate(ctx: ServiceContext, rawId: string, body: unknown): Promise<{ template: ApiTemplate; fromInvoice: { id: string; invoiceNumber: string }; warnings: string[] }> {
  requireScope(ctx.principal, 'invoices:read');
  requireScope(ctx.principal, 'templates:write');
  const opts = parseOrThrow(saveAsTemplateSchema, body);
  const invoice = await getInvoice(ctx, rawId);
  const warnings: string[] = [];
  const data = templateDataFromInvoice(invoice, opts.name, () => ctx.deps.ids.uuid());
  const clientId = (await keepClientRef(ctx, data.clientId, warnings)) ?? null;
  if (data.lineItems.length > TEMPLATE_LIMITS.maxLineItems) data.lineItems = data.lineItems.slice(0, TEMPLATE_LIMITS.maxLineItems);
  const template = await createTemplate(
    ctx,
    { ...data, clientId, description: opts.description ?? '' },
    { fromInvoice: { id: invoice.id, label: invoice.invoiceNumber } },
  );
  return { template, fromInvoice: { id: invoice.id, invoiceNumber: invoice.invoiceNumber }, warnings };
}

// ---------------------------------------------------------------------------
// Import clients from invoices
// ---------------------------------------------------------------------------

const IMPORT_SCAN = 2000;
const IMPORT_MAX = 50;

export const importClientsSchema = z
  .object({
    dry_run: z.boolean().optional(),
    limit: z.number().int().min(1).max(IMPORT_MAX).optional(),
  })
  .strict();

/**
 * POST /clients/import-from-invoices (MCP `import_clients_from_invoices`):
 * saves the distinct Bill To parties of existing invoices as clients, the
 * same way as the app's "Import from invoices" (de-duplicated by normalised
 * name + email with `clientDedupeKey`; best spelling of the name, newest
 * address). Invoices are not changed. One `client.created` entry per client.
 */
export async function importClientsFromInvoices(ctx: ServiceContext, body: unknown): Promise<ImportClientsResponse> {
  requireScope(ctx.principal, 'invoices:read');
  requireScope(ctx.principal, 'clients:write');
  const opts = parseOrThrow(importClientsSchema, body ?? {});
  const limit = opts.limit ?? IMPORT_MAX;
  const repo = createAgentCoreRepository(ctx.deps.db);
  const ws = ctx.principal.workspaceId;
  const known = new Set((await repo.clientKeys(ws)).map((c) => clientDedupeKey(c)));
  const parties = await repo.invoiceParties(ws, IMPORT_SCAN);
  const names = new Map<string, string[]>();
  for (const party of parties) {
    const key = clientDedupeKey({ toName: party.to_name, toEmail: party.to_email });
    names.set(key, [...(names.get(key) ?? []), party.to_name.trim().replace(/\s+/g, ' ')]);
  }
  const planned: { name: string; email: string; address: string }[] = [];
  const seen = new Set<string>();
  let skippedExisting = 0;
  let truncated = false;
  for (const party of parties) {
    const key = clientDedupeKey({ toName: party.to_name, toEmail: party.to_email });
    if (seen.has(key)) continue;
    seen.add(key);
    if (known.has(key)) {
      skippedExisting++;
      continue;
    }
    if (planned.length >= limit) {
      truncated = true;
      continue;
    }
    planned.push({ name: bestNameVariant(names.get(key) ?? [party.to_name.trim()]), email: party.to_email.trim(), address: party.to_address.trim() });
  }
  if (opts.dry_run) return { clients: [], candidates: planned, skippedExisting, dryRun: true, truncated };
  const created: ApiClientRecord[] = [];
  for (const c of planned) created.push(await createClient(ctx, c));
  return { clients: created, candidates: planned, skippedExisting, dryRun: false, truncated };
}
