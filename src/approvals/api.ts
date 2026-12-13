/**
 * Agent approval requests in the browser: server state (react-query), not a
 * synced collection. They exist only in the cloud workspace, so every query
 * here is disabled while cloud sync is off (no request is made) and the page
 * explains how to turn it on. Only this browser's workspace / device token
 * can approve or deny; agents never can (server rule).
 */
import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { syncNow } from '@/lib/sync/engine';
import { useCloudEnabled, useCloudStore } from '@/stores/useCloudStore';
import type { ApprovalResponse, ApprovalStatus, ApproveApprovalRequest, ListApprovalsResponse } from '../../shared/approvals';

const path = (id: string) => `/approvals/${encodeURIComponent(id)}`;

export const approvalsApi = {
  list: (q: { status?: ApprovalStatus[]; limit?: number } = {}) =>
    api.request<ListApprovalsResponse>('GET', '/approvals', { query: { status: q.status?.join(','), limit: q.limit } }),
  get: (id: string) => api.request<ApprovalResponse>('GET', path(id)),
  approve: (id: string, body: ApproveApprovalRequest = {}) => api.request<ApprovalResponse>('POST', `${path(id)}/approve`, { body }),
  deny: (id: string) => api.request<ApprovalResponse>('POST', `${path(id)}/deny`),
};

export const APPROVALS_KEY = ['approvals'] as const;
const PENDING_KEY = ['approvals', 'pending'] as const;
const ALL_KEY = ['approvals', 'all'] as const;

/** Refetches a query after sync cycles, at most every `minMs` (the header badge must not poll every 15 s). */
function useRefreshOnSync(queryKey: readonly unknown[], enabled: boolean, minMs: number) {
  const queryClient = useQueryClient();
  const lastSyncedAt = useCloudStore((s) => s.lastSyncedAt);
  const seen = useRef(lastSyncedAt);
  useEffect(() => {
    if (!enabled || seen.current === lastSyncedAt) return;
    seen.current = lastSyncedAt;
    const state = queryClient.getQueryState(queryKey);
    if (state && Date.now() - state.dataUpdatedAt < minMs) return;
    void queryClient.invalidateQueries({ queryKey, exact: true });
  }, [enabled, lastSyncedAt, minMs, queryClient, queryKey]);
}

/** Open requests of the workspace (header badge, invoice banner). */
export function usePendingApprovals() {
  const enabled = useCloudEnabled();
  const query = useQuery({
    queryKey: PENDING_KEY,
    queryFn: () => approvalsApi.list({ status: ['pending'], limit: 200 }),
    enabled,
    staleTime: 30_000,
  });
  useRefreshOnSync(PENDING_KEY, enabled, 30_000);
  return query;
}

/** Every request, newest first (the Approvals page: pending ones carry a live preview). */
export function useAllApprovals() {
  const enabled = useCloudEnabled();
  const query = useQuery({ queryKey: ALL_KEY, queryFn: () => approvalsApi.list({ limit: 200 }), enabled });
  useRefreshOnSync(ALL_KEY, enabled, 5_000);
  return query;
}

/** Approve / deny; refreshes every approvals query and pulls what the action changed (invoice status, settings). */
export function useDecideApproval() {
  const queryClient = useQueryClient();
  const settle = async () => {
    await queryClient.invalidateQueries({ queryKey: APPROVALS_KEY });
    void queryClient.invalidateQueries({ queryKey: ['agents'] });
    void queryClient.invalidateQueries({ queryKey: ['recurring'] });
    void queryClient.invalidateQueries({ queryKey: ['activity'] });
    // Settings are pulled only on request: an approved settings change must reach this browser's defaults.
    void syncNow({ pullSettings: true });
  };
  const approve = useMutation({
    mutationFn: (args: { id: string; body?: ApproveApprovalRequest }) => approvalsApi.approve(args.id, args.body),
    onSettled: settle,
  });
  const deny = useMutation({ mutationFn: (id: string) => approvalsApi.deny(id), onSettled: settle });
  return { approve, deny };
}
