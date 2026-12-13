/**
 * SQL for agent search and sorted invoice lists (GET /search, MCP `search`,
 * `list_invoices` with `sort`). Scoped by workspace_id, parameterised with
 * numbered placeholders (each search term is bound once and reused). Text
 * matching is a case-insensitive substring (SQLite `lower()` folds ASCII
 * only). Totals are computed in SQL like shared/invoice-totals.ts
 * (sum of quantity × price, plus tax, rounded to cents) for sorting and the
 * amount filter. Pages are offsets into a ranked/sorted list.
 */
import { invoiceFilterSql, type InvoiceListFilters, type InvoiceRow } from './repository';

const INVOICE_COLUMNS = 'id, workspace_id, invoice_number, data, revision, created_at, updated_at, deleted_at, created_by, updated_by';
const CLIENT_COLUMNS = 'id, workspace_id, name, email, data, revision, created_at, updated_at, deleted_at, created_by, updated_by';
const TEMPLATE_COLUMNS = 'id, workspace_id, name, data, revision, created_at, updated_at, deleted_at, created_by, updated_by';

export type InvoiceSort = 'relevance' | 'issue_date' | '-issue_date' | 'due_date' | '-due_date' | 'total' | '-total' | 'updated' | '-updated';

export interface InvoiceSearch {
  workspaceId: string;
  /** Lower-cased search terms (all must match somewhere); empty = no text filter. */
  terms: string[];
  filters?: InvoiceListFilters;
  issuedFrom?: string;
  issuedTo?: string;
  minTotal?: number;
  maxTotal?: number;
  currency?: string;
  sort: InvoiceSort;
  limit: number;
  offset: number;
}

/** Numbered-placeholder builder: `p(value)` binds once and returns `?N`. */
function binder() {
  const params: unknown[] = [];
  const p = (value: unknown) => {
    params.push(value);
    return `?${params.length}`;
  };
  return { params, p };
}

const contains = (expr: string, t: string) => `instr(lower(coalesce(${expr}, '')), ${t}) > 0`;
const TOTAL_SQL = `round(coalesce((SELECT sum(json_extract(li.value, '$.quantity') * json_extract(li.value, '$.price')) FROM json_each(invoices.data, '$.lineItems') li), 0) * (1 + coalesce(json_extract(invoices.data, '$.taxRate'), 0) / 100.0), 2)`;

function invoiceTermScore(t: string): string {
  return `(CASE WHEN lower(invoice_number) = ${t} THEN 100 WHEN instr(lower(invoice_number), ${t}) = 1 THEN 80 WHEN instr(lower(invoice_number), ${t}) > 0 THEN 60 ELSE 0 END
    + CASE WHEN instr(lower(to_name), ${t}) = 1 THEN 55 WHEN instr(lower(to_name), ${t}) > 0 THEN 45 ELSE 0 END
    + CASE WHEN ${contains(`json_extract(data, '$.invoiceName')`, t)} THEN 40 ELSE 0 END
    + CASE WHEN ${contains(`json_extract(data, '$.toEmail')`, t)} THEN 30 ELSE 0 END
    + CASE WHEN EXISTS (SELECT 1 FROM json_each(invoices.data, '$.lineItems') li WHERE ${contains(`json_extract(li.value, '$.description')`, t)}) THEN 15 ELSE 0 END
    + CASE WHEN ${contains(`json_extract(data, '$.notes')`, t)} THEN 10 ELSE 0 END)`;
}

const INVOICE_ORDER: Record<InvoiceSort, string> = {
  relevance: 'score DESC, issue_date DESC, number_value DESC, id',
  '-issue_date': 'issue_date DESC, number_value DESC, id',
  issue_date: 'issue_date ASC, number_value ASC, id',
  due_date: "(due_date = '') ASC, due_date ASC, id",
  '-due_date': "(due_date = '') ASC, due_date DESC, id",
  total: 'total_calc ASC, id',
  '-total': 'total_calc DESC, id',
  updated: 'updated_at ASC, id',
  '-updated': 'updated_at DESC, id',
};

export type ScoredInvoiceRow = InvoiceRow & { score: number };
export type ScoredClientRow = { id: string; workspace_id: string; name: string; email: string; data: string; revision: number; created_at: string; updated_at: string; deleted_at: string | null; created_by: string; updated_by: string; score: number };
export type ScoredTemplateRow = { id: string; workspace_id: string; name: string; data: string; revision: number; created_at: string; updated_at: string; deleted_at: string | null; created_by: string; updated_by: string; score: number };

export function createSearchRepository(db: D1Database) {
  return {
    async searchInvoices(s: InvoiceSearch): Promise<ScoredInvoiceRow[]> {
      const { params, p } = binder();
      const where = [`workspace_id = ${p(s.workspaceId)}`, 'deleted_at IS NULL'];
      if (s.filters) {
        const f = invoiceFilterSql(s.filters);
        let i = 0;
        where.push(...f.where.map((w) => w.replace(/\?/g, () => p(f.params[i++]))));
      }
      if (s.issuedFrom) where.push(`json_extract(data, '$.issueDate') >= ${p(s.issuedFrom)}`);
      if (s.issuedTo) where.push(`json_extract(data, '$.issueDate') <= ${p(s.issuedTo)}`);
      if (s.currency) where.push(`json_extract(data, '$.currency') = ${p(s.currency)}`);
      const termScores = s.terms.map((term) => invoiceTermScore(p(term)));
      const inner = `SELECT ${INVOICE_COLUMNS}, number_value, due_date, json_extract(data, '$.issueDate') AS issue_date, ${TOTAL_SQL} AS total_calc,
          ${termScores.length ? termScores.map((sc, i) => `${sc} AS s${i}`).join(', ') : '0 AS s0'}
        FROM invoices WHERE ${where.join(' AND ')}`;
      const outer: string[] = termScores.map((_, i) => `s${i} > 0`);
      if (s.minTotal !== undefined) outer.push(`total_calc >= ${p(s.minTotal)}`);
      if (s.maxTotal !== undefined) outer.push(`total_calc <= ${p(s.maxTotal)}`);
      const score = termScores.length ? termScores.map((_, i) => `s${i}`).join(' + ') : '0';
      const sql = `SELECT ${INVOICE_COLUMNS}, (${score}) AS score FROM (${inner}) ${outer.length ? `WHERE ${outer.join(' AND ')}` : ''}
        ORDER BY ${INVOICE_ORDER[s.sort]} LIMIT ${p(s.limit)} OFFSET ${p(s.offset)}`;
      const { results } = await db.prepare(sql).bind(...params).all<ScoredInvoiceRow>();
      return results;
    },

    async searchClients(s: { workspaceId: string; terms: string[]; sort: 'relevance' | 'updated' | '-updated' | 'name'; limit: number; offset: number }): Promise<ScoredClientRow[]> {
      const { params, p } = binder();
      const termScores = s.terms.map((term) => {
        const t = p(term);
        return `(CASE WHEN lower(name) = ${t} THEN 100 WHEN instr(lower(name), ${t}) = 1 THEN 80 WHEN instr(lower(name), ${t}) > 0 THEN 60 ELSE 0 END
          + CASE WHEN instr(lower(email), ${t}) > 0 THEN 40 ELSE 0 END
          + CASE WHEN ${contains(`json_extract(data, '$.address')`, t)} THEN 15 ELSE 0 END
          + CASE WHEN ${contains(`json_extract(data, '$.notes')`, t)} THEN 10 ELSE 0 END)`;
      });
      const order = { relevance: 'score DESC, updated_at DESC, id', updated: 'updated_at ASC, id', '-updated': 'updated_at DESC, id', name: 'lower(name) ASC, id' }[s.sort];
      const inner = `SELECT ${CLIENT_COLUMNS}, ${termScores.length ? termScores.map((sc, i) => `${sc} AS s${i}`).join(', ') : '0 AS s0'}
        FROM clients WHERE workspace_id = ${p(s.workspaceId)} AND deleted_at IS NULL`;
      const outer = termScores.map((_, i) => `s${i} > 0`);
      const score = termScores.length ? termScores.map((_, i) => `s${i}`).join(' + ') : '0';
      const sql = `SELECT ${CLIENT_COLUMNS}, (${score}) AS score FROM (${inner}) ${outer.length ? `WHERE ${outer.join(' AND ')}` : ''}
        ORDER BY ${order} LIMIT ${p(s.limit)} OFFSET ${p(s.offset)}`;
      const { results } = await db.prepare(sql).bind(...params).all<ScoredClientRow>();
      return results;
    },

    async searchTemplates(s: { workspaceId: string; terms: string[]; clientId?: string; sort: 'relevance' | 'updated' | '-updated' | 'name'; limit: number; offset: number }): Promise<ScoredTemplateRow[]> {
      const { params, p } = binder();
      const termScores = s.terms.map((term) => {
        const t = p(term);
        return `(CASE WHEN lower(name) = ${t} THEN 100 WHEN instr(lower(name), ${t}) = 1 THEN 80 WHEN instr(lower(name), ${t}) > 0 THEN 60 ELSE 0 END
          + CASE WHEN ${contains(`json_extract(data, '$.description')`, t)} THEN 30 ELSE 0 END
          + CASE WHEN EXISTS (SELECT 1 FROM json_each(templates.data, '$.lineItems') li WHERE ${contains(`json_extract(li.value, '$.description')`, t)}) THEN 15 ELSE 0 END
          + CASE WHEN ${contains(`json_extract(data, '$.notes')`, t)} THEN 10 ELSE 0 END)`;
      });
      const where = [`workspace_id = ${p(s.workspaceId)}`, 'deleted_at IS NULL'];
      if (s.clientId) where.push(`json_extract(data, '$.clientId') = ${p(s.clientId)}`);
      const order = { relevance: 'score DESC, updated_at DESC, id', updated: 'updated_at ASC, id', '-updated': 'updated_at DESC, id', name: 'lower(name) ASC, id' }[s.sort];
      const inner = `SELECT ${TEMPLATE_COLUMNS}, ${termScores.length ? termScores.map((sc, i) => `${sc} AS s${i}`).join(', ') : '0 AS s0'}
        FROM templates WHERE ${where.join(' AND ')}`;
      const outer = termScores.map((_, i) => `s${i} > 0`);
      const score = termScores.length ? termScores.map((_, i) => `s${i}`).join(' + ') : '0';
      const sql = `SELECT ${TEMPLATE_COLUMNS}, (${score}) AS score FROM (${inner}) ${outer.length ? `WHERE ${outer.join(' AND ')}` : ''}
        ORDER BY ${order} LIMIT ${p(s.limit)} OFFSET ${p(s.offset)}`;
      const { results } = await db.prepare(sql).bind(...params).all<ScoredTemplateRow>();
      return results;
    },

    /** Live invoices with this number (case-insensitive), newest first; numbers are not unique, so at most a few. */
    async invoicesByNumber(workspaceId: string, invoiceNumber: string): Promise<InvoiceRow[]> {
      const { results } = await db
        .prepare(`SELECT ${INVOICE_COLUMNS} FROM invoices WHERE workspace_id = ? AND deleted_at IS NULL AND lower(invoice_number) = lower(?) ORDER BY updated_at DESC LIMIT 5`)
        .bind(workspaceId, invoiceNumber)
        .all<InvoiceRow>();
      return results;
    },
  };
}
