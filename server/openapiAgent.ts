/**
 * OpenAPI 3.1 fragments for the agent helpers: search, currencies, the
 * calling agent itself (/agents/me, its reviews, disconnect), duplicate,
 * save as template, import clients, template preview/placeholders and the
 * preview of an unsaved recurring schedule. Merged by server/openapi.ts
 * (whose consistency test covers these routes too). Also the shared
 * Idempotency-Key header parameter.
 */
import { IDEMPOTENCY, SCOPES } from '../shared/api';
import { INVOICE_STATUSES } from '../shared/invoice-status';
import { TEMPLATE_LIMITS } from '../shared/types/template';
import { AGENT_PAGE } from './cursor';
import { SEARCH_SORTS, SEARCH_TYPES } from './services/search';

type Json = Record<string, unknown>;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: Json) => ({ 'application/json': { schema } });
const ok = (description: string, schema: Json) => ({ description, content: jsonContent(schema) });
const err = (description: string) => ({ description, content: jsonContent(ref('Error')) });
const str = (extra: Json = {}) => ({ type: 'string', ...extra });
const bearer = [{ bearerAuth: [] }];
const scoped = (scope: string, also?: string[]) => ({ security: bearer, 'x-required-scope': scope, ...(also ? { 'x-also-required-scopes': also } : {}) });
const agentOnly = { security: bearer, 'x-required-credential': 'agent key' };
const anyCredential = { security: bearer, 'x-required-credential': 'any (agent key or workspace token; no scope needed)' };

const E = {
  400: err('Invalid request (validation_failed, invalid_json, bad_request)'),
  401: err('Missing or invalid bearer token (WWW-Authenticate: Bearer)'),
  403: err('Authenticated but not allowed (insufficient_scope with requiredScopes, or forbidden)'),
  404: err('Not found'),
  409: err('Conflict (idempotency_conflict: the key was used for a different request)'),
  410: err('Gone (deleted)'),
  413: err('Body too large'),
  415: err('Content-Type must be application/json'),
};

const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };

/** Optional on every REST create (POST): a replay within 24 h returns the original response. */
export const idempotencyKeyParam = {
  name: IDEMPOTENCY.header,
  in: 'header',
  required: false,
  description:
    `Client-chosen key (1-${IDEMPOTENCY.maxKeyLength} printable characters) that makes this create safe to retry: the same key with the same request within ` +
    `${IDEMPOTENCY.ttlHours} h returns the original status and body with \`Idempotent-Replayed: true\` (nothing is created again); the same key with a different ` +
    `request → 409 idempotency_conflict. Keys are per workspace and endpoint; the "${IDEMPOTENCY.reservedPrefix}" prefix is reserved (400).`,
  schema: { type: 'string', maxLength: IDEMPOTENCY.maxKeyLength },
};
const replayedHeader = { 'Idempotent-Replayed': { schema: { type: 'string', enum: ['true'] }, description: 'Present when the response is a replay of an earlier request with the same Idempotency-Key' } };

const appUrl = str({ format: 'uri', description: 'Page in the app where the user sees this' });

const searchResult: Json = {
  type: 'object',
  required: ['type', 'id', 'score', 'matched'],
  description:
    'A compact summary: invoices carry invoiceNumber, invoiceName, client, clientId, status, isOverdue, daysOverdue, total, currency, issueDate, dueDate; ' +
    'clients name, email, defaultCurrency, paymentTermsDays, invoiceCount; templates name, description, clientId, currency, lineItemCount. All carry updatedAt and appUrl.',
  properties: {
    type: { type: 'string', enum: [...SEARCH_TYPES] },
    id: str({ format: 'uuid' }),
    score: { type: 'number', description: 'Relevance (higher first) when sorted by relevance' },
    matched: { type: 'array', items: str(), description: 'Field names the text matched' },
    updatedAt: str({ format: 'date-time' }),
    appUrl,
  },
  additionalProperties: true,
};

const access: Json = {
  type: 'object',
  description: 'What this credential may do: granted and missing scopes, email caps, links (same as MCP get_my_access).',
  properties: {
    principal: { type: 'string', enum: ['agent', 'user'] },
    connection: { type: ['string', 'null'], enum: ['api_key', 'oauth', null] },
    workspaceId: str(),
    scopes: { type: 'array', items: { type: 'object', properties: { scope: { type: 'string', enum: [...SCOPES] }, description: str() } } },
    missingScopes: {
      type: 'array',
      description: 'Never granted silently: the user must re-authorise the agent with them',
      items: { type: 'object', properties: { scope: { type: 'string', enum: [...SCOPES] }, description: str() } },
    },
    email: {
      type: 'object',
      properties: {
        configured: { type: 'boolean' },
        canSend: { type: 'boolean' },
        limits: { type: 'object' },
        used: { type: ['object', 'null'] },
      },
    },
    links: { type: 'object', additionalProperties: str({ format: 'uri' }) },
  },
};

export const agentOpenApiSchemas: Record<string, Json> = {
  SearchResult: searchResult,
  AgentAccess: access,
};

export const agentOpenApiPaths: Record<string, Json> = {
  '/search': {
    get: {
      summary: 'Find invoices, clients and templates (ranked, compact)',
      description:
        'Free text (`q`: invoice number, client name/email, item descriptions, notes; template and client names) plus filters. Each type is searched only ' +
        'when the credential has its read scope (the others are listed in `skipped`). Invoice-only filters (status, dates, amounts, client_id) limit ' +
        'the search to invoices. Results are summaries with ids and app links; fetch whole records with GET /invoices/{id} etc.',
      ...anyCredential,
      parameters: [
        { name: 'q', in: 'query', schema: str({ maxLength: 200 }) },
        { name: 'type', in: 'query', description: `Comma list: ${SEARCH_TYPES.join(', ')}`, schema: str() },
        { name: 'status', in: 'query', description: `Comma list (OR): ${INVOICE_STATUSES.join(', ')}, overdue`, schema: str() },
        { name: 'client_id', in: 'query', schema: str({ format: 'uuid' }) },
        { name: 'from', in: 'query', description: 'issueDate >= this date', schema: str({ format: 'date' }) },
        { name: 'to', in: 'query', description: 'issueDate <= this date', schema: str({ format: 'date' }) },
        { name: 'due_before', in: 'query', schema: str({ format: 'date' }) },
        { name: 'due_after', in: 'query', schema: str({ format: 'date' }) },
        { name: 'min_total', in: 'query', schema: { type: 'number', minimum: 0 } },
        { name: 'max_total', in: 'query', schema: { type: 'number', minimum: 0 } },
        { name: 'currency', in: 'query', schema: str({ pattern: '^[A-Z]{3}$' }) },
        { name: 'sort', in: 'query', schema: { type: 'string', enum: [...SEARCH_SORTS] } },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: AGENT_PAGE.max, default: AGENT_PAGE.default } },
        { name: 'cursor', in: 'query', description: 'From `nextCursor` of the previous page (same query only)', schema: str() },
      ],
      responses: {
        200: ok('Results', {
          type: 'object',
          properties: {
            results: { type: 'array', items: ref('SearchResult') },
            nextCursor: { type: ['string', 'null'] },
            truncated: { type: 'boolean' },
            skipped: { type: 'array', items: { type: 'object', properties: { type: str(), requiredScope: str() } } },
          },
        }),
        400: E[400],
        401: E[401],
      },
    },
  },
  '/currencies': {
    get: {
      summary: 'Currencies the app supports (ISO 4217 code, name, symbol)',
      ...anyCredential,
      responses: { 200: ok('Currencies', { type: 'object', properties: { currencies: { type: 'array', items: { type: 'object', properties: { code: str(), name: str(), symbol: str() } } } } }), 401: E[401] },
    },
  },
  '/agents/me': {
    get: {
      summary: "The calling agent's identity, scopes and access",
      description: '`access` lists granted and missing scopes, email caps and usage, and links (same as MCP get_my_access).',
      ...agentOnly,
      responses: {
        200: ok('Agent', {
          type: 'object',
          properties: {
            agent: { type: 'object', properties: { id: str(), name: str(), description: { type: ['string', 'null'] }, scopes: { type: 'array', items: str() }, workspace_id: str(), createdAt: str() } },
            access: ref('AgentAccess'),
          },
        }),
        401: E[401],
        403: E[403],
      },
    },
    delete: {
      summary: 'Disconnect: the calling agent revokes its own access',
      description:
        'Revokes only this agent (its API key or OAuth grant; other agents are untouched), pauses the recurring schedules it last changed and records agent.disconnected. ' +
        'The credential stops working immediately.',
      ...agentOnly,
      responses: { 200: ok('Disconnected', { type: 'object', properties: { disconnected: { type: 'boolean' }, agentId: str() } }), 401: E[401], 403: E[403] },
    },
  },
  '/agents/me/reviews': {
    get: {
      summary: "This agent's invoices waiting for the user's review (read-only)",
      description:
        'Invoices this agent created or changed whose sender details (fromName, fromEmail, paymentDetails) the user has not approved yet; such invoices cannot be emailed ' +
        'by an agent. Only field names, never values; recipient status is not reported. Approving stays in the app (appUrl).',
      ...scoped('invoices:read'),
      'x-required-credential': 'agent key',
      responses: {
        200: ok('Reviews', {
          type: 'object',
          properties: {
            invoices: {
              type: 'array',
              items: { type: 'object', properties: { id: str(), invoiceNumber: str(), fields: { type: 'array', items: { type: 'string', enum: ['fromName', 'fromEmail', 'paymentDetails'] } }, appUrl } },
            },
            note: str(),
          },
        }),
        401: E[401],
        403: E[403],
      },
    },
  },
  '/invoices/{id}/duplicate': {
    post: {
      summary: 'Duplicate an invoice as a new draft',
      description:
        'Same parties, line items (new ids), tax, currency, notes and payment details; the next number, today’s date and no due date unless given. ' +
        'The saved-client link is kept only with clients:read and while the client exists (else `warnings`). Records invoice.created with `changes.duplicateOf`.',
      ...scoped('invoices:write', ['invoices:read']),
      parameters: [idParam, idempotencyKeyParam],
      requestBody: {
        required: false,
        content: jsonContent({ type: 'object', additionalProperties: false, properties: { issueDate: str({ format: 'date' }), dueDate: str(), invoiceNumber: str({ maxLength: 64 }) } }),
      },
      responses: {
        201: {
          description: 'Created',
          headers: { ETag: { schema: str() }, ...replayedHeader },
          content: jsonContent({ type: 'object', properties: { invoice: ref('Invoice'), duplicateOf: { type: 'object', properties: { id: str(), invoiceNumber: str() } }, warnings: { type: 'array', items: str() } } }),
        },
        400: E[400],
        401: E[401],
        403: E[403],
        404: E[404],
        409: E[409],
        410: E[410],
        415: E[415],
      },
    },
  },
  '/invoices/{id}/save-as-template': {
    post: {
      summary: 'Save an invoice as a template',
      description:
        'Line items, tax rate, currency, notes, payment details and payment terms (from the due date), like the app’s "Save as template". ' +
        'The default client is kept only with clients:read. Records template.created with `changes.fromInvoice`.',
      ...scoped('templates:write', ['invoices:read']),
      parameters: [idParam, idempotencyKeyParam],
      requestBody: {
        required: true,
        content: jsonContent({
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: { name: str({ minLength: 1, maxLength: TEMPLATE_LIMITS.name }), description: str({ maxLength: TEMPLATE_LIMITS.description }) },
        }),
      },
      responses: {
        201: {
          description: 'Created',
          headers: { ETag: { schema: str() }, ...replayedHeader },
          content: jsonContent({ type: 'object', properties: { template: ref('Template'), fromInvoice: { type: 'object', properties: { id: str(), invoiceNumber: str() } }, warnings: { type: 'array', items: str() } } }),
        },
        400: E[400],
        401: E[401],
        403: E[403],
        404: E[404],
        409: E[409],
        410: E[410],
        415: E[415],
      },
    },
  },
  '/clients/import-from-invoices': {
    post: {
      summary: 'Save the Bill To parties of existing invoices as clients',
      description:
        'De-duplicated by normalised name + email against each other and the saved clients (like the app’s "Import from invoices"); invoices are not changed. ' +
        '`dry_run: true` returns the candidates without saving. One client.created entry per client.',
      ...scoped('clients:write', ['invoices:read']),
      requestBody: {
        required: false,
        content: jsonContent({ type: 'object', additionalProperties: false, properties: { dry_run: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 50 } } }),
      },
      responses: {
        200: ok('Imported (or the candidates, for a dry run)', {
          type: 'object',
          properties: {
            clients: { type: 'array', items: ref('Client') },
            candidates: { type: 'array', items: { type: 'object', properties: { name: str(), email: str(), address: str() } } },
            skippedExisting: { type: 'integer' },
            dryRun: { type: 'boolean' },
            truncated: { type: 'boolean' },
          },
        }),
        400: E[400],
        401: E[401],
        403: E[403],
        415: E[415],
      },
    },
  },
  '/templates/placeholders': {
    get: {
      summary: 'Placeholders templates can use ({{name}}), with descriptions and examples',
      ...scoped('templates:read'),
      responses: { 200: ok('Placeholders', { type: 'object', properties: { placeholders: { type: 'array', items: { type: 'object', properties: { name: str(), description: str(), example: str() } } } } }), 401: E[401], 403: E[403] },
    },
  },
  '/templates/{id}/preview': {
    post: {
      summary: 'Preview the invoice a template would create (nothing is saved)',
      description:
        'Same body and precedence as POST /templates/{id}/instantiate; returns the invoice fields, totals and the placeholder report. The next invoice number only with invoices:read.',
      ...scoped('templates:read'),
      parameters: [idParam],
      requestBody: { required: false, content: jsonContent(ref('InstantiateTemplateRequest')) },
      responses: {
        200: ok('Preview', {
          type: 'object',
          properties: {
            template: { type: 'object', properties: { id: str(), name: str(), revision: { type: 'integer' } } },
            invoice: { type: 'object', description: 'Invoice fields as they would be created, with subtotal, taxAmount and total' },
            placeholders: {
              type: 'object',
              properties: { unknown: { type: 'array', items: str() }, unresolved: { type: 'array', items: str() }, available: { type: 'array', items: { type: 'object' } } },
            },
            warnings: { type: 'array', items: str() },
          },
        }),
        400: E[400],
        401: E[401],
        403: E[403],
        404: E[404],
        410: E[410],
      },
    },
  },
  '/recurring/preview': {
    post: {
      summary: 'Preview an unsaved recurring schedule (nothing is saved)',
      description: 'Body as POST /recurring (`name` optional). Returns the schedule summary, the next run dates and the invoice the next run would create.',
      ...scoped('recurring:read', ['templates:read']),
      parameters: [{ name: 'count', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 24, default: 6 } }],
      requestBody: { required: true, content: jsonContent({ type: 'object', description: 'Same fields as POST /recurring' }) },
      responses: {
        200: ok('Preview', {
          type: 'object',
          properties: {
            schedule: { type: 'object', properties: { summary: str(), status: { type: 'string', enum: ['active', 'ended'] }, nextRunDate: { type: ['string', 'null'] } } },
            upcoming: { type: 'array', items: str({ format: 'date' }) },
            nextInvoice: { type: ['object', 'null'] },
            placeholders: { type: 'object' },
            warnings: { type: 'array', items: str() },
            problem: { type: ['object', 'null'], description: 'Why the first run would fail now (e.g. template archived), or null' },
          },
        }),
        400: E[400],
        401: E[401],
        403: E[403],
        404: E[404],
        415: E[415],
      },
    },
  },
};

/** Adds the Idempotency-Key header to the documented REST creates. */
export function withIdempotentCreates(paths: Record<string, Json>, creates: string[]): Record<string, Json> {
  for (const path of creates) {
    const post = (paths[path] as { post?: { parameters?: unknown[] } } | undefined)?.post;
    if (!post) throw new Error(`OpenAPI: no POST ${path} to mark idempotent`);
    post.parameters = [...(post.parameters ?? []), idempotencyKeyParam];
  }
  return paths;
}
