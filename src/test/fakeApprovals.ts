/**
 * In-memory `/approvals` routes for jsdom tests, installed on a fake API with
 * `installFakeApprovals(fake)` (like fakeRecurring.ts). Seed requests with
 * `add()`; approve/deny record what the browser sent (`decisions`) and move
 * the request out of `pending`. The real rules live in server/approvals.
 */
import type { ApprovalStatus, ApprovalWithPreview } from '../../shared/approvals';
import type { FakeApi, RecordedRequest } from './fakeApi';

export function installFakeApprovals(fake: FakeApi) {
  const approvals = new Map<string, ApprovalWithPreview>();
  const decisions: { id: string; action: 'approve' | 'deny'; body: unknown }[] = [];
  const state = { failNextApprove: null as { code: string; message: string } | null };
  let seq = 0;

  const listed = (statuses: ApprovalStatus[] | null) =>
    [...approvals.values()].filter((a) => !statuses || statuses.includes(a.status)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  fake.use((req: RecordedRequest) => {
    const { method, path, body } = req;
    if (!path.startsWith('/approvals')) return undefined;
    if (req.headers.authorization !== `Bearer ${fake.state.token}`) return fake.apiError(401, 'unauthorized', 'Missing or invalid bearer token');
    if (path === '/approvals' && method === 'GET') {
      const status = req.query.get('status');
      const list = listed(status ? (status.split(',') as ApprovalStatus[]) : null);
      return fake.json(200, { approvals: list, pendingCount: listed(['pending']).length });
    }
    const m = /^\/approvals\/([^/]+)(?:\/(approve|deny))?$/.exec(path);
    if (!m) return undefined;
    const existing = approvals.get(m[1]);
    if (!existing) return fake.apiError(404, 'not_found', 'Approval request not found');
    if (!m[2] && method === 'GET') return fake.json(200, { approval: existing });
    if (method !== 'POST') return undefined;
    if (existing.status !== 'pending') return fake.apiError(409, 'conflict', 'This request was already decided');
    decisions.push({ id: existing.id, action: m[2] as 'approve' | 'deny', body });
    const decidedAt = new Date().toISOString();
    let next: ApprovalWithPreview;
    if (m[2] === 'deny') next = { ...existing, status: 'denied', decidedAt, decidedBy: 'user', preview: undefined };
    else if (state.failNextApprove) {
      next = { ...existing, status: 'failed', decidedAt, decidedBy: 'user', result: { error: state.failNextApprove }, preview: undefined };
      state.failNextApprove = null;
    } else next = { ...existing, status: 'approved', decidedAt, decidedBy: 'user', result: existing.kind === 'settings.update' ? { fields: ['paymentDetails'] } : {}, preview: undefined };
    approvals.set(next.id, next);
    return fake.json(200, { approval: next });
  });

  return {
    approvals,
    decisions,
    state,
    add(input: Partial<ApprovalWithPreview> & Pick<ApprovalWithPreview, 'kind' | 'summary'>): ApprovalWithPreview {
      const id = `00000000-0000-4000-a000-${String(++seq).padStart(12, '0')}`;
      const createdAt = new Date(Date.now() - (100 - seq) * 60_000).toISOString();
      const a: ApprovalWithPreview = {
        id,
        status: 'pending',
        note: null,
        reasons: [],
        target: null,
        agent: { id: 'agent-claude', name: 'Claude Desktop' },
        payload: { changes: {} },
        createdAt,
        expiresAt: new Date(Date.parse(createdAt) + 7 * 86_400_000).toISOString(),
        decidedAt: null,
        decidedBy: null,
        result: null,
        approvalUrl: `http://localhost:3000/approvals?id=${id}`,
        ...input,
      };
      approvals.set(id, a);
      return a;
    },
  };
}
