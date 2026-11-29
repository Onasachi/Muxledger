'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const ITEMS = [
  ['/', 'Overview'],
  ['/customers', 'Customers'],
  ['/withdrawals', 'Withdrawals'],
  ['/suspense', 'Suspense'],
  ['/reconciliation', 'Reconciliation'],
  ['/webhooks', 'Webhooks'],
] as const;

export function Nav({ counts }: { counts: Record<string, number> }) {
  const path = usePathname();
  return (
    <nav aria-label="Main" className="flex gap-1 overflow-x-auto md:flex-col">
      {ITEMS.map(([href, label]) => {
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
              <span className="rounded bg-warn-bg px-1.5 text-xs font-medium text-warn tabular-nums">
                {count}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
