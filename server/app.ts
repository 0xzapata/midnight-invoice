/**
 * Midnight Invoice API (Hono). `createApp(deps)` is pure wiring: tests call
 * `app.request(...)` with test deps; worker/index.ts builds deps from the
 * Worker env. Contract: shared/api.ts, server/openapi.ts, AGENT_API.md.
 */
import { Hono, type Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { CreateWorkspaceResponse, HealthResponse } from '../shared/api';
import { TOKEN_PREFIX } from '../shared/api';
import { authenticate, bearerToken, requireUser, type Principal } from './auth';
import { sha256Hex } from './crypto';
import { createRepository, type Repository } from './db/repository';
import type { AppDeps } from './deps';
import { ApiError, errors } from './errors';
import { clientIp, enforceRateLimit, publicBaseUrl, readJson, readJsonRequired, runInBackground } from './http';
import { createMcpEndpoint } from './mcp';
import { installOperator } from './operator';
import { installAccounts } from './accounts';
import { setTelemetryDetail } from './operator/hooks';
import { registerInvoiceStatusRoutes } from './routes/invoiceStatus';
import { registerInvoiceEmailRoutes } from './routes/invoiceEmail';
import { buildOpenApiDocument } from './openapi';
import { parsePdfTheme, pdfFilename } from './pdf/render';
import { LIMITS, listInvoicesQuerySchema, zodDetails } from './schemas';
import * as agents from './services/agents';
import * as invoices from './services/invoices';
import { registerClientRoutes } from './routes/clients';
import { registerTemplateRoutes } from './routes/templates';
import { mcpAuth, registerOAuthRoutes } from './oauth/routes';
import { registerActivityRoutes } from './routes/activity';
import { registerRecurringRoutes } from './recurring/routes';
import { registerAgentCoreRoutes } from './routes/agentCore';
import { idempotentCreate } from './routes/idempotent';
import { noteRejectedAgentKey, parseBulkUploadHeader, type ActivityRequest } from './services/activity';
import { downloadInvoicePdf } from './services/invoicePdf';
import { patchSettings, putSettings } from './services/settings';
import { isApprovalPending, pendingApprovalResponse } from './approvals/pending';
import { registerApprovalRoutes } from './approvals/routes';

export type AppEnv = { Variables: { principal: Principal } };

export function createApp(deps: AppDeps) {
  const repo: Repository = createRepository(deps.db);
  const mcp = createMcpEndpoint(deps, repo);
  const app = new Hono<AppEnv>();

  app.onError((error, c) => {
    if (error instanceof ApiError) return error.toResponse(publicBaseUrl(c, deps.config.appUrl));
    // An agent's call that needs the user: 202 with the pending request (server/approvals).
    if (isApprovalPending(error)) return pendingApprovalResponse(error.response);
    deps.logError?.(`Unhandled error on ${c.req.method} ${c.req.path}`, error);
    return errors.internal().toResponse();
  });
  app.notFound((c) => errors.notFound(`No route for ${c.req.method} ${c.req.path}`).toResponse());

  // API responses are never cacheable by shared caches and never sniffed.
  app.use('*', async (c, next) => {
    await next();
    if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
    c.res.headers.set('x-content-type-options', 'nosniff');
    // Security fix L6: API responses are data, never documents to render or frame.
    if (!c.res.headers.has('content-security-policy')) c.res.headers.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    c.res.headers.set('x-frame-options', 'DENY');
    if (!c.res.headers.has('referrer-policy')) c.res.headers.set('referrer-policy', 'no-referrer');
  });

  // Operator console: runtime settings + policy + telemetry hook for /api/*, and /api/operator routes.
  installOperator(app, deps, repo);
  // Optional user accounts (server/accounts): /api/account routes + "account required" policy for new workspaces.
  installAccounts(app, deps, repo);

  /** Activity-log origin of a request (services/activity.ts). */
  const activityOf = (c: Context, source: 'rest' | 'mcp' = 'rest'): ActivityRequest => ({
    source,
    requestId: c.req.header('cf-ray') ?? crypto.randomUUID(),
    bulkUploadId: parseBulkUploadHeader(c.req.header('x-midnight-sync')),
    waitUntil: (promise) => runInBackground(c, promise),
    telemetry: (detail) => setTelemetryDetail(c, detail),
  });

  /** Bearer auth for workspace tokens and agent keys. */
  const auth = createMiddleware<AppEnv>(async (c, next) => {
    let principal: Principal;
    try {
      principal = await authenticate(repo, c.req.header('authorization'));
    } catch (error) {
      // A revoked agent still trying its key is worth a (throttled) activity entry.
      const token = bearerToken(c.req.header('authorization'));
      if (error instanceof ApiError && error.status === 401 && token?.startsWith(TOKEN_PREFIX.agentKey)) {
        const ctx = { deps, activity: activityOf(c, c.req.path.startsWith('/api/mcp') ? 'mcp' : 'rest') };
        runInBackground(c, sha256Hex(token).then((hash) => noteRejectedAgentKey(ctx, hash)));
      }
      throw error;
    }
    c.set('principal', principal);
    if (principal.type === 'agent') {
      const now = deps.clock();
      const throttleMs = deps.config.lastUsedThrottleSeconds * 1000;
      const last = principal.lastUsedAt ? Date.parse(principal.lastUsedAt) : 0;
      if (now.getTime() - last >= throttleMs) {
        runInBackground(
          c,
          repo
            .touchAgentLastUsed(principal.workspaceId, principal.agentId, now.toISOString(), new Date(now.getTime() - throttleMs).toISOString())
            .catch((error) => deps.logError?.('Failed to update agent lastUsedAt', error)),
        );
      }
    }
    await next();
  });

  const svc = (c: Context<AppEnv>): invoices.ServiceContext => ({
    repo,
    deps,
    principal: c.get('principal'),
    activity: activityOf(c),
    appUrl: publicBaseUrl(c, deps.config.appUrl),
    // `?request_approval=false`: answer a call that needs the user with the 403 instead of an approval request.
    requestApproval: c.req.query('request_approval') !== 'false',
  });
  const actx = (c: Context) => ({ repo, deps, activity: activityOf(c) });
  const withEtag = (c: Context<AppEnv>, invoice: { revision: number }) => c.header('etag', invoices.etagOf(invoice));

  const v1 = new Hono<AppEnv>();

  // --- Meta -----------------------------------------------------------------
  v1.get('/health', (c) => c.json<HealthResponse>({ status: 'ok', time: deps.clock().toISOString() }));
  v1.get('/openapi.json', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.json(buildOpenApiDocument(publicBaseUrl(c, deps.config.appUrl)));
  });

  // --- Workspaces -----------------------------------------------------------
  v1.post('/workspaces', async (c) => {
    await enforceRateLimit(deps.rateLimiters.create, `workspace:${clientIp(c)}`);
    const token = deps.secrets.generate(TOKEN_PREFIX.workspace);
    const ws = await repo.createWorkspace(deps.ids.uuid(), await sha256Hex(token), deps.clock().toISOString());
    return c.json<CreateWorkspaceResponse>({ workspace: { id: ws.id, createdAt: ws.created_at }, token }, 201);
  });
  v1.get('/workspace', auth, async (c) => {
    const principal = c.get('principal');
    requireUser(principal);
    const ws = await repo.findWorkspace(principal.workspaceId);
    if (!ws) throw errors.unauthorized();
    return c.json({ workspace: { id: ws.id, createdAt: ws.created_at } });
  });
  v1.delete('/workspace', auth, async (c) => {
    const principal = c.get('principal');
    requireUser(principal);
    await repo.deleteWorkspace(principal.workspaceId);
    return c.body(null, 204);
  });

  // --- Agents: device flow ----------------------------------------------------
  v1.post('/agents/register', async (c) => {
    await enforceRateLimit(deps.rateLimiters.create, `register:${clientIp(c)}`);
    const body = await readJsonRequired(c, LIMITS.smallBodyBytes);
    return c.json(await agents.registerAgent({ repo, deps }, body, publicBaseUrl(c, deps.config.appUrl)), 201);
  });
  v1.post('/agents/token', async (c) => {
    await enforceRateLimit(deps.rateLimiters.poll, `token:${clientIp(c)}`);
    const body = await readJsonRequired(c, LIMITS.smallBodyBytes);
    return c.json(await agents.redeemDeviceCode(actx(c), body));
  });
  v1.get('/agents/registrations/:user_code', auth, async (c) => {
    await enforceRateLimit(deps.rateLimiters.poll, `usercode:${clientIp(c)}`);
    return c.json(await agents.previewRegistration({ repo, deps }, c.get('principal'), clientIp(c), c.req.param('user_code')));
  });
  v1.post('/agents/registrations/:user_code/approve', auth, async (c) => {
    await enforceRateLimit(deps.rateLimiters.poll, `usercode:${clientIp(c)}`);
    const body = await readJson(c, LIMITS.smallBodyBytes);
    return c.json(
      await agents.decideRegistration(actx(c), c.get('principal'), clientIp(c), c.req.param('user_code'), 'approved', body),
    );
  });
  v1.post('/agents/registrations/:user_code/deny', auth, async (c) => {
    await enforceRateLimit(deps.rateLimiters.poll, `usercode:${clientIp(c)}`);
    return c.json(
      await agents.decideRegistration(actx(c), c.get('principal'), clientIp(c), c.req.param('user_code'), 'denied', undefined),
    );
  });

  // --- Agents: management -----------------------------------------------------
  v1.get('/agents', auth, async (c) => c.json(await agents.listAgents({ repo, deps }, c.get('principal'))));
  // GET|DELETE /agents/me, /agents/me/reviews, /search, /currencies, duplicate, save as template, import clients.
  registerAgentCoreRoutes(v1, auth, svc);
  v1.delete('/agents/:id', auth, async (c) => {
    await agents.revokeAgent(actx(c), c.get('principal'), c.req.param('id'));
    return c.body(null, 204);
  });

  // --- Invoices ---------------------------------------------------------------
  v1.get('/invoices', auth, async (c) => {
    const parsed = listInvoicesQuerySchema.safeParse(c.req.query());
    if (!parsed.success) throw errors.validation(zodDetails(parsed.error), 'Invalid query parameters');
    const q = parsed.data;
    return c.json(
      await invoices.listInvoices(svc(c), {
        updatedSince: q.updated_since,
        afterId: q.after_id,
        includeDeleted: q.include_deleted === 'true',
        limit: q.limit,
        filters: invoices.listFiltersOf(q),
      }),
    );
  });
  v1.post('/invoices', auth, async (c) => {
    const ctx = svc(c);
    const body = await readJsonRequired(c, LIMITS.invoiceBodyBytes);
    const { body: res, status } = await idempotentCreate(c, ctx, 'POST /invoices', body, async () => ({ invoice: await invoices.createInvoice(ctx, body) }));
    withEtag(c, res.invoice);
    c.header('location', `/api/v1/invoices/${res.invoice.id}`);
    return c.json(res, status as 201);
  });
  v1.get('/invoices/next-number', auth, async (c) => c.json({ invoiceNumber: await invoices.nextInvoiceNumber(svc(c)) }));
  registerInvoiceStatusRoutes(v1, auth, svc);
  registerInvoiceEmailRoutes(v1, auth, svc);
  v1.get('/invoices/:id', auth, async (c) => {
    const invoice = await invoices.getInvoice(svc(c), c.req.param('id'));
    withEtag(c, invoice);
    return c.json({ invoice });
  });
  v1.put('/invoices/:id', auth, async (c) => {
    const body = await readJsonRequired(c, LIMITS.invoiceBodyBytes);
    const ifNoneMatch = c.req.header('if-none-match');
    if (ifNoneMatch !== undefined && ifNoneMatch.trim() !== '*') throw errors.badRequest('Only If-None-Match: * is supported');
    const { invoice, created } = await invoices.putInvoice(svc(c), c.req.param('id'), body, {
      ifMatch: invoices.parseIfMatch(c.req.header('if-match')),
      ifNoneMatchAny: ifNoneMatch !== undefined,
    });
    withEtag(c, invoice);
    return c.json({ invoice }, created ? 201 : 200);
  });
  v1.patch('/invoices/:id', auth, async (c) => {
    const body = await readJsonRequired(c, LIMITS.invoiceBodyBytes);
    const invoice = await invoices.patchInvoice(svc(c), c.req.param('id'), body, {
      ifMatch: invoices.parseIfMatch(c.req.header('if-match')),
    });
    withEtag(c, invoice);
    return c.json({ invoice });
  });
  v1.delete('/invoices/:id', auth, async (c) => {
    await invoices.deleteInvoice(svc(c), c.req.param('id'), { ifMatch: invoices.parseIfMatch(c.req.header('if-match')) });
    return c.body(null, 204);
  });
  v1.get('/invoices/:id/pdf', auth, async (c) => {
    const theme = parsePdfTheme(c.req.query('theme'));
    const { invoice, bytes } = await downloadInvoicePdf(svc(c), c.req.param('id'), theme);
    return new Response(bytes, {
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': `attachment; filename="${pdfFilename(invoice.invoiceNumber)}"`,
        'cache-control': 'private, no-store',
        etag: invoices.etagOf(invoice),
      },
    });
  });

  // --- Clients (server/routes/clients.ts) --------------------------------------
  registerClientRoutes(v1, auth, svc);

  // --- Templates (server/routes/templates.ts) ----------------------------------
  registerTemplateRoutes(v1, auth, svc);
  // --- Activity log (server/routes/activity.ts) --------------------------------
  registerActivityRoutes(v1, auth, svc);
  // --- Recurring invoices (server/recurring/routes.ts) -------------------------
  registerRecurringRoutes(v1, auth, svc);

  // --- Settings ---------------------------------------------------------------
  v1.get('/settings', auth, async (c) => c.json(await invoices.getSettings(svc(c))));
  // Workspace token: everything. Agents: settings:write, and sender details only through an approval (services/settings.ts).
  v1.put('/settings', auth, async (c) => c.json(await putSettings(svc(c), await readJsonRequired(c, LIMITS.invoiceBodyBytes))));
  v1.patch('/settings', auth, async (c) => c.json(await patchSettings(svc(c), await readJsonRequired(c, LIMITS.invoiceBodyBytes))));

  // --- Approvals: agent requests, user approves (server/approvals/routes.ts) -------
  registerApprovalRoutes(v1, auth, svc);

  // --- OAuth for the MCP endpoint (server/oauth/routes.ts) ------------------------
  const oauthRepo = registerOAuthRoutes(app, v1, auth, deps);

  app.route('/api/v1', v1);

  // --- MCP (Streamable HTTP, stateless, JSON responses) -------------------------
  app.post('/api/mcp', mcpAuth(deps, repo, oauthRepo, auth), async (c) => {
    const response = await mcp(c.req.raw, c.get('principal'), publicBaseUrl(c, deps.config.appUrl), activityOf(c, 'mcp'));
    return response;
  });
  // Same auth (API keys and OAuth tokens), but only read-only tools whatever the grant (server/mcp.ts).
  app.post('/api/mcp/readonly', mcpAuth(deps, repo, oauthRepo, auth), async (c) => {
    return mcp(c.req.raw, c.get('principal'), publicBaseUrl(c, deps.config.appUrl), activityOf(c, 'mcp'), { readOnly: true });
  });
  app.on(['GET', 'DELETE', 'PUT', 'PATCH'], ['/api/mcp', '/api/mcp/readonly'], () => errors.methodNotAllowed('POST').toResponse());

  return app;
}

export type App = ReturnType<typeof createApp>;
