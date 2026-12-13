/**
 * One agent approval request: what the agent asked for, why the user has to
 * decide, exactly what approving would do (from the server's live preview)
 * and Approve / Deny. Everything an agent wrote (`note`, the email subject…)
 * is rendered as plain text.
 */
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { AlertTriangle, ArrowRight, Check, Clock, KeyRound, Mail, Repeat, Settings2, X } from 'lucide-react';
import { toast } from 'sonner';
import { formatDistanceToNowStrict, parseISO } from 'date-fns';
import { Button } from '@/components/ui/button';
import { SCOPE_INFO } from '@/components/agents/scopes';
import { HumanDecisionNote } from '@/components/agents/HumanDecisionNote';
import { fieldLabel } from '@/components/activity/describe';
import { formatCurrency } from '@/lib/invoice-utils';
import { describeError } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useInvoiceStore } from '@/stores/useInvoiceStore';
import type { Scope } from '../../shared/api';
import type { ApprovalKind, ApprovalReason, ApprovalStatus, ApprovalWithPreview, RecurringApprovalOp } from '../../shared/approvals';
import { useDecideApproval } from './api';

const KIND_LABELS: Record<ApprovalKind, string> = {
  'invoice.send': 'Send an invoice email',
  'settings.update': 'Change your default details',
  'recurring.auto_email': 'Automatic emailing',
  'scope.grant': 'More permissions',
};

const KIND_ICONS: Record<ApprovalKind, typeof Mail> = {
  'invoice.send': Mail,
  'settings.update': Settings2,
  'recurring.auto_email': Repeat,
  'scope.grant': KeyRound,
};

const REASON_TEXT: Record<ApprovalReason, string> = {
  invoice_needs_review: 'An agent wrote the sender or payment details on this invoice.',
  address_not_confirmed_by_user: 'You have not entered or confirmed this recipient address yourself.',
  agent_recipient_override: 'The agent wants to send it to another address than the one on the invoice.',
  agent_cc_not_allowed: 'The agent wants to copy someone other than you.',
  agent_asked: 'The agent asked for your approval first.',
  sender_settings: 'Your name, email, address and payment details appear on every invoice and email.',
  auto_email_user_only: 'Only you can let a schedule email your client without asking.',
  auto_email_reapproval: 'Automatic emails need your approval again after an agent changed something.',
  more_permissions: 'The agent needs permissions you have not given it.',
};

const OP_TEXT: Record<RecurringApprovalOp, string> = {
  create: 'Create a recurring invoice that emails your client automatically',
  update: 'Change a recurring invoice that emails your client automatically',
  resume: 'Resume a recurring invoice that emails your client automatically',
  run_now: 'Create and email the next invoice of a recurring schedule now',
  approve_email: 'Re-approve automatic emailing for a recurring invoice (a held email is sent at once)',
};

const STATUS_LABELS: Record<ApprovalStatus, string> = {
  pending: 'Waiting for you',
  approved: 'Approved',
  denied: 'Denied',
  expired: 'Expired',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

const STATUS_STYLE: Record<ApprovalStatus, string> = {
  pending: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400',
  approved: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  denied: 'border-border bg-secondary text-muted-foreground',
  expired: 'border-border bg-secondary text-muted-foreground',
  cancelled: 'border-border bg-secondary text-muted-foreground',
  failed: 'border-destructive/30 bg-destructive/10 text-destructive',
};

const APPROVES_LABELS: Record<string, string> = {
  fromName: 'Your name / company',
  fromEmail: 'Your email (Reply-To)',
  paymentDetails: 'Payment details',
  toEmail: 'Recipient address',
};

export function StatusChip({ status }: { status: ApprovalStatus }) {
  return <span className={cn('border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider', STATUS_STYLE[status])}>{STATUS_LABELS[status]}</span>;
}

const shown = (value: string | null | undefined) => (value === null || value === undefined || value === '' ? '(empty)' : value);

/** current → proposed, one row per field; values are plain text and may be long (addresses, IBANs). */
function Diff({ rows, label }: { rows: { field: string; current?: string | null; proposed: string }[]; label: string }) {
  return (
    <div className="overflow-hidden border border-border" role="group" aria-label={label}>
      {rows.map((row) => (
        <div key={row.field} className="grid grid-cols-1 gap-1 border-b border-border p-2 text-sm last:border-b-0 sm:grid-cols-[9rem_1fr]">
          <div className="text-xs font-medium text-muted-foreground">{row.field}</div>
          <div className="flex min-w-0 flex-col gap-1 min-[480px]:flex-row min-[480px]:items-start min-[480px]:gap-2">
            {row.current !== undefined && (
              <>
                <span className="min-w-0 whitespace-pre-wrap break-words text-muted-foreground line-through decoration-muted-foreground/60">
                  <span className="sr-only">Now: </span>
                  {shown(row.current)}
                </span>
                <ArrowRight className="hidden h-4 w-4 shrink-0 text-muted-foreground min-[480px]:block" aria-hidden="true" />
              </>
            )}
            <span className="min-w-0 whitespace-pre-wrap break-words font-medium text-foreground">
              <span className="sr-only">New: </span>
              {shown(row.proposed)}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

function EmailPreview({ approval }: { approval: ApprovalWithPreview }) {
  const email = approval.preview?.email;
  const local = useInvoiceStore((s) => (email ? s.invoices.find((i) => i.id === email.invoice.id) : undefined));
  if (!email) return null;
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">Invoice</dt>
        <dd className="min-w-0 break-words text-foreground">
          {local ? (
            <Link to={`/invoice/${local.id}`} className="font-mono underline decoration-border underline-offset-2 hover:decoration-foreground">
              {email.invoice.invoiceNumber}
            </Link>
          ) : (
            <span className="font-mono">{email.invoice.invoiceNumber}</span>
          )}{' '}
          · {email.invoice.toName} · {formatCurrency(email.invoice.total, email.invoice.currency)}
        </dd>
        <dt className="text-muted-foreground">To</dt>
        <dd className="min-w-0 break-all font-code text-foreground" data-testid="approval-email-to">
          {email.to}
        </dd>
        {email.cc.length > 0 && (
          <>
            <dt className="text-muted-foreground">Cc</dt>
            <dd className="min-w-0 break-all font-code text-foreground">{email.cc.join(', ')}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Subject</dt>
        <dd className="min-w-0 break-words text-foreground">{email.subject}</dd>
        <dt className="text-muted-foreground">Attached</dt>
        <dd className="min-w-0 break-all font-code text-foreground">{email.attachment}</dd>
      </dl>
      {email.approves.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-foreground">Approving also approves these details (an agent wrote them):</p>
          <Diff
            label="Details you approve"
            rows={email.approves.map((a) => ({ field: APPROVES_LABELS[a.field] ?? a.field, current: a.current, proposed: a.value }))}
          />
        </div>
      )}
    </div>
  );
}

function ScopeGrant({ approval, chosen, onChange }: { approval: ApprovalWithPreview; chosen: Scope[]; onChange: (s: Scope[]) => void }) {
  const id = useId();
  const added = approval.preview?.scopes?.added ?? [];
  const current = approval.preview?.scopes?.current ?? [];
  return (
    <div className="space-y-2">
      <fieldset className="space-y-2">
        <legend className="mb-1 text-xs font-medium text-foreground">Permissions it would get in addition:</legend>
        {added.map((scope) => {
          const info = SCOPE_INFO[scope];
          return (
            <div key={scope} className={cn('flex gap-3 border p-2.5', chosen.includes(scope) ? 'border-primary/40 bg-primary/5' : 'border-border')}>
              <input
                id={`${id}-${scope}`}
                type="checkbox"
                checked={chosen.includes(scope)}
                onChange={(e) => onChange(e.target.checked ? added.filter((s) => s === scope || chosen.includes(s)) : chosen.filter((s) => s !== scope))}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-primary"
              />
              <label htmlFor={`${id}-${scope}`} className="min-w-0 cursor-pointer space-y-0.5">
                <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                  {info.title}
                  <code className="font-code text-[11px] font-normal text-muted-foreground">{scope}</code>
                  {info.sensitive && (
                    <span className="border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-destructive">
                      {info.sensitiveLabel ?? 'Destructive'}
                    </span>
                  )}
                </span>
                <span className="block text-xs text-muted-foreground">{info.allows}</span>
              </label>
            </div>
          );
        })}
      </fieldset>
      <p className="text-xs text-muted-foreground">
        It keeps what it has: {current.length ? current.map((s) => SCOPE_INFO[s].title.toLowerCase()).join(', ') : 'nothing yet'}.
      </p>
    </div>
  );
}

function WhatHappens({ approval, chosen, onChoose }: { approval: ApprovalWithPreview; chosen: Scope[]; onChoose: (s: Scope[]) => void }) {
  const p = approval.preview;
  if (!p) return null;
  switch (approval.kind) {
    case 'invoice.send':
      return <EmailPreview approval={approval} />;
    case 'settings.update':
      return (
        <Diff
          label="Settings changes"
          rows={(p.settings ?? []).map((row) => ({ field: fieldLabel('settings', row.field).replace(/^./, (c) => c.toUpperCase()), current: row.current, proposed: row.proposed }))}
        />
      );
    case 'recurring.auto_email': {
      const r = p.recurring;
      if (!r) return null;
      return (
        <div className="space-y-2">
          <p className="text-sm text-foreground">
            {OP_TEXT[r.op]}
            {r.schedule ? (
              <>
                : <span className="font-medium">{r.schedule.name}</span>
              </>
            ) : null}
            .
          </p>
          {r.schedule && <p className="text-xs text-muted-foreground">{r.schedule.summary}</p>}
          {r.changes.length > 0 && (
            <Diff
              label="Schedule changes"
              rows={r.changes.map((c) => ({
                field: fieldLabel('recurring', c.field).replace(/^./, (ch) => ch.toUpperCase()),
                ...(r.op === 'create' ? {} : { current: c.current }),
                proposed: c.proposed,
              }))}
            />
          )}
        </div>
      );
    }
    case 'scope.grant':
      return <ScopeGrant approval={approval} chosen={chosen} onChange={onChoose} />;
  }
}

/** A pending request with its decision buttons. */
export function PendingApprovalCard({ approval, highlighted }: { approval: ApprovalWithPreview; highlighted?: boolean }) {
  const { approve, deny } = useDecideApproval();
  const [chosen, setChosen] = useState<Scope[]>(approval.preview?.scopes?.added ?? []);
  const Icon = KIND_ICONS[approval.kind];
  const problem = approval.preview?.problem ?? null;
  const busy = approve.isPending || deny.isPending;
  const headingId = useId();

  const onApprove = async () => {
    const body =
      approval.kind === 'invoice.send' && approval.preview?.email
        ? { revision: approval.preview.email.invoice.revision }
        : approval.kind === 'scope.grant'
          ? { scopes: chosen }
          : {};
    try {
      const { approval: done } = await approve.mutateAsync({ id: approval.id, body });
      if (done.status === 'approved') toast.success('Approved', { description: approval.summary });
      else if (done.status === 'failed') toast.error('Approved, but it could not be done', { description: done.result?.error?.message });
      else toast.message('Still waiting', { description: 'Something changed in the meantime. Check the details and try again.' });
    } catch (error) {
      toast.error('Could not approve', { description: describeError(error) });
    }
  };
  const onDeny = async () => {
    try {
      await deny.mutateAsync(approval.id);
      toast.success('Denied', { description: 'Nothing was done. The agent sees that you said no.' });
    } catch (error) {
      toast.error('Could not deny', { description: describeError(error) });
    }
  };

  return (
    <li
      id={`approval-${approval.id}`}
      aria-labelledby={headingId}
      data-testid="approval-pending"
      className={cn('scroll-mt-20 space-y-4 rounded-lg border bg-card p-4 sm:p-5', highlighted ? 'border-primary ring-2 ring-primary/30' : 'border-border')}
    >
      <div className="flex items-start gap-3">
        <div className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-md bg-secondary sm:flex" aria-hidden="true">
          <Icon className="h-4 w-4 text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{KIND_LABELS[approval.kind]}</p>
          <h5 id={headingId} className="break-words font-sans font-medium text-foreground">
            {approval.summary}
          </h5>
          <p className="flex items-center gap-1 text-xs text-muted-foreground">
            <Clock className="h-3 w-3" aria-hidden="true" />
            Asked {formatDistanceToNowStrict(parseISO(approval.createdAt), { addSuffix: true })} · expires{' '}
            {formatDistanceToNowStrict(parseISO(approval.expiresAt), { addSuffix: true })}
          </p>
        </div>
      </div>

      {approval.reasons.length > 0 && (
        <ul className="space-y-1 text-sm text-muted-foreground" aria-label="Why you need to decide">
          {approval.reasons.map((r) => (
            <li key={r}>{REASON_TEXT[r] ?? r}</li>
          ))}
        </ul>
      )}

      {approval.note && (
        <blockquote className="border-l-2 border-border pl-3 text-sm">
          <span className="block text-xs text-muted-foreground">{approval.agent.name} wrote (not verified):</span>
          <span className="whitespace-pre-wrap break-words text-foreground" data-testid="approval-note">
            {approval.note}
          </span>
        </blockquote>
      )}

      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">If you approve</p>
        <WhatHappens approval={approval} chosen={chosen} onChoose={setChosen} />
      </div>

      {problem && (
        <p role="alert" className="flex gap-2 border border-destructive/30 bg-destructive/10 p-3 text-sm text-foreground">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
          <span>
            <span className="font-medium">This can no longer be done as asked.</span> {problem.message}
          </span>
        </p>
      )}

      <HumanDecisionNote id={`${headingId}-human`} subject="request" />
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" onClick={onDeny} disabled={busy} className="text-destructive hover:text-destructive" data-testid="approval-deny">
          <X className="h-4 w-4" aria-hidden="true" />
          {deny.isPending ? 'Denying…' : 'Deny'}
        </Button>
        <Button
          onClick={onApprove}
          disabled={busy || !!problem || (approval.kind === 'scope.grant' && chosen.length === 0)}
          aria-describedby={`${headingId}-human`}
          data-testid="approval-approve"
        >
          <Check className="h-4 w-4" aria-hidden="true" />
          {approve.isPending ? 'Approving…' : approval.kind === 'invoice.send' ? 'Approve and send' : 'Approve'}
        </Button>
      </div>
    </li>
  );
}

/** One line of the history: what was asked and how it ended. */
export function ApprovalHistoryRow({ approval }: { approval: ApprovalWithPreview }) {
  const r = approval.result;
  const outcome =
    approval.status === 'approved'
      ? r?.email
        ? `Sent to ${r.email.to}`
        : r?.fields
          ? `Changed ${r.fields.map((f) => fieldLabel('settings', f)).join(', ')}`
          : r?.scopes
            ? `Permissions now: ${r.scopes.map((s) => SCOPE_INFO[s]?.title.toLowerCase() ?? s).join(', ')}`
            : r?.recurring
              ? `Saved “${r.recurring.name}”`
              : 'Done'
      : approval.status === 'failed'
        ? (r?.error?.message ?? 'It could not be carried out.')
        : approval.status === 'cancelled'
          ? 'Withdrawn by the agent (or the agent was disconnected).'
          : approval.status === 'expired'
            ? 'Nobody decided within 7 days.'
            : 'Nothing was done.';
  const when = approval.decidedAt ?? approval.createdAt;
  return (
    <li className="flex flex-col gap-1 border-b border-border py-3 last:border-b-0 sm:flex-row sm:items-start sm:gap-3" data-testid="approval-history">
      <div className="flex shrink-0 items-center gap-2 sm:w-36">
        <StatusChip status={approval.status} />
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="break-words text-sm text-foreground">{approval.summary}</p>
        <p className="break-words text-xs text-muted-foreground">
          {approval.agent.name} · {formatDistanceToNowStrict(parseISO(when), { addSuffix: true })} · {outcome}
        </p>
      </div>
    </li>
  );
}
