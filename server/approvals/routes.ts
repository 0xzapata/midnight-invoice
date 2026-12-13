/**
 * /api/v1/approvals routes (registered by createApp; use-cases in
 * server/approvals/service.ts, contract in shared/approvals.ts):
 * - GET  /approvals                  user: every request (pending ones with a preview); agent: its own
 * - POST /approvals                  agents only: ask explicitly → 202 pending_approval
 * - GET  /approvals/:id
 * - POST /approvals/:id/approve      workspace / device token only
 * - POST /approvals/:id/deny         workspace / device token only
 * - POST /approvals/:id/cancel       the requesting agent only
 */
import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app';
import { clientIp, readJson, readJsonRequired } from '../http';
import { parseIfMatch, type ServiceContext } from '../services/invoices';
import { pendingApprovalResponse } from './pending';
import * as approvals from './service';

const BODY_BYTES = 16 * 1024;

export function registerApprovalRoutes(v1: Hono<AppEnv>, auth: MiddlewareHandler<AppEnv>, svc: (c: Context<AppEnv>) => ServiceContext) {
  v1.get('/approvals', auth, async (c) => c.json(await approvals.listApprovals(svc(c), approvals.parseListApprovalsQuery(c.req.query()))));
  v1.post('/approvals', auth, async (c) => pendingApprovalResponse(await approvals.requestApprovalExplicitly(svc(c), await readJsonRequired(c, BODY_BYTES))));
  v1.get('/approvals/:id', auth, async (c) => c.json({ approval: await approvals.getApproval(svc(c), c.req.param('id')) }));
  v1.post('/approvals/:id/approve', auth, async (c) => {
    const body = await readJson(c, BODY_BYTES);
    const approval = await approvals.approveApproval(svc(c), c.req.param('id'), body, { ifMatch: parseIfMatch(c.req.header('if-match')), clientIp: clientIp(c) });
    return c.json({ approval });
  });
  v1.post('/approvals/:id/deny', auth, async (c) => c.json({ approval: await approvals.denyApproval(svc(c), c.req.param('id')) }));
  v1.post('/approvals/:id/cancel', auth, async (c) => c.json({ approval: await approvals.cancelApproval(svc(c), c.req.param('id')) }));
}
