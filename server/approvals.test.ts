/**
 * Agent requests, user approves (server/approvals): every user-only rule an
 * agent hits becomes a pending request instead of a bare 403, only the
 * user's token decides it, and approving runs exactly the stored action.
 * Real local D1, Resend faked at the fetch boundary, a stepped clock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Scope } from '../shared/api';
import { APPROVAL_LIMITS } from '../shared/approvals';
import { createApp } from './app';
import { approvalsExpiryJob } from './approvals/jobs';
import { onApprovalEvent, type ApprovalEvent } from './approvals/events';
import { defaultDeps, type AppDeps } from './deps';
import { groupOf } from './operator/telemetry';
import { api, BASE, connectAgent, createWorkspace, readPublicAsset, startD1, TestClock } from './test/helpers';
import { connectOAuth } from './test/oauth';

let d1: Awaited<ReturnType<typeof startD1>>;
beforeAll(async () => {
  d1 = await startD1();
});
afterAll(async () => {
  await d1?.close();
});
beforeEach(async () => {
  await d1.db.batch(['operator_settings', 'email_counters'].map((t) => d1.db.prepare(`DELETE FROM ${t}`)));
});

const SYSTEM = { id: null, email: null, type: 'system' as const };
const CLIENT_EMAIL = 'billing@globex-corp.io';
const AGENT_EMAIL = 'ap@fresh-client.io';
const EMAIL_AGENT: Scope[] = ['invoices:read', 'invoices:write', 'invoices:send', 'clients:read', 'templates:read', 'recurring:read', 'recurring:write'];

function fakeResend() {
  const calls: { to: string[]; cc?: string[]; subject: string }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(JSON.parse(await new Request(input, init).text()));
    return Response.json({ id: `re_msg_${calls.length}` });
  }) as typeof fetch;
  return { calls, fetch: fetchFn };
}

async function setup() {
  const resend = fakeResend();
  const clock = new TestClock(new Date('2026-12-01T10:00:00.000Z'));
  const deps: AppDeps = defaultDeps({
    db: d1.db,
    readAsset: readPublicAsset,
    clock: clock.fn,
    logError: () => undefined,
    operator: { vars: { RESEND_API_KEY: 're_test_key_0123456789abcdef' } },
    email: { fetch: resend.fetch },
  });
  for (const [key, value] of Object.entries({ 'email.fromAddress': 'invoices@mail.example.org', 'email.cooldownMinutes': 0, 'email.requireAccount': false })) {
    await deps.settings.set(key, value, SYSTEM);
  }
  const app = createApp(deps);
  const client = api(app);
  const { token } = await createWorkspace(client);
  await client.put('/api/v1/settings', { fromName: 'Studio', fromEmail: 'me@studio.io', fromAddress: 'x', paymentDetails: 'IBAN USER', notes: '', taxRate: 0, currency: 'EUR' }, token);
  const globex = (await client.post('/api/v1/clients', { name: 'Globex', email: CLIENT_EMAIL }, token)).json.client;
  const agent = await connectAgent(client, token, EMAIL_AGENT);
  const key = agent.api_key;
  /** An invoice the agent wrote, to an address only the agent typed. */
  const agentInvoice = async (overrides: Record<string, unknown> = {}) =>
    (await client.post('/api/v1/invoices', { toName: 'Fresh', toEmail: AGENT_EMAIL, lineItems: [{ description: 'Work', quantity: 2, price: 50 }], ...overrides }, key)).json.invoice;
  const send = (id: string, as = key, body: unknown = {}, headers?: Record<string, string>) => client.post(`/api/v1/invoices/${id}/send`, body, as, headers);
  const list = async () => (await client.get('/api/v1/approvals', token)).json;
  const activity = async (action: string) => (await client.get(`/api/v1/activity?action=${action}`, token)).json.activity;
  return { deps, app, client, token, globex, agent, key, resend, clock, agentInvoice, send, list, activity };
}

async function mcpClient(app: ReturnType<typeof createApp>, token: string, opts: { elicitUrl?: (params: { url: string; message: string }) => void } = {}) {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), {
    fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'approvals-test', version: '1.0.0' }, opts.elicitUrl ? { versionNegotiation: { mode: 'auto' }, capabilities: { elicitation: { url: {}, form: {} } } } : undefined);
  if (opts.elicitUrl) {
    const seen = opts.elicitUrl;
    client.setRequestHandler('elicitation/create', async (request) => {
      seen(request.params as { url: string; message: string });
      // A client (or a hostile agent) "accepting" never approves anything.
      return { action: 'accept', content: { approved: true } } as never;
    });
  }
  await client.connect(transport);
  return client;
}
const parseTool = (result: { content?: unknown; structuredContent?: unknown }) => JSON.parse((result.content as { type: string; text: string }[])[0].text);

describe('invoice.send: an agent’s held email becomes a request the user decides', () => {
  it('answers 202 pending_approval instead of 403, dedupes, and keeps the old 403 with request_approval=false', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const res = await s.send(inv.id);
    expect(res.status).toBe(202);
    expect(res.headers.get('location')).toBe(`/api/v1/approvals/${res.json.approvalId}`);
    expect(res.json).toMatchObject({
      status: 'pending_approval',
      kind: 'invoice.send',
      reasons: ['address_not_confirmed_by_user'],
      approvalUrl: `${BASE}/approvals?id=${res.json.approvalId}`,
      deduplicated: false,
      summary: `Email invoice ${inv.invoiceNumber} to a•••@fresh-client.io`,
    });
    expect(Date.parse(res.json.expiresAt) - Date.parse('2026-12-01T10:00:00.000Z')).toBe(APPROVAL_LIMITS.ttlDays * 86_400_000);
    expect(s.resend.calls).toHaveLength(0);
    // Same call again: the same open request.
    const again = await s.send(inv.id);
    expect(again.json).toMatchObject({ approvalId: res.json.approvalId, deduplicated: true });
    // Opting out: the guard's own 403, with a hint.
    const old = await s.client.post(`/api/v1/invoices/${inv.id}/send?request_approval=false`, {}, s.key);
    expect(old.status).toBe(403);
    expect(old.json.error).toMatchObject({ code: 'recipient_not_allowed', details: { reason: 'address_not_confirmed_by_user', next: expect.stringContaining('request_approval') } });
    // One approval.requested entry, by the agent, naming nothing but the masked address.
    const requested = await s.activity('approval.requested');
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({ actor: { type: 'agent', agentId: s.agent.agent.id }, entity: { type: 'approval', id: res.json.approvalId }, changes: { approval: { kind: 'invoice.send', reasons: ['address_not_confirmed_by_user'] } } });
    expect(JSON.stringify(requested)).not.toContain(AGENT_EMAIL);
    // The refused attempt is not also logged as blocked (it was not refused).
    expect(await s.activity('invoice.email_blocked')).toHaveLength(1); // the request_approval=false call only
  });

  it('only the user’s token can approve or deny: agent keys (even with every scope) and OAuth tokens cannot', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const { approvalId } = (await s.send(inv.id)).json;
    const everything = await connectAgent(s.client, s.token, ['invoices:read', 'invoices:write', 'invoices:delete', 'settings:read', 'settings:write', 'clients:read', 'clients:write', 'templates:read', 'templates:write', 'activity:read', 'invoices:send', 'recurring:read', 'recurring:write']);
    for (const key of [s.key, everything.api_key]) {
      for (const action of ['approve', 'deny']) {
        const res = await s.client.post(`/api/v1/approvals/${approvalId}/${action}`, { revision: inv.revision }, key);
        expect(res.status, `${action} with an agent key`).toBe(403);
      }
    }
    const { tokens } = await connectOAuth(s.app, s.client, s.token, { scope: 'invoices:read invoices:send' });
    expect((await s.client.post(`/api/v1/approvals/${approvalId}/approve`, { revision: inv.revision }, tokens.access_token)).status).toBe(401);
    // Over MCP there is no tool that decides; get_approval of someone else's request is not found.
    const oauthMcp = await mcpClient(s.app, tokens.access_token);
    const names = (await oauthMcp.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['request_approval', 'get_approval', 'list_my_approvals', 'cancel_approval']));
    expect(names.some((n) => /approve|deny/.test(n) && n !== 'request_approval')).toBe(false);
    expect(parseTool(await oauthMcp.callTool({ name: 'get_approval', arguments: { id: approvalId } })).error.code).toBe('not_found');
    await oauthMcp.close();
    expect((await s.client.get(`/api/v1/approvals/${approvalId}`, s.token)).json.approval.status).toBe('pending');
    expect(s.resend.calls).toHaveLength(0);
  });

  it('the user sees a live preview, approves the revision they saw, and the email goes out as the user, attributed to the agent’s request', async () => {
    const s = await setup();
    const events: ApprovalEvent[] = [];
    const off = onApprovalEvent((e) => {
      events.push(e);
    });
    const inv = await s.agentInvoice({ paymentDetails: 'IBAN AGENT' });
    const { approvalId } = (await s.send(inv.id)).json;
    const { approvals, pendingCount } = await s.list();
    expect(pendingCount).toBe(1);
    expect(approvals[0]).toMatchObject({
      id: approvalId,
      status: 'pending',
      reasons: ['address_not_confirmed_by_user', 'invoice_needs_review'],
      agent: { id: s.agent.agent.id, name: 'Test Agent' },
      payload: { invoiceId: inv.id, to: AGENT_EMAIL },
      preview: {
        problem: null,
        email: {
          to: AGENT_EMAIL,
          cc: [],
          attachment: `${inv.invoiceNumber}.pdf`,
          invoice: { id: inv.id, revision: inv.revision, total: 100 },
          approves: [
            { field: 'paymentDetails', value: 'IBAN AGENT', current: 'IBAN USER' },
            { field: 'toEmail', value: AGENT_EMAIL, current: null },
          ],
        },
      },
    });
    // The agent sees its own request, never a preview.
    expect((await s.client.get(`/api/v1/approvals/${approvalId}`, s.key)).json.approval.preview).toBeUndefined();

    expect((await s.client.post(`/api/v1/approvals/${approvalId}/approve`, {}, s.token)).status).toBe(400);
    expect((await s.client.post(`/api/v1/approvals/${approvalId}/approve`, { revision: inv.revision + 1 }, s.token)).status).toBe(412);
    expect((await s.client.get(`/api/v1/approvals/${approvalId}`, s.token)).json.approval.status).toBe('pending');

    const ok = await s.client.post(`/api/v1/approvals/${approvalId}/approve`, undefined, s.token, { 'if-match': `"${inv.revision}"` });
    expect(ok.status).toBe(200);
    expect(ok.json.approval).toMatchObject({ status: 'approved', decidedBy: 'user', result: { email: { to: 'a•••@fresh-client.io', status: 'sent' }, invoice: { id: inv.id, status: 'sent' } } });
    expect(s.resend.calls).toHaveLength(1);
    expect(s.resend.calls[0].to).toEqual([AGENT_EMAIL]);
    // Twice is a conflict, not a second email.
    expect((await s.client.post(`/api/v1/approvals/${approvalId}/approve`, { revision: inv.revision }, s.token)).status).toBe(409);
    expect(s.resend.calls).toHaveLength(1);

    // The user emailed it; the entry says which agent asked. The review was recorded too.
    const [emailed] = await s.activity('invoice.emailed');
    expect(emailed).toMatchObject({ actor: { type: 'user' }, changes: { approval: { id: approvalId, kind: 'invoice.send', requestedBy: 'Test Agent' } } });
    const [reviewed] = await s.activity('invoice.reviewed');
    expect(reviewed).toMatchObject({ actor: { type: 'user' }, changes: { fields: ['paymentDetails', 'toEmail'], approval: { id: approvalId } } });
    expect(await s.activity('approval.approved')).toEqual([expect.objectContaining({ actor: { type: 'user' }, entity: expect.objectContaining({ id: approvalId }) })]);
    // The address and payment details are approved now: the agent's next send goes out directly.
    expect((await s.send(inv.id)).status).toBe(200);
    expect(events.map((e) => e.type)).toEqual(['approval.requested', 'approval.approved']);
    off();
  });

  it('a denied request sends nothing; the agent sees the outcome; deciding twice is a conflict', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const { approvalId } = (await s.send(inv.id)).json;
    const denied = await s.client.post(`/api/v1/approvals/${approvalId}/deny`, undefined, s.token);
    expect(denied.json.approval).toMatchObject({ status: 'denied', decidedBy: 'user' });
    expect((await s.client.get(`/api/v1/approvals/${approvalId}`, s.key)).json.approval.status).toBe('denied');
    expect((await s.client.post(`/api/v1/approvals/${approvalId}/approve`, { revision: inv.revision }, s.token)).status).toBe(409);
    expect(s.resend.calls).toHaveLength(0);
    // Asking again is a new request.
    expect((await s.send(inv.id)).json).toMatchObject({ status: 'pending_approval', deduplicated: false });
  });

  it('an Idempotency-Key retry returns the same request, then the email that was sent (never a second one)', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const first = await s.send(inv.id, s.key, {}, { 'idempotency-key': 'send-1' });
    const retry = await s.send(inv.id, s.key, {}, { 'idempotency-key': 'send-1' });
    expect(retry.status).toBe(202);
    expect(retry.json.approvalId).toBe(first.json.approvalId);
    expect((await s.send(inv.id, s.key, { subject: 'Other' }, { 'idempotency-key': 'send-1' })).status).toBe(409);
    await s.client.post(`/api/v1/approvals/${first.json.approvalId}/approve`, { revision: inv.revision }, s.token);
    const replay = await s.send(inv.id, s.key, {}, { 'idempotency-key': 'send-1' });
    expect(replay.status).toBe(200);
    expect(replay.json).toMatchObject({ replayed: true, email: { status: 'sent' } });
    expect(s.resend.calls).toHaveLength(1);
    // The server's own key namespace stays reserved for clients.
    expect((await s.send(inv.id, s.key, {}, { 'idempotency-key': `internal:approval/${first.json.approvalId}` })).status).toBe(400);
  });

  it('a recipient or cc override by an agent is approvable; the account requirement is not', async () => {
    const s = await setup();
    const inv = (await s.client.post('/api/v1/invoices', { toName: 'Globex', toEmail: CLIENT_EMAIL, lineItems: [{ description: 'x', quantity: 1, price: 1 }] }, s.token)).json.invoice;
    const res = await s.send(inv.id, s.key, { to: 'other@globex-corp.io', cc: ['boss@globex-corp.io'] });
    expect(res.json).toMatchObject({ status: 'pending_approval', reasons: ['agent_recipient_override', 'agent_cc_not_allowed', 'address_not_confirmed_by_user'] });
    const ok = await s.client.post(`/api/v1/approvals/${res.json.approvalId}/approve`, { revision: inv.revision }, s.token);
    expect(ok.json.approval.status).toBe('approved');
    expect(s.resend.calls[0]).toMatchObject({ to: ['other@globex-corp.io'], cc: ['boss@globex-corp.io'] });

    await s.deps.settings.set('email.requireAccount', true, SYSTEM);
    const blocked = await s.send(inv.id, s.key, { to: 'other@globex-corp.io' });
    expect(blocked.status).toBe(403);
    expect(blocked.json.error.code).toBe('account_required_for_email');
  });

  it('a request whose action fails on approval ends as failed with the reason (nothing sent)', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const { approvalId } = (await s.send(inv.id)).json;
    const current = (await s.client.get(`/api/v1/invoices/${inv.id}`, s.token)).json.invoice;
    await s.client.post(`/api/v1/invoices/${inv.id}/void`, {}, s.token, { 'if-match': `"${current.revision}"` });
    const voided = (await s.client.get(`/api/v1/invoices/${inv.id}`, s.token)).json.invoice;
    expect((await s.list()).approvals[0].preview.problem).toMatchObject({ code: 'invoice_void' });
    const res = await s.client.post(`/api/v1/approvals/${approvalId}/approve`, { revision: voided.revision }, s.token);
    expect(res.status).toBe(200);
    expect(res.json.approval).toMatchObject({ status: 'failed', result: { error: { code: 'invalid_status_transition' } } });
    expect(await s.activity('approval.failed')).toHaveLength(1);
    expect(s.resend.calls).toHaveLength(0);
  });
});

describe('preview_invoice_email / POST /invoices/:id/send/preview', () => {
  it('shows the email and every rule that would hold it, without sending, asking or noting anything', async () => {
    const s = await setup();
    const inv = await s.agentInvoice({ paymentDetails: 'IBAN AGENT' });
    const res = await s.client.post(`/api/v1/invoices/${inv.id}/send/preview`, { ccMe: true }, s.key);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      ready: false,
      to: AGENT_EMAIL,
      // The agent has no settings:read: the workspace's own address stays masked.
      cc: ['m•••@studio.io'],
      subject: `Invoice ${inv.invoiceNumber} from Studio`,
      attachment: { filename: `${inv.invoiceNumber}.pdf` },
      invoice: { id: inv.id, total: 100 },
    });
    expect(res.json.text).toContain('Hi Fresh,');
    expect(res.json.blockers.map((b: { code: string; approvable: boolean }) => [b.code, b.approvable])).toEqual([
      ['address_not_confirmed_by_user', true],
      ['invoice_needs_review', true],
    ]);
    expect(res.json.blockers[1]).toMatchObject({ fields: ['paymentDetails'], fix: expect.any(String) });
    expect((await s.list()).approvals).toEqual([]);
    expect(await s.activity('invoice.email_blocked')).toEqual([]);
    expect(s.resend.calls).toHaveLength(0);

    // Needs only invoices:read; lists what a reader-only agent lacks.
    const reader = await connectAgent(s.client, s.token, ['invoices:read', 'settings:read']);
    const r = await s.client.post(`/api/v1/invoices/${inv.id}/send/preview`, { ccMe: true }, reader.api_key);
    expect(r.json.cc).toEqual(['me@studio.io']);
    expect(r.json.blockers[0]).toMatchObject({ code: 'insufficient_scope', approvable: false });
    // The user's view: ready, nothing to approve.
    expect((await s.client.post(`/api/v1/invoices/${inv.id}/send/preview`, {}, s.token)).json).toMatchObject({ ready: true, blockers: [] });
    const writer = await connectAgent(s.client, s.token, ['invoices:write']);
    expect((await s.client.post(`/api/v1/invoices/${inv.id}/send/preview`, {}, writer.api_key)).json.error.code).toBe('insufficient_scope');
    expect(groupOf('rest|POST /invoices/:id/send/preview').group).toBe('Email');
  });
});

describe('settings: settings:write for defaults, approval for sender details', () => {
  it('changes currency/tax/notes directly, holds sender details for the user, and never grants the scope to existing agents', async () => {
    const s = await setup();
    // An agent approved before this feature (any existing agent) has no settings:write.
    expect((await s.client.patch('/api/v1/settings', { currency: 'USD' }, s.key)).json.error).toMatchObject({ code: 'insufficient_scope', details: { requiredScope: 'settings:write' } });
    const writer = await connectAgent(s.client, s.token, ['settings:read', 'settings:write']);
    const direct = await s.client.patch('/api/v1/settings', { currency: 'USD', taxRate: 7 }, writer.api_key);
    expect(direct.status).toBe(200);
    expect(direct.json.settings).toMatchObject({ currency: 'USD', taxRate: 7, paymentDetails: 'IBAN USER' });
    expect((await s.activity('settings.updated'))[0]).toMatchObject({ actor: { type: 'agent' }, changes: { fields: ['currency', 'taxRate'] } });

    const held = await s.client.patch('/api/v1/settings', { paymentDetails: 'IBAN AGENT', notes: 'Thanks' }, writer.api_key);
    expect(held.status).toBe(202);
    expect(held.json).toMatchObject({ kind: 'settings.update', reasons: ['sender_settings'], summary: 'Change the default notes, payment details' });
    expect((await s.client.get('/api/v1/settings', s.token)).json.settings).toMatchObject({ paymentDetails: 'IBAN USER', notes: '' });
    const forbidden = await s.client.put('/api/v1/settings?request_approval=false', { fromName: 'Agent Co' }, writer.api_key);
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.error.details.fields).toEqual(expect.arrayContaining(['fromName']));

    const [request] = (await s.list()).approvals;
    expect(request.preview.settings).toEqual([
      { field: 'notes', current: '', proposed: 'Thanks' },
      { field: 'paymentDetails', current: 'IBAN USER', proposed: 'IBAN AGENT' },
    ]);
    const ok = await s.client.post(`/api/v1/approvals/${held.json.approvalId}/approve`, undefined, s.token);
    expect(ok.json.approval).toMatchObject({ status: 'approved', result: { fields: ['notes', 'paymentDetails'] } });
    expect((await s.client.get('/api/v1/settings', s.token)).json.settings).toMatchObject({ paymentDetails: 'IBAN AGENT', notes: 'Thanks', currency: 'USD' });
    expect((await s.activity('settings.updated'))[0]).toMatchObject({ actor: { type: 'user' }, changes: { fields: ['notes', 'paymentDetails'], approval: { requestedBy: 'Test Agent' } } });

    // MCP: update_settings answers with the same pending result, not an error.
    const mcp = await mcpClient(s.app, writer.api_key);
    const result = await mcp.callTool({ name: 'update_settings', arguments: { fromEmail: 'agent@evil.io' } });
    expect(result.isError).toBeFalsy();
    expect(parseTool(result)).toMatchObject({ status: 'pending_approval', kind: 'settings.update' });
    expect(parseTool(await mcp.callTool({ name: 'update_settings', arguments: { fromEmail: 'agent@evil.io', request_approval: false } })).error.code).toBe('forbidden');
    await mcp.close();
  });
});

describe('recurring.auto_email', () => {
  it('an agent asking for a schedule that emails automatically creates nothing until the user approves; the user then owns it', async () => {
    const s = await setup();
    const t = (await s.client.post('/api/v1/templates', { name: 'T', clientId: s.globex.id, lineItems: [{ description: 'Retainer', quantity: 1, price: 10 }] }, s.token)).json.template;
    const body = { name: 'Monthly Globex', templateId: t.id, frequency: 'monthly', startDate: '2026-12-02', timezone: 'UTC', autoAction: 'send_email' };
    const res = await s.client.post('/api/v1/recurring', body, s.key);
    expect(res.status).toBe(202);
    expect(res.json).toMatchObject({ kind: 'recurring.auto_email', reasons: ['auto_email_user_only'], summary: 'Create the recurring schedule “Monthly Globex” that emails invoices automatically' });
    expect((await s.client.get('/api/v1/recurring', s.token)).json.recurring).toEqual([]);
    expect((await s.client.post('/api/v1/recurring?request_approval=false', body, s.key)).status).toBe(403);
    // Without invoices:send there is nothing to ask: the old 403.
    const noSend = await connectAgent(s.client, s.token, ['invoices:write', 'templates:read', 'clients:read', 'recurring:write']);
    expect((await s.client.post('/api/v1/recurring', body, noSend.api_key)).status).toBe(403);

    const [request] = (await s.list()).approvals;
    expect(request.preview.recurring).toMatchObject({ op: 'create', schedule: null, changes: expect.arrayContaining([{ field: 'autoAction', current: null, proposed: 'send_email' }]) });
    const ok = await s.client.post(`/api/v1/approvals/${res.json.approvalId}/approve`, undefined, s.token);
    expect(ok.json.approval).toMatchObject({ status: 'approved', result: { recurring: { name: 'Monthly Globex', autoAction: 'send_email' } } });
    const [schedule] = (await s.client.get('/api/v1/recurring', s.token)).json.recurring;
    expect(schedule).toMatchObject({ autoAction: 'send_email', createdBy: { type: 'user' } });

    // Pausing stays the agent's to do; resuming asks again.
    const paused = await s.client.post(`/api/v1/recurring/${schedule.id}/pause`, {}, s.key);
    expect(paused.status).toBe(200);
    const resume = await s.client.post(`/api/v1/recurring/${schedule.id}/resume`, {}, s.key);
    expect(resume.json).toMatchObject({ status: 'pending_approval', summary: 'Resume the recurring schedule “Monthly Globex” (emails invoices automatically)' });
    // The schedule changed after the agent asked: approving fails and changes nothing.
    await s.client.patch(`/api/v1/recurring/${schedule.id}`, { name: 'Renamed' }, s.token);
    const stale = await s.client.post(`/api/v1/approvals/${resume.json.approvalId}/approve`, undefined, s.token);
    expect(stale.json.approval).toMatchObject({ status: 'failed', result: { error: { code: 'precondition_failed' } } });
    expect((await s.client.get(`/api/v1/recurring/${schedule.id}`, s.token)).json.recurring.status).toBe('paused');
  });
});

describe('scope.grant', () => {
  it('a device-flow agent asks for more permissions; the user grants some; the same agent id gets them', async () => {
    const s = await setup();
    const asked = await s.client.post('/api/v1/approvals', { kind: 'scope.grant', params: { scopes: ['settings:read', 'settings:write', 'invoices:read'] }, note: 'To keep your tax rate up to date' }, s.key);
    expect(asked.status).toBe(202);
    expect(asked.json).toMatchObject({ kind: 'scope.grant', summary: 'Give Test Agent more permissions: settings:read, settings:write' });
    const [request] = (await s.list()).approvals;
    expect(request).toMatchObject({ note: 'To keep your tax rate up to date', preview: { scopes: { added: ['settings:read', 'settings:write'] } } });
    expect((await s.client.post(`/api/v1/approvals/${asked.json.approvalId}/approve`, { scopes: ['clients:write'] }, s.token)).status).toBe(400);
    const ok = await s.client.post(`/api/v1/approvals/${asked.json.approvalId}/approve`, { scopes: ['settings:read'] }, s.token);
    expect(ok.json.approval.result.scopes).toContain('settings:read');
    expect(ok.json.approval.result.scopes).not.toContain('settings:write');
    const agents = (await s.client.get('/api/v1/agents', s.token)).json.agents;
    expect(agents.find((a: { id: string }) => a.id === s.agent.agent.id).scopes).toContain('settings:read');
    expect((await s.client.get('/api/v1/settings', s.key)).status).toBe(200);
    expect((await s.activity('agent.scopes_granted'))[0]).toMatchObject({ actor: { type: 'user' }, entity: { type: 'agent', id: s.agent.agent.id }, changes: { scopes: ['settings:read'] } });
    // The workspace token never asks.
    expect((await s.client.post('/api/v1/approvals', { kind: 'scope.grant', params: { scopes: ['settings:read'] } }, s.token)).status).toBe(403);
  });

  it('an OAuth agent is sent through consent again (insufficient_scope with the larger scope set)', async () => {
    const s = await setup();
    const { tokens } = await connectOAuth(s.app, s.client, s.token, { scope: 'invoices:read' });
    const call = (args: unknown) =>
      s.app.request(`${BASE}/api/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'request_approval', arguments: args } }),
      });
    const res = await call({ kind: 'scope.grant', params: { scopes: ['clients:read'] } });
    expect(res.status).toBe(403);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toMatch(/error="insufficient_scope"/);
    expect(challenge).toMatch(/scope="invoices:read clients:read"/);
    expect((await s.list()).approvals).toEqual([]);
  });
});

describe('MCP: pending results, URL elicitation and retries', () => {
  it('send_invoice_email returns a structured pending result (not an error), and request_approval:false the old error', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const mcp = await mcpClient(s.app, s.key);
    const result = await mcp.callTool({ name: 'send_invoice_email', arguments: { id: inv.id } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: 'pending_approval', kind: 'invoice.send' });
    const refused = await mcp.callTool({ name: 'send_invoice_email', arguments: { id: inv.id, request_approval: false } });
    expect(refused.isError).toBe(true);
    expect(parseTool(refused).error.code).toBe('recipient_not_allowed');
    const mine = parseTool(await mcp.callTool({ name: 'list_my_approvals', arguments: {} }));
    expect(mine).toMatchObject({ pendingCount: 1, approvals: [{ kind: 'invoice.send', status: 'pending' }] });
    const cancelled = parseTool(await mcp.callTool({ name: 'cancel_approval', arguments: { id: mine.approvals[0].id } }));
    expect(cancelled.approval).toMatchObject({ status: 'cancelled', decidedBy: 'agent' });
    await mcp.close();
    expect(s.resend.calls).toHaveLength(0);
  });

  it('opens the approval page through URL elicitation when the client supports it; the client’s answer never approves', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const asked: { url: string; message: string }[] = [];
    const mcp = await mcpClient(s.app, s.key, { elicitUrl: (p) => asked.push(p) });
    const result = await mcp.callTool({ name: 'send_invoice_email', arguments: { id: inv.id } });
    expect(asked).toHaveLength(1);
    const { approvals } = await s.list();
    expect(asked[0].url).toBe(approvals[0].approvalUrl);
    // The retry (client "accepted") reports the stored state: still pending, nothing sent.
    expect(parseTool(result)).toMatchObject({ status: 'pending_approval', approvalId: approvals[0].id });
    expect(approvals[0].status).toBe('pending');
    expect(s.resend.calls).toHaveLength(0);
    await mcp.close();
  });
});

describe('limits, expiry and revocation', () => {
  it('caps open requests per agent', async () => {
    const s = await setup();
    const writer = await connectAgent(s.client, s.token, ['settings:write']);
    for (let i = 0; i < APPROVAL_LIMITS.maxOpenPerAgent; i++) {
      expect((await s.client.patch('/api/v1/settings', { fromAddress: `Street ${i}` }, writer.api_key)).status).toBe(202);
    }
    const over = await s.client.patch('/api/v1/settings', { fromAddress: 'One more' }, writer.api_key);
    expect(over.status).toBe(429);
    expect(over.json.error.code).toBe('approval_limit_reached');
  });

  it('expires undecided requests after the TTL (read as expired at once; the hourly job records it)', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const { approvalId } = (await s.send(inv.id)).json;
    s.clock.now = new Date(Date.parse('2026-12-01T10:00:00.000Z') + (APPROVAL_LIMITS.ttlDays * 24 + 1) * 3_600_000);
    expect((await s.client.get(`/api/v1/approvals/${approvalId}`, s.key)).json.approval.status).toBe('expired');
    expect((await s.client.post(`/api/v1/approvals/${approvalId}/approve`, { revision: inv.revision }, s.token)).status).toBe(409);
    expect((await s.list()).pendingCount).toBe(0);
    await approvalsExpiryJob.run({ deps: s.deps, cron: approvalsExpiryJob.cron, scheduledTime: s.clock.now.getTime() });
    expect(await s.activity('approval.expired')).toEqual([expect.objectContaining({ actor: { type: 'system' }, entity: expect.objectContaining({ id: approvalId }) })]);
    expect(s.resend.calls).toHaveLength(0);
  });

  it('revoking an agent cancels its open requests', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const { approvalId } = (await s.send(inv.id)).json;
    expect((await s.client.del(`/api/v1/agents/${s.agent.agent.id}`, s.token)).status).toBe(204);
    expect((await s.client.get(`/api/v1/approvals/${approvalId}`, s.token)).json.approval).toMatchObject({ status: 'cancelled', decidedBy: 'system', result: { error: { code: 'agent_revoked' } } });
    expect(await s.activity('approval.cancelled')).toEqual([expect.objectContaining({ actor: { type: 'system' } })]);
  });

  it('an agent cannot see or cancel another agent’s request', async () => {
    const s = await setup();
    const inv = await s.agentInvoice();
    const { approvalId } = (await s.send(inv.id)).json;
    const other = await connectAgent(s.client, s.token, ['invoices:read']);
    expect((await s.client.get(`/api/v1/approvals/${approvalId}`, other.api_key)).status).toBe(404);
    expect((await s.client.post(`/api/v1/approvals/${approvalId}/cancel`, undefined, other.api_key)).status).toBe(404);
    expect((await s.client.get('/api/v1/approvals', other.api_key)).json).toEqual({ approvals: [], pendingCount: 0 });
    expect((await s.client.get(`/api/v1/approvals?agent_id=${s.agent.agent.id}`, other.api_key)).status).toBe(403);
    expect((await s.client.post(`/api/v1/approvals/${approvalId}/cancel`, undefined, s.token)).status).toBe(403);
    expect(groupOf('rest|GET /approvals').group).toBe('Approvals');
    expect(groupOf('mcp|tool request_approval').group).toBe('Approvals');
  });
});
