/**
 * Data access for approval requests (migration 0012_approvals.sql). Same rules
 * as server/db/repository.ts: parameterised statements only, scoped by
 * workspace_id (the hourly expiry is the one cross-workspace statement),
 * atomic steps are single statements or one batch.
 */
import type { ApprovalKind, ApprovalStatus } from '../../shared/approvals';
import { firstWith, type WriteAttachment } from '../db/repository';

export interface ApprovalRow {
  workspace_id: string;
  id: string;
  agent_id: string;
  agent_name: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  payload: string;
  payload_hash: string;
  summary: string;
  note: string | null;
  reasons: string;
  target_type: string | null;
  target_id: string | null;
  target_label: string | null;
  idempotency_key: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_by: 'user' | 'agent' | 'system' | null;
  result: string | null;
}

export interface NewApproval {
  workspaceId: string;
  id: string;
  agentId: string;
  agentName: string;
  kind: ApprovalKind;
  payload: string;
  payloadHash: string;
  summary: string;
  note: string | null;
  reasons: string[];
  target: { type: string; id: string; label: string | null } | null;
  idempotencyKey: string | null;
  now: string;
  expiresAt: string;
  maxOpen: number;
}

export function createApprovalRepository(db: D1Database) {
  return {
    /**
     * Inserts a pending request unless the agent already has an identical
     * open one (same payload hash) or `maxOpen` open ones. Returns the new
     * row, or null (then look up the duplicate / report the limit).
     */
    async insert(a: NewApproval, also?: WriteAttachment): Promise<ApprovalRow | null> {
      const stmt = db
        .prepare(
          `INSERT OR IGNORE INTO approval_requests
             (workspace_id, id, agent_id, agent_name, kind, status, payload, payload_hash, summary, note, reasons, target_type, target_id, target_label, idempotency_key, created_at, expires_at)
           SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE (SELECT COUNT(*) FROM approval_requests WHERE workspace_id = ? AND agent_id = ? AND status = 'pending' AND expires_at > ?) < ?
           RETURNING *`,
        )
        .bind(
          a.workspaceId,
          a.id,
          a.agentId,
          a.agentName,
          a.kind,
          a.payload,
          a.payloadHash,
          a.summary,
          a.note,
          JSON.stringify(a.reasons),
          a.target?.type ?? null,
          a.target?.id ?? null,
          a.target?.label ?? null,
          a.idempotencyKey,
          a.now,
          a.expiresAt,
          a.workspaceId,
          a.agentId,
          a.now,
          a.maxOpen,
        );
      return firstWith<ApprovalRow>(db, stmt, also);
    },

    async findOpenByHash(workspaceId: string, agentId: string, payloadHash: string): Promise<ApprovalRow | null> {
      return db
        .prepare(`SELECT * FROM approval_requests WHERE workspace_id = ? AND agent_id = ? AND payload_hash = ? AND status = 'pending'`)
        .bind(workspaceId, agentId, payloadHash)
        .first<ApprovalRow>();
    },

    /** The newest request an agent made with this Idempotency-Key (email sends). */
    async findByIdempotencyKey(workspaceId: string, agentId: string, key: string): Promise<ApprovalRow | null> {
      return db
        .prepare(`SELECT * FROM approval_requests WHERE workspace_id = ? AND agent_id = ? AND idempotency_key = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
        .bind(workspaceId, agentId, key)
        .first<ApprovalRow>();
    },

    async get(workspaceId: string, id: string): Promise<ApprovalRow | null> {
      return db.prepare('SELECT * FROM approval_requests WHERE workspace_id = ? AND id = ?').bind(workspaceId, id).first<ApprovalRow>();
    },

    async list(q: { workspaceId: string; agentId?: string; statuses?: ApprovalStatus[]; targetId?: string; now: string; limit: number; offset?: number }): Promise<ApprovalRow[]> {
      const where = ['workspace_id = ?'];
      const params: unknown[] = [q.workspaceId];
      if (q.agentId) {
        where.push('agent_id = ?');
        params.push(q.agentId);
      }
      if (q.targetId) {
        where.push('target_id = ?');
        params.push(q.targetId);
      }
      if (q.statuses?.length) {
        // `expired` includes pending rows past their expiry that the hourly job has not marked yet.
        const parts: string[] = [];
        const plain = q.statuses.filter((s) => s !== 'pending' && s !== 'expired');
        if (plain.length) {
          parts.push(`status IN (${plain.map(() => '?').join(', ')})`);
          params.push(...plain);
        }
        if (q.statuses.includes('pending')) {
          parts.push(`(status = 'pending' AND expires_at > ?)`);
          params.push(q.now);
        }
        if (q.statuses.includes('expired')) {
          parts.push(`(status = 'expired' OR (status = 'pending' AND expires_at <= ?))`);
          params.push(q.now);
        }
        where.push(`(${parts.join(' OR ')})`);
      }
      const { results } = await db
        .prepare(`SELECT * FROM approval_requests WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
        .bind(...params, q.limit, q.offset ?? 0)
        .all<ApprovalRow>();
      return results;
    },

    async countPending(workspaceId: string, now: string, agentId?: string): Promise<number> {
      const row = await db
        .prepare(`SELECT COUNT(*) AS n FROM approval_requests WHERE workspace_id = ? AND status = 'pending' AND expires_at > ?${agentId ? ' AND agent_id = ?' : ''}`)
        .bind(...[workspaceId, now, ...(agentId ? [agentId] : [])])
        .first<{ n: number }>();
      return row?.n ?? 0;
    },

    /**
     * Moves a pending, unexpired request to `to` (compare-and-set, so a
     * request is decided once). Returns the updated row or null.
     */
    async decide(
      a: { workspaceId: string; id: string; to: ApprovalStatus; by: 'user' | 'agent' | 'system'; now: string; result?: string | null; agentId?: string },
      also?: WriteAttachment,
    ): Promise<ApprovalRow | null> {
      const stmt = db
        .prepare(
          `UPDATE approval_requests SET status = ?, decided_at = ?, decided_by = ?, result = coalesce(?, result)
            WHERE workspace_id = ? AND id = ? AND status = 'pending' AND expires_at > ?${a.agentId ? ' AND agent_id = ?' : ''}
        RETURNING *`,
        )
        .bind(a.to, a.now, a.by, a.result ?? null, a.workspaceId, a.id, a.now, ...(a.agentId ? [a.agentId] : []));
      return firstWith<ApprovalRow>(db, stmt, also);
    },

    /** Records the outcome of an approved request (`approved` stays, or becomes `failed`). */
    async finish(a: { workspaceId: string; id: string; status: 'approved' | 'failed'; result: string }): Promise<ApprovalRow | null> {
      return db
        .prepare(`UPDATE approval_requests SET status = ?, result = ? WHERE workspace_id = ? AND id = ? AND status = 'approved' RETURNING *`)
        .bind(a.status, a.result, a.workspaceId, a.id)
        .first<ApprovalRow>();
    },

    /** Puts an approved request back to pending after a temporary failure (rate limit, provider down) so the user can retry. */
    async reopen(workspaceId: string, id: string): Promise<void> {
      await db
        .prepare(`UPDATE approval_requests SET status = 'pending', decided_at = NULL, decided_by = NULL WHERE workspace_id = ? AND id = ? AND status = 'approved'`)
        .bind(workspaceId, id)
        .run();
    },

    /** Marks requests past their expiry as expired (all workspaces, or one), returning them (bounded). */
    async expireDue(now: string, opts: { workspaceId?: string; limit?: number } = {}): Promise<ApprovalRow[]> {
      const { results } = await db
        .prepare(
          `UPDATE approval_requests SET status = 'expired', decided_at = ?, decided_by = 'system'
            WHERE rowid IN (SELECT rowid FROM approval_requests WHERE status = 'pending' AND expires_at <= ?${opts.workspaceId ? ' AND workspace_id = ?' : ''} LIMIT ?)
        RETURNING *`,
        )
        .bind(now, now, ...(opts.workspaceId ? [opts.workspaceId] : []), opts.limit ?? 500)
        .all<ApprovalRow>();
      return results;
    },

    /** Cancels the open requests of an agent (revoked). */
    async cancelForAgent(workspaceId: string, agentId: string, now: string): Promise<ApprovalRow[]> {
      const { results } = await db
        .prepare(
          `UPDATE approval_requests SET status = 'cancelled', decided_at = ?, decided_by = 'system',
                  result = '{"error":{"code":"agent_revoked","message":"The agent was disconnected, so its requests were cancelled."}}'
            WHERE workspace_id = ? AND agent_id = ? AND status = 'pending'
        RETURNING *`,
        )
        .bind(now, workspaceId, agentId)
        .all<ApprovalRow>();
      return results;
    },
  };
}

export type ApprovalRepository = ReturnType<typeof createApprovalRepository>;
