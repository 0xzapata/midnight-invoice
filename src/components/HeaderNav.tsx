import { useState } from 'react';
import { Link } from 'react-router';
import { Bot, FileStack, Hand, History, Menu, Repeat, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { usePendingApprovals } from '@/approvals/api';
import { useCloudEnabled } from '@/stores/useCloudStore';

const LINKS = [
  { to: '/clients', label: 'Clients', icon: Users },
  { to: '/templates', label: 'Templates', icon: FileStack },
  { to: '/recurring', label: 'Recurring', icon: Repeat },
  { to: '/agents', label: 'Agents', icon: Bot },
  { to: '/approvals', label: 'Approvals', icon: Hand },
  { to: '/activity', label: 'Activity', icon: History },
] as const;

/** Open agent approval requests, shown on the Approvals link (0 while cloud sync is off: no request). */
function CountBadge({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span aria-hidden="true" className={`min-w-4 rounded-full bg-primary px-1 text-center text-[10px] font-semibold leading-4 text-primary-foreground ${className ?? ''}`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}

/**
 * Secondary navigation of the dashboard header. From `sm` the pages are
 * separate links (labels from `xl`); on phones they collapse into one menu so
 * the header fits at 320 px next to sync status and "New Invoice".
 */
export function HeaderNav() {
  // The approvals count is server state: read only with cloud sync on (no request, no query client needed otherwise).
  return useCloudEnabled() ? <HeaderNavWithApprovals /> : <Nav pending={0} />;
}

function HeaderNavWithApprovals() {
  return <Nav pending={usePendingApprovals().data?.pendingCount ?? 0} />;
}

function Nav({ pending }: { pending: number }) {
  const [open, setOpen] = useState(false);
  const nameOf = (to: string, label: string) => (to === '/approvals' && pending > 0 ? `${label} (${pending} waiting)` : label);
  return (
    <>
      <nav aria-label="Pages" className="hidden items-center gap-1 sm:flex xl:gap-2">
        {LINKS.map(({ to, label, icon: Icon }) => (
          <Button key={to} variant="ghost" size="sm" asChild className="px-2 font-mono xl:px-3">
            <Link to={to} viewTransition title={nameOf(to, label)} aria-label={nameOf(to, label)} className="relative">
              <Icon className="w-4 h-4" aria-hidden="true" />
              <span className="sr-only xl:not-sr-only">{label}</span>
              {to === '/approvals' && <CountBadge count={pending} className="absolute -right-1 -top-1 xl:static" />}
            </Link>
          </Button>
        ))}
      </nav>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="sm" className="relative h-8 w-8 p-0 sm:hidden" aria-label={pending > 0 ? `Pages menu (${pending} approvals waiting)` : 'Pages menu'}>
            <Menu className="w-4 h-4" aria-hidden="true" />
            <CountBadge count={pending} className="absolute -right-1 -top-1" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-44 p-1" aria-label="Pages">
          <nav aria-label="Pages">
            {LINKS.map(({ to, label, icon: Icon }) => (
              <Link
                key={to}
                to={to}
                viewTransition
                onClick={() => setOpen(false)}
                aria-label={nameOf(to, label)}
                className="flex w-full items-center gap-2 rounded-sm px-2 py-2 text-left text-sm text-foreground hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Icon className="h-4 w-4" aria-hidden="true" />
                {label}
                {to === '/approvals' && <CountBadge count={pending} className="ml-auto" />}
              </Link>
            ))}
          </nav>
        </PopoverContent>
      </Popover>
    </>
  );
}
