/**
 * The scope-gated tool registrar every MCP tool module uses (built per
 * request by server/mcp.ts), plus small result helpers.
 *
 * - A tool is listed only when the credential has its scope (and the extra
 *   scopes in `also`). A tool it lacks is not a silent "unknown tool": a call
 *   answers a structured `insufficient_scope` error naming the scopes and
 *   saying the user must re-authorise (and `get_my_access` lists it).
 * - On the read-only endpoint only tools with `readOnlyHint: true` are listed.
 * - Every tool has an `outputSchema` (server/mcpOutputs.ts); results get
 *   `appUrl` links (server/agentViews.ts `linkResult`); failures are tool
 *   errors with `{ error: { code, message, next?, appUrl?, retryAfter?, requiredScopes? } }`.
 */
import type { CallToolResult, ScopeChallengeHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Scope } from '../shared/api';
import { AGENT_PAGE, decodeCursor, encodeCursor } from './cursor';

export interface ToolConfig<S extends z.ZodObject> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: Record<string, boolean>;
  /** Scopes needed besides the main one (the tool is locked without them). */
  also?: Scope[];
  /** OAuth step-up: the SDK answers 403 insufficient_scope with a larger scope set (server/approvals/mcp.ts). */
  scopeChallenge?: ScopeChallengeHandler;
}

/** `scope` null = any credential (e.g. get_my_access). */
export type ToolRegistrar = <S extends z.ZodObject>(name: string, scope: Scope | null, config: ToolConfig<S>, run: (args: z.infer<S>) => Promise<CallToolResult>) => void;

/** Compact JSON text + the same value as structured content. */
export function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> };
}

/** Optional `idempotencyKey` argument of the create tools (same rules as the REST Idempotency-Key header). */
export const IDEMPOTENCY_KEY_DOC =
  'Optional key (1-255 printable ASCII characters, e.g. a UUID you generate) that makes retries safe: repeating the call with the same key within 24 hours returns the first result instead of creating a second record; the same key with different arguments fails with idempotency_conflict.';

// ---------------------------------------------------------------------------
// Paging and detail arguments shared by the list tools
// ---------------------------------------------------------------------------

export const pageArgs = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(AGENT_PAGE.max)
    .optional()
    .describe(`Page size (default ${AGENT_PAGE.default}, max ${AGENT_PAGE.max}).`),
  cursor: z.string().max(1024).optional().describe('nextCursor from the previous page of the same call (same filters); omit for the first page.'),
};

export const detailArg = {
  detail: z
    .enum(['summary', 'full'])
    .optional()
    .describe('"summary" (default): compact records with id, appUrl and the key fields. "full": whole records (larger; prefer the get_* tool for one record).'),
};

/** The keyset position a list cursor names (the REST `next` of GET /invoices|clients|templates). */
export function keysetFrom(cursor: string | undefined, list: string): { updatedSince?: string; afterId?: string } {
  if (!cursor) return {};
  const c = decodeCursor(cursor, list, 'keyset');
  return { updatedSince: c.u, afterId: c.a };
}

export function keysetNext(list: string, next: { updated_since: string; after_id: string } | null): string | null {
  return next ? encodeCursor({ k: 'keyset', l: list, u: next.updated_since, a: next.after_id }) : null;
}
