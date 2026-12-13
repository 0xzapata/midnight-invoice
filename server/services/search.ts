/**
 * Find things (GET /search, MCP `search`, `list_invoices` with `sort`, and
 * `get_invoice` by number). Free text over invoice number / name / client /
 * email / line descriptions / notes, client name / email / address / notes and
 * template name / description / lines / notes; every term must match. Each
 * type is searched only when the credential can read it (the others are
 * reported in `skipped`). Results are compact (server/agentViews.ts) with an
 * app link, ranked by score (exact number > number prefix > client > name >
 * email > lines > notes), or sorted.
 */
import type { ApiInvoice, InvoiceStatusFilter, Scope, SearchResponse, SearchResult, SearchResultType, SearchSort } from '../../shared/api';
import { INVOICE_STATUSES } from '../../shared/invoice-status';
import { hasScope, requireScope } from '../auth';
import { clientBrief, invoiceBrief, templateBrief } from '../agentViews';
import { AGENT_PAGE, decodeCursor, encodeCursor, queryFingerprint } from '../cursor';
import { createSearchRepository, type InvoiceSort } from '../db/searchRepository';
import type { ClientRow } from '../db/clientRepository';
import type { TemplateRow } from '../db/templateRepository';
import { errors } from '../errors';
import { withCounts } from './clients';
import { listFiltersOf, today, toApiInvoice, type ServiceContext } from './invoices';
import { toApiTemplate } from './templates';

export const SEARCH_TYPES: SearchResultType[] = ['invoice', 'client', 'template'];
export const SEARCH_SORTS: SearchSort[] = ['relevance', 'issue_date', '-issue_date', 'due_date', '-due_date', 'total', '-total', 'updated', '-updated'];
const TYPE_SCOPE: Record<SearchResultType, Scope> = { invoice: 'invoices:read', client: 'clients:read', template: 'templates:read' };
/** How deep a search can page (offset + page); narrow the query beyond that. */
const MAX_DEPTH = 1000;
const MAX_TERMS = 4;

export interface SearchQuery {
  q?: string;
  types?: SearchResultType[];
  status?: InvoiceStatusFilter[];
  clientId?: string;
  /** Issue date range (inclusive, YYYY-MM-DD). */
  from?: string;
  to?: string;
  dueBefore?: string;
  dueAfter?: string;
  minTotal?: number;
  maxTotal?: number;
  currency?: string;
  sort?: SearchSort;
  limit?: number;
  cursor?: string;
}

export function searchTerms(q: string | undefined): string[] {
  return [...new Set((q ?? '').toLowerCase().split(/\s+/).map((t) => t.trim()).filter(Boolean))].slice(0, MAX_TERMS);
}

/** Which fields of a record contain a term (for `matched`), computed from the record itself. */
function matchedFields(fields: Record<string, string | string[] | undefined | null>, terms: string[]): string[] {
  if (!terms.length) return [];
  return Object.entries(fields)
    .filter(([, v]) => {
      const text = (Array.isArray(v) ? v.join('\n') : (v ?? '')).toLowerCase();
      return terms.some((t) => text.includes(t));
    })
    .map(([k]) => k);
}

const invoiceOnly = (q: SearchQuery) =>
  !!(q.status?.length || q.from || q.to || q.dueBefore || q.dueAfter || q.minTotal !== undefined || q.maxTotal !== undefined || q.currency || (q.sort && !['relevance', 'updated', '-updated'].includes(q.sort)));

export async function search(ctx: ServiceContext, q: SearchQuery): Promise<SearchResponse> {
  const p = ctx.principal;
  if (!(['invoices:read', 'clients:read', 'templates:read'] as Scope[]).some((s) => hasScope(p, s))) requireScope(p, 'invoices:read');
  const terms = searchTerms(q.q);
  const sort: SearchSort = q.sort ?? (terms.length ? 'relevance' : '-updated');
  const limit = Math.min(q.limit ?? AGENT_PAGE.default, AGENT_PAGE.max);
  const requested = q.types?.length ? [...new Set(q.types)] : invoiceOnly(q) ? (['invoice'] as SearchResultType[]) : SEARCH_TYPES;
  const types = requested.filter((t) => hasScope(p, TYPE_SCOPE[t]));
  const skipped = requested.filter((t) => !types.includes(t)).map((type) => ({ type, requiredScope: TYPE_SCOPE[type] }));
  if (types.length === 0) {
    throw errors.insufficientScope(TYPE_SCOPE[requested[0]]);
  }
  if (invoiceOnly(q) && types.some((t) => t !== 'invoice')) {
    throw errors.badRequest('Status, date, amount, currency and invoice-only sorts apply to invoices only: pass type=invoice (or drop those filters)');
  }
  const fingerprint = queryFingerprint({ terms, types, sort, status: q.status, clientId: q.clientId, from: q.from, to: q.to, db: q.dueBefore, da: q.dueAfter, min: q.minTotal, max: q.maxTotal, cur: q.currency });
  const offset = q.cursor ? decodeCursor(q.cursor, 'search', 'offset') : null;
  if (offset && offset.q !== fingerprint) throw errors.badRequest('This cursor belongs to a different search: repeat the same query and filters, or start without a cursor');
  const start = offset?.o ?? 0;
  if (start >= MAX_DEPTH) return { results: [], nextCursor: null, truncated: true, skipped };
  const take = Math.min(start + limit + 1, MAX_DEPTH + 1);
  const repo = createSearchRepository(ctx.deps.db);
  const ws = p.workspaceId;
  const base = ctx.baseUrl;
  const hits: SearchResult[] = [];

  if (types.includes('invoice')) {
    const filters = listFiltersOf({ status: q.status, due_before: q.dueBefore, due_after: q.dueAfter, client_id: q.clientId });
    const rows = await repo.searchInvoices({
      workspaceId: ws,
      terms,
      filters: filters ? { ...filters, today: today(ctx.deps) } : undefined,
      issuedFrom: q.from,
      issuedTo: q.to,
      minTotal: q.minTotal,
      maxTotal: q.maxTotal,
      currency: q.currency,
      sort: sort as InvoiceSort,
      limit: take,
      offset: 0,
    });
    for (const row of rows) {
      const inv = toApiInvoice(row, today(ctx.deps));
      hits.push({
        type: 'invoice',
        score: row.score,
        matched: matchedFields({ invoiceNumber: inv.invoiceNumber, client: inv.toName, invoiceName: inv.invoiceName, toEmail: inv.toEmail, lineItems: inv.lineItems.map((l) => l.description), notes: inv.notes }, terms),
        ...invoiceBrief(inv, base),
      });
    }
  }
  const nonInvoiceSort = sort === 'relevance' || sort === 'updated' || sort === '-updated' ? sort : 'relevance';
  if (types.includes('client') && !q.clientId) {
    const rows = await repo.searchClients({ workspaceId: ws, terms, sort: nonInvoiceSort, limit: take, offset: 0 });
    const records = await withCounts(ctx, rows as unknown as ClientRow[]);
    rows.forEach((row, i) => {
      const c = records[i];
      hits.push({ type: 'client', score: row.score, matched: matchedFields({ name: c.name, email: c.email, address: c.address, notes: c.notes }, terms), ...clientBrief(c, base) });
    });
  }
  if (types.includes('template')) {
    const rows = await repo.searchTemplates({ workspaceId: ws, terms, clientId: q.clientId, sort: nonInvoiceSort, limit: take, offset: 0 });
    for (const row of rows) {
      const t = toApiTemplate(row as unknown as TemplateRow);
      hits.push({ type: 'template', score: row.score, matched: matchedFields({ name: t.name, description: t.description, lineItems: t.lineItems.map((l) => l.description), notes: t.notes }, terms), ...templateBrief(t, base) });
    }
  }

  // One ranked list across types (each type is already in order; merging keeps that order within a type).
  if (types.length > 1) {
    const key = (h: SearchResult) => h.updatedAt;
    hits.sort((a, b) => {
      if (sort === 'relevance' && b.score !== a.score) return b.score - a.score;
      if (sort === 'updated') return key(a).localeCompare(key(b)) || a.id.localeCompare(b.id);
      return key(b).localeCompare(key(a)) || a.id.localeCompare(b.id);
    });
  }
  const page = hits.slice(start, start + limit);
  const more = hits.length > start + limit;
  return {
    results: page,
    nextCursor: more && start + limit < MAX_DEPTH ? encodeCursor({ k: 'offset', l: 'search', o: start + limit, q: fingerprint }) : null,
    truncated: more,
    skipped,
  };
}

/** Validates REST query parameters of GET /search. */
export function parseSearchParams(raw: Record<string, string | undefined>): SearchQuery {
  const list = (v: string | undefined) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
  const num = (name: string, v: string | undefined) => {
    if (v === undefined || v === '') return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw errors.validation([{ path: name, message: 'Must be a number >= 0' }], 'Invalid query parameters');
    return n;
  };
  const date = (name: string, v: string | undefined) => {
    if (!v) return undefined;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw errors.validation([{ path: name, message: 'Must be a date in YYYY-MM-DD format' }], 'Invalid query parameters');
    return v;
  };
  const types = list(raw.type);
  for (const t of types ?? []) if (!SEARCH_TYPES.includes(t as SearchResultType)) throw errors.validation([{ path: 'type', message: `Unknown type "${t}" (invoice, client, template)` }], 'Invalid query parameters');
  const status = list(raw.status);
  for (const s of status ?? []) if (![...INVOICE_STATUSES, 'overdue'].includes(s)) throw errors.validation([{ path: 'status', message: `Unknown status "${s}"` }], 'Invalid query parameters');
  if (raw.sort && !SEARCH_SORTS.includes(raw.sort as SearchSort)) throw errors.validation([{ path: 'sort', message: `Must be one of ${SEARCH_SORTS.join(', ')}` }], 'Invalid query parameters');
  const limit = num('limit', raw.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > AGENT_PAGE.max)) throw errors.validation([{ path: 'limit', message: `Must be an integer 1-${AGENT_PAGE.max}` }], 'Invalid query parameters');
  if (raw.q && raw.q.length > 200) throw errors.validation([{ path: 'q', message: 'At most 200 characters' }], 'Invalid query parameters');
  if (raw.client_id && !/^[0-9a-f-]{36}$/i.test(raw.client_id)) throw errors.validation([{ path: 'client_id', message: 'Must be a client id (UUID)' }], 'Invalid query parameters');
  if (raw.currency && !/^[A-Z]{3}$/.test(raw.currency)) throw errors.validation([{ path: 'currency', message: 'Must be an ISO 4217 code such as EUR' }], 'Invalid query parameters');
  return {
    q: raw.q,
    types: types as SearchResultType[] | undefined,
    status: status as InvoiceStatusFilter[] | undefined,
    clientId: raw.client_id?.toLowerCase(),
    from: date('from', raw.from),
    to: date('to', raw.to),
    dueBefore: date('due_before', raw.due_before),
    dueAfter: date('due_after', raw.due_after),
    minTotal: num('min_total', raw.min_total),
    maxTotal: num('max_total', raw.max_total),
    currency: raw.currency,
    sort: raw.sort as SearchSort | undefined,
    limit,
    cursor: raw.cursor,
  };
}

/**
 * `get_invoice` by number: the live invoice with this number (case-insensitive).
 * Numbers are not unique (the user can type any); several matches → 409 with their ids.
 */
export async function getInvoiceByNumber(ctx: ServiceContext, invoiceNumber: string): Promise<ApiInvoice> {
  requireScope(ctx.principal, 'invoices:read');
  const rows = await createSearchRepository(ctx.deps.db).invoicesByNumber(ctx.principal.workspaceId, invoiceNumber.trim());
  if (rows.length === 0) {
    throw errors.notFound(`No invoice with number ${invoiceNumber}`).withHint({ next: 'Check the number, or find the invoice with search (e.g. by client name).' });
  }
  if (rows.length > 1) {
    throw errors
      .conflict(`${rows.length} invoices have the number ${invoiceNumber}`, { ids: rows.map((r) => r.id) })
      .withHint({ next: 'Ask the user which one they mean (search shows each with its client and date), then use get_invoice with its id.' });
  }
  return toApiInvoice(rows[0], today(ctx.deps));
}

/** Sorted invoice listing for `list_invoices` with a `sort` (offset cursor). */
export async function listInvoicesSorted(
  ctx: ServiceContext,
  opts: { sort: InvoiceSort; limit: number; cursor?: string; filters?: ReturnType<typeof listFiltersOf> },
): Promise<{ invoices: ApiInvoice[]; nextCursor: string | null; truncated: boolean }> {
  requireScope(ctx.principal, 'invoices:read');
  const fingerprint = queryFingerprint({ sort: opts.sort, filters: opts.filters ?? null });
  const at = opts.cursor ? decodeCursor(opts.cursor, 'invoices', 'offset') : null;
  if (at && at.q !== fingerprint) throw errors.badRequest('This cursor belongs to a different listing: repeat the same filters and sort, or start without a cursor');
  const offset = at?.o ?? 0;
  const rows = await createSearchRepository(ctx.deps.db).searchInvoices({
    workspaceId: ctx.principal.workspaceId,
    terms: [],
    filters: opts.filters ? { ...opts.filters, today: today(ctx.deps) } : undefined,
    sort: opts.sort,
    limit: opts.limit + 1,
    offset,
  });
  const more = rows.length > opts.limit;
  return {
    invoices: rows.slice(0, opts.limit).map((r) => toApiInvoice(r, today(ctx.deps))),
    nextCursor: more ? encodeCursor({ k: 'offset', l: 'invoices', o: offset + opts.limit, q: fingerprint }) : null,
    truncated: more,
  };
}

