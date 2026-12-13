import { useEffect, useMemo } from 'react';
import { Link, useSearchParams } from 'react-router';
import { AlertTriangle, Bot, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { PageHeader } from '@/components/PageHeader';
import { EnableCloudSyncCard } from '@/components/sync/CloudSyncSettings';
import { describeError } from '@/lib/api';
import { useCloudEnabled } from '@/stores/useCloudStore';
import type { ApprovalWithPreview } from '../../shared/approvals';
import { useAllApprovals } from '@/approvals/api';
import { ApprovalHistoryRow, PendingApprovalCard } from '@/approvals/ApprovalCard';

const card = 'rounded-lg border border-border bg-card p-4 sm:p-5';

/** Pending requests grouped by agent (agents with the oldest open request first). */
function groupByAgent(pending: ApprovalWithPreview[]) {
  const groups = new Map<string, { agent: ApprovalWithPreview['agent']; items: ApprovalWithPreview[] }>();
  for (const a of [...pending].sort((x, y) => x.createdAt.localeCompare(y.createdAt))) {
    const g = groups.get(a.agent.id) ?? { agent: a.agent, items: [] };
    g.items.push(a);
    groups.set(a.agent.id, g);
  }
  return [...groups.values()];
}

function ApprovalLists({ highlight }: { highlight: string | null }) {
  const query = useAllApprovals();
  const all = useMemo(() => query.data?.approvals ?? [], [query.data]);
  const pending = all.filter((a) => a.status === 'pending');
  const history = all.filter((a) => a.status !== 'pending');
  const groups = groupByAgent(pending);

  // `?id=…` (the link an agent gives the user): bring that request into view once loaded.
  useEffect(() => {
    if (!highlight || !query.data) return;
    document.getElementById(`approval-${highlight}`)?.scrollIntoView?.({ block: 'start' });
  }, [highlight, query.data]);

  if (query.isPending) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Spinner className="h-4 w-4" /> Loading requests…
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className={card} role="alert">
        <p className="flex items-center gap-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4" aria-hidden="true" />
          Could not load approval requests: {describeError(query.error)}
        </p>
        <Button variant="outline" size="sm" className="mt-3" onClick={() => void query.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  const highlighted = highlight ? all.find((a) => a.id === highlight) : undefined;

  return (
    <div className="space-y-10">
      <section aria-labelledby="approvals-pending" className="space-y-4">
        <h3 id="approvals-pending" className="text-lg font-semibold text-foreground">
          Waiting for you{pending.length > 0 && <span className="ml-2 text-sm font-normal text-muted-foreground">({pending.length})</span>}
        </h3>
        {highlighted && highlighted.status !== 'pending' && (
          <p className="text-sm text-muted-foreground" role="status">
            The request you opened was already decided; see the history below.
          </p>
        )}
        {groups.length === 0 ? (
          <div className={`${card} flex items-start gap-3 text-sm text-muted-foreground`}>
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <p>
              Nothing to decide. When an agent needs your decision (emailing an address it wrote, changing your sender or payment details, automatic emailing, more
              permissions) it asks here instead of doing it.
            </p>
          </div>
        ) : (
          groups.map((g) => (
            <div key={g.agent.id} className="space-y-3" role="group" aria-label={`Requests from ${g.agent.name}`}>
              <h4 className="flex items-center gap-2 text-sm font-medium text-foreground">
                <Bot className="h-4 w-4 text-primary" aria-hidden="true" />
                <span className="break-words">{g.agent.name}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {g.items.length === 1 ? '1 request' : `${g.items.length} requests`} ·{' '}
                  <Link to={`/activity?agent=${encodeURIComponent(g.agent.id)}`} className="underline decoration-border underline-offset-2 hover:text-foreground">
                    activity
                  </Link>
                </span>
              </h4>
              <ul className="space-y-3">
                {g.items.map((a) => (
                  <PendingApprovalCard key={a.id} approval={a} highlighted={a.id === highlight} />
                ))}
              </ul>
            </div>
          ))
        )}
      </section>

      <section aria-labelledby="approvals-history" className="space-y-3">
        <h3 id="approvals-history" className="text-lg font-semibold text-foreground">
          History
        </h3>
        {history.length === 0 ? (
          <p className="text-sm text-muted-foreground">No decided requests yet.</p>
        ) : (
          <ul className={card}>
            {history.map((a) => (
              <ApprovalHistoryRow key={a.id} approval={a} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export default function Approvals() {
  const enabled = useCloudEnabled();
  const [search] = useSearchParams();
  const highlight = search.get('id');
  return (
    <div className="min-h-screen bg-background">
      <PageHeader title="Approvals" />
      <main className="container py-8">
        <div className="mx-auto max-w-3xl space-y-8">
          <div>
            <h2 className="mb-2 text-2xl font-semibold text-foreground">Approvals</h2>
            <p className="text-sm text-muted-foreground">
              Some things only you decide. When an agent needs one of them, it asks here instead of doing it: you see exactly what would happen and approve or deny.
              Approving does that one thing, as you; agents can never approve anything themselves. Requests expire after 7 days.
            </p>
          </div>
          {!enabled ? (
            <EnableCloudSyncCard reason="Agents ask for approval through the cloud workspace, so this page needs cloud sync. While it is off, nothing is sent to the server." />
          ) : (
            <ApprovalLists highlight={highlight} />
          )}
        </div>
      </main>
    </div>
  );
}
