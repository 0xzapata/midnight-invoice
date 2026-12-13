/**
 * The agent surface over MCP: output schemas, cursor paging and compact
 * results, get_invoice by number, locked tools (insufficient_scope instead of
 * "unknown tool"), get_my_access, idempotencyKey, list_invoice_emails
 * masking, disconnect_me, the read-only endpoint, resources and prompts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SCOPES, type Scope } from '../shared/api';
import { OUTPUT_SCHEMAS } from './mcpOutputs';
import { api, type Api, BASE, buildApp, connectAgent, createWorkspace, sampleInvoice, startD1 } from './test/helpers';

let d1: Awaited<ReturnType<typeof startD1>>;
beforeAll(async () => {
  d1 = await startD1();
});
afterAll(async () => {
  await d1?.close();
});

type App = ReturnType<typeof buildApp>['app'];

async function mcp(app: App, token: string, path = '/api/mcp') {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}${path}`), {
    fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'agent-core-test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

function setup() {
  const built = buildApp(d1.db);
  return { app: built.app, client: api(built.app) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- structured tool results are untyped in tests
const sc = (result: unknown): any => (result as { structuredContent: unknown }).structuredContent;

async function seedInvoices(client: Api, token: string, n: number) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const res = await client.post('/api/v1/invoices', sampleInvoice({ toName: `Client ${i}`, issueDate: `2026-0${i + 1}-01`, lineItems: [{ description: 'x', quantity: 1, price: 100 * (i + 1) }] }), token);
    ids.push(res.json.invoice.id);
  }
  return ids;
}

describe('MCP tools: schemas, paging and compact results', () => {
  it('every tool an all-scopes agent gets has a declared output schema', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, [...SCOPES]);
    const m = await mcp(app, agent.api_key);
    const tools = (await m.listTools()).tools;
    for (const t of tools) {
      expect(OUTPUT_SCHEMAS, t.name).toHaveProperty(t.name);
      expect(t.outputSchema, t.name).toMatchObject({ type: 'object' });
    }
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(OUTPUT_SCHEMAS).sort());
    await m.close();
  });

  it('list_invoices pages with nextCursor/truncated, compact by default, full on request, sorted', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    await seedInvoices(client, ws.token, 3);
    const m = await mcp(app, ws.token);
    const first = sc(await m.callTool({ name: 'list_invoices', arguments: { limit: 2 } }));
    expect(first.invoices).toHaveLength(2);
    expect(first.truncated).toBe(true);
    expect(first.invoices[0]).not.toHaveProperty('lineItems');
    expect(first.invoices[0].appUrl).toBe(`${BASE}/invoice/${first.invoices[0].id}`);
    const second = sc(await m.callTool({ name: 'list_invoices', arguments: { limit: 2, cursor: first.nextCursor } }));
    expect(second.invoices).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(second.truncated).toBe(false);

    const full = sc(await m.callTool({ name: 'list_invoices', arguments: { detail: 'full', limit: 1 } }));
    expect(full.invoices[0].lineItems).toHaveLength(1);

    const byTotal = sc(await m.callTool({ name: 'list_invoices', arguments: { sort: '-total' } }));
    expect(byTotal.invoices.map((i: { total: number }) => i.total)).toEqual([300, 200, 100]);
    const page1 = sc(await m.callTool({ name: 'list_invoices', arguments: { sort: 'issue_date', limit: 2 } }));
    const page2 = sc(await m.callTool({ name: 'list_invoices', arguments: { sort: 'issue_date', limit: 2, cursor: page1.nextCursor } }));
    expect([...page1.invoices, ...page2.invoices].map((i: { client: string }) => i.client)).toEqual(['Client 0', 'Client 1', 'Client 2']);

    // A cursor of another list (or a garbled one) is a validation error, not a silent restart.
    const wrong = await m.callTool({ name: 'list_clients', arguments: { cursor: first.nextCursor } });
    expect(wrong.isError).toBe(true);
    expect(sc(wrong).error.code).toBe('bad_request');
    await m.close();
  });

  it('list_clients, list_templates, list_recurring and get_my_activity page with cursors', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    await client.put('/api/v1/settings', { fromName: 'Studio', fromAddress: '', fromEmail: '', paymentDetails: '', taxRate: 0, currency: 'EUR' }, ws.token);
    const c: { id: string }[] = [];
    for (const name of ['A', 'B', 'C']) c.push((await client.post('/api/v1/clients', { name }, ws.token)).json.client);
    const t: { id: string }[] = [];
    for (const name of ['T1', 'T2', 'T3']) t.push((await client.post('/api/v1/templates', { name, clientId: c[0].id, lineItems: [{ description: 'x', quantity: 1, price: 1 }] }, ws.token)).json.template);
    for (const name of ['R1', 'R2', 'R3']) {
      const r = await client.post('/api/v1/recurring', { name, templateId: t[0].id, frequency: 'monthly', startDate: '2027-01-01', timezone: 'UTC' }, ws.token);
      expect(r.status).toBe(201);
    }
    const agent = await connectAgent(client, ws.token, ['clients:read', 'templates:read', 'recurring:read', 'invoices:write', 'activity:read']);
    // Some activity of the agent's own.
    for (let i = 0; i < 3; i++) await client.post('/api/v1/invoices', sampleInvoice(), agent.api_key);
    const m = await mcp(app, agent.api_key);

    const all = async (name: string, key: string) => {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = sc(await m.callTool({ name, arguments: { limit: 2, ...(cursor ? { cursor } : {}) } }));
        seen.push(...res[key].map((x: { id: string | number }) => String(x.id)));
        cursor = res.nextCursor ?? undefined;
        expect(res.truncated).toBe(!!cursor);
        pages++;
      } while (cursor && pages < 5);
      return { seen, pages };
    };
    expect((await all('list_clients', 'clients')).seen.sort()).toEqual(c.map((x) => x.id).sort());
    expect((await all('list_templates', 'templates')).seen.sort()).toEqual(t.map((x) => x.id).sort());
    const rec = await all('list_recurring', 'recurring');
    expect(rec.seen).toHaveLength(3);
    expect(rec.pages).toBe(2);
    const act = await all('get_my_activity', 'activity');
    const own = (await client.get(`/api/v1/agents/${agent.agent.id}/activity?limit=200`, ws.token)).json.activity;
    // The agent's own entries (the user's view also links the user's approval of it).
    const ownByAgent = own.filter((e: { actor: { type: string } }) => e.actor.type === 'agent');
    expect(act.seen.sort()).toEqual(ownByAgent.map((e: { id: string }) => String(e.id)).sort());
    expect(act.pages).toBeGreaterThan(1);
    expect(new Set(act.seen).size).toBe(act.seen.length);
    await m.close();
  });

  it('get_invoice by number: one match, none (404 with a hint), several (409 listing ids)', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const one = (await client.post('/api/v1/invoices', sampleInvoice({ invoiceNumber: 'X-1' }), ws.token)).json.invoice;
    await client.post('/api/v1/invoices', sampleInvoice({ invoiceNumber: 'DUP' }), ws.token);
    await client.post('/api/v1/invoices', sampleInvoice({ invoiceNumber: 'dup' }), ws.token);
    const m = await mcp(app, ws.token);
    expect(sc(await m.callTool({ name: 'get_invoice', arguments: { number: 'x-1' } })).invoice.id).toBe(one.id);
    const none = await m.callTool({ name: 'get_invoice', arguments: { number: 'NOPE' } });
    expect(sc(none).error).toMatchObject({ code: 'not_found' });
    expect(sc(none).error.next).toMatch(/search/);
    const dup = await m.callTool({ name: 'get_invoice', arguments: { number: 'DUP' } });
    expect(sc(dup).error.code).toBe('conflict');
    expect(sc(dup).error.details.ids).toHaveLength(2);
    expect((await m.callTool({ name: 'get_invoice', arguments: {} })).isError).toBe(true);
    await m.close();
  });

  it('search over MCP returns compact ranked results with links', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    await client.post('/api/v1/invoices', sampleInvoice({ toName: 'Umbrella Corp' }), ws.token);
    const m = await mcp(app, ws.token);
    const res = sc(await m.callTool({ name: 'search', arguments: { q: 'umbrella' } }));
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({ type: 'invoice', client: 'Umbrella Corp' });
    expect(res.results[0].appUrl).toMatch(/\/invoice\//);
    await m.close();
  });
});

describe('MCP: scopes, access and idempotency', () => {
  it('a call to a tool the agent lacks the scope for answers insufficient_scope (not "unknown tool")', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['invoices:read']);
    const m = await mcp(app, agent.api_key);
    expect((await m.listTools()).tools.map((t) => t.name)).not.toContain('create_invoice');
    const res = await m.callTool({ name: 'create_invoice', arguments: sampleInvoice() });
    expect(res.isError).toBe(true);
    expect(sc(res).error).toMatchObject({ code: 'insufficient_scope', requiredScopes: ['invoices:write'] });
    expect(sc(res).error.next).toMatch(/re-authorise/);
    // A tool needing two scopes names both.
    const tpl = await m.callTool({ name: 'create_invoice_from_template', arguments: { templateId: '00000000-0000-4000-8000-000000000000' } });
    expect(sc(tpl).error.requiredScopes).toEqual(expect.arrayContaining(['invoices:write', 'templates:read']));
    // A tool that does not exist at all is still a protocol error.
    await expect(m.callTool({ name: 'no_such_tool', arguments: {} })).rejects.toThrow();
    await m.close();
  });

  it('get_my_access lists granted and missing scopes, locked tools and links', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['invoices:read', 'clients:read']);
    const m = await mcp(app, agent.api_key);
    const access = sc(await m.callTool({ name: 'get_my_access', arguments: {} }));
    expect(access.principal).toBe('agent');
    expect(access.scopes.map((s: { scope: Scope }) => s.scope)).toEqual(['invoices:read', 'clients:read']);
    expect(access.missingScopes.map((s: { scope: Scope }) => s.scope)).toContain('invoices:write');
    const locked = access.lockedTools.find((t: { name: string }) => t.name === 'create_invoice');
    expect(locked.requiredScopes).toEqual(['invoices:write']);
    expect(access.links.mcp).toBe(`${BASE}/api/mcp`);
    expect(JSON.stringify(access)).not.toContain(agent.api_key);
    await m.close();
  });

  it('create tools accept idempotencyKey: a replay returns the first result, other arguments conflict', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const m = await mcp(app, ws.token);
    const args = { ...sampleInvoice(), idempotencyKey: 'mcp-1' };
    const a = sc(await m.callTool({ name: 'create_invoice', arguments: args }));
    const b = sc(await m.callTool({ name: 'create_invoice', arguments: args }));
    expect(b.invoice.id).toBe(a.invoice.id);
    const conflict = await m.callTool({ name: 'create_invoice', arguments: { ...args, notes: 'different' } });
    expect(sc(conflict).error.code).toBe('idempotency_conflict');
    const reserved = await m.callTool({ name: 'create_client', arguments: { name: 'X', idempotencyKey: 'internal:x' } });
    expect(reserved.isError).toBe(true);
    expect((await client.get('/api/v1/invoices', ws.token)).json.invoices).toHaveLength(1);
    expect((await client.get('/api/v1/clients', ws.token)).json.clients).toHaveLength(0);
    await m.close();
  });

  it('list_invoice_emails masks recipient addresses', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const inv = (await client.post('/api/v1/invoices', sampleInvoice({ toEmail: 'jane.doe@client.example' }), ws.token)).json.invoice;
    const now = new Date().toISOString();
    await d1.db
      .prepare(
        `INSERT INTO email_messages (workspace_id, id, invoice_id, to_address, cc, subject, status, provider, actor, created_at, updated_at, sent_at)
         VALUES (?, 'm1', ?, 'jane.doe@client.example', '["boss@studio.example"]', 'Invoice', 'sent', 'resend', '{"type":"user"}', ?, ?, ?)`,
      )
      .bind(ws.workspace.id, inv.id, now, now, now)
      .run();
    const agent = await connectAgent(client, ws.token, ['invoices:read']);
    const m = await mcp(app, agent.api_key);
    const res = await m.callTool({ name: 'list_invoice_emails', arguments: { id: inv.id } });
    expect(res.isError).toBeFalsy();
    const text = JSON.stringify(sc(res));
    expect(sc(res).emails).toHaveLength(1);
    expect(text).not.toContain('jane.doe@client.example');
    expect(text).not.toContain('boss@studio.example');
    await m.close();
  });

  it('disconnect_me needs confirm, revokes only this agent and records agent.disconnected', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const a = await connectAgent(client, ws.token, ['invoices:read'], undefined, 'A');
    const b = await connectAgent(client, ws.token, ['invoices:read'], undefined, 'B');
    const m = await mcp(app, a.api_key);
    expect((await m.callTool({ name: 'disconnect_me', arguments: {} })).isError).toBe(true);
    const res = await m.callTool({ name: 'disconnect_me', arguments: { confirm: true } });
    expect(res.isError).toBeFalsy();
    await m.close();
    expect((await client.get('/api/v1/invoices', a.api_key)).status).toBe(401);
    expect((await client.get('/api/v1/invoices', b.api_key)).status).toBe(200);
    const entries = (await client.get('/api/v1/activity?limit=200', ws.token)).json.activity.filter((e: { action: string }) => e.action === 'agent.disconnected');
    expect(entries).toHaveLength(1);
    // The workspace token gets neither disconnect_me nor list_pending_reviews.
    const user = await mcp(app, ws.token);
    const names = (await user.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('disconnect_me');
    expect(names).not.toContain('list_pending_reviews');
    await user.close();
  });
});

describe('MCP: approvals meet the agent surface', () => {
  it('a pending_approval result passes the tool output schema; approvalUrl comes from the app-link helper', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['settings:read', 'settings:write']);
    const m = await mcp(app, agent.api_key);
    const tool = (await m.listTools()).tools.find((t) => t.name === 'update_settings')!;
    expect(tool.outputSchema?.properties).toHaveProperty('approvalUrl');
    // The client validates structuredContent against outputSchema: this would throw on a mismatch.
    const pending = sc(await m.callTool({ name: 'update_settings', arguments: { fromName: 'Someone else' } }));
    expect(pending.status).toBe('pending_approval');
    expect(pending.approvalUrl).toBe(`${BASE}/approvals?id=${encodeURIComponent(pending.approvalId)}`);
    const direct = sc(await m.callTool({ name: 'update_settings', arguments: { taxRate: 7 } }));
    expect(direct.settings.taxRate).toBe(7);
    // request_approval: false → the refusal, with its own next step promoted to error.next.
    const refused = await m.callTool({ name: 'update_settings', arguments: { fromName: 'Someone else', request_approval: false } });
    expect(refused.isError).toBe(true);
    expect(sc(refused).error.next).toMatch(/without request_approval=false/);
    // get_my_access says which actions are the user's decision.
    const access = sc(await m.callTool({ name: 'get_my_access', arguments: {} }));
    expect(access.scopes.map((x: { scope: Scope }) => x.scope)).toContain('settings:write');
    expect(access.userDecisions).toMatch(/pending_approval/);
    expect(access.links.approvals).toBe(`${BASE}/approvals`);
    await m.close();

    // REST: the same refusal carries next in the error body; the 202 shape is unchanged.
    const rest = await client.patch('/api/v1/settings?request_approval=false', { fromName: 'X' }, agent.api_key);
    expect(rest.status).toBe(403);
    expect(rest.json.error.next).toMatch(/without request_approval=false/);
    const asked = await client.patch('/api/v1/settings', { fromName: 'X' }, agent.api_key);
    expect(asked.status).toBe(202);
    expect(asked.json).toMatchObject({ status: 'pending_approval', approvalUrl: expect.stringMatching(/\/approvals\?id=/) });
    expect(asked.json).not.toHaveProperty('error');
  });

  it('list_my_approvals pages with a cursor like the other list tools', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['settings:write']);
    const m = await mcp(app, agent.api_key);
    for (const name of ['A', 'B', 'C']) expect(sc(await m.callTool({ name: 'update_settings', arguments: { fromName: name } })).status).toBe('pending_approval');
    const first = sc(await m.callTool({ name: 'list_my_approvals', arguments: { limit: 2 } }));
    expect(first.approvals).toHaveLength(2);
    expect(first).toMatchObject({ truncated: true, pendingCount: 3 });
    const second = sc(await m.callTool({ name: 'list_my_approvals', arguments: { limit: 2, cursor: first.nextCursor } }));
    expect(second.approvals).toHaveLength(1);
    expect(second).toMatchObject({ truncated: false, nextCursor: null });
    const ids = [...first.approvals, ...second.approvals].map((a: { id: string }) => a.id);
    expect(new Set(ids).size).toBe(3);
    const other = await m.callTool({ name: 'list_my_approvals', arguments: { status: ['denied'], cursor: first.nextCursor } });
    expect(sc(other).error.code).toBe('bad_request');
    await m.close();
  });
});

describe('MCP read-only endpoint', () => {
  it('offers only read tools; a write tool answers forbidden; same auth', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const agent = await connectAgent(client, ws.token, ['invoices:read', 'invoices:write', 'clients:read', 'clients:write']);
    const m = await mcp(app, agent.api_key, '/api/mcp/readonly');
    const tools = (await m.listTools()).tools;
    expect(tools.length).toBeGreaterThan(5);
    for (const t of tools) expect(t.annotations?.readOnlyHint, t.name).toBe(true);
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['list_invoices', 'get_invoice', 'search', 'get_my_access']));
    const write = await m.callTool({ name: 'create_invoice', arguments: sampleInvoice() });
    expect(write.isError).toBe(true);
    expect(sc(write).error.code).toBe('forbidden');
    const access = sc(await m.callTool({ name: 'get_my_access', arguments: {} }));
    expect(access.readOnly).toBe(true);
    await m.close();
    expect((await client.get('/api/v1/invoices', ws.token)).json.invoices).toHaveLength(0);

    const unauth = await app.request(`${BASE}/api/mcp/readonly`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(unauth.status).toBe(401);
  });
});

describe('MCP resources and prompts', () => {
  it('lists and reads resources gated by scope, including the PDF as a blob', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    const inv = (await client.post('/api/v1/invoices', sampleInvoice(), ws.token)).json.invoice;
    const acme = (await client.post('/api/v1/clients', { name: 'Acme Corp' }, ws.token)).json.client;
    const agent = await connectAgent(client, ws.token, ['invoices:read']);
    const m = await mcp(app, agent.api_key);
    const templates = (await m.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate);
    expect(templates).toEqual(expect.arrayContaining(['invoice://{id}', 'invoice://{id}/pdf{?theme}']));
    expect(templates).not.toContain('client://{id}');
    const listed = (await m.listResources()).resources.map((r) => r.uri);
    expect(listed).toContain(`invoice://${inv.id}`);

    const read = await m.readResource({ uri: `invoice://${inv.id}` });
    const body = JSON.parse((read.contents[0] as { text: string }).text);
    expect(body.invoice.id).toBe(inv.id);
    expect(body.invoice.appUrl).toBe(`${BASE}/invoice/${inv.id}`);

    const pdf = await m.readResource({ uri: `invoice://${inv.id}/pdf?theme=light` });
    expect(pdf.contents[0].mimeType).toBe('application/pdf');
    expect(atob((pdf.contents[0] as { blob: string }).blob).startsWith('%PDF')).toBe(true);

    await expect(m.readResource({ uri: `client://${acme.id}` })).rejects.toThrow();
    await expect(m.readResource({ uri: 'invoice://00000000-0000-4000-8000-000000000000' })).rejects.toThrow();
    await m.close();
  });

  it('offers prompts with argument completion', async () => {
    const { app, client } = setup();
    const ws = await createWorkspace(client);
    await client.post('/api/v1/clients', { name: 'Globex Corporation' }, ws.token);
    await client.post('/api/v1/clients', { name: 'Initech' }, ws.token);
    const agent = await connectAgent(client, ws.token, ['invoices:read', 'clients:read']);
    const m = await mcp(app, agent.api_key);
    const prompts = (await m.listPrompts()).prompts.map((p) => p.name).sort();
    expect(prompts).toEqual(['chase_overdue', 'month_end_invoicing']);
    const prompt = await m.getPrompt({ name: 'chase_overdue', arguments: { client: 'Globex Corporation' } });
    expect((prompt.messages[0].content as { text: string }).text).toMatch(/Globex Corporation/);
    const done = await m.complete({ ref: { type: 'ref/prompt', name: 'chase_overdue' }, argument: { name: 'client', value: 'glo' } });
    expect(done.completion.values).toEqual(['Globex Corporation']);
    const templates = await connectAgent(client, ws.token, ['templates:read']);
    const t = await mcp(app, templates.api_key);
    await client.post('/api/v1/templates', { name: 'Monthly retainer', lineItems: [{ description: 'x', quantity: 1, price: 1 }] }, ws.token);
    const tdone = await t.complete({ ref: { type: 'ref/prompt', name: 'bill_client_from_template' }, argument: { name: 'template', value: 'month' } });
    expect(tdone.completion.values).toEqual(['Monthly retainer']);
    await t.close();
    await m.close();
  });
});
