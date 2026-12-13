import { useEffect } from 'react';
import { useLocation } from 'react-router';
import { env } from '@/env';
import { useInvoiceStore } from '@/stores/useInvoiceStore';
import { pageTitle } from '@/lib/pageTitle';

/**
 * Sets `document.title` per route ("Clients · Midnight Invoice"), so browser
 * tabs, history and agents that read the title know which page is open.
 * Rendered once inside the router; renders nothing.
 */
export function DocumentTitle() {
  const { pathname, search } = useLocation();
  const invoices = useInvoiceStore((s) => s.invoices);
  const title = pageTitle(pathname, search, (id) => invoices.find((i) => i.id === id)?.invoiceNumber);
  useEffect(() => {
    document.title = title ? `${title} · ${env.VITE_APP_NAME}` : `${env.VITE_APP_NAME} - Offline Invoice Generator`;
  }, [title]);
  return null;
}
