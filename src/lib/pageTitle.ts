import { matchPath } from 'react-router';

/** Page name per route (first match wins); `null` = the app's default title. */
const ROUTE_TITLES: ReadonlyArray<[pattern: string, title: string]> = [
  ['/create/:id', 'Edit invoice'],
  ['/create', 'New invoice'],
  ['/invoice/:id', 'Invoice'],
  ['/clients', 'Clients'],
  ['/templates', 'Templates'],
  ['/recurring', 'Recurring invoices'],
  ['/agents/approve', 'Approve agent'],
  ['/agents/authorize', 'Authorize app'],
  ['/agents', 'Agents'],
  ['/approvals', 'Approvals'],
  ['/activity', 'Activity'],
  ['/account/connect', 'Account'],
  ['/account', 'Account'],
];

const DASHBOARD_TABS: Record<string, string> = { settings: 'Settings', coming: 'Coming soon' };

/** The page name for a location, or null for the dashboard's invoice list. */
export function pageTitle(pathname: string, search: string, invoiceNumber?: (id: string) => string | undefined): string | null {
  if (pathname === '/') return DASHBOARD_TABS[new URLSearchParams(search).get('tab') ?? ''] ?? null;
  for (const [pattern, title] of ROUTE_TITLES) {
    const match = matchPath(pattern, pathname);
    if (!match) continue;
    if (pattern === '/invoice/:id' && match.params.id) {
      const number = invoiceNumber?.(match.params.id);
      return number ? `Invoice ${number}` : title;
    }
    return title;
  }
  return 'Page not found';
}
