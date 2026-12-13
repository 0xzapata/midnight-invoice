/** SQL for idempotent creates (migration 0014); used only by server/services/idempotency.ts. */
export interface IdempotencyRow {
  request_hash: string;
  state: 'pending' | 'done';
  status_code: number | null;
  response: string | null;
  created_at: string;
  expires_at: string;
}

export interface IdempotencySlot {
  workspaceId: string;
  caller: string;
  endpoint: string;
  key: string;
}

export function createIdempotencyRepository(db: D1Database) {
  return {
    /** Reserves the key; null when it was free (now pending), else the existing live row. Expired rows, and the same request abandoned while pending, are taken over. */
    async reserve(slot: IdempotencySlot, requestHash: string, now: string, expiresAt: string, staleBefore: string): Promise<IdempotencyRow | null> {
      const inserted = await db
        .prepare(
          `INSERT INTO idempotency_keys (workspace_id, caller, endpoint, key, request_hash, state, created_at, expires_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7)
           ON CONFLICT (workspace_id, caller, endpoint, key) DO UPDATE SET
             request_hash = excluded.request_hash, state = 'pending', status_code = NULL, response = NULL,
             created_at = excluded.created_at, expires_at = excluded.expires_at
           WHERE idempotency_keys.expires_at <= ?6
              OR (idempotency_keys.state = 'pending' AND idempotency_keys.created_at <= ?8 AND idempotency_keys.request_hash = excluded.request_hash)
           RETURNING 1 AS ok`,
        )
        .bind(slot.workspaceId, slot.caller, slot.endpoint, slot.key, requestHash, now, expiresAt, staleBefore)
        .first<{ ok: number }>();
      if (inserted) return null;
      return db
        .prepare(
          `SELECT request_hash, state, status_code, response, created_at, expires_at FROM idempotency_keys
            WHERE workspace_id = ? AND caller = ? AND endpoint = ? AND key = ?`,
        )
        .bind(slot.workspaceId, slot.caller, slot.endpoint, slot.key)
        .first<IdempotencyRow>();
    },

    async complete(slot: IdempotencySlot, requestHash: string, statusCode: number, response: string): Promise<void> {
      await db
        .prepare(
          `UPDATE idempotency_keys SET state = 'done', status_code = ?, response = ?
            WHERE workspace_id = ? AND caller = ? AND endpoint = ? AND key = ? AND request_hash = ? AND state = 'pending'`,
        )
        .bind(statusCode, response, slot.workspaceId, slot.caller, slot.endpoint, slot.key, requestHash)
        .run();
    },

    /** Frees a reservation whose request failed, so a retry can run it again. */
    async release(slot: IdempotencySlot, requestHash: string): Promise<void> {
      await db
        .prepare(`DELETE FROM idempotency_keys WHERE workspace_id = ? AND caller = ? AND endpoint = ? AND key = ? AND request_hash = ? AND state = 'pending'`)
        .bind(slot.workspaceId, slot.caller, slot.endpoint, slot.key, requestHash)
        .run();
    },

    async pruneExpired(now: string): Promise<void> {
      await db.prepare('DELETE FROM idempotency_keys WHERE expires_at <= ?').bind(now).run();
    },
  };
}
