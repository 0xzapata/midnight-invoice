import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useCloudStore } from '@/stores/useCloudStore';
import { useInvoiceStore } from '@/stores/useInvoiceStore';
import { EMPTY_CLOUD_STATE } from '@/lib/storageMigrations';
import { resetSyncEngineForTests, whenIdle } from '@/lib/sync/engine';
import { createFakeApi, FAKE_TOKEN, type FakeApi } from '@/test/fakeApi';
import { installFakeApprovals } from '@/test/fakeApprovals';
import { HeaderNav } from '@/components/HeaderNav';
import { InvoiceApprovalBanner } from '@/approvals/InvoiceApprovalBanner';
import type { ApprovalPreview } from '../../shared/approvals';
import { toast } from 'sonner';
import Approvals from './Approvals';

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), message: vi.fn() }),
}));

const INV = '00000000-0000-4000-8000-0000000000e1';
let fake: FakeApi;
let approvals: ReturnType<typeof installFakeApprovals>;

function renderAt(path: string, extra?: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[path]}>
          {extra}
          <Routes>
            <Route path="/approvals" element={<Approvals />} />
            <Route path="*" element={<div />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const connect = () => useCloudStore.setState({ ...EMPTY_CLOUD_STATE, workspace: fake.state.workspace, token: FAKE_TOKEN, status: 'synced' });

const emailPreview: ApprovalPreview = {
  problem: null,
  email: {
    invoice: { id: INV, invoiceNumber: 'INV-0007', revision: 3, toName: 'Globex', total: 1200, currency: 'EUR', status: 'draft' },
    to: 'new-ap@globex.example',
    cc: [],
    subject: 'Invoice INV-0007 from Ada Ltd',
    attachment: 'INV-0007.pdf',
    approves: [{ field: 'paymentDetails', value: 'IBAN XX00 AGENT', current: 'IBAN DE00 USER' }],
  },
};

function seed() {
  const send = approvals.add({
    kind: 'invoice.send',
    summary: 'Email invoice INV-0007 to n•••@globex.example',
    reasons: ['address_not_confirmed_by_user', 'invoice_needs_review'],
    target: { type: 'invoice', id: INV, label: 'INV-0007' },
    payload: { invoiceId: INV, to: 'new-ap@globex.example' },
    note: '<b>Please</b> send it today',
    preview: emailPreview,
  });
  const settings = approvals.add({
    kind: 'settings.update',
    summary: 'Change the default payment details',
    reasons: ['sender_settings'],
    target: { type: 'settings', id: 'default', label: null },
    payload: { changes: { paymentDetails: 'IBAN NEW 1' } },
    preview: { problem: null, settings: [{ field: 'paymentDetails', current: 'IBAN OLD 1', proposed: 'IBAN NEW 1' }] },
  });
  const scopes = approvals.add({
    kind: 'scope.grant',
    summary: 'Give Bookkeeper more permissions: clients:read, invoices:send',
    reasons: ['more_permissions'],
    agent: { id: 'agent-books', name: 'Bookkeeper' },
    target: { type: 'agent', id: 'agent-books', label: 'Bookkeeper' },
    payload: { scopes: ['clients:read', 'invoices:send'] },
    preview: { problem: null, scopes: { current: ['invoices:read'], added: ['clients:read', 'invoices:send'] } },
  });
  const old = approvals.add({ kind: 'settings.update', summary: 'Change the default currency', agent: { id: 'agent-books', name: 'Bookkeeper' } });
  approvals.approvals.set(old.id, { ...old, status: 'denied', decidedAt: new Date().toISOString(), decidedBy: 'user' });
  return { send, settings, scopes, old };
}

beforeEach(() => {
  localStorage.clear();
  fake = createFakeApi();
  approvals = installFakeApprovals(fake);
  vi.stubGlobal('fetch', fake.fetch);
  useCloudStore.setState({ ...EMPTY_CLOUD_STATE, status: 'disabled' });
  useInvoiceStore.setState({ invoices: [], drafts: {} });
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(async () => {
  cleanup();
  await whenIdle().catch(() => undefined);
  resetSyncEngineForTests();
  vi.unstubAllGlobals();
});

describe('Approvals page', () => {
  it('explains that approvals need cloud sync and makes no request while it is off', async () => {
    renderAt('/approvals', <HeaderNav />);
    expect(screen.getByText(/this page needs cloud sync/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.requests.filter((r) => r.path !== '/api/account/config')).toEqual([]);
    expect(fake.requests.every((r) => !r.headers.authorization)).toBe(true);
  });

  it('groups pending requests by agent, shows what approving does as plain text, and keeps a history', async () => {
    seed();
    connect();
    renderAt('/approvals');
    const claude = await screen.findByRole('group', { name: 'Requests from Claude Desktop' });
    const books = screen.getByRole('group', { name: 'Requests from Bookkeeper' });
    expect(within(claude).getAllByTestId('approval-pending')).toHaveLength(2);
    expect(within(books).getAllByTestId('approval-pending')).toHaveLength(1);

    const send = within(claude).getByRole('listitem', { name: /Email invoice INV-0007/ });
    expect(within(send).getByTestId('approval-email-to')).toHaveTextContent('new-ap@globex.example');
    expect(within(send).getByText('INV-0007.pdf')).toBeInTheDocument();
    expect(within(send).getByText('You have not entered or confirmed this recipient address yourself.')).toBeInTheDocument();
    // Agent text stays text.
    expect(within(send).getByTestId('approval-note').textContent).toBe('<b>Please</b> send it today');
    expect(send.querySelector('b')).toBeNull();
    // What else approving approves, old → new.
    const approves = within(send).getByRole('group', { name: 'Details you approve' });
    expect(approves).toHaveTextContent('IBAN DE00 USER');
    expect(approves).toHaveTextContent('IBAN XX00 AGENT');

    const settings = within(claude).getByRole('listitem', { name: 'Change the default payment details' });
    const diff = within(settings).getByRole('group', { name: 'Settings changes' });
    expect(diff).toHaveTextContent('Payment details');
    expect(diff).toHaveTextContent('Now: IBAN OLD 1');
    expect(diff).toHaveTextContent('New: IBAN NEW 1');

    const history = screen.getByRole('region', { name: 'History' });
    expect(within(history).getAllByTestId('approval-history')).toHaveLength(1);
    expect(within(history).getByText('Denied')).toBeInTheDocument();
  });

  it('approves an email with the invoice revision the user saw, and the request moves to the history', async () => {
    const { send } = seed();
    connect();
    const user = userEvent.setup({ delay: null });
    renderAt(`/approvals?id=${send.id}`);
    const card = await screen.findByRole('listitem', { name: /Email invoice INV-0007/ });
    await user.click(within(card).getByRole('button', { name: 'Approve and send' }));
    await waitFor(() => expect(approvals.decisions).toEqual([{ id: send.id, action: 'approve', body: { revision: 3 } }]));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: /Email invoice INV-0007/ })).not.toBeInTheDocument());
    expect(toast.success).toHaveBeenCalledWith('Approved', expect.anything());
    const history = screen.getByRole('region', { name: 'History' });
    expect(within(history).getByText('Email invoice INV-0007 to n•••@globex.example')).toBeInTheDocument();
  });

  it('approves only the permissions the user leaves ticked, and denies', async () => {
    const { scopes, settings } = seed();
    connect();
    const user = userEvent.setup({ delay: null });
    renderAt('/approvals');
    const grant = await screen.findByRole('listitem', { name: /Give Bookkeeper more permissions/ });
    await user.click(within(grant).getByRole('checkbox', { name: /Email invoices/i }));
    await user.click(within(grant).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approvals.decisions).toContainEqual({ id: scopes.id, action: 'approve', body: { scopes: ['clients:read'] } }));

    const change = screen.getByRole('listitem', { name: 'Change the default payment details' });
    await user.click(within(change).getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(approvals.decisions).toContainEqual({ id: settings.id, action: 'deny', body: undefined }));
  });

  it('cannot approve a request that can no longer be carried out, and reports a failed approval', async () => {
    const { send } = seed();
    approvals.approvals.set(send.id, { ...send, preview: { ...emailPreview, problem: { code: 'invalid_status_transition', message: 'The invoice was voided.' } } });
    approvals.state.failNextApprove = { code: 'conflict', message: 'The schedule was deleted.' };
    connect();
    const user = userEvent.setup({ delay: null });
    renderAt('/approvals');
    const card = await screen.findByRole('listitem', { name: /Email invoice INV-0007/ });
    expect(within(card).getByRole('alert')).toHaveTextContent('The invoice was voided.');
    expect(within(card).getByRole('button', { name: 'Approve and send' })).toBeDisabled();

    const settings = screen.getByRole('listitem', { name: 'Change the default payment details' });
    await user.click(within(settings).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Approved, but it could not be done', { description: 'The schedule was deleted.' }));
  });
});

describe('approval badge and invoice banner', () => {
  it('shows the open count in the header and a banner on the affected invoice, only with cloud sync', async () => {
    seed();
    connect();
    renderAt('/', (
      <>
        <HeaderNav />
        <InvoiceApprovalBanner invoiceId={INV} />
      </>
    ));
    const banner = await screen.findByTestId('invoice-approval-banner');
    expect(banner).toHaveTextContent('Claude Desktop is waiting for your approval: Email invoice INV-0007');
    expect(within(banner).getByRole('link', { name: 'Review' })).toHaveAttribute('href', expect.stringMatching(/^\/approvals\?id=/));
    const links = screen.getAllByRole('link', { name: /Approvals/ });
    expect(links[0]).toHaveAccessibleName('Approvals (3 waiting)');
  });
});
