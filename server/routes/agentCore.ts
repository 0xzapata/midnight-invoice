/**
 * Agent-facing REST routes (registered by createApp before the /agents/:id
 * and /invoices/:id routes): search, currencies, the caller's own access /
 * reviews / disconnect, duplicate, save as template, import clients.
 * Same use-cases as the MCP tools (server/services/agentCore.ts, search.ts).
 */
import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { AgentMeResponse } from '../../shared/api';
import type { AppEnv } from '../app';
import { errors } from '../errors';
import { readJson, readJsonRequired } from '../http';
import { LIMITS } from '../schemas';
import { describeAccess, duplicateInvoice, importClientsFromInvoices, listCurrencies, listPendingReviews, saveInvoiceAsTemplate } from '../services/agentCore';
import { disconnectSelf } from '../services/agents';
import { etagOf, type ServiceContext } from '../services/invoices';
import { parseSearchParams, search } from '../services/search';
import { idempotentCreate } from './idempotent';

export function registerAgentCoreRoutes(v1: Hono<AppEnv>, auth: MiddlewareHandler<AppEnv>, svc: (c: Context<AppEnv>) => ServiceContext) {
  v1.get('/search', auth, async (c) => c.json(await search(svc(c), parseSearchParams(c.req.query()))));
  v1.get('/currencies', auth, (c) => {
    c.header('cache-control', 'private, max-age=3600');
    return c.json(listCurrencies());
  });

  // --- The calling agent itself -------------------------------------------------
  v1.get('/agents/me', auth, async (c) => {
    const p = c.get('principal');
    if (p.type !== 'agent') throw errors.forbidden('This endpoint requires an agent API key');
    return c.json<AgentMeResponse>({
      agent: {
        id: p.agentId,
        name: p.agentName,
        description: p.agentDescription,
        scopes: [...p.scopes],
        workspace_id: p.workspaceId,
        createdAt: p.agentCreatedAt,
      },
      access: await describeAccess(svc(c)),
    });
  });
  v1.get('/agents/me/reviews', auth, async (c) => c.json(await listPendingReviews(svc(c))));
  v1.delete('/agents/me', auth, async (c) => {
    const ctx = svc(c);
    return c.json(await disconnectSelf(ctx, ctx.principal));
  });

  // --- Small capabilities --------------------------------------------------------
  v1.post('/invoices/:id/duplicate', auth, async (c) => {
    const ctx = svc(c);
    const id = c.req.param('id');
    const body = await readJson(c, LIMITS.smallBodyBytes);
    const { body: result, status } = await idempotentCreate(c, ctx, 'POST /invoices/:id/duplicate', { id, body: body ?? null }, () => duplicateInvoice(ctx, id, body));
    c.header('etag', etagOf(result.invoice));
    c.header('location', `/api/v1/invoices/${result.invoice.id}`);
    return c.json(result, status as 201);
  });
  v1.post('/invoices/:id/save-as-template', auth, async (c) => {
    const ctx = svc(c);
    const id = c.req.param('id');
    const body = await readJsonRequired(c, LIMITS.smallBodyBytes);
    const { body: result, status } = await idempotentCreate(c, ctx, 'POST /invoices/:id/save-as-template', { id, body }, () => saveInvoiceAsTemplate(ctx, id, body));
    c.header('etag', `"${result.template.revision}"`);
    c.header('location', `/api/v1/templates/${result.template.id}`);
    return c.json(result, status as 201);
  });
  v1.post('/clients/import-from-invoices', auth, async (c) => c.json(await importClientsFromInvoices(svc(c), await readJson(c, LIMITS.smallBodyBytes))));
}
