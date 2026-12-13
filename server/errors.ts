import type { ApiErrorBody, ApiErrorCode } from '../shared/api';
import { errorGuidance, type ErrorHint } from './errorHints';

export type { ErrorHint };

/**
 * An error that maps 1:1 to an HTTP error response
 * `{ error: { code, message, details?, next?, appUrl?, retryAfter?, requiredScopes? } }`.
 * The recovery fields come from `errorGuidance` (server/errorHints.ts), the
 * one helper behind REST error bodies and MCP tool errors.
 */
export class ApiError extends Error {
  /** Recovery hint set where the error is raised (overrides the per-code default). */
  hint?: ErrorHint;

  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** Adds what the agent should do next and/or the app page where the user must act. */
  withHint(hint: ErrorHint): this {
    this.hint = { ...this.hint, ...hint };
    return this;
  }

  /** `baseUrl` (the public app origin) turns `appPath` hints into an absolute `appUrl`. */
  toBody(baseUrl?: string): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
        ...errorGuidance(this, baseUrl),
      },
    };
  }

  toResponse(baseUrl?: string): Response {
    return new Response(JSON.stringify(this.toBody(baseUrl)), {
      status: this.status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...rateLimitHeaders(this), ...this.headers },
    });
  }
}

/**
 * `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` (draft
 * IETF httpapi ratelimit headers, the widely implemented separate-field form)
 * on every 429: nothing left, and the seconds until the window resets.
 */
function rateLimitHeaders(error: ApiError): Record<string, string> {
  if (error.status !== 429) return {};
  const d = (error.details ?? {}) as { retryAfterSeconds?: unknown; limit?: unknown };
  const reset = typeof d.retryAfterSeconds === 'number' ? Math.max(1, Math.ceil(d.retryAfterSeconds)) : null;
  return {
    ...(typeof d.limit === 'number' ? { 'ratelimit-limit': String(d.limit) } : {}),
    'ratelimit-remaining': '0',
    ...(reset !== null ? { 'ratelimit-reset': String(reset) } : {}),
  };
}

export const AUTH_REALM = 'midnight-invoice';

export const errors = {
  badRequest: (message: string, details?: unknown) => new ApiError(400, 'bad_request', message, details),
  invalidJson: () => new ApiError(400, 'invalid_json', 'Request body must be valid JSON'),
  validation: (details: unknown, message = 'Request validation failed') =>
    new ApiError(400, 'validation_failed', message, details),
  invalidScope: (message: string, details?: unknown) => new ApiError(400, 'invalid_scope', message, details),
  unauthorized: (message = 'Missing or invalid bearer token') =>
    new ApiError(401, 'unauthorized', message, undefined, {
      'www-authenticate': `Bearer realm="${AUTH_REALM}", error="invalid_token"`,
    }),
  forbidden: (message: string) => new ApiError(403, 'forbidden', message),
  insufficientScope: (scope: string, also: string[] = []) =>
    new ApiError(403, 'insufficient_scope', `This credential lacks the "${scope}" scope`, { requiredScope: scope, ...(also.length ? { requiredScopes: [scope, ...also] } : {}) }, {
      'www-authenticate': `Bearer realm="${AUTH_REALM}", error="insufficient_scope", scope="${[scope, ...also].join(' ')}"`,
    }),
  notFound: (message = 'Not found') => new ApiError(404, 'not_found', message),
  conflict: (message: string, details?: unknown) => new ApiError(409, 'conflict', message, details),
  gone: (message: string, details?: unknown) => new ApiError(410, 'gone', message, details),
  preconditionFailed: (message: string, details?: unknown) => new ApiError(412, 'precondition_failed', message, details),
  payloadTooLarge: (limit: number) =>
    new ApiError(413, 'payload_too_large', `Request body exceeds ${limit} bytes`, { limitBytes: limit }),
  unsupportedMediaType: () => new ApiError(415, 'unsupported_media_type', 'Content-Type must be application/json'),
  methodNotAllowed: (allow: string) =>
    new ApiError(405, 'method_not_allowed', 'Method not allowed', undefined, { allow }),
  rateLimited: (retryAfterSeconds: number, limit?: number) =>
    new ApiError(429, 'rate_limited', 'Too many requests, slow down', { retryAfterSeconds, ...(limit ? { limit } : {}) }, {
      'retry-after': String(retryAfterSeconds),
    }),
  internal: () => new ApiError(500, 'internal_error', 'Internal server error'),
};
