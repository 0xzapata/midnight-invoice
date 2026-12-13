/**
 * Internal hook point for approval lifecycle events. A later events/webhooks
 * feature subscribes here; nothing outside this process is called today.
 * Listeners run after the change is committed, must not throw (errors are
 * logged and swallowed) and receive ids and codes only, never payloads.
 */
import type { ApprovalKind, ApprovalStatus } from '../../shared/approvals';

export interface ApprovalEvent {
  type: 'approval.requested' | 'approval.approved' | 'approval.denied' | 'approval.expired' | 'approval.cancelled' | 'approval.failed';
  workspaceId: string;
  approvalId: string;
  kind: ApprovalKind;
  agentId: string;
  status: ApprovalStatus;
  at: string;
}

type Listener = (event: ApprovalEvent) => void | Promise<void>;
const listeners = new Set<Listener>();

/** Subscribes to approval events; returns the unsubscribe function. */
export function onApprovalEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitApprovalEvent(event: ApprovalEvent, logError?: (message: string, error: unknown) => void): void {
  for (const listener of listeners) {
    try {
      const result = listener(event);
      if (result && typeof (result as Promise<void>).catch === 'function') (result as Promise<void>).catch((error) => logError?.('Approval event listener failed', error));
    } catch (error) {
      logError?.('Approval event listener failed', error);
    }
  }
}
