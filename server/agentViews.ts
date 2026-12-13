/**
 * Agent-facing views of the API records: compact summaries for lists and
 * search (a few hundred bytes each instead of whole documents), and `appUrl`
 * links on full records. Used by the MCP tools and GET /search; the REST
 * sync feeds keep returning whole documents.
 */
import type { ApiClientRecord, ApiInvoice, ApiTemplate, ClientBrief, InvoiceBrief, RecurringBrief, TemplateBrief } from '../shared/api';
import type { RecurringSchedule } from '../shared/recurring';
import { entityAppUrl } from './appLinks';

export type Detail = 'summary' | 'full';

const withUrl = <T extends object>(value: T, url: string | undefined): T & { appUrl?: string } => (url ? { ...value, appUrl: url } : value);

export function invoiceBrief(inv: ApiInvoice, baseUrl?: string): InvoiceBrief {
  return withUrl(
    {
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      invoiceName: inv.invoiceName ?? null,
      client: inv.toName,
      clientId: inv.clientId ?? null,
      status: inv.status,
      isOverdue: inv.isOverdue,
      daysOverdue: inv.daysOverdue,
      total: inv.total,
      currency: inv.currency,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate || null,
      updatedAt: inv.updatedAt,
      ...(inv.deletedAt ? { deletedAt: inv.deletedAt } : {}),
    },
    inv.deletedAt ? undefined : entityAppUrl(baseUrl, 'invoice', inv.id),
  );
}

export function clientBrief(c: ApiClientRecord, baseUrl?: string): ClientBrief {
  return withUrl(
    {
      id: c.id,
      name: c.name,
      email: c.email,
      archivedAt: c.archivedAt,
      defaultCurrency: c.defaultCurrency,
      paymentTermsDays: c.paymentTermsDays,
      ...(c.invoiceCount === undefined ? {} : { invoiceCount: c.invoiceCount }),
      updatedAt: c.updatedAt,
      ...(c.deletedAt ? { deletedAt: c.deletedAt } : {}),
    },
    c.deletedAt ? undefined : entityAppUrl(baseUrl, 'client', c.id),
  );
}

export function templateBrief(t: ApiTemplate, baseUrl?: string): TemplateBrief {
  return withUrl(
    {
      id: t.id,
      name: t.name,
      description: t.description,
      clientId: t.clientId,
      currency: t.currency,
      lineItemCount: t.lineItems.length,
      archivedAt: t.archivedAt,
      updatedAt: t.updatedAt,
      ...(t.deletedAt ? { deletedAt: t.deletedAt } : {}),
    },
    t.deletedAt ? undefined : entityAppUrl(baseUrl, 'template', t.id),
  );
}

export function recurringBrief(r: RecurringSchedule, baseUrl?: string): RecurringBrief {
  return withUrl(
    {
      id: r.id,
      name: r.name,
      status: r.status,
      summary: r.summary,
      frequency: r.frequency,
      nextRunDate: r.nextRunDate,
      templateId: r.templateId,
      clientId: r.clientId,
      autoAction: r.autoAction,
      runCount: r.runCount,
      lastError: r.lastError ? { code: r.lastError.code, message: r.lastError.message } : null,
      updatedAt: r.updatedAt,
    },
    entityAppUrl(baseUrl, 'recurring', r.id),
  );
}

/** Full records with their `appUrl` (single-item gets and write results). */
export const linkInvoice = (inv: ApiInvoice, baseUrl?: string) => withUrl(inv, inv.deletedAt ? undefined : entityAppUrl(baseUrl, 'invoice', inv.id));
export const linkClient = (c: ApiClientRecord, baseUrl?: string) => withUrl(c, c.deletedAt ? undefined : entityAppUrl(baseUrl, 'client', c.id));
export const linkTemplate = (t: ApiTemplate, baseUrl?: string) => withUrl(t, t.deletedAt ? undefined : entityAppUrl(baseUrl, 'template', t.id));
export const linkRecurring = (r: RecurringSchedule, baseUrl?: string) => withUrl(r, entityAppUrl(baseUrl, 'recurring', r.id));

/**
 * Adds `appUrl` to every record under the well-known keys of a tool result
 * (`invoice`, `invoices`, `client`, …), so each MCP tool does not have to.
 */
export function linkResult<T>(value: T, baseUrl?: string): T {
  if (!baseUrl || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  const apply = (key: string, fn: (v: never, b?: string) => unknown) => {
    const v = out[key];
    if (Array.isArray(v)) out[key] = v.map((item) => (item && typeof item === 'object' && 'id' in item && !('appUrl' in item) ? fn(item as never, baseUrl) : item));
    else if (v && typeof v === 'object' && 'id' in v && !('appUrl' in v)) out[key] = fn(v as never, baseUrl);
  };
  apply('invoice', linkInvoice);
  apply('invoices', linkInvoice);
  apply('client', linkClient);
  apply('clients', linkClient);
  apply('template', linkTemplate);
  apply('templates', linkTemplate);
  const rec = out.recurring;
  if (Array.isArray(rec) || (rec && typeof rec === 'object' && 'id' in rec)) apply('recurring', linkRecurring);
  return out as T;
}
