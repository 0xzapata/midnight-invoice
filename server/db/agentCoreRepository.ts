/**
 * SQL for the agent-facing helpers in server/services/agentCore.ts (what an
 * agent may do and has used, its invoices waiting for review, the Bill To
 * parties of invoices for "import clients"). Same rules as repository.ts:
 * parameterised, scoped by workspace_id.
 */

export interface InvoicePartyRow {
  to_name: string;
  to_email: string;
  to_address: string;
  created_at: string;
}

export function createAgentCoreRepository(db: D1Database) {
  return {
    /** Current values of email counters (scope, window_start) pairs; missing ones are 0. */
    async emailCounters(pairs: { scope: string; windowStart: string }[]): Promise<number[]> {
      if (!pairs.length) return [];
      const rows = await db.batch(
        pairs.map((p) => db.prepare('SELECT count FROM email_counters WHERE scope = ? AND window_start = ?').bind(p.scope, p.windowStart)),
      );
      return rows.map((r) => ((r.results?.[0] as { count?: number } | undefined)?.count ?? 0));
    },

    /** Which of these invoices this agent created or changed last (live ones only). */
    async invoicesTouchedByAgent(workspaceId: string, agentId: string, ids: string[]): Promise<Set<string>> {
      if (!ids.length) return new Set();
      const { results } = await db
        .prepare(
          `SELECT id FROM invoices
            WHERE workspace_id = ? AND deleted_at IS NULL
              AND id IN (SELECT value FROM json_each(?))
              AND (json_extract(created_by, '$.agentId') = ? OR json_extract(updated_by, '$.agentId') = ?)`,
        )
        .bind(workspaceId, JSON.stringify(ids), agentId, agentId)
        .all<{ id: string }>();
      return new Set(results.map((r) => r.id));
    },

    /** Bill To parties of live invoices, newest first (bounded). */
    async invoiceParties(workspaceId: string, limit: number): Promise<InvoicePartyRow[]> {
      const { results } = await db
        .prepare(
          `SELECT coalesce(json_extract(data, '$.toName'), '') AS to_name,
                  coalesce(json_extract(data, '$.toEmail'), '') AS to_email,
                  coalesce(json_extract(data, '$.toAddress'), '') AS to_address,
                  created_at
             FROM invoices
            WHERE workspace_id = ? AND deleted_at IS NULL AND trim(coalesce(json_extract(data, '$.toName'), '')) <> ''
            ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .bind(workspaceId, limit)
        .all<InvoicePartyRow>();
      return results;
    },

    /** Name + email of every live client (for de-duplication). */
    async clientKeys(workspaceId: string): Promise<{ name: string; email: string }[]> {
      const { results } = await db
        .prepare(
          `SELECT coalesce(json_extract(data, '$.name'), '') AS name, coalesce(json_extract(data, '$.email'), '') AS email
             FROM clients WHERE workspace_id = ? AND deleted_at IS NULL`,
        )
        .bind(workspaceId)
        .all<{ name: string; email: string }>();
      return results;
    },
  };
}
