/**
 * The "pending approval" signal: thrown by a use-case when an agent's call
 * became an approval request, so REST answers 202 and MCP a normal
 * structured result (server/app.ts onError, server/mcp.ts tool helper).
 * Deliberately not an ApiError: nothing failed, nothing was done yet.
 */
import type { PendingApprovalResponse } from '../../shared/approvals';

export class ApprovalPending extends Error {
  constructor(readonly response: PendingApprovalResponse) {
    super('pending_approval');
    this.name = 'ApprovalPending';
  }
}

export const isApprovalPending = (error: unknown): error is ApprovalPending => error instanceof ApprovalPending;

/** The REST answer: 202 Accepted, `Location` = the request to poll. */
export function pendingApprovalResponse(body: PendingApprovalResponse): Response {
  return new Response(JSON.stringify(body), {
    status: 202,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      location: `/api/v1/approvals/${body.approvalId}`,
    },
  });
}
