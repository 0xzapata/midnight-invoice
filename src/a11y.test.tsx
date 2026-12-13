/**
 * Accessibility of the main pages, as seen by screen readers and by browser /
 * computer-use agents (which read the same accessibility tree):
 * - axe-core finds no violations (color contrast is checked in a real browser);
 * - every page has `header` / `main` landmarks and exactly one h1;
 * - primary actions carry the stable `data-testid`s listed in AGENTS.md.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';
import Index from '@/pages/Index';
import CreateInvoice from '@/pages/CreateInvoice';
import ViewInvoice from '@/pages/ViewInvoice';
import Clients from '@/pages/Clients';
import Templates from '@/pages/Templates';
import Recurring from '@/pages/Recurring';
import Agents from '@/pages/Agents';
import Activity from '@/pages/Activity';
import Approvals from '@/pages/Approvals';
import { installFakeApprovals } from '@/test/fakeApprovals';
import ApproveAgent from '@/pages/ApproveAgent';
import AuthorizeAgent from '@/pages/oauth/AuthorizeAgent';
import NotFound from '@/pages/NotFound';
import { DocumentTitle } from '@/components/DocumentTitle';
import { useInvoiceStore } from '@/stores/useInvoiceStore';
import { useClientStore } from '@/stores/useClientStore';
import { useTemplateStore } from '@/stores/useTemplateStore';
import { useCloudStore } from '@/stores/useCloudStore';
import { EMPTY_CLOUD_STATE } from '@/lib/storageMigrations';
import { resetSyncEngineForTests, whenIdle } from '@/lib/sync/engine';
import { createFakeApi, FAKE_TOKEN, type FakeApi } from '@/test/fakeApi';
import { axeViolations } from '@/test/axe';
import { pageTitle } from '@/lib/pageTitle';
import type { Invoice } from '@/types/invoice';

vi.mock('@react-pdf/renderer', () => ({
  pdf: vi.fn(),
  Document: () => null,
  Page: () => null,
  Text: () => null,
  View: () => null,
  StyleSheet: { create: (s: unknown) => s },
  Font: { register: vi.fn(), registerHyphenationCallback: vi.fn() },
}));

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

const invoice = (overrides: Partial<Invoice>): Invoice => ({
  version: 2,
  id: 'inv-1',
  invoiceNumber: 'INV-0001',
  invoiceName: 'December retainer',
  issueDate: '2026-12-01',
  dueDate: '2026-12-31',
  fromName: 'Ada Studio',
  fromAddress: '1 Main St',
  fromEmail: 'ada@studio.example',
  toName: 'Acme Corp',
  toAddress: '2 Side St',
  toEmail: 'ap@acme.example',
  lineItems: [{ id: 'l1', description: 'Design work', quantity: 2, price: 500 }],
  taxRate: 10,
  notes: '',
  paymentDetails: 'IBAN 123',
  currency: 'USD',
  createdAt: '2026-12-01T10:00:00.000Z',
  status: 'sent',
  sentAt: '2026-12-02',
  paidAt: null,
  ...overrides,
});

const ROUTES: Array<[path: string, element: ReactElement]> = [
  ['/', <Index />],
  ['/create/:id', <CreateInvoice />],
  ['/invoice/:id', <ViewInvoice />],
  ['/clients', <Clients />],
  ['/templates', <Templates />],
  ['/recurring', <Recurring />],
  ['/agents', <Agents />],
  ['/agents/approve', <ApproveAgent />],
  ['/agents/authorize', <AuthorizeAgent />],
  ['/activity', <Activity />],
  ['/approvals', <Approvals />],
  ['*', <NotFound />],
];

function renderAt(url: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[url]}>
          <DocumentTitle />
          <Routes>
            {ROUTES.map(([path, element]) => <Route key={path} path={path} element={element} />)}
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/** Landmarks and heading structure every page shares. */
function expectPageStructure() {
  expect(screen.getByRole('banner')).toBeInTheDocument();
  expect(screen.getByRole('main')).toBeInTheDocument();
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
}

// Radix popovers measure with ResizeObserver; jsdom has none.
class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const seedTemplate = () =>
  useTemplateStore.getState().saveTemplate({
    name: 'Retainer', description: '', clientId: null, lineItems: [{ id: 't1', description: 'Retainer', quantity: 1, price: 100 }],
    taxRate: null, currency: '', notes: '', paymentDetails: '', paymentTermsDays: null, invoiceNamePattern: '',
  });

let fake: FakeApi;
const connect = () => useCloudStore.setState({ ...EMPTY_CLOUD_STATE, workspace: fake.state.workspace, token: FAKE_TOKEN, status: 'synced' });

beforeEach(() => {
  localStorage.clear();
  fake = createFakeApi();
  vi.stubGlobal('fetch', fake.fetch);
  vi.stubGlobal('ResizeObserver', ResizeObserver);
  useCloudStore.setState({ ...EMPTY_CLOUD_STATE, status: 'disabled', lastError: null, lastSyncedAt: null });
  useInvoiceStore.setState({
    invoices: [invoice({}), invoice({ id: 'inv-2', invoiceNumber: 'INV-0002', invoiceName: '', toName: 'Globex', status: 'draft', sentAt: null })],
    drafts: {},
  });
  useClientStore.setState({ clients: [] });
  useTemplateStore.setState({ templates: [] });
});

afterEach(async () => {
  await whenIdle().catch(() => undefined);
  resetSyncEngineForTests();
  vi.unstubAllGlobals();
});

describe('accessibility of the main pages (axe-core)', () => {
  it('dashboard: invoice list, ARIA tabs and primary actions', async () => {
    const user = userEvent.setup({ delay: null });
    seedTemplate();
    renderAt('/');
    expectPageStructure();
    expect(screen.getByTestId('invoice-new-from-template')).toHaveAccessibleName('New from template');
    expect(await axeViolations()).toEqual([]);

    const tabs = screen.getByRole('tablist', { name: 'Dashboard' });
    expect(within(tabs).getByRole('tab', { name: /invoices/i })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: /invoices/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open invoice December retainer, INV-0001, Acme Corp, $1,100.00' })).toHaveAttribute('href', '/invoice/inv-1');
    expect(screen.getByTestId('invoice-new')).toHaveAccessibleName('New Invoice');

    // Arrow keys move between the tabs (and select them); the settings form is fully labelled.
    within(tabs).getByRole('tab', { name: /invoices/i }).focus();
    await user.keyboard('{ArrowRight}');
    const settingsTab = within(tabs).getByRole('tab', { name: 'Settings' });
    expect(settingsTab).toHaveAttribute('aria-selected', 'true');
    expect(settingsTab).toHaveFocus();
    expect(screen.getByRole('combobox', { name: 'Default Currency' })).toBeInTheDocument();
    expect(screen.getByTestId('settings-save')).toBeInTheDocument();
    expect(await axeViolations()).toEqual([]);
  });

  it('dashboard dialogs and menus have names and descriptions', async () => {
    const user = userEvent.setup({ delay: null });
    renderAt('/');
    const row = screen.getAllByTestId('invoice-row')[0];

    await user.click(within(row).getByRole('button', { name: 'Change status of INV-0001' }));
    expect(screen.getByRole('group', { name: 'Status actions for INV-0001' })).toBeInTheDocument();
    expect(screen.getByTestId('invoice-mark-paid')).toHaveAccessibleName('Mark as paid');
    expect(screen.getByTestId('invoice-send-email')).toBeInTheDocument();
    expect(await axeViolations()).toEqual([]);
    await user.keyboard('{Escape}');

    await user.click(within(row).getByRole('button', { name: 'Delete INV-0001' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete Invoice?' });
    expect(dialog).toHaveAccessibleDescription(/delete invoice INV-0001\?.*cannot be undone/i);
    expect(within(dialog).getByTestId('invoice-delete-confirm')).toHaveAccessibleName('Delete');
    expect(await axeViolations()).toEqual([]);
  });

  it('invoice editor: named line-item controls, currency and save actions', async () => {
    const user = userEvent.setup({ delay: null });
    seedTemplate();
    renderAt('/create/inv-2');
    expectPageStructure();
    expect(screen.getByRole('button', { name: 'From template: apply a template' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove line item 1' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Currency' })).toBeInTheDocument();
    expect(screen.getByTestId('invoice-save')).toHaveAccessibleName('Save Invoice');
    expect(screen.getByTestId('invoice-save-sent')).toHaveAccessibleName('Save & mark sent');
    expect(screen.getByTestId('invoice-download-pdf')).toHaveAccessibleName('Download PDF');
    expect(await axeViolations()).toEqual([]);

    await user.click(screen.getByRole('combobox', { name: 'Currency' }));
    expect(screen.getByRole('dialog', { name: 'Choose currency' })).toBeInTheDocument();
    expect(await axeViolations()).toEqual([]);
  });

  it('invoice page: actions, status buttons and the email action', async () => {
    renderAt('/invoice/inv-1');
    expectPageStructure();
    expect(screen.getByTestId('invoice-download-pdf')).toBeInTheDocument();
    expect(screen.getByTestId('invoice-send-email')).toHaveAccessibleName('Send by email');
    expect(screen.getByTestId('invoice-mark-paid')).toHaveAccessibleName('Mark as paid');
    expect(await axeViolations()).toEqual([]);
  });

  it('clients and templates', async () => {
    useClientStore.getState().saveClient({ name: 'Globex', email: 'ap@globex.example', address: '1 Globex Way' });
    seedTemplate();
    const user = userEvent.setup({ delay: null });
    const clients = renderAt('/clients');
    expectPageStructure();
    expect(await axeViolations()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Add client' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleName();
    expect(within(dialog).getByRole('combobox', { name: 'Currency' })).toBeInTheDocument();
    expect(await axeViolations()).toEqual([]);
    clients.unmount();

    renderAt('/templates');
    expectPageStructure();
    expect(await axeViolations()).toEqual([]);
    await user.click(screen.getAllByRole('button', { name: 'Add template' })[0]);
    const templateDialog = await screen.findByRole('dialog');
    expect(within(templateDialog).getByRole('combobox', { name: 'Currency' })).toBeInTheDocument();
    expect(await axeViolations()).toEqual([]);
  });

  it('recurring, agents and activity with cloud sync off', async () => {
    for (const url of ['/recurring', '/agents', '/activity', '/approvals']) {
      const view = renderAt(url);
      expectPageStructure();
      expect(await axeViolations(), url).toEqual([]);
      view.unmount();
    }
  });

  it('agent consent screen: a person must decide, and Approve says so', async () => {
    connect();
    fake.use((req) =>
      req.path.startsWith('/agents/registrations/') && req.method === 'GET'
        ? fake.json(200, {
            registration: {
              id: 'reg-1', userCode: 'WDJB-MJHT', name: 'Helper <b>bot</b>', description: 'Drafts invoices',
              requestedScopes: ['invoices:read'], createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(),
            },
          })
        : undefined,
    );
    renderAt('/agents/approve?code=WDJB-MJHT');
    const approve = await screen.findByTestId('consent-approve');
    expectPageStructure();
    expect(screen.getByTestId('consent-deny')).toHaveAccessibleName('Deny');
    expect(screen.getByTestId('human-decision-note')).toHaveTextContent('A person must make this decision');
    expect(approve).toHaveAccessibleDescription(/A person must make this decision.*Only approve if you started this yourself/);
    // Agent-supplied text stays plain text.
    expect(screen.getByTestId('agent-name')).toHaveTextContent('Helper <b>bot</b>');
    expect(await axeViolations()).toEqual([]);
  });

  it('OAuth consent screen: a person must decide, and Approve says so', async () => {
    connect();
    fake.use((req) =>
      req.path.startsWith('/oauth/requests/') && req.method === 'GET'
        ? fake.json(200, {
            request: {
              id: 'Rq'.repeat(22),
              client: { kind: 'dcr', name: 'Desktop app', metadataHost: null, clientUri: null },
              redirect: { uri: 'https://app.example/cb', kind: 'https', display: 'app.example' },
              requestedScopes: ['invoices:read'], scopesDefaulted: false, existingAgent: null,
              createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(),
            },
          })
        : undefined,
    );
    renderAt(`/agents/authorize?request=${'Rq'.repeat(22)}`);
    const approve = await screen.findByTestId('consent-approve');
    expectPageStructure();
    expect(approve).toHaveAccessibleDescription(/A person must make this decision.*Only approve if you started this yourself/);
    expect(screen.getByTestId('consent-deny')).toBeInTheDocument();
    expect(await axeViolations()).toEqual([]);
  });

  it('approvals: pending requests with a diff, and a person must decide', async () => {
    const approvals = installFakeApprovals(fake);
    approvals.add({
      kind: 'settings.update',
      summary: 'Change the default payment details',
      reasons: ['sender_settings'],
      note: 'As discussed <b>today</b>',
      preview: { problem: null, settings: [{ field: 'paymentDetails', current: 'IBAN OLD', proposed: 'IBAN NEW' }] },
    });
    approvals.add({
      kind: 'scope.grant',
      summary: 'Give Claude Desktop more permissions: invoices:send',
      reasons: ['more_permissions'],
      payload: { scopes: ['invoices:send'] },
      preview: { problem: null, scopes: { current: ['invoices:read'], added: ['invoices:send'] } },
    });
    connect();
    renderAt('/approvals');
    await screen.findAllByTestId('approval-approve');
    expectPageStructure();
    for (const approve of screen.getAllByTestId('approval-approve')) expect(approve).toHaveAccessibleDescription(/A person must make this decision.*an agent’s request/);
    expect(screen.getAllByTestId('approval-deny')[0]).toHaveAccessibleName('Deny');
    expect(screen.getByTestId('approval-note')).toHaveTextContent('As discussed <b>today</b>');
    expect(await axeViolations()).toEqual([]);
  });

  it('404 page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderAt('/nope');
    expectPageStructure();
    expect(await axeViolations()).toEqual([]);
  });
});

describe('document title per route', () => {
  it('names the page in the browser tab', async () => {
    renderAt('/invoice/inv-1');
    await waitFor(() => expect(document.title).toBe('Invoice INV-0001 · Midnight Invoice'));
  });

  it('maps routes to page names', () => {
    expect(pageTitle('/', '')).toBeNull();
    expect(pageTitle('/', '?tab=settings')).toBe('Settings');
    expect(pageTitle('/create/abc', '')).toBe('Edit invoice');
    expect(pageTitle('/invoice/x', '')).toBe('Invoice');
    expect(pageTitle('/agents/approve', '?code=X')).toBe('Approve agent');
    expect(pageTitle('/agents', '')).toBe('Agents');
    expect(pageTitle('/approvals', '?id=x')).toBe('Approvals');
    expect(pageTitle('/does-not-exist', '')).toBe('Page not found');
  });
});
