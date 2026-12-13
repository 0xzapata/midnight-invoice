/**
 * OpenAPI 3.1 fragments for approval requests, the email preview and
 * PATCH /settings, merged into the document by server/openapi.ts (whose
 * consistency test covers these routes).
 */
import { SCOPES } from '../../shared/api';
import { APPROVAL_KINDS, APPROVAL_LIMITS, APPROVAL_STATUSES } from '../../shared/approvals';

type Json = Record<string, unknown>;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: Json) => ({ 'application/json': { schema } });
const err = (description: string) => ({ description, content: jsonContent(ref('Error')) });
const str = (extra: Json = {}) => ({ type: 'string', ...extra });
const nullable = (type: string, extra: Json = {}) => ({ type: [type, 'null'], ...extra });
const bearer = [{ bearerAuth: [] }];
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const userOnly = { security: bearer, 'x-required-credential': 'workspace token or device token (agents get 403, whatever their scopes)' };
const anyCredential = { security: bearer };

export const REQUEST_APPROVAL_PARAM = {
  name: 'request_approval',
  in: 'query',
  required: false,
  description:
    'Agents: default true — when the call needs the user’s decision, nothing is done and the answer is 202 pending_approval. `false`: answer with the 403 instead.',
  schema: { type: 'string', enum: ['true', 'false'] },
};

const pending202 = {
  description:
    'Agents: the call needs the user’s decision. Nothing was done; an approval request was created (or an identical open one reused). Give the user approvalUrl and poll GET /approvals/{approvalId}.',
  headers: { Location: { schema: str(), description: '/api/v1/approvals/{approvalId}' } },
  content: jsonContent(ref('PendingApproval')),
};

export const approvalOpenApiSchemas: Record<string, Json> = {
  PendingApproval: {
    type: 'object',
    required: ['status', 'approvalId', 'approvalUrl', 'kind', 'summary', 'reasons', 'expiresAt', 'deduplicated', 'message'],
    properties: {
      status: { type: 'string', const: 'pending_approval' },
      approvalId: str({ format: 'uuid' }),
      approvalUrl: str({ format: 'uri', description: 'The app’s approval screen for this request (show it to the user)' }),
      kind: { type: 'string', enum: [...APPROVAL_KINDS] },
      summary: str({ description: 'Server-written one-line description (email addresses masked)' }),
      reasons: { type: 'array', items: str(), description: 'Why the user must decide (e.g. address_not_confirmed_by_user, invoice_needs_review, sender_settings)' },
      expiresAt: str({ format: 'date-time' }),
      deduplicated: { type: 'boolean', description: 'An identical open request already existed' },
      message: str({ description: 'What to tell the user and do next' }),
    },
  },
  Approval: {
    type: 'object',
    required: ['id', 'kind', 'status', 'summary', 'note', 'reasons', 'target', 'agent', 'payload', 'createdAt', 'expiresAt', 'decidedAt', 'decidedBy', 'result', 'approvalUrl'],
    properties: {
      id: str({ format: 'uuid' }),
      kind: { type: 'string', enum: [...APPROVAL_KINDS] },
      status: { type: 'string', enum: [...APPROVAL_STATUSES], description: 'pending requests past expiresAt read as expired' },
      summary: str(),
      note: nullable('string', { description: 'The agent’s own reason (untrusted plain text)' }),
      reasons: { type: 'array', items: str() },
      target: {
        type: ['object', 'null'],
        properties: { type: { type: 'string', enum: ['invoice', 'settings', 'recurring', 'agent'] }, id: str(), label: nullable('string') },
      },
      agent: { type: 'object', required: ['id', 'name'], properties: { id: str(), name: str() } },
      payload: { type: 'object', description: 'Exactly what runs on approval (kind-specific; never secrets)' },
      createdAt: str({ format: 'date-time' }),
      expiresAt: str({ format: 'date-time' }),
      decidedAt: nullable('string', { format: 'date-time' }),
      decidedBy: { type: ['string', 'null'], enum: ['user', 'agent', 'system', null] },
      result: {
        type: ['object', 'null'],
        description: 'approved: what was done (email, invoice, fields, recurring, scopes); failed: error { code, message }',
      },
      approvalUrl: str({ format: 'uri' }),
      preview: { type: 'object', description: 'Workspace token only, pending requests: what approving would do now (email, settings diff, recurring changes, scopes added) and any problem' },
    },
  },
  CreateApprovalRequest: {
    type: 'object',
    required: ['kind', 'params'],
    additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: [...APPROVAL_KINDS] },
      params: {
        type: 'object',
        description:
          'invoice.send: { invoiceId, to?, cc?, ccMe?, subject?, message?, theme? } (needs invoices:send + invoices:read). ' +
          'settings.update: { changes: { …settings fields } } (needs settings:write). ' +
          'recurring.auto_email: { scheduleId, action: resume | run_now | approve_email, period? } (needs recurring:write + invoices:send). ' +
          'scope.grant: { scopes: [...] } (API-key agents; OAuth agents re-authorize).',
      },
      note: str({ maxLength: APPROVAL_LIMITS.note, description: 'Optional reason shown to the user (plain text)' }),
    },
  },
  ApproveApprovalRequest: {
    type: 'object',
    additionalProperties: false,
    properties: {
      revision: { type: 'integer', description: 'invoice.send: the invoice revision the user looked at (or send If-Match)' },
      scopes: { type: 'array', items: { type: 'string', enum: [...SCOPES] }, description: 'scope.grant: approve only some of the requested permissions' },
    },
  },
  EmailPreview: {
    type: 'object',
    required: ['ready', 'to', 'cc', 'subject', 'text', 'attachment', 'invoice', 'blockers'],
    properties: {
      ready: { type: 'boolean', description: 'Sending now with the same body would go out without anyone’s approval' },
      to: nullable('string'),
      cc: { type: 'array', items: str(), description: 'A copy to the workspace’s own email is masked unless the caller has settings:read' },
      subject: str(),
      text: str({ description: 'Plain-text body' }),
      attachment: { type: 'object', properties: { filename: str(), theme: { type: 'string', enum: ['light', 'dark'] } } },
      invoice: { type: 'object', properties: { id: str(), invoiceNumber: str(), status: str(), total: { type: 'number' }, currency: str() } },
      blockers: {
        type: 'array',
        items: {
          type: 'object',
          required: ['code', 'message', 'fix', 'approvable'],
          properties: {
            code: str({ description: 'e.g. invoice_needs_review, address_not_confirmed_by_user, agent_recipient_override, agent_cc_not_allowed, account_required_for_email, email_not_configured, insufficient_scope' }),
            message: str(),
            fix: str(),
            approvable: { type: 'boolean', description: 'Sending anyway creates an approval request the user can approve' },
            fields: { type: 'array', items: str() },
          },
        },
      },
    },
  },
};

const approvalResponse = (description: string) => ({ description, content: jsonContent({ type: 'object', required: ['approval'], properties: { approval: ref('Approval') } }) });

export const approvalOpenApiPaths: Record<string, Json> = {
  '/approvals': {
    get: {
      summary: 'Approval requests (agent requests, user approves)',
      description:
        'Workspace token: every request in the workspace, newest first; pending ones carry a live `preview`. Agent: only its own. `pendingCount` counts open requests.',
      ...anyCredential,
      parameters: [
        { name: 'status', in: 'query', required: false, description: `Comma-separated: ${APPROVAL_STATUSES.join(', ')}`, schema: str() },
        { name: 'agent_id', in: 'query', required: false, schema: str() },
        { name: 'target_id', in: 'query', required: false, description: 'Invoice, schedule or agent id', schema: str() },
        { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: APPROVAL_LIMITS.listMax, default: APPROVAL_LIMITS.listDefault } },
      ],
      responses: {
        200: {
          description: 'Requests',
          content: jsonContent({ type: 'object', required: ['approvals', 'pendingCount'], properties: { approvals: { type: 'array', items: ref('Approval') }, pendingCount: { type: 'integer' } } }),
        },
        400: err('Invalid query'),
        401: err('Missing or invalid bearer token'),
        403: err('An agent asked for another agent’s requests'),
      },
    },
    post: {
      summary: 'Ask the user to approve an action (agents only)',
      description:
        `Creates a pending request (or returns the identical open one). Asking needs the permissions the action needs, except the rule only the user may lift. At most ${APPROVAL_LIMITS.maxOpenPerAgent} open requests per agent (429 approval_limit_reached); requests expire after ${APPROVAL_LIMITS.ttlDays} days.`,
      ...anyCredential,
      requestBody: { required: true, content: jsonContent(ref('CreateApprovalRequest')) },
      responses: {
        202: pending202,
        400: err('Invalid kind or params (validation_failed), or OAuth agent asking for scopes (invalid_scope)'),
        401: err('Missing or invalid bearer token'),
        403: err('The workspace token (it acts directly) or insufficient_scope'),
        404: err('Invoice or schedule not found'),
        409: err('Nothing to approve (e.g. schedule does not email automatically)'),
        429: err('approval_limit_reached'),
      },
    },
  },
  '/approvals/{id}': {
    get: {
      summary: 'One approval request',
      ...anyCredential,
      parameters: [idParam],
      responses: { 200: approvalResponse('The request'), 401: err('Missing or invalid bearer token'), 404: err('Not found (or another agent’s)') },
    },
  },
  '/approvals/{id}/approve': {
    post: {
      summary: 'Approve: run the stored action as the user',
      description:
        'Workspace or device token only — agent keys and OAuth tokens get 403. Re-checks the action against current data and runs exactly what was requested. ' +
        'invoice.send needs the invoice revision the user looked at (body revision or If-Match); 412 if it changed (the request stays pending). ' +
        'Temporary failures (429, 502, 503) leave it pending; any other failure ends it as `failed` (200, result.error).',
      ...userOnly,
      parameters: [idParam, { name: 'If-Match', in: 'header', required: false, schema: str() }],
      requestBody: { required: false, content: jsonContent(ref('ApproveApprovalRequest')) },
      responses: {
        200: approvalResponse('Decided: approved (result) or failed (result.error)'),
        400: err('Missing revision or invalid body'),
        401: err('Missing or invalid bearer token'),
        403: err('Not the workspace token'),
        404: err('Not found'),
        409: err('Already decided, expired or cancelled'),
        412: err('The invoice changed since the user looked at it'),
        429: err('Rate limited (still pending)'),
        502: err('Email provider failed (still pending)'),
        503: err('Email not configured (still pending)'),
      },
    },
  },
  '/approvals/{id}/deny': {
    post: {
      summary: 'Deny: nothing is done',
      ...userOnly,
      parameters: [idParam],
      responses: { 200: approvalResponse('Denied'), 401: err('Missing or invalid bearer token'), 403: err('Not the workspace token'), 404: err('Not found'), 409: err('Already decided') },
    },
  },
  '/approvals/{id}/cancel': {
    post: {
      summary: 'Withdraw a pending request (the requesting agent only)',
      ...anyCredential,
      parameters: [idParam],
      responses: { 200: approvalResponse('Cancelled'), 401: err('Missing or invalid bearer token'), 403: err('The workspace token (deny it instead)'), 404: err('Not found (or another agent’s)'), 409: err('Already decided') },
    },
  },
  '/invoices/{id}/send/preview': {
    post: {
      summary: 'Preview the invoice email and everything that would stop it',
      description:
        'Same body as POST /invoices/{id}/send. Nothing is sent, reserved or asked. Shows the subject, plain-text body, recipients and attachment name, and each blocking rule with code, message and fix (`approvable`: sending anyway creates an approval request).',
      security: bearer,
      'x-required-scope': 'invoices:read',
      parameters: [idParam],
      requestBody: { required: false, content: jsonContent(ref('SendInvoiceEmailRequest')) },
      responses: {
        200: { description: 'Preview', content: jsonContent(ref('EmailPreview')) },
        400: err('Invalid body'),
        401: err('Missing or invalid bearer token'),
        403: err('insufficient_scope'),
        404: err('Invoice not found'),
        410: err('Invoice was deleted'),
      },
    },
  },
};

export const settingsWriteDocs = {
  put: (common: Json) => ({
    summary: 'Replace default sender settings',
    description:
      'Workspace token: everything. Agents (settings:write): currency, taxRate and notes change directly; a change to fromName, fromEmail, fromAddress or paymentDetails changes nothing and answers 202 pending_approval (kind settings.update), or 403 with request_approval=false. Prefer PATCH: PUT resets omitted fields to their defaults.',
    security: bearer,
    'x-required-scope': 'settings:write',
    parameters: [REQUEST_APPROVAL_PARAM],
    ...common,
  }),
  patch: (common: Json) => ({
    summary: 'Change some default settings (omitted fields are kept)',
    description: 'Same rules as PUT for agents.',
    security: bearer,
    'x-required-scope': 'settings:write',
    parameters: [REQUEST_APPROVAL_PARAM],
    ...common,
  }),
  pending202,
};
