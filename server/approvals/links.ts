/**
 * App links for the user (minimal local helper; feat/agent-core adds the
 * general app-link helpers — unify on merge). The base URL is the request's
 * public origin (ServiceContext.appUrl) or the configured APP_URL.
 */
import type { ServiceContext } from '../services/invoices';

export function appBase(ctx: Pick<ServiceContext, 'appUrl' | 'deps'>): string {
  return (ctx.appUrl ?? ctx.deps.config.appUrl ?? '').replace(/\/+$/, '');
}

/** `/approvals?id=<id>` in the app: where the user reviews one request. */
export const approvalUrl = (ctx: Pick<ServiceContext, 'appUrl' | 'deps'>, id: string) => `${appBase(ctx)}/approvals?id=${encodeURIComponent(id)}`;
