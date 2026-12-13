/**
 * Plain-language sentences for activity entries ("Billing Assistant marked
 * INV-0007 as paid"). Pure functions; the timeline renders the parts and
 * turns the target into a link. Unknown action codes (from newer servers or
 * features) get a generic sentence instead of failing.
 */
import type { ActivityEntry } from '../../../shared/activity';
import { STATUS_LABELS } from '../../../shared/invoice-status';
import { FIELD_LABELS } from '@/lib/sync/fields';
import { SCOPE_SHORT } from '@/components/agents/scopes';

export type SentencePart = string | { target: true };

export interface DescribedEntry {
  /** "You", the agent's name, or "System". */
  actor: string;
  /** Sentence after the actor; `{ target: true }` marks where the entity label goes. */
  parts: SentencePart[];
  /** Text for the target (label snapshot or a fallback). */
  targetLabel: string | null;
  /** Secondary lines: changed fields, permissions… */
  details: string[];
}

const CLIENT_FIELDS: Record<string, string> = {
  name: 'name',
  email: 'email',
  address: 'address',
  defaultCurrency: 'default currency',
  defaultTaxRate: 'default tax rate',
  paymentTermsDays: 'payment terms',
  notes: 'private notes',
  archivedAt: 'archived',
};

const TEMPLATE_FIELDS: Record<string, string> = {
  name: 'name',
  description: 'description',
  clientId: 'default client',
  lineItems: 'line items',
  taxRate: 'tax rate',
  currency: 'currency',
  notes: 'notes',
  paymentDetails: 'payment details',
  paymentTermsDays: 'payment terms',
  invoiceNamePattern: 'invoice name',
  archivedAt: 'archived',
};

const RECURRING_FIELDS: Record<string, string> = {
  name: 'name',
  templateId: 'template',
  clientId: 'client',
  frequency: 'how often',
  startDate: 'start date',
  timezone: 'time zone',
  endDate: 'end date',
  maxOccurrences: 'number of invoices',
  autoAction: 'what happens to new invoices',
  overrides: 'notes / tax rate overrides',
};

/** Plain words for `recurring.run_failed` reasons. */
const RECURRING_FAILURES: Record<string, string> = {
  template_deleted: 'its template was deleted',
  template_not_found: 'its template does not exist',
  client_deleted: 'its client was deleted',
  validation_failed: 'the invoice would not be valid',
  workspace_suspended: 'the workspace is suspended',
  maintenance: 'the site was in maintenance',
  email_unavailable: 'email sending is not available, so the invoice was created but not emailed',
  email_failed: 'the email could not be sent (the invoice was created as a draft)',
  email_needs_review: 'the invoice needs your review before it is emailed (an agent changed its template, client or sender details)',
  email_address_not_confirmed: 'the client’s email address was added by an agent, so it was not emailed',
  email_no_recipient: 'the client has no usable email address, so it was not emailed',
  email_not_configured: 'email is not set up on this server, so it was not emailed',
  email_rate_limited: 'the email limit was reached; it is emailed later',
  email_account_required: 'emailing needs a signed-in account on this server, so it was not emailed',
  internal_error: 'of a server error',
};

const SETTINGS_FIELDS: Record<string, string> = {
  fromName: 'your name',
  fromEmail: 'your email',
  fromAddress: 'your address',
  paymentDetails: 'payment details',
  notes: 'default notes',
  taxRate: 'default tax rate',
  currency: 'default currency',
};

const INVOICE_FIELDS: Record<string, string> = { ...FIELD_LABELS, sentAt: 'sent date', paidAt: 'payment date' };

/** "dueDate" → "due date" for fields no map knows. */
const humanize = (field: string) => field.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();

export function fieldLabel(entityType: string | undefined, field: string): string {
  const map =
    entityType === 'client'
      ? CLIENT_FIELDS
      : entityType === 'template'
        ? TEMPLATE_FIELDS
        : entityType === 'recurring'
          ? RECURRING_FIELDS
          : entityType === 'settings'
            ? SETTINGS_FIELDS
            : INVOICE_FIELDS;
  return map[field] ?? humanize(field);
}

export function actorName(entry: Pick<ActivityEntry, 'actor'>): string {
  if (entry.actor.type === 'user') return 'You';
  if (entry.actor.type === 'agent') return entry.actor.agentName || 'An agent';
  return 'System';
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function listJoin(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function statusPhrase(to: string): SentencePart[] {
  if (to === 'void') return ['voided ', { target: true }];
  if (to === 'draft') return ['moved ', { target: true }, ' back to draft'];
  return ['marked ', { target: true }, ` as ${STATUS_LABELS[to as keyof typeof STATUS_LABELS]?.toLowerCase() ?? to}`];
}

/** Why an email was not sent (codes from the send endpoint). */
const EMAIL_REASONS: Record<string, string> = {
  provider_auth_failed: 'The server’s email account rejected its API key',
  provider_rejected: 'The email provider refused the message',
  provider_rate_limited: 'The email provider was busy',
  provider_unavailable: 'The email provider had a problem',
  provider_unreachable: 'The email provider could not be reached',
  attachment_too_large: 'The PDF was too large',
  pdf_render_failed: 'The PDF could not be generated',
  agent_recipient_override: 'Agents can only email the client address on the invoice',
  agent_cc_not_allowed: 'Agents can only copy your own email',
  address_not_confirmed_by_user: 'You have not entered or confirmed this address yourself',
  invoice_needs_review: 'An agent changed the sender or payment details; review and approve the invoice first',
};

export function describeEntry(entry: ActivityEntry): DescribedEntry {
  const actor = actorName(entry);
  const c = entry.changes ?? {};
  const type = entry.entity?.type;
  const details: string[] = [];
  const fieldNames = (c.fields ?? []).map((f) => fieldLabel(type, f));
  if (fieldNames.length) details.push(`Changed ${listJoin(fieldNames)}`);
  const scopes = (c.scopes ?? []).map((s) => SCOPE_SHORT[s] ?? s);
  let targetLabel = entry.entity?.label ?? null;
  let parts: SentencePart[];

  switch (entry.action) {
    case 'invoice.created':
      parts = c.status ? ['created ', { target: true }, ` as ${c.status.to}`] : ['created ', { target: true }];
      if (c.template) parts.push(` from the template “${c.template.label ?? 'a template'}”`);
      if (c.duplicateOf) parts.push(` as a copy of ${c.duplicateOf.label ?? 'another invoice'}`);
      if (c.recurring) {
        parts.push(` for the recurring invoice “${c.recurring.label ?? 'a schedule'}”`);
        if (c.trigger === 'run_now') details.push('Created early with “Run now”');
        if (c.skipped) details.push(`${plural(c.skipped, 'missed date')} skipped (only the most recent one is created)`);
      }
      break;
    case 'invoice.updated':
      parts = ['edited ', { target: true }];
      break;
    case 'invoice.status_changed':
      parts = statusPhrase(c.status?.to ?? 'sent');
      if (c.status?.from) details.unshift(`Was ${c.status.from}`);
      break;
    case 'invoice.deleted':
      parts = ['deleted ', { target: true }];
      break;
    case 'invoice.pdf_downloaded':
      parts = ['downloaded the PDF of ', { target: true }];
      break;
    case 'invoice.emailed': {
      const e = c.email;
      parts = ['emailed ', { target: true }, e?.to ? ` to ${e.to}` : ' to the client'];
      if (e?.resend) details.push('Sent again');
      if (c.status?.to === 'sent') details.push('Marked as sent');
      if (e?.cc) details.push(`Copy to ${plural(e.cc, 'more recipient')}`);
      if (c.recurring) details.push(`Automatically, for the recurring invoice “${c.recurring.label ?? 'a schedule'}”`);
      break;
    }
    case 'invoice.email_failed':
      parts = ['could not email ', { target: true }, c.email?.to ? ` to ${c.email.to}` : ''];
      if (c.email?.code) details.push(EMAIL_REASONS[c.email.code] ?? c.email.code);
      if (c.recurring) details.push(`Automatically, for the recurring invoice “${c.recurring.label ?? 'a schedule'}”; it is tried again`);
      break;
    case 'invoice.email_blocked':
      parts = ['was stopped from emailing ', { target: true }, c.email?.to ? ` to ${c.email.to}` : ''];
      if (c.email?.code) details.push(EMAIL_REASONS[c.email.code] ?? c.email.code);
      break;
    case 'invoice.reviewed':
      parts = ['approved the agent-written details of ', { target: true }];
      if (fieldNames.length) details.splice(0, details.length, `Checked ${listJoin(fieldNames)}`);
      break;
    case 'client.reviewed':
      parts = ['confirmed the email address of the client ', { target: true }];
      details.length = 0;
      break;
    case 'client.created':
      parts = ['added the client ', { target: true }];
      break;
    case 'client.updated':
      parts = ['edited the client ', { target: true }];
      break;
    case 'client.archived':
      parts = ['archived the client ', { target: true }];
      break;
    case 'client.unarchived':
      parts = ['restored the archived client ', { target: true }];
      break;
    case 'client.deleted':
      parts = ['deleted the client ', { target: true }];
      break;
    case 'template.created':
    case 'template.updated':
    case 'template.archived':
    case 'template.unarchived':
    case 'template.deleted': {
      const verb = { created: 'added', updated: 'edited', archived: 'archived', unarchived: 'restored', deleted: 'deleted' }[entry.action.slice('template.'.length) as 'created'];
      const what = entry.action === 'template.unarchived' ? 'archived template' : 'template';
      parts = targetLabel ? [`${verb} the ${what} `, { target: true }] : [`${verb} an ${what === 'template' ? 'invoice template' : what}`];
      if (entry.action === 'template.created' && c.fromInvoice) parts.push(` from the invoice ${c.fromInvoice.label ?? ''}`.trimEnd());
      break;
    }
    case 'recurring.created':
      parts = ['set up the recurring invoice ', { target: true }];
      if (c.fields?.includes('status')) details.splice(0, details.length, 'Created paused');
      break;
    case 'recurring.updated':
      parts = ['changed the recurring invoice ', { target: true }];
      break;
    case 'recurring.paused':
      parts = ['paused the recurring invoice ', { target: true }];
      if (c.reason === 'agent_revoked') details.push('Because the agent that set it up or last changed it was disconnected');
      break;
    case 'recurring.resumed':
      parts = ['resumed the recurring invoice ', { target: true }];
      if (c.skipped) details.push(`${plural(c.skipped, 'missed date')} skipped (only the most recent one is created)`);
      break;
    case 'recurring.ended':
      parts = ['ended the recurring invoice ', { target: true }, ': no dates left'];
      break;
    case 'recurring.deleted':
      parts = ['deleted the recurring invoice ', { target: true }];
      break;
    case 'recurring.email_approved':
      parts = ['re-approved automatic emailing for the recurring invoice ', { target: true }];
      break;
    case 'recurring.run_failed': {
      parts = ['could not create an invoice for the recurring invoice ', { target: true }];
      details.push(`Because ${RECURRING_FAILURES[c.reason ?? ''] ?? (c.reason ? c.reason.replace(/_/g, ' ') : 'of an error')}`);
      if (c.period) details.push(`For the date ${c.period}`);
      const attempts = c.counts?.attempts;
      if (attempts && attempts > 1) details.push(`Tried ${attempts} times`);
      break;
    }
    case 'settings.updated':
      parts = ['changed the default settings'];
      targetLabel = null;
      break;
    case 'agent.approved':
      parts = ['approved the agent ', { target: true }];
      if (scopes.length) details.push(`Permissions: ${scopes.join(', ')}`);
      break;
    case 'agent.denied':
      parts = ['denied the agent ', { target: true }];
      break;
    case 'agent.registered':
      parts = ['connected and received its API key'];
      targetLabel = null;
      if (scopes.length) details.push(`Permissions: ${scopes.join(', ')}`);
      break;
    case 'agent.revoked':
      parts = ['revoked access for ', { target: true }];
      break;
    case 'agent.disconnected':
      parts = ['disconnected itself (revoked its own access)'];
      targetLabel = null;
      break;
    case 'agent.revoked_key_used':
      parts = ['tried to use its revoked key (refused)'];
      targetLabel = null;
      break;
    case 'agent.oauth_authorized': {
      parts = ['authorized the app ', { target: true }, ' (OAuth)'];
      if (scopes.length) details.push(`Permissions: ${scopes.join(', ')}`);
      const unticked = (c.requestedScopes ?? []).filter((s) => !(c.scopes ?? []).includes(s));
      if (unticked.length) details.push(`Not granted: ${unticked.map((s) => SCOPE_SHORT[s] ?? s).join(', ')}`);
      break;
    }
    case 'agent.oauth_denied':
      parts = ['denied the app ', { target: true }, ' (OAuth)'];
      break;
    case 'agent.oauth_connected':
      parts = ['connected with OAuth'];
      targetLabel = null;
      if (scopes.length) details.push(`Permissions: ${scopes.join(', ')}`);
      break;
    case 'agent.oauth_scopes_changed': {
      parts = ['was re-authorized with different permissions'];
      targetLabel = null;
      if (scopes.length) details.push(`Permissions: ${scopes.join(', ')}`);
      const before = (c.previousScopes ?? []).map((s) => SCOPE_SHORT[s] ?? s);
      details.push(`Before: ${before.length ? before.join(', ') : 'none'}`);
      break;
    }
    case 'agent.oauth_reuse_detected':
      parts = ['revoked an OAuth session of ', { target: true }, ': a single-use credential was used twice'];
      details.push(
        `A ${c.credential === 'authorization_code' ? 'sign-in code' : 'refresh token'} was presented again, which can mean it was copied. The app has to be authorized again.`,
      );
      break;
    case 'sync.bulk_upload': {
      const counts = c.counts ?? {};
      const items = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => plural(n, k === 'invoices' ? 'invoice' : k === 'clients' ? 'client' : k === 'templates' ? 'template' : k.replace(/s$/, '')));
      parts = [`uploaded ${items.length ? listJoin(items) : 'local data'} to the cloud workspace`];
      targetLabel = null;
      break;
    }
    case 'account.workspace_created':
      parts = ['created this cloud workspace with your account'];
      targetLabel = null;
      break;
    case 'account.workspace_claimed':
      parts = ['added this workspace to your account'];
      targetLabel = null;
      break;
    case 'account.device_signed_in':
      parts = ['signed in on ', { target: true }];
      break;
    case 'account.device_revoked':
      parts = ['signed out ', { target: true }];
      break;
    case 'account.signed_out_other_devices':
    case 'account.signed_out_everywhere': {
      const n = c.counts?.devices;
      parts = [entry.action === 'account.signed_out_everywhere' ? 'signed out everywhere' : 'signed out all other devices'];
      targetLabel = null;
      if (n !== undefined) details.push(`${plural(n, 'device')} signed out`);
      break;
    }
    case 'account.recovery_key_created':
      parts = ['created a recovery key'];
      targetLabel = null;
      break;
    case 'account.recovery_key_rotated':
      parts = ['replaced the recovery key (the old one no longer works)'];
      targetLabel = null;
      break;
    case 'account.recovery_key_disabled':
      parts = ['turned off the recovery key'];
      targetLabel = null;
      break;
    case 'account.deleted':
      parts = ['deleted your account; this workspace was kept with a new recovery key'];
      targetLabel = null;
      break;
    case 'account.disabled':
      parts = ['disabled your account on behalf of the site operator; its devices were signed out'];
      targetLabel = null;
      break;
    case 'approval.requested':
      parts = ['asked for your approval: ', { target: true }];
      break;
    case 'approval.approved':
      parts = ['approved the request ', { target: true }];
      if (c.approval?.requestedBy) details.push(`Requested by ${c.approval.requestedBy}`);
      break;
    case 'approval.denied':
      parts = ['denied the request ', { target: true }];
      if (c.approval?.requestedBy) details.push(`Requested by ${c.approval.requestedBy}`);
      break;
    case 'approval.failed':
      parts = ['approved the request ', { target: true }, ', but it could not be carried out'];
      if (c.reason) details.push(`Because: ${EMAIL_REASONS[c.reason] ?? c.reason.replace(/_/g, ' ')}`);
      break;
    case 'approval.expired':
      parts = ['marked the request ', { target: true }, ' as expired (nobody decided within 7 days)'];
      break;
    case 'approval.cancelled':
      parts = ['cancelled the request ', { target: true }];
      break;
    case 'agent.scopes_granted': {
      parts = ['gave ', { target: true }, ' more permissions'];
      const before = (c.previousScopes ?? []).map((s) => SCOPE_SHORT[s] ?? s);
      details.length = 0;
      if (scopes.length) details.push(`Added: ${scopes.join(', ')}`);
      details.push(`Before: ${before.length ? before.join(', ') : 'none'}`);
      break;
    }
    default:
      parts = entry.entity ? [`${entry.action} on `, { target: true }] : [entry.action];
  }
  // An action carried out on the user's approval names the agent that asked for it.
  if (c.approval?.requestedBy && !entry.action.startsWith('approval.')) details.push(`Requested by ${c.approval.requestedBy}, approved by you`);
  if (parts.some((p) => typeof p !== 'string') && !targetLabel) {
    targetLabel = entry.entity?.type === 'invoice' ? 'an invoice' : entry.entity?.type === 'client' ? 'a client' : entry.entity?.type === 'template' ? 'a template' : entry.entity?.type === 'recurring' ? 'a schedule' : entry.entity?.type === 'agent' || entry.entity?.type === 'agent_registration' ? 'an agent' : entry.entity?.type === 'oauth_client' ? 'an app' : entry.entity?.type === 'device' ? 'a device' : entry.entity?.type === 'approval' ? 'an approval request' : 'an item';
  }
  if (c.theme && entry.action === 'invoice.pdf_downloaded') details.push(`${c.theme === 'light' ? 'Light' : 'Dark'} theme`);
  return { actor, parts, targetLabel, details };
}

/** The sentence without its subject ("marked INV-0007 as paid"). */
export function predicateOf(entry: ActivityEntry): string {
  const d = describeEntry(entry);
  return d.parts.map((p) => (typeof p === 'string' ? p : d.targetLabel)).join('');
}

/** The whole sentence as plain text (for tests, titles and screen readers). */
export function sentenceOf(entry: ActivityEntry): string {
  return `${actorName(entry)} ${predicateOf(entry)}`;
}

export function sourceLabel(entry: Pick<ActivityEntry, 'source' | 'tool'>): string | null {
  if (entry.source === 'mcp') return entry.tool ? `MCP · ${entry.tool}` : 'MCP';
  if (entry.source === 'rest') return null;
  return 'System';
}
