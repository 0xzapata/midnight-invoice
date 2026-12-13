import { Link } from 'react-router';
import { Hand } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useCloudEnabled } from '@/stores/useCloudStore';
import { usePendingApprovals } from './api';

/**
 * "An agent is waiting for your approval" on an invoice page (e.g. it asked to
 * email this invoice). Renders nothing while cloud sync is off (no request).
 */
export function InvoiceApprovalBanner({ invoiceId }: { invoiceId: string }) {
  return useCloudEnabled() ? <Banner invoiceId={invoiceId} /> : null;
}

function Banner({ invoiceId }: { invoiceId: string }) {
  const { data } = usePendingApprovals();
  const open = (data?.approvals ?? []).filter((a) => a.target?.type === 'invoice' && a.target.id === invoiceId);
  if (open.length === 0) return null;
  const first = open[0];
  return (
    <div className="flex flex-col gap-3 border border-primary/30 bg-primary/5 p-3 text-sm sm:flex-row sm:items-center sm:justify-between" role="status" data-testid="invoice-approval-banner">
      <p className="flex min-w-0 items-start gap-2 text-foreground">
        <Hand className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span className="min-w-0 break-words">
          <span className="font-medium">{first.agent.name}</span> is waiting for your approval: {first.summary}
          {open.length > 1 && ` (and ${open.length - 1} more)`}.
        </span>
      </p>
      <Button size="sm" variant="outline" asChild className="shrink-0">
        <Link to={`/approvals?id=${encodeURIComponent(first.id)}`}>Review</Link>
      </Button>
    </div>
  );
}
