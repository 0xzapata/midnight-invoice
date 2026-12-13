/**
 * Midnight Invoice HTTP API contract (v1), shared by the Worker and the
 * browser app. See AGENT_API.md and GET /api/v1/openapi.json.
 */
import type { Actor, Invoice } from './types/invoice';
import type { DefaultSettings } from './settings';
import type { Client } from './types/client';
import type { InvoiceTemplate } from './types/template';
import type { InvoiceStatus, InvoiceSummary } from './invoice-status';
import type { RecurringAutoAction, RecurringFrequency, RecurringSchedule } from './recurring';
export type { ActivityAction, ActivityActor, ActivityChanges, ActivityEntry, ActivityEntityType, ActivitySource, ListActivityResponse } from './activity';
export type {
  ApprovalKind,
  ApprovalPreview,
  ApprovalReason,
  ApprovalRequest,
  ApprovalResponse,
  ApprovalResult,
  ApprovalStatus,
  ApprovalWithPreview,
  ApproveApprovalRequest,
  CreateApprovalRequest,
  EmailBlocker,
  EmailPreviewResponse,
  ListApprovalsResponse,
  PendingApprovalResponse,
} from './approvals';

export const API_BASE_PATH = '/api/v1';
export const MCP_PATH = '/api/mcp';

/** Permissions an agent can be granted. A workspace token implicitly has all of them. */
export const SCOPES = [
  'invoices:read',
  'invoices:write',
  'invoices:delete',
  'settings:read',
  'settings:write',
  'clients:read',
  'clients:write',
  'templates:read',
  'templates:write',
  'activity:read',
  'invoices:send',
  'recurring:read',
  'recurring:write',
] as const;
export type Scope = (typeof SCOPES)[number];

export const SCOPE_DESCRIPTIONS: Record<Scope, string> = {
  'invoices:read': 'List and read invoices, next invoice number, download PDFs',
  'invoices:write': 'Create and update invoices, including status changes (mark sent, paid or void)',
  'invoices:delete': 'Delete invoices',
  'settings:read': 'Read the default sender settings',
  'settings:write':
    'Change the default currency, tax rate and notes. Changes to the sender name, email, address or payment details are only proposed: the user approves them in the app',
  'clients:read': 'List, search and read saved clients; bill invoices to a saved client (clientId)',
  'clients:write': 'Create, update, archive and delete saved clients (never changes existing invoices)',
  'templates:read': 'List and read invoice templates; with invoices:write, create invoices from a template',
  'templates:write': 'Create, update, archive and delete invoice templates (never changes existing invoices)',
  'activity:read': "Read this agent's own entries in the workspace activity log (never other agents' or the user's)",
  'invoices:send': 'Email invoices (PDF attached) to the client on file; sending a draft marks it sent',
  'recurring:read': 'List and read recurring invoice schedules, their upcoming dates and generated-invoice history',
  'recurring:write':
    'Create, update, pause, resume, run and delete recurring invoice schedules (creating, changing, resuming or running one also needs invoices:write and templates:read, plus clients:read for a client). Never automatic emailing: only the user can turn that on',
};

/** Credential prefixes (all secrets are 256-bit random, base64url). */
export const TOKEN_PREFIX = {
  workspace: 'mi_ws_',
  deviceCode: 'mi_dc_',
  agentKey: 'mi_agent_',
} as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ApiErrorCode =
  | 'bad_request'
  | 'invalid_json'
  | 'validation_failed'
  | 'invalid_scope'
  | 'unauthorized'
  | 'forbidden'
  | 'insufficient_scope'
  | 'not_found'
  | 'conflict'
  | 'gone'
  | 'precondition_failed'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'method_not_allowed'
  | 'rate_limited'
  | 'internal_error'
  // Device-flow errors (POST /agents/token), named as in RFC 8628 / RFC 6749
  | 'authorization_pending'
  | 'slow_down'
  | 'access_denied'
  | 'expired_token'
  | 'invalid_grant'
  // Invoice status change not allowed from the current status (HTTP 409)
  | 'invalid_status_transition'
  // Recurring invoices: a per-workspace limit was reached (HTTP 409); generation is switched off (HTTP 503)
  | 'limit_reached'
  | 'recurring_disabled'
  // Set by the site operator (operator console)
  | 'maintenance'
  | 'workspace_suspended'
  | 'registration_closed'
  // New workspaces require a signed-in account (operator setting, see user accounts)
  | 'account_required'
  // Sending invoices by email (POST /invoices/:id/send)
  | 'email_not_configured'
  | 'email_send_failed'
  | 'recipient_not_allowed'
  | 'invoice_needs_review'
  | 'account_required_for_email'
  | 'idempotency_conflict'
  // Approval requests (agent requests, user approves): this agent has too many open requests (HTTP 429)
  | 'approval_limit_reached';

/**
 * Header (REST) / `idempotencyKey` argument (MCP) that makes create requests
 * safe to retry: a replay within 24 h returns the original result; the same
 * key with a different request → 409 idempotency_conflict. Keys starting
 * with `internal:` are reserved for the server.
 */
export const IDEMPOTENCY = { header: 'Idempotency-Key', ttlHours: 24, maxKeyLength: 255, reservedPrefix: 'internal:' } as const;

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: unknown;
    /** What the agent should do now, in one sentence (server/errorHints.ts). */
    next?: string;
    /** App page where the user sees or must act on this (absolute URL). */
    appUrl?: string;
    /** Seconds to wait before retrying (rate limits, maintenance, in-progress requests). */
    retryAfter?: number;
    /** `insufficient_scope`: the scopes this request needs; the user must re-authorise the agent with them. */
    requiredScopes?: string[];
  };
}

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export interface Workspace {
  id: string;
  createdAt: string;
}

/** POST /api/v1/workspaces → 201 */
export interface CreateWorkspaceResponse {
  workspace: Workspace;
  /** Workspace token (`mi_ws_…`). Shown once; only its SHA-256 hash is stored. */
  token: string;
}

/** GET /api/v1/workspace */
export interface GetWorkspaceResponse {
  workspace: Workspace;
}

// ---------------------------------------------------------------------------
// Agents (device-authorization flow)
// ---------------------------------------------------------------------------

/** POST /api/v1/agents/register request */
export interface RegisterAgentRequest {
  name: string;
  description?: string;
  scopes: Scope[];
}

/** POST /api/v1/agents/register → 201 */
export interface RegisterAgentResponse {
  registration_id: string;
  /** Secret the agent polls with (`mi_dc_…`). */
  device_code: string;
  /** Short code the user confirms, e.g. "WXYZ-2345". */
  user_code: string;
  verification_url: string;
  verification_url_complete: string;
  expires_in: number;
  interval: number;
}

/** GET /api/v1/agents/registrations/:user_code */
export interface AgentRegistrationPreview {
  registration: {
    id: string;
    userCode: string;
    name: string;
    description: string | null;
    requestedScopes: Scope[];
    createdAt: string;
    expiresAt: string;
  };
}

/** POST /api/v1/agents/registrations/:user_code/approve request (optional body) */
export interface ApproveAgentRequest {
  /** Subset of the requested scopes. Defaults to all requested scopes. */
  scopes?: Scope[];
}

/** POST …/approve → 200 */
export interface ApproveAgentResponse {
  registration: { id: string; status: 'approved'; scopes: Scope[] };
}

/** POST …/deny → 200 */
export interface DenyAgentResponse {
  registration: { id: string; status: 'denied' };
}

/** POST /api/v1/agents/token request */
export interface AgentTokenRequest {
  device_code: string;
}

/** POST /api/v1/agents/token → 200 (exactly once per device_code) */
export interface AgentTokenResponse {
  /** Agent API key (`mi_agent_…`). Returned exactly once. */
  api_key: string;
  token_type: 'Bearer';
  agent: {
    id: string;
    name: string;
    scopes: Scope[];
    workspace_id: string;
  };
}

/** Item of GET /api/v1/agents */
export interface AgentSummary {
  id: string;
  name: string;
  description: string | null;
  scopes: Scope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** How the agent connected: an API key (device flow) or OAuth (MCP clients). */
  connection?: 'api_key' | 'oauth';
}

export interface ListAgentsResponse {
  agents: AgentSummary[];
}

/** GET /api/v1/agents/me (API keys; MCP `get_my_access` returns the same for every credential) */
export interface AgentMeResponse {
  agent: {
    id: string;
    name: string;
    description: string | null;
    scopes: Scope[];
    workspace_id: string;
    createdAt: string;
  };
  /** What this credential may do and what it may not (same as MCP `get_my_access`). */
  access: AgentAccess;
}

/** Who the caller is, what it may do, what it lacks and the limits it is subject to (MCP `get_my_access`, GET /agents/me). */
export interface AgentAccess {
  principal: 'agent' | 'user';
  /** How the agent connected: an API key (device flow) or OAuth (MCP clients); null for the workspace token. */
  connection: 'api_key' | 'oauth' | null;
  agent: { id: string; name: string; description: string | null; createdAt: string } | null;
  workspaceId: string;
  scopes: { scope: Scope; description: string }[];
  /** Scopes this credential does not have: the user must re-authorise the agent to add one (never granted silently). */
  missingScopes: { scope: Scope; description: string }[];
  /** MCP only: tools hidden from tools/list because a scope is missing. */
  lockedTools?: { name: string; requiredScopes: Scope[] }[];
  /** True on POST /api/mcp/readonly: only read tools are offered, whatever the grant. */
  readOnly?: boolean;
  email: {
    /** Whether this server can send email at all. */
    configured: boolean;
    /** Whether this credential may send (invoices:send) and the workspace is allowed to. */
    canSend: boolean;
    /** Caps that apply to this credential's sends (recipients, to + cc, per window). */
    limits: { perInvoiceCooldownMinutes: number; workspaceHourly: number; workspaceDaily: number; agentHourly: number | null; agentDaily: number | null };
    /** Recipients this agent already sent to in the current hour / UTC day (null for the workspace token). */
    used: { agentHour: number; agentDay: number } | null;
  };
  /** Actions that need the user's approval whatever the scopes (they answer `pending_approval`). */
  userDecisions: string;
  /** App pages to give the user. */
  links: { app: string; agents: string; activity: string; settings: string; approvals: string; mcp: string; mcpReadOnly: string; openapi: string };
}

/** GET /api/v1/agents/me/reviews (MCP `list_pending_reviews`): this agent's invoices waiting for the user's review. Read-only; approving stays in the app. */
export interface PendingReviewsResponse {
  invoices: {
    id: string;
    invoiceNumber: string;
    /** Names only (fromName, fromEmail, paymentDetails); never values. */
    fields: ('fromName' | 'fromEmail' | 'paymentDetails')[];
    appUrl?: string;
  }[];
  /** Where the user reviews; recipient addresses are not reported here (a send to one the user never entered answers recipient_not_allowed). */
  note: string;
}

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

/** An invoice as returned by the API: the app's Invoice plus server metadata and totals. */
export interface ApiInvoice extends Invoice {
  updatedAt: string;
  deletedAt: string | null;
  revision: number;
  createdBy: Actor;
  updatedBy: Actor;
  subtotal: number;
  taxAmount: number;
  total: number;
  /** Stored status; invoices saved before statuses existed read as `draft`. */
  status: InvoiceStatus;
  sentAt: string | null;
  paidAt: string | null;
  /** Derived: status `sent` and dueDate before today (UTC). Never stored. */
  isOverdue: boolean;
  /** Derived: whole days past dueDate (0 unless overdue). */
  daysOverdue: number;
}

/** `status` filter values of GET /invoices: the stored statuses plus the virtual `overdue`. */
export type InvoiceStatusFilter = InvoiceStatus | 'overdue';

/** GET /api/v1/invoices/summary (amounts grouped by currency, never summed across currencies). */
export type InvoiceSummaryResponse = InvoiceSummary;

/** POST /api/v1/invoices/:id/mark-paid (optional body) */
export interface MarkPaidRequest {
  /** Payment date, YYYY-MM-DD. Defaults to today (UTC). */
  paidAt?: string;
}

/** POST /api/v1/invoices/:id/mark-sent (optional body) */
export interface MarkSentRequest {
  /** Date sent, YYYY-MM-DD. Defaults to the existing sentAt, else today (UTC). */
  sentAt?: string;
}

// ---------------------------------------------------------------------------
// Agent-facing views (MCP results, GET /search)
// ---------------------------------------------------------------------------

/** Compact invoice for lists and search (`detail: "full"` returns whole invoices). */
export interface InvoiceBrief {
  id: string;
  invoiceNumber: string;
  invoiceName: string | null;
  /** Bill To name (toName). */
  client: string;
  clientId: string | null;
  status: InvoiceStatus;
  isOverdue: boolean;
  daysOverdue: number;
  total: number;
  currency: string;
  issueDate: string;
  dueDate: string | null;
  updatedAt: string;
  deletedAt?: string;
  /** Page of the invoice in the web app. */
  appUrl?: string;
}

export interface ClientBrief {
  id: string;
  name: string;
  email: string;
  archivedAt: string | null;
  defaultCurrency: string | null;
  paymentTermsDays: number | null;
  invoiceCount?: number;
  updatedAt: string;
  deletedAt?: string;
  appUrl?: string;
}

export interface TemplateBrief {
  id: string;
  name: string;
  description: string;
  clientId: string | null;
  currency: string | null;
  lineItemCount: number;
  archivedAt: string | null;
  updatedAt: string;
  deletedAt?: string;
  appUrl?: string;
}

export interface RecurringBrief {
  id: string;
  name: string;
  status: RecurringSchedule['status'];
  summary: string;
  frequency: RecurringFrequency;
  nextRunDate: string | null;
  templateId: string;
  clientId: string | null;
  autoAction: RecurringAutoAction;
  runCount: number;
  lastError: { code: string; message: string } | null;
  updatedAt: string;
  appUrl?: string;
}

export type SearchResultType = 'invoice' | 'client' | 'template';
export type SearchSort = 'relevance' | 'issue_date' | '-issue_date' | 'due_date' | '-due_date' | 'total' | '-total' | 'updated' | '-updated';

/** One hit of GET /api/v1/search (MCP `search`): ranked, compact, with an app link. */
export type SearchResult =
  | ({ type: 'invoice'; score: number; matched: string[] } & InvoiceBrief)
  | ({ type: 'client'; score: number; matched: string[] } & ClientBrief)
  | ({ type: 'template'; score: number; matched: string[] } & TemplateBrief);

export interface SearchResponse {
  results: SearchResult[];
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** True when more results exist than this page holds. */
  truncated: boolean;
  /** Types that were asked for (or implied) but not searched because a read scope is missing. */
  skipped: { type: SearchResultType; requiredScope: Scope }[];
}

/** GET /api/v1/currencies */
export interface ListCurrenciesResponse {
  currencies: { code: string; name: string; symbol: string }[];
}

/** POST /api/v1/templates/:id/preview: what instantiating the template would create, without saving anything. */
export interface TemplatePreviewResponse {
  template: { id: string; name: string; revision: number };
  /** The invoice as it would be created now (invoiceNumber: the one it would get now). */
  invoice: Omit<InvoiceInput, 'lineItems'> & { lineItems: { id: string; description: string; quantity: number; price: number }[]; subtotal: number; taxAmount: number; total: number };
  placeholders: { unknown: string[]; unresolved: string[]; available: { name: string; description: string; example: string }[] };
  warnings: string[];
}

/** GET /api/v1/templates/placeholders */
export interface TemplatePlaceholdersResponse {
  placeholders: { name: string; description: string; example: string }[];
}

/** POST /api/v1/recurring/preview: an unsaved schedule's upcoming dates and first invoice. */
export interface RecurringDraftPreviewResponse {
  schedule: { summary: string; status: 'active' | 'ended'; nextRunDate: string | null };
  upcoming: string[];
  nextInvoice: RecurringPreviewResponse['nextInvoice'];
  placeholders: { unknown: string[]; unresolved: string[] };
  warnings: string[];
  problem: { code: string; message: string } | null;
}

/** POST /api/v1/clients/import-from-invoices */
export interface ImportClientsResponse {
  /** Clients created (empty with dry_run). */
  clients: ApiClientRecord[];
  /** The Bill To parties imported (or, with dry_run, that would be imported). */
  candidates: { name: string; email: string; address: string }[];
  /** Distinct Bill To parties that already match a saved client (same normalised name + email). */
  skippedExisting: number;
  dryRun: boolean;
  /** More distinct parties exist than one call imports (call again). */
  truncated: boolean;
}

/** GET /api/v1/invoices */
export interface ListInvoicesResponse {
  invoices: ApiInvoice[];
  /**
   * Server time at which this listing was taken. When `hasMore` is false, pass
   * it as `updated_since` on the next sync to receive every later change.
   */
  syncedAt: string;
  hasMore: boolean;
  /** Present when `hasMore`: query parameters for the next page. */
  next: { updated_since: string; after_id: string } | null;
}

export interface InvoiceResponse {
  invoice: ApiInvoice;
}

/** GET /api/v1/invoices/next-number */
export interface NextInvoiceNumberResponse {
  invoiceNumber: string;
}

/**
 * Body of POST /api/v1/invoices and PUT /api/v1/invoices/:id. Every field the
 * Invoice has, all optional except `lineItems` and `toName` (which may be
 * omitted when `clientId` is given: the client fills it); missing sender
 * fields, currency, tax rate and payment details come from workspace settings,
 * `issueDate` defaults to today (UTC), line-item ids are generated, and a
 * missing `invoiceNumber` is allocated atomically (INV-0001, INV-0002, …).
 * Server-managed fields (revision, updatedAt, totals, createdBy…) are ignored.
 */
export interface InvoiceInput {
  invoiceNumber?: string;
  invoiceName?: string;
  issueDate?: string;
  dueDate?: string;
  fromName?: string;
  fromAddress?: string;
  fromEmail?: string;
  toName?: string;
  toAddress?: string;
  toEmail?: string;
  lineItems: { id?: string; description: string; quantity: number; price: number }[];
  taxRate?: number;
  notes?: string;
  paymentDetails?: string;
  currency?: string;
  /**
   * Status (default `draft` on create; omitted on PUT/PATCH = unchanged).
   * PATCH enforces the transition rules; PUT (full replace, used by sync) accepts any status.
   * sentAt/paidAt (YYYY-MM-DD) default to today when the status needs them.
   */
  status?: InvoiceStatus;
  sentAt?: string | null;
  paidAt?: string | null;
  /** PUT only: preserved when the PUT creates the invoice (browser sync). */
  createdAt?: string;
  /**
   * Bill to a saved client (requires `clients:read` when it is set or changed).
   * Omitted to-fields are filled from the client; see AGENT_API.md "Billing a
   * saved client" for the defaults order. `null` unlinks (PATCH).
   */
  clientId?: string | null;
  /**
   * The template the invoice was created from: a reference only (set by
   * POST /templates/:id/instantiate and kept by sync; never applies the
   * template). `null` clears it (PATCH).
   */
  templateId?: string | null;
  /** The recurring schedule that generated the invoice: a reference only (set by the generator, kept by sync). */
  recurringId?: string | null;
}

/** Body of PATCH /api/v1/invoices/:id — any subset of fields; lineItems replaces the whole list. */
export type InvoicePatch = Partial<Omit<InvoiceInput, 'createdAt'>>;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface SettingsResponse {
  settings: DefaultSettings;
  /** Null until settings are first saved (defaults are returned). */
  updatedAt: string | null;
}

export type PutSettingsRequest = DefaultSettings;

/**
 * Body of PATCH /api/v1/settings — any subset. Agents need `settings:write`
 * and may change currency, taxRate and notes directly; a change to fromName,
 * fromEmail, fromAddress or paymentDetails becomes an approval request (202
 * pending_approval) and nothing is written until the user approves it.
 */
export type PatchSettingsRequest = Partial<DefaultSettings>;

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

export interface HealthResponse {
  status: 'ok';
  time: string;
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

/** A saved client as returned by the API: the app's Client plus server metadata. */
export interface ApiClientRecord extends Client {
  defaultCurrency: string | null;
  defaultTaxRate: number | null;
  paymentTermsDays: number | null;
  notes: string;
  archivedAt: string | null;
  updatedAt: string;
  deletedAt: string | null;
  revision: number;
  createdBy: Actor;
  updatedBy: Actor;
  /** Live invoices that reference this client. Only present for credentials with `invoices:read`. */
  invoiceCount?: number;
}

/** GET /api/v1/clients (same paging and sync contract as GET /invoices). */
export interface ListClientsResponse {
  clients: ApiClientRecord[];
  syncedAt: string;
  hasMore: boolean;
  next: { updated_since: string; after_id: string } | null;
}

export interface ClientResponse {
  client: ApiClientRecord;
}

/** Body of POST /api/v1/clients and PUT /api/v1/clients/:id. Only `name` is required. */
export interface ClientInput {
  name: string;
  email?: string;
  address?: string;
  defaultCurrency?: string | null;
  defaultTaxRate?: number | null;
  paymentTermsDays?: number | null;
  notes?: string;
  /** ISO timestamp to archive, null to unarchive. */
  archivedAt?: string | null;
  /** PUT only: preserved when the PUT creates the client (browser sync). */
  createdAt?: string;
}

/** Body of PATCH /api/v1/clients/:id — any subset of fields. */
export type ClientPatch = Partial<Omit<ClientInput, 'createdAt'>>;

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

/** An invoice template as returned by the API: the app's InvoiceTemplate plus server metadata. */
export interface ApiTemplate extends InvoiceTemplate {
  updatedAt: string;
  deletedAt: string | null;
  revision: number;
  createdBy: Actor;
  updatedBy: Actor;
}

/** GET /api/v1/templates (same paging and sync contract as GET /invoices). */
export interface ListTemplatesResponse {
  templates: ApiTemplate[];
  syncedAt: string;
  hasMore: boolean;
  next: { updated_since: string; after_id: string } | null;
}

export interface TemplateResponse {
  template: ApiTemplate;
}

/** Body of POST /api/v1/templates and PUT /api/v1/templates/:id. Only `name` is required. */
export interface TemplateInput {
  name: string;
  description?: string;
  /** Default saved client (requires clients:read when set or changed). */
  clientId?: string | null;
  /** Line ids are generated when omitted. Descriptions may contain placeholders. */
  lineItems?: { id?: string; description: string; quantity: number; price: number }[];
  taxRate?: number | null;
  currency?: string | null;
  notes?: string;
  paymentDetails?: string;
  paymentTermsDays?: number | null;
  invoiceNamePattern?: string;
  /** ISO timestamp to archive, null to unarchive. */
  archivedAt?: string | null;
  /** PUT only: preserved when the PUT creates the template (browser sync). */
  createdAt?: string;
}

/** Body of PATCH /api/v1/templates/:id — any subset; lineItems replaces the list. */
export type TemplatePatch = Partial<Omit<TemplateInput, 'createdAt'>>;

/**
 * Body of POST /api/v1/templates/:id/instantiate (optional). Any InvoiceInput
 * field except status/sentAt/paidAt/createdAt/templateId; each one given wins
 * over the template. `clientId: null` bills no saved client.
 */
export type InstantiateTemplateRequest = Partial<Omit<InvoiceInput, 'status' | 'sentAt' | 'paidAt' | 'createdAt' | 'templateId'>>;

/** POST /api/v1/templates/:id/instantiate → 201 */
export interface InstantiateTemplateResponse {
  /** The new draft invoice (independent of the template; records templateId). */
  invoice: ApiInvoice;
  template: { id: string; name: string; revision: number };
  placeholders: {
    /** `{{names}}` that are not placeholders; left in the text as typed. */
    unknown: string[];
    /** Known placeholders without a value (e.g. client_name with no client); left in the text. */
    unresolved: string[];
  };
  /** Human-readable notes, e.g. the template's client was deleted and was not used. */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Email (POST /invoices/:id/send, GET /invoices/:id/emails)
// ---------------------------------------------------------------------------

export type EmailStatus = 'queued' | 'sent' | 'failed';

/** One send attempt of an invoice (newest first in GET /invoices/:id/emails). */
export interface InvoiceEmail {
  id: string;
  invoiceId: string;
  to: string;
  cc: string[];
  subject: string;
  status: EmailStatus;
  /** Set when status is `failed`. */
  error: { code: string; message: string } | null;
  sentBy: Actor;
  /** True when this send moved the invoice from draft to sent. */
  statusChanged: boolean;
  createdAt: string;
  sentAt: string | null;
}

/**
 * Body of POST /api/v1/invoices/:id/send (all optional). Send an
 * `Idempotency-Key` header to make retries safe.
 */
export interface SendInvoiceEmailRequest {
  /** Recipient. Defaults to the invoice's toEmail. Agents may only use the invoice's toEmail. */
  to?: string;
  /** Extra recipients (workspace token only, max 3). Agents may only cc the workspace's own fromEmail. */
  cc?: string[];
  /** Shortcut for cc = [the workspace's fromEmail]. */
  ccMe?: boolean;
  /** Plain text, one line, max 200 characters. Defaults to "Invoice <number> from <sender>". */
  subject?: string;
  /** Plain text (no HTML), max 2000 characters; replaces the default greeting. */
  message?: string;
  /** Colour theme of the attached PDF. Defaults to the server setting (light). */
  theme?: 'light' | 'dark';
}

/** POST /api/v1/invoices/:id/send → 200 */
export interface SendInvoiceEmailResponse {
  email: InvoiceEmail;
  invoice: ApiInvoice;
  /** True when the invoice was a draft and is now `sent` (sentAt = today, UTC). */
  statusChanged: boolean;
  /** True when this answer replays an earlier request with the same Idempotency-Key (nothing was sent again). */
  replayed: boolean;
}

/** GET /api/v1/invoices/:id/emails */
export interface ListInvoiceEmailsResponse {
  emails: InvoiceEmail[];
  /** Whether this server can send email right now, and how. */
  delivery: {
    configured: boolean;
    /** Sending address (fixed by the server), e.g. invoices@mail.example.org; null when not set. */
    fromAddress: string | null;
    /** Service name in the From display name: recipients see "<invoice fromName> via <fromName>". */
    fromName: string;
    pdfTheme: 'light' | 'dark';
    /** True when this workspace cannot send because the server only lets signed-in accounts send (403 account_required_for_email). */
    accountRequired: boolean;
    /** Minimum minutes between two sends of the same invoice. */
    cooldownMinutes: number;
  };
}

// ---------------------------------------------------------------------------
// Needs your review (workspace / device token only)
// ---------------------------------------------------------------------------

/** Fields an agent can write that the user must confirm before agents (or automatic emails) use them. */
export type ReviewField = 'fromName' | 'fromEmail' | 'paymentDetails' | 'toEmail';

/** GET /api/v1/reviews: agent-written data the user has not confirmed (newest first, at most 200 of each). */
export interface ListReviewsResponse {
  invoices: {
    id: string;
    invoiceNumber: string;
    /** Send it as If-Match to POST /invoices/:id/review. */
    revision: number;
    /** The agent that last changed these fields, when known. */
    agentName: string | null;
    /** Each field that needs review: its current value and, when an agent changed it, the value before. */
    fields: { field: ReviewField; value: string; previous: string | null }[];
  }[];
  /** Clients whose email address the user never entered (an agent wrote it). */
  clients: { id: string; name: string; email: string; revision: number; agentName: string | null }[];
}

/** POST /api/v1/invoices/:id/review → 200 */
export interface ReviewInvoiceResponse {
  invoice: ApiInvoice;
  /** The fields this review approved (empty when nothing needed it). */
  approved: ReviewField[];
}

/** POST /api/v1/clients/:id/review → 200 */
export interface ReviewClientResponse {
  client: ApiClientRecord;
  /** False when the address was already confirmed. */
  confirmed: boolean;
}

// ---------------------------------------------------------------------------
// Recurring invoices (types and calendar rules: shared/recurring.ts)
// ---------------------------------------------------------------------------

export type {
  RecurringAutoAction,
  RecurringError,
  RecurringFrequency,
  RecurringOverrides,
  RecurringSchedule,
  RecurringScheduleConfig,
  RecurringStatus,
} from './recurring';

/** GET /api/v1/recurring */
export interface ListRecurringResponse {
  recurring: RecurringSchedule[];
  /** Whether the `send_email` auto action can be turned on (email set up on this server), and why not. */
  email: { configured: boolean; reason: string | null };
}

export interface RecurringResponse {
  recurring: RecurringSchedule;
}

/** Body of POST /api/v1/recurring and PUT /api/v1/recurring/:id. */
export interface RecurringInput {
  name: string;
  templateId: string;
  clientId?: string | null;
  frequency: RecurringFrequency;
  startDate: string;
  /** IANA time zone (default UTC); the app sends the browser's. */
  timezone?: string;
  endDate?: string | null;
  maxOccurrences?: number | null;
  autoAction?: RecurringAutoAction;
  overrides?: { notes?: string | null; taxRate?: number | null };
  /** POST only: create the schedule paused. */
  status?: 'active' | 'paused';
}

/** Body of PATCH /api/v1/recurring/:id — any subset; `overrides` is merged. */
export type RecurringPatch = Partial<Omit<RecurringInput, 'status'>>;

/** GET /api/v1/recurring/:id/preview */
export interface RecurringPreviewResponse {
  recurring: RecurringSchedule;
  /** Next run dates (YYYY-MM-DD in the schedule's time zone), respecting the end conditions. */
  upcoming: string[];
  /** The next invoice as it would be generated now (placeholders resolved for its run date), or null when nothing is due any more or it cannot be built. */
  nextInvoice: (Omit<InvoiceInput, 'lineItems'> & { lineItems: { id: string; description: string; quantity: number; price: number }[]; subtotal: number; taxAmount: number; total: number }) | null;
  placeholders: { unknown: string[]; unresolved: string[] };
  warnings: string[];
  /** Why the next invoice cannot be generated right now (same codes as lastError), or null. */
  problem: { code: string; message: string } | null;
}

/** POST /api/v1/recurring/:id/run-now (optional body) */
export interface RunRecurringNowRequest {
  /** The period to generate (must be the schedule's nextRunDate). Retrying with the same period never generates twice. */
  period?: string;
}

/** POST /api/v1/recurring/:id/run-now → 201 (generated) or 200 (that period was already generated) */
export interface RunRecurringNowResponse {
  period: string;
  generated: boolean;
  /** The period's invoice (null if it was deleted since). */
  invoice: ApiInvoice | null;
  recurring: RecurringSchedule;
}

/** POST /api/v1/recurring/:id/approve-email (workspace token only) → 200 */
export interface ApproveRecurringEmailResponse {
  recurring: RecurringSchedule;
  /** True when an email held for review went out right away. */
  emailed: boolean;
}
