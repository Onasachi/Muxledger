'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

/** Accounts that customers hold, and what is theirs to approve. */
const OWN = [
  ['/', 'Overview'],
  ['/accounts', 'Accounts'],
  ['/payments', 'Payments'],
  ['/fees', 'Fees'],
] as const;
/** The pooled account, where a business has one. */
const POOLED = [
  ['/customers', 'Customers'],
  ['/withdrawals', 'Withdrawals'],
  ['/suspense', 'Suspense'],
  ['/reconciliation', 'Reconciliation'],
] as const;

export function Nav({ counts, pooled }: { counts: Record<string, number>; pooled: boolean }) {
  const path = usePathname();
  const items = [...OWN, ...(pooled ? POOLED : []), ['/webhooks', 'Webhooks'] as const];
  return (
    <nav aria-label="Main" className="flex gap-1 overflow-x-auto md:flex-col">
      {items.map(([href, label]) => {
        const active = href === '/' ? path === '/' : path.startsWith(href);
        const count = counts[href] ?? 0;
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? 'page' : undefined}
            className={`flex items-center justify-between gap-3 rounded px-3 py-1.5 text-sm whitespace-nowrap ${
              active ? 'bg-line font-semibold' : 'text-soft hover:text-ink'
            }`}
          >
            {label}
            {count > 0 && (
              <span className="bg-warn-bg px-1.5 font-mono text-xs text-warn tabular-nums">
                {count}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
