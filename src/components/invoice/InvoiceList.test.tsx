import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes, useParams } from 'react-router';
import { InvoiceList } from './InvoiceList';
import { Invoice } from '@/types/invoice';

const mockInvoices: Invoice[] = [
  {
    id: '1',
    invoiceNumber: 'INV-001',
    invoiceName: 'Test Invoice 1',
    toName: 'Client A',
    issueDate: '2024-03-20',
    createdAt: '2024-03-20T10:00:00Z',
    currency: 'USD',
    taxRate: 10,
    lineItems: [{ id: '1', description: 'Item 1', quantity: 1, price: 100 }],
    fromName: 'Me',
    fromEmail: 'me@test.com',
    fromAddress: '',
    toEmail: '',
    toAddress: '',
    dueDate: '',
    notes: '',
    paymentDetails: '',
  },
  {
    id: '2',
    invoiceNumber: 'INV-002',
    invoiceName: 'Test Invoice 2',
    toName: 'Client B',
    issueDate: '2024-03-21',
    createdAt: '2024-03-21T10:00:00Z',
    currency: 'EUR',
    taxRate: 0,
    lineItems: [{ id: '2', description: 'Item 2', quantity: 2, price: 50 }],
    fromName: 'Me',
    fromEmail: 'me@test.com',
    fromAddress: '',
    toEmail: '',
    toAddress: '',
    dueDate: '',
    notes: '',
    paymentDetails: '',
  },
];

function InvoicePage() {
  const { id } = useParams();
  return <h1>Invoice page {id}</h1>;
}

/** InvoiceList renders router links, so it needs a router. */
function renderList(ui: ReactElement) {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={ui} />
        <Route path="/invoice/:id" element={<InvoicePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('InvoiceList', () => {
  const mockHandlers = {
    onView: vi.fn(),
    onLoadSession: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
  };

  it('renders empty state when no invoices provided', () => {
    renderList(
      <InvoiceList
        invoices={[]}
        {...mockHandlers}
      />
    );
    expect(screen.getByText('No invoices yet')).toBeInTheDocument();
  });

  it('renders list of invoices', () => {
    renderList(
      <InvoiceList
        invoices={mockInvoices}
        {...mockHandlers}
      />
    );

    expect(screen.getByText('INV-001')).toBeInTheDocument();
    expect(screen.getByText('Test Invoice 1')).toBeInTheDocument();
    expect(screen.getByText('INV-002')).toBeInTheDocument();
    expect(screen.getByText('Test Invoice 2')).toBeInTheDocument();
  });


  it('calls onView when clicking invoice row', async () => {
    const user = userEvent.setup({ delay: null });
    renderList(
      <InvoiceList
        invoices={mockInvoices}
        {...mockHandlers}
      />
    );

    // Anywhere on the row outside the link and the buttons (here the client name).
    await user.click(screen.getByText('Client A'));
    expect(mockHandlers.onView).toHaveBeenCalledWith(mockInvoices[0]);
  });

  it('calls onLoadSession when clicking the Edit button', async () => {
    const user = userEvent.setup({ delay: null });
    renderList(
      <InvoiceList
        invoices={mockInvoices}
        {...mockHandlers}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Edit INV-001' }));
    
    expect(mockHandlers.onLoadSession).toHaveBeenCalledWith(mockInvoices[0]);
  });

  it('calls onDuplicate when clicking duplicate button', async () => {
    const user = userEvent.setup({ delay: null });
    renderList(
      <InvoiceList
        invoices={mockInvoices}
        {...mockHandlers}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Duplicate INV-001' }));

    expect(mockHandlers.onDuplicate).toHaveBeenCalledWith(mockInvoices[0]);
  });

  it('calls onDelete when clicking delete button', async () => {
    const user = userEvent.setup({ delay: null });
    renderList(
      <InvoiceList
        invoices={mockInvoices}
        {...mockHandlers}
      />
    );

    // Click the delete button to open the confirmation dialog
    await user.click(screen.getByRole('button', { name: 'Delete INV-001' }));

    // Find and click the confirmation button in the AlertDialog
    const confirmDeleteButton = await screen.findByRole('button', { name: 'Delete' });
    await user.click(confirmDeleteButton);

    expect(mockHandlers.onDelete).toHaveBeenCalledWith('1');
  });

  it('gives every row a link named after its label, number, client and total', () => {
    renderList(<InvoiceList invoices={mockInvoices} {...mockHandlers} />);

    const first = screen.getByRole('link', { name: 'Open invoice Test Invoice 1, INV-001, Client A, $110.00' });
    expect(first).toHaveAttribute('href', '/invoice/1');
    expect(screen.getByRole('link', { name: /^Open invoice Test Invoice 2, INV-002, Client B, / })).toHaveAttribute('href', '/invoice/2');
    // Row actions name the invoice they act on, and nothing is called "Load Session" any more.
    expect(screen.getByRole('button', { name: 'Edit INV-002' })).toBeInTheDocument();
    expect(screen.queryByTitle('Load Session')).not.toBeInTheDocument();
    for (const row of screen.getAllByTestId('invoice-row')) {
      expect(within(row).getByTestId('invoice-open')).toBeInTheDocument();
      expect(within(row).getByTestId('invoice-edit')).toBeInTheDocument();
      expect(within(row).getByTestId('invoice-duplicate')).toBeInTheDocument();
      expect(within(row).getByTestId('invoice-delete')).toBeInTheDocument();
    }
  });

  it('opens an invoice from the keyboard through its link', async () => {
    const user = userEvent.setup({ delay: null });
    const onView = vi.fn();
    renderList(<InvoiceList invoices={mockInvoices} {...mockHandlers} onView={onView} />);

    screen.getByRole('link', { name: /^Open invoice Test Invoice 2/ }).focus();
    await user.keyboard('{Enter}');

    expect(await screen.findByRole('heading', { name: 'Invoice page 2' })).toBeInTheDocument();
    // The link navigates by itself; the row's mouse handler does not navigate a second time.
    expect(onView).not.toHaveBeenCalled();
  });
});
