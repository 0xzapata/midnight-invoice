/**
 * The one helper for links into the web app (`appUrl` on agent-facing
 * results and errors). `baseUrl` is the public origin: APP_URL when set,
 * else the request origin (`publicBaseUrl` in server/http.ts).
 */
import { appPathOf, type AppEntityKind } from '../shared/appLinks';

export { APP_PATHS, appPathOf, type AppEntityKind } from '../shared/appLinks';

export function appUrl(baseUrl: string | undefined, path: string): string | undefined {
  if (!baseUrl) return undefined;
  if (/^https?:\/\//.test(path)) return path;
  return `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

export function entityAppUrl(baseUrl: string | undefined, kind: AppEntityKind, id: string): string | undefined {
  return appUrl(baseUrl, appPathOf(kind, id));
}
