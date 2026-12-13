/**
 * Opaque paging cursors for agent-facing lists (MCP tools and GET /search).
 * A cursor is base64url JSON tagged with the list it belongs to:
 * - `keyset`: the REST sync-feed position `{updated_since, after_id}` (the
 *   `next` object of GET /invoices|clients|templates);
 * - `offset`: a position in a sorted or ranked list, plus a fingerprint of
 *   the query so a cursor is never applied to a different query;
 * - `before`: the activity log's `next.before`.
 * Cursors are not secrets and carry no credentials; a malformed or foreign
 * cursor is a 400 bad_request.
 */
import { errors } from './errors';

export type Cursor =
  | { k: 'keyset'; l: string; u: string; a: string }
  | { k: 'offset'; l: string; o: number; q: string }
  | { k: 'before'; l: string; b: string };

const toB64Url = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64Url = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

export function encodeCursor(cursor: Cursor): string {
  return toB64Url(JSON.stringify(cursor));
}

export function decodeCursor<K extends Cursor['k']>(raw: string, list: string, kind: K): Extract<Cursor, { k: K }> {
  let parsed: Cursor | null = null;
  try {
    if (raw.length <= 1024) parsed = JSON.parse(fromB64Url(raw)) as Cursor;
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.l !== list || parsed.k !== kind) {
    throw errors.badRequest('Invalid cursor: pass nextCursor from the previous result of the same list, unchanged').withHint({
      next: 'Start again without a cursor, or pass nextCursor exactly as you received it from the same tool with the same filters.',
    });
  }
  return parsed as Extract<Cursor, { k: K }>;
}

/** A short fingerprint of the query a cursor belongs to (filters + sort), so a cursor cannot be reused with other filters. */
export function queryFingerprint(query: unknown): string {
  const text = JSON.stringify(query);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Page sizes for agent-facing lists: small by default, never unbounded. */
export const AGENT_PAGE = { default: 50, max: 200 } as const;
