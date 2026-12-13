/**
 * "Agent requests, user approves" contract (GET/POST /api/v1/approvals…),
 * shared by the Worker and the browser app. See AGENT_API.md "Approvals".
 *
 * An agent that hits a rule only the user may decide gets a pending request
 * (HTTP 202 `pending_approval`) instead of a 403. Only the user's workspace or
 * device token can approve or deny it, in the app's own screen. Approving
 * runs exactly the stored action, as the user, after re-checking it against
 * the current data.
 */
import type { Scope } from './api';
import type { DefaultSettings } from './settings';
import type { RecurringAutoAction, RecurringFrequency } from './recurring';

export const APPROVAL_KINDS = ['invoice.send', 'settings.update', 'recurring.auto_email', 'scope.grant'] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'expired', 'cancelled', 'failed'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const APPROVAL_LIMITS = {
  /** A request nobody decided expires after this many days. */
  ttlDays: 7,
  /** Open (pending) requests per agent; more → 429 approval_limit_reached. */
  maxOpenPerAgent: 20,
  /** Agent-supplied reason, plain text. */
  note: 500,
  /** GET /approvals page size. */
  listDefault: 50,
  listMax: 200,
} as const;

/**
 * Settings fields an agent with `settings:write` may change directly. The
 * others (sender name, email, address and payment details) are the trusted
 * baseline of the email fraud guard and what clients see as "who to pay":
 * an agent can only propose them (`settings.update` approval).
 */
export const SETTINGS_DIRECT_FIELDS = ['currency', 'taxRate', 'notes'] as const satisfies readonly (keyof DefaultSettings)[];
export const SETTINGS_APPROVAL_FIELDS = ['fromName', 'fromEmail', 'fromAddress', 'paymentDetails'] as const satisfies readonly (keyof DefaultSettings)[];
export type SettingsApprovalField = (typeof SETTINGS_APPROVAL_FIELDS)[number];

/** Why an agent's call needs the user (codes in `reasons`). */
export type ApprovalReason =
  // invoice.send
  | 'invoice_needs_review'
  | 'address_not_confirmed_by_user'
  | 'agent_recipient_override'
  | 'agent_cc_not_allowed'
  | 'agent_asked'
  // settings.update
  | 'sender_settings'
  // recurring.auto_email
  | 'auto_email_user_only'
  | 'auto_email_reapproval'
  // scope.grant
  | 'more_permissions';

// ---------------------------------------------------------------------------
// Payloads: exactly what runs on approval
// ---------------------------------------------------------------------------

export interface InvoiceSendPayload {
  invoiceId: string;
  to?: string;
  cc?: string[];
  ccMe?: boolean;
  subject?: string;
  message?: string;
  theme?: 'light' | 'dark';
}

export interface SettingsUpdatePayload {
  /** Only the fields that change, with their proposed values. */
  changes: Partial<DefaultSettings>;
}

export type RecurringApprovalOp = 'create' | 'update' | 'resume' | 'run_now' | 'approve_email';

export interface RecurringAutoEmailPayload {
  op: RecurringApprovalOp;
  /** Every op except create. */
  scheduleId?: string;
  /** The schedule revision the agent saw (update/resume/run_now); a newer one → the request fails, nothing changes. */
  revision?: number;
  /** update: the agent sent the whole configuration (PUT) instead of the changed fields (PATCH). */
  replace?: boolean;
  /** create / update with `replace`: the whole configuration; update: only the changed fields. */
  config?: {
    name?: string;
    templateId?: string;
    clientId?: string | null;
    frequency?: RecurringFrequency;
    startDate?: string;
    timezone?: string;
    endDate?: string | null;
    maxOccurrences?: number | null;
    autoAction?: RecurringAutoAction;
    overrides?: { notes?: string | null; taxRate?: number | null };
    status?: 'active' | 'paused';
  };
  /** run_now: the period to generate. */
  period?: string;
}

export interface ScopeGrantPayload {
  /** Permissions the agent asks for in addition to the ones it has. */
  scopes: Scope[];
}

export type ApprovalPayload = InvoiceSendPayload | SettingsUpdatePayload | RecurringAutoEmailPayload | ScopeGrantPayload;

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface ApprovalRequest {
  id: string;
  kind: ApprovalKind;
  /** `pending` requests past `expiresAt` read as `expired`. */
  status: ApprovalStatus;
  /** Server-written one-line description (email addresses masked). */
  summary: string;
  /** The agent's own reason, if it gave one. Untrusted plain text. */
  note: string | null;
  reasons: ApprovalReason[];
  target: { type: 'invoice' | 'settings' | 'recurring' | 'agent'; id: string; label: string | null } | null;
  agent: { id: string; name: string };
  payload: ApprovalPayload;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: 'user' | 'agent' | 'system' | null;
  /** Outcome once decided: what was done, or why it could not be done. */
  result: ApprovalResult | null;
  /** Where the user reviews it in the app. */
  approvalUrl: string;
}

export interface ApprovalResult {
  /** invoice.send: the email that was sent. */
  email?: { id: string; to: string; status: string };
  invoice?: { id: string; invoiceNumber: string; status: string };
  /** settings.update: the fields that were changed. */
  fields?: string[];
  /** recurring.auto_email */
  recurring?: { id: string; name: string; autoAction: RecurringAutoAction };
  /** scope.grant: the agent's permissions now. */
  scopes?: Scope[];
  /** status `failed` (or `denied` with a reason). */
  error?: { code: string; message: string };
}

/**
 * Live view of what approving would do, computed when the user looks
 * (GET /approvals and GET /approvals/:id with the user's token only).
 */
export interface ApprovalPreview {
  /** Null when the request can no longer be carried out (target deleted, invoice void…); `problem` says why. */
  problem: { code: string; message: string } | null;
  /** invoice.send */
  email?: {
    invoice: { id: string; invoiceNumber: string; revision: number; toName: string; total: number; currency: string; status: string };
    to: string;
    cc: string[];
    subject: string;
    attachment: string;
    /** Sender details and address that approving also approves, with the values the user already approved for comparison. */
    approves: { field: 'fromName' | 'fromEmail' | 'paymentDetails' | 'toEmail'; value: string; current: string | null }[];
  };
  /** settings.update: current → proposed. */
  settings?: { field: keyof DefaultSettings; current: string; proposed: string }[];
  /** recurring.auto_email */
  recurring?: {
    op: RecurringApprovalOp;
    schedule: { id: string; name: string; revision: number; summary: string; autoAction: RecurringAutoAction; status: string } | null;
    /** Field changes (create: every field set). */
    changes: { field: string; current: string | null; proposed: string }[];
  };
  /** scope.grant */
  scopes?: { current: Scope[]; added: Scope[] };
}

export interface ApprovalWithPreview extends ApprovalRequest {
  /** Present for the user's token on pending requests. */
  preview?: ApprovalPreview;
}

/** GET /api/v1/approvals (newest first). */
export interface ListApprovalsResponse {
  approvals: ApprovalWithPreview[];
  /** Open requests (user: whole workspace; agent: its own). */
  pendingCount: number;
}

export interface ApprovalResponse {
  approval: ApprovalWithPreview;
}

/** POST /api/v1/approvals (agents only). */
export interface CreateApprovalRequest {
  kind: ApprovalKind;
  /** invoice.send: InvoiceSendPayload; settings.update: { changes }; recurring.auto_email: { scheduleId, action }; scope.grant: { scopes }. */
  params: Record<string, unknown>;
  /** Optional reason shown to the user (plain text). */
  note?: string;
}

/** POST /api/v1/approvals/:id/approve (user only; optional body). */
export interface ApproveApprovalRequest {
  /** invoice.send: the invoice revision the user looked at (or send If-Match). */
  revision?: number;
  /** scope.grant: approve only some of the requested permissions. */
  scopes?: Scope[];
}

/**
 * What an agent gets instead of a 403 when its call needs the user: HTTP 202
 * on REST, a normal (non-error) structured result on MCP. Nothing was done
 * yet; poll GET /approvals/:id (MCP get_approval) for the outcome and give
 * the user `approvalUrl`.
 */
export interface PendingApprovalResponse {
  status: 'pending_approval';
  approvalId: string;
  approvalUrl: string;
  kind: ApprovalKind;
  summary: string;
  reasons: ApprovalReason[];
  expiresAt: string;
  /** True when an identical open request already existed (this call did not create a new one). */
  deduplicated: boolean;
  /** What to tell the user / do next. */
  message: string;
}

/** POST /api/v1/invoices/:id/send/preview: the email as it would go out, and everything that would stop it. */
export interface EmailPreviewResponse {
  /** True when sending now (with the same body) would go out without anyone's approval. */
  ready: boolean;
  to: string | null;
  cc: string[];
  subject: string;
  text: string;
  attachment: { filename: string; theme: 'light' | 'dark' };
  invoice: { id: string; invoiceNumber: string; status: string; total: number; currency: string };
  /** Every rule that would block or hold the send. */
  blockers: EmailBlocker[];
}

export interface EmailBlocker {
  code: string;
  /** Plain-language reason. */
  message: string;
  /** How to resolve it. */
  fix: string;
  /** True when the user can resolve it by approving a request (send_invoice_email / request_approval kind invoice.send). */
  approvable: boolean;
  /** invoice_needs_review: which sender fields. */
  fields?: string[];
}
