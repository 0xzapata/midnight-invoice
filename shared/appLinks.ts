/**
 * Pages of the web app that API answers link to (`appUrl`), so an agent can
 * hand the user a link to the place where they see or must act on something.
 * Paths only; the server prefixes the public origin (APP_URL or the request
 * origin) with `appUrl()` in server/appLinks.ts. Keep in line with the routes
 * in src/App.tsx.
 */
export const APP_PATHS = {
  home: '/',
  invoice: (id: string) => `/invoice/${encodeURIComponent(id)}`,
  editInvoice: (id: string) => `/create/${encodeURIComponent(id)}`,
  clients: '/clients',
  templates: '/templates',
  recurring: '/recurring',
  agents: '/agents',
  activity: '/activity',
  settings: '/?tab=settings',
  approvals: '/approvals',
  approval: (id: string) => `/approvals?id=${encodeURIComponent(id)}`,
} as const;

export type AppEntityKind = 'invoice' | 'client' | 'template' | 'recurring';

/** The page that shows one entity (clients, templates and schedules have list pages, not per-item pages). */
export function appPathOf(kind: AppEntityKind, id: string): string {
  switch (kind) {
    case 'invoice':
      return APP_PATHS.invoice(id);
    case 'client':
      return APP_PATHS.clients;
    case 'template':
      return APP_PATHS.templates;
    case 'recurring':
      return APP_PATHS.recurring;
  }
}
