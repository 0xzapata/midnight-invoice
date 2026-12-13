/**
 * App links for approval requests, built with the one app-link helper
 * (server/appLinks.ts, paths in shared/appLinks.ts). The base URL is the
 * request's public origin (ServiceContext.appUrl) or the configured APP_URL.
 */
import { APP_PATHS, appUrl } from '../appLinks';
import type { ServiceContext } from '../services/invoices';

export function appBase(ctx: Pick<ServiceContext, 'appUrl' | 'deps'>): string {
  return (ctx.appUrl ?? ctx.deps.config.appUrl ?? '').replace(/\/+$/, '');
}

/** `/approvals?id=<id>` in the app: where the user reviews one request. */
export const approvalUrl = (ctx: Pick<ServiceContext, 'appUrl' | 'deps'>, id: string): string =>
  appUrl(appBase(ctx), APP_PATHS.approval(id)) ?? APP_PATHS.approval(id);
