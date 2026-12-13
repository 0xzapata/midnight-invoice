/**
 * The agent surface over REST: search, get by number / sort filters,
 * idempotent creates, error guidance, GET/DELETE /agents/me, pending
 * reviews, duplicate, save as template, import clients, template preview /
 * placeholders, unsaved recurring preview, currencies and RateLimit headers.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActivityEntry } from '../shared/activity';
import type { Scope } from '../shared/api';
import { defaultDeps } from './deps';
import { oauthPruneJob } from './oauth/jobs';
import { api, type Api, buildApp, connectAgent, countingLimiter, createWorkspace, readPublicAsset, sampleInvoice, startD1, TestClock } from './test/helpers';

let d1: Awaited<ReturnType<typeof startD1>>;
beforeAll(async () => {
  d1 = await startD1();
});
afterAll(async () => {
  await d1?.close();
});

const EVERYTHING: Scope[] = ['invoices:read', 'invoices:write', 'clients:read', 'clients:write', 'templates:read', 'templates:write', 'recurring:read', 'recurring:write', 'activity:read'];

function setup(clock = new TestClock()) {
  const built = buildApp(d1.db, { clock: clock.fn });
  return { app: built.app, client: api(built.app), errors: built.errors, clock };
}

async function activity(client: Api, token: string): Promise<ActivityEntry[]> {
  return (await client.get('/api/v1/activity?limit=200', token)).json.activity;
}

const SETTINGS = { fromName: 'Midnight Studio', fromAddress: '', fromEmail: 'me@studio.example', paymentDetails: 'IBAN 1', taxRate: 0, currency: 'USD' };
/** A workspace whose settings name the sender (templates and schedules need fromName). */
async function workspaceWithSettings(client: Api) {
  const ws = await createWorkspace(client);
  const res = await client.put('/api/v1/settings', SETTINGS, ws.token);
  if (res.status !== 200) throw new Error(`settings: ${res.status} ${res.text}`);
  return ws;
}

async function createInvoice(client: Api, token: string, body: Record<string, unknown> = {}) {
  const res = await client.post('/api/v1/invoices', sampleInvoice(body), token);
  if (res.status !== 201) throw new Error(`create invoice: ${res.status} ${res.text}`);
  return res.json.invoice;
}

describe('search', () => {
  it('finds invoices, clients and templates by text with ranked compact results and app links', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const globex = (await client.post('/api/v1/clients', { name: 'Globex Corporation', email: 'billing@globex.example' }, ws.token)).json.client;
    await createInvoice(client, ws.token, { toName: 'Globex Corporation', clientId: globex.id, lineItems: [{ description: 'March retainer', quantity: 1, price: 900 }] });
    await createInvoice(client, ws.token, { toName: 'Initech', lineItems: [{ description: 'Globex referral bonus', quantity: 1, price: 50 }] });
    await client.post('/api/v1/templates', { name: 'Globex monthly', lineItems: [{ description: 'Retainer', quantity: 1, price: 900 }] }, ws.token);

    const res = await client.get('/api/v1/search?q=globex', ws.token);
    expect(res.status).toBe(200);
    const types = res.json.results.map((r: { type: string }) => r.type).sort();
    expect(types).toEqual(['client', 'invoice', 'invoice', 'template']);
    for (const r of res.json.results) {
      expect(r.appUrl).toMatch(/^http:\/\/app\.test\//);
      expect(r).not.toHaveProperty('lineItems'); // compact
    }
    // The invoice billed to Globex ranks above the one that only mentions it in a line.
    const invoiceHits = res.json.results.filter((r: { type: string }) => r.type === 'invoice');
    expect(invoiceHits[0].client).toBe('Globex Corporation');
    expect(res.json.truncated).toBe(false);

    // All words must match.
    const both = await client.get('/api/v1/search?q=globex%20march', ws.token);
    expect(both.json.results.map((r: { type: string; client?: string }) => [r.type, r.client])).toEqual([['invoice', 'Globex Corporation']]);
  });

  it('filters by status (incl. overdue), dates and amounts, sorts, and pages with a cursor', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const a = await createInvoice(client, ws.token, { toName: 'A', issueDate: '2026-01-10', dueDate: '2026-02-01', lineItems: [{ description: 'x', quantity: 1, price: 100 }] });
    await client.post(`/api/v1/invoices/${a.id}/mark-sent`, undefined, ws.token);
    await createInvoice(client, ws.token, { toName: 'B', issueDate: '2026-03-10', lineItems: [{ description: 'x', quantity: 1, price: 500 }] });
    await createInvoice(client, ws.token, { toName: 'C', issueDate: '2026-05-10', lineItems: [{ description: 'x', quantity: 1, price: 1000 }] });

    const overdue = await client.get('/api/v1/search?status=overdue', ws.token);
    expect(overdue.json.results.map((r: { client: string; isOverdue: boolean }) => [r.client, r.isOverdue])).toEqual([['A', true]]);

    const range = await client.get('/api/v1/search?from=2026-03-01&to=2026-12-31&min_total=200&sort=-total', ws.token);
    expect(range.json.results.map((r: { client: string }) => r.client)).toEqual(['C', 'B']);

    const first = await client.get('/api/v1/search?type=invoice&sort=issue_date&limit=2', ws.token);
    expect(first.json.results.map((r: { client: string }) => r.client)).toEqual(['A', 'B']);
    expect(first.json.truncated).toBe(true);
    const second = await client.get(`/api/v1/search?type=invoice&sort=issue_date&limit=2&cursor=${encodeURIComponent(first.json.nextCursor)}`, ws.token);
    expect(second.json.results.map((r: { client: string }) => r.client)).toEqual(['C']);
    expect(second.json.nextCursor).toBeNull();

    // A cursor is bound to its query.
    const mismatch = await client.get(`/api/v1/search?type=invoice&sort=total&limit=2&cursor=${encodeURIComponent(first.json.nextCursor)}`, ws.token);
    expect(mismatch.status).toBe(400);
    expect((await client.get('/api/v1/search?cursor=garbage', ws.token)).status).toBe(400);
    expect((await client.get('/api/v1/search?status=late', ws.token)).json.error.code).toBe('validation_failed');
  });

  it('searches only the types the agent may read and says which it skipped', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    await client.post('/api/v1/clients', { name: 'Hooli' }, ws.token);
    await createInvoice(client, ws.token, { toName: 'Hooli' });
    const agent = await connectAgent(client, ws.token, ['invoices:read']);
    const res = await client.get('/api/v1/search?q=hooli', agent.api_key);
    expect(res.json.results.map((r: { type: string }) => r.type)).toEqual(['invoice']);
    expect(res.json.skipped).toEqual(expect.arrayContaining([{ type: 'client', requiredScope: 'clients:read' }, { type: 'template', requiredScope: 'templates:read' }]));
  });

  it('GET /invoices?invoice_number= finds an invoice by its number', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const inv = await createInvoice(client, ws.token, { invoiceNumber: 'ACME-7' });
    await createInvoice(client, ws.token);
    const res = await client.get('/api/v1/invoices?invoice_number=acme-7', ws.token);
    expect(res.json.invoices.map((i: { id: string }) => i.id)).toEqual([inv.id]);
  });
});

describe('idempotent creates (Idempotency-Key)', () => {
  it('replays the original response within 24 h and creates only once', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const key = { 'idempotency-key': 'create-1' };
    const first = await client.post('/api/v1/invoices', sampleInvoice(), ws.token, key);
    expect(first.status).toBe(201);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    const again = await client.post('/api/v1/invoices', sampleInvoice(), ws.token, key);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.json.invoice.id).toBe(first.json.invoice.id);
    expect((await client.get('/api/v1/invoices', ws.token)).json.invoices).toHaveLength(1);
    // Only one activity entry.
    expect((await activity(client, ws.token)).filter((e) => e.action === 'invoice.created')).toHaveLength(1);
  });

  it('refuses the same key for a different request (409) and the reserved internal: prefix (400)', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    await client.post('/api/v1/clients', { name: 'One' }, ws.token, { 'idempotency-key': 'k' });
    const conflict = await client.post('/api/v1/clients', { name: 'Two' }, ws.token, { 'idempotency-key': 'k' });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('idempotency_conflict');
    const reserved = await client.post('/api/v1/clients', { name: 'Two' }, ws.token, { 'idempotency-key': 'internal:recurring/x/y' });
    expect(reserved.status).toBe(400);
    expect((await client.get('/api/v1/clients', ws.token)).json.clients).toHaveLength(1);
  });

  it('keys are per caller and endpoint; failed requests free the key', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, EVERYTHING);
    const key = { 'idempotency-key': 'same' };
    const a = await client.post('/api/v1/templates', { name: 'T', lineItems: [{ description: 'x', quantity: 1, price: 1 }] }, ws.token, key);
    const b = await client.post('/api/v1/templates', { name: 'T', lineItems: [{ description: 'x', quantity: 1, price: 1 }] }, agent.api_key, key);
    expect(b.json.template.id).not.toBe(a.json.template.id);
    const invalid = await client.post('/api/v1/invoices', { lineItems: [] }, ws.token, { 'idempotency-key': 'retry-me' });
    expect(invalid.status).toBe(400);
    const fixed = await client.post('/api/v1/invoices', sampleInvoice(), ws.token, { 'idempotency-key': 'retry-me' });
    expect(fixed.status).toBe(201);
  });

  it('expires after 24 h and the hourly job prunes expired keys', async () => {
    const clock = new TestClock();
    const { client } = setup(clock);
    const ws = await createWorkspace(client);
    const key = { 'idempotency-key': 'daily' };
    const first = await client.post('/api/v1/invoices', sampleInvoice(), ws.token, key);
    clock.advance(25 * 3_600_000);
    const later = await client.post('/api/v1/invoices', sampleInvoice(), ws.token, key);
    expect(later.json.invoice.id).not.toBe(first.json.invoice.id);

    clock.advance(25 * 3_600_000);
    const deps = defaultDeps({ db: d1.db, readAsset: readPublicAsset, clock: clock.fn });
    await oauthPruneJob.run({ deps, cron: oauthPruneJob.cron, scheduledTime: clock.now.getTime() });
    const left = await d1.db.prepare('SELECT COUNT(*) AS n FROM idempotency_keys WHERE workspace_id = ?').bind(ws.workspace.id).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it('covers instantiate, duplicate and recurring creates too', async () => {
    const { client } = setup();
    const ws = await workspaceWithSettings(client);
    const acme = (await client.post('/api/v1/clients', { name: 'Acme' }, ws.token)).json.client;
    const template = (await client.post('/api/v1/templates', { name: 'T', clientId: acme.id, lineItems: [{ description: 'x', quantity: 1, price: 1 }] }, ws.token)).json.template;
    const key = { 'idempotency-key': 'i1' };
    const i1 = await client.post(`/api/v1/templates/${template.id}/instantiate`, {}, ws.token, key);
    expect(i1.status).toBe(201);
    const i2 = await client.post(`/api/v1/templates/${template.id}/instantiate`, {}, ws.token, key);
    expect(i2.json.invoice.id).toBe(i1.json.invoice.id);
    const d1r = await client.post(`/api/v1/invoices/${i1.json.invoice.id}/duplicate`, {}, ws.token, key);
    const d2r = await client.post(`/api/v1/invoices/${i1.json.invoice.id}/duplicate`, {}, ws.token, key);
    expect(d2r.json.invoice.id).toBe(d1r.json.invoice.id);
    const body = { name: 'R', templateId: template.id, frequency: 'monthly', startDate: '2027-01-01', timezone: 'UTC' };
    const r1 = await client.post('/api/v1/recurring', body, ws.token, key);
    const r2 = await client.post('/api/v1/recurring', body, ws.token, key);
    expect(r1.status).toBe(201);
    expect(r2.json.recurring.id).toBe(r1.json.recurring.id);
  });
});

describe('error guidance', () => {
  it('insufficient_scope names the required scopes and what to do', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['invoices:read']);
    const res = await client.post('/api/v1/invoices', sampleInvoice(), agent.api_key);
    expect(res.status).toBe(403);
    expect(res.json.error).toMatchObject({ code: 'insufficient_scope', requiredScopes: ['invoices:write'] });
    expect(res.json.error.next).toMatch(/re-?authori[sz]e/i);
  });

  it('not found carries a next hint; 404s never leak tokens', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const res = await client.get('/api/v1/invoices/00000000-0000-4000-8000-000000000000', ws.token);
    expect(res.status).toBe(404);
    expect(res.json.error.code).toBe('not_found');
    expect(typeof res.json.error.next).toBe('string');
    expect(res.text).not.toContain(ws.token);
  });

  it('429 responses carry Retry-After, RateLimit headers and retryAfter', async () => {
    const built = buildApp(d1.db, { rateLimiters: { create: countingLimiter(1), poll: countingLimiter(100) } });
    const client = api(built.app);
    await client.post('/api/v1/workspaces');
    const limited = await client.post('/api/v1/workspaces');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(limited.headers.get('ratelimit-remaining')).toBe('0');
    expect(limited.headers.get('ratelimit-reset')).toMatch(/^\d+$/);
    expect(limited.json.error.retryAfter).toBeGreaterThan(0);
  });
});

describe('the calling agent: /agents/me', () => {
  it('describes granted and missing scopes, email limits and links', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['invoices:read', 'clients:read']);
    const res = await client.get('/api/v1/agents/me', agent.api_key);
    expect(res.status).toBe(200);
    expect(res.json.agent).toMatchObject({ id: agent.agent.id, name: 'Test Agent', scopes: ['invoices:read', 'clients:read'] });
    const access = res.json.access;
    expect(access).toMatchObject({ principal: 'agent', connection: 'api_key', workspaceId: ws.workspace.id });
    expect(access.scopes.map((s: { scope: string }) => s.scope)).toEqual(['invoices:read', 'clients:read']);
    expect(access.missingScopes.map((s: { scope: string }) => s.scope)).toContain('invoices:send');
    expect(access.email.canSend).toBe(false);
    expect(access.links.agents).toBe('http://app.test/agents');
    expect(access.links.mcpReadOnly).toBe('http://app.test/api/mcp/readonly');
    expect(JSON.stringify(res.json)).not.toContain(agent.api_key);
    expect((await client.get('/api/v1/agents/me', ws.token)).status).toBe(403);
  });

  it('DELETE /agents/me revokes only the calling agent and records agent.disconnected', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const a = await connectAgent(client, ws.token, ['invoices:read'], undefined, 'Agent A');
    const b = await connectAgent(client, ws.token, ['invoices:read'], undefined, 'Agent B');
    const res = await client.del('/api/v1/agents/me', a.api_key);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ disconnected: true, agentId: a.agent.id });
    expect((await client.get('/api/v1/invoices', a.api_key)).status).toBe(401);
    expect((await client.get('/api/v1/invoices', b.api_key)).status).toBe(200);
    const entries = (await activity(client, ws.token)).filter((e) => e.action === 'agent.disconnected');
    expect(entries).toHaveLength(1);
    expect(entries[0].actor).toMatchObject({ type: 'agent', agentId: a.agent.id });
    // The workspace token cannot "disconnect itself".
    expect((await client.del('/api/v1/agents/me', ws.token)).status).toBe(403);
  });
});

describe('pending reviews', () => {
  it("lists only this agent's invoices with unapproved sender fields, by name, without recipient status", async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    await client.put('/api/v1/settings', SETTINGS, ws.token);
    const a = await connectAgent(client, ws.token, ['invoices:read', 'invoices:write'], undefined, 'A');
    const b = await connectAgent(client, ws.token, ['invoices:read', 'invoices:write'], undefined, 'B');
    const mine = await createInvoice(client, a.api_key, { fromName: 'Someone Else', paymentDetails: 'IBAN 2', toEmail: 'client@corp.example' });
    await createInvoice(client, a.api_key, {}); // defaults from settings: nothing to review
    await createInvoice(client, b.api_key, { fromName: 'Other Agent Name' });
    const res = await client.get('/api/v1/agents/me/reviews', a.api_key);
    expect(res.status).toBe(200);
    expect(res.json.invoices).toEqual([{ id: mine.id, invoiceNumber: mine.invoiceNumber, fields: ['fromName', 'paymentDetails'], appUrl: `http://app.test/invoice/${mine.id}` }]);
    expect(res.text).not.toContain('client@corp.example');
    expect(res.text).not.toContain('Someone Else');
    expect((await client.get('/api/v1/agents/me/reviews', ws.token)).status).toBe(403);
  });
});

describe('duplicate, save as template, import clients', () => {
  it('duplicates an invoice as a new draft and names the original in the activity entry', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['invoices:read', 'invoices:write']);
    const saved = (await client.post('/api/v1/clients', { name: 'Acme Corp' }, ws.token)).json.client;
    const source = await createInvoice(client, ws.token, { clientId: saved.id, notes: 'Thanks', dueDate: '2026-12-31' });
    await client.post(`/api/v1/invoices/${source.id}/mark-sent`, undefined, ws.token);
    const res = await client.post(`/api/v1/invoices/${source.id}/duplicate`, { issueDate: '2026-12-01' }, agent.api_key);
    expect(res.status).toBe(201);
    const copy = res.json.invoice;
    expect(copy).toMatchObject({ status: 'draft', toName: 'Acme Corp', notes: 'Thanks', issueDate: '2026-12-01', dueDate: '' });
    expect(copy.id).not.toBe(source.id);
    expect(copy.invoiceNumber).not.toBe(source.invoiceNumber);
    expect(copy.lineItems[0].id).not.toBe(source.lineItems[0].id);
    // Without clients:read the client link is dropped, with a warning.
    expect(copy.clientId ?? null).toBeNull();
    expect(res.json.warnings[0]).toMatch(/clients:read/);
    const entry = (await activity(client, ws.token)).find((e) => e.action === 'invoice.created' && e.entity?.id === copy.id)!;
    expect(entry.changes?.duplicateOf).toEqual({ id: source.id, label: source.invoiceNumber });
    expect((await client.post(`/api/v1/invoices/${source.id}/duplicate`, { bogus: 1 }, agent.api_key)).status).toBe(400);
  });

  it('saves an invoice as a template', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['invoices:read', 'templates:write']);
    const source = await createInvoice(client, ws.token, { issueDate: '2026-11-01', dueDate: '2026-11-15', taxRate: 20, currency: 'EUR' });
    const res = await client.post(`/api/v1/invoices/${source.id}/save-as-template`, { name: 'Monthly design' }, agent.api_key);
    expect(res.status).toBe(201);
    expect(res.json.template).toMatchObject({ name: 'Monthly design', taxRate: 20, currency: 'EUR', paymentTermsDays: 14 });
    expect(res.json.template.lineItems).toHaveLength(1);
    const entry = (await activity(client, ws.token)).find((e) => e.action === 'template.created')!;
    expect(entry.changes?.fromInvoice).toEqual({ id: source.id, label: source.invoiceNumber });
    const limited = await connectAgent(client, ws.token, ['invoices:read']);
    const denied = await client.post(`/api/v1/invoices/${source.id}/save-as-template`, { name: 'X' }, limited.api_key);
    expect(denied.json.error).toMatchObject({ code: 'insufficient_scope', requiredScopes: ['templates:write'] });
  });

  it('imports distinct Bill To parties as clients (dry run first), skipping saved ones', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['invoices:read', 'clients:write']);
    await client.post('/api/v1/clients', { name: 'Existing Ltd', email: 'a@existing.example' }, ws.token);
    await createInvoice(client, ws.token, { toName: 'Existing Ltd', toEmail: 'a@existing.example' });
    await createInvoice(client, ws.token, { toName: 'New Co', toEmail: 'hi@new.example', toAddress: 'Old street' });
    await createInvoice(client, ws.token, { toName: 'new co', toEmail: 'HI@new.example', toAddress: 'New street' });

    const dry = await client.post('/api/v1/clients/import-from-invoices', { dry_run: true }, agent.api_key);
    expect(dry.status).toBe(200);
    expect(dry.json).toMatchObject({ dryRun: true, clients: [], skippedExisting: 1, truncated: false });
    expect(dry.json.candidates).toHaveLength(1);
    expect((await client.get('/api/v1/clients', ws.token)).json.clients).toHaveLength(1);

    const real = await client.post('/api/v1/clients/import-from-invoices', {}, agent.api_key);
    expect(real.json.clients).toHaveLength(1);
    expect(real.json.clients[0]).toMatchObject({ name: 'New Co', address: 'New street' });
    expect(real.json.clients[0].email.toLowerCase()).toBe('hi@new.example');
    expect((await activity(client, ws.token)).filter((e) => e.action === 'client.created')).toHaveLength(2);
    // Running it again imports nothing.
    const again = await client.post('/api/v1/clients/import-from-invoices', {}, agent.api_key);
    expect(again.json).toMatchObject({ clients: [], skippedExisting: 2 });
  });
});

describe('previews, placeholders and currencies', () => {
  it('previews the invoice a template would create without saving anything', async () => {
    const { client } = setup(new TestClock(new Date('2026-03-05T12:00:00Z')));
    const ws = await workspaceWithSettings(client);
    const template = (await client.post('/api/v1/templates', { name: 'T', lineItems: [{ description: 'Work in {{month}} {{year}} {{nope}}', quantity: 2, price: 50 }], taxRate: 10 }, ws.token)).json.template;
    const agent = await connectAgent(client, ws.token, ['templates:read']);
    const res = await client.post(`/api/v1/templates/${template.id}/preview`, { toName: 'Acme' }, agent.api_key);
    expect(res.status).toBe(200);
    expect(res.json.invoice).toMatchObject({ toName: 'Acme', subtotal: 100, total: 110 });
    expect(res.json.invoice.lineItems[0].description).toBe('Work in 03 2026 {{nope}}');
    expect(res.json.placeholders.unknown).toEqual(['nope']);
    expect(res.json.placeholders.available.length).toBeGreaterThan(3);
    expect((await client.get('/api/v1/invoices', ws.token)).json.invoices).toEqual([]);
    expect((await activity(client, ws.token)).filter((e) => e.action.startsWith('invoice.'))).toEqual([]);

    const placeholders = await client.get('/api/v1/templates/placeholders', agent.api_key);
    expect(placeholders.json.placeholders.map((p: { name: string }) => p.name)).toContain('month');
  });

  it('previews an unsaved recurring schedule', async () => {
    const { client } = setup(new TestClock(new Date('2026-11-17T10:00:00Z')));
    const ws = await workspaceWithSettings(client);
    const globex = (await client.post('/api/v1/clients', { name: 'Globex' }, ws.token)).json.client;
    const template = (await client.post('/api/v1/templates', { name: 'T', clientId: globex.id, lineItems: [{ description: 'Retainer', quantity: 1, price: 900 }] }, ws.token)).json.template;
    const agent = await connectAgent(client, ws.token, ['recurring:read', 'templates:read', 'clients:read']);
    const res = await client.post('/api/v1/recurring/preview?count=3', { templateId: template.id, frequency: 'monthly', startDate: '2027-01-31', timezone: 'UTC' }, agent.api_key);
    expect(res.json.problem).toBeNull();
    expect(res.status).toBe(200);
    expect(res.json.upcoming).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(res.json.nextInvoice).toMatchObject({ total: 900 });
    expect(res.json.nextInvoice.recurringId ?? null).toBeNull();
    expect((await client.get('/api/v1/recurring', ws.token)).json.recurring).toEqual([]);
    const noTemplates = await connectAgent(client, ws.token, ['recurring:read', 'clients:read']);
    expect((await client.post('/api/v1/recurring/preview', { templateId: template.id, frequency: 'monthly', startDate: '2027-01-31' }, noTemplates.api_key)).json.error.requiredScopes).toEqual(['templates:read']);
  });

  it('lists currencies for any credential', async () => {
    const { client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['settings:read']);
    const res = await client.get('/api/v1/currencies', agent.api_key);
    expect(res.status).toBe(200);
    expect(res.json.currencies).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'EUR', symbol: '€' })]));
    expect((await client.get('/api/v1/currencies')).status).toBe(401);
  });
});
