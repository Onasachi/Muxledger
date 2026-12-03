import type { ReactNode } from 'react';
import { explorerUrl, formatAmount, shorten } from '@/lib/format';
import { Copy } from './copy';

export function Page({
  title,
  intro,
  actions,
  children,
}: {
  title: string;
  intro?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-4">
        <div>
          <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.02em]">{title}</h1>
          {intro && <p className="mt-1 max-w-prose text-soft">{intro}</p>}
        </div>
        {actions}
      </header>
      <div className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-8">{children}</div>
    </>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="label mb-3">{title}</h2>
      {children}
    </section>
  );
}

export function Sheet({ children }: { children: ReactNode }) {
  return <div className="overflow-x-auto border border-line bg-sheet">{children}</div>;
}

export interface Column<T> {
  head: string;
  align?: 'right';
  cell: (row: T) => ReactNode;
}

export function Table<T>({
  columns,
  rows,
  rowKey,
  empty,
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  empty: ReactNode;
}) {
  if (rows.length === 0) {
    return (
      <Sheet>
        <p className="px-4 py-8 text-center text-soft">{empty}</p>
      </Sheet>
    );
  }
  return (
    <Sheet>
      <table className="w-full text-left text-sm">
        <thead className="border-b border-ink text-soft">
          <tr>
            {columns.map((c) => (
              <th
                key={c.head}
                scope="col"
                className={`label px-4 py-2.5 ${c.align === 'right' ? 'text-right' : ''}`}
              >
                {c.head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((row) => (
            <tr key={rowKey(row)}>
              {columns.map((c) => (
                <td
                  key={c.head}
                  className={`px-4 py-2.5 align-top ${c.align === 'right' ? 'text-right' : ''}`}
                >
                  {c.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </Sheet>
  );
}

type Tone = 'good' | 'warn' | 'bad' | 'plain';

const TONES: Record<Tone, string> = {
  good: 'bg-good-bg text-good',
  warn: 'bg-warn-bg text-warn',
  bad: 'bg-bad-bg text-bad',
  plain: 'bg-line/60 text-ink',
};

const RULES: Record<Exclude<Tone, 'plain'>, string> = {
  good: 'border-l-good',
  warn: 'border-l-warn-bg',
  bad: 'border-l-bad',
};

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-block px-1.5 py-0.5 font-mono text-xs tracking-[0.04em] uppercase ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}

const STATUS_TONES: Record<string, Tone> = {
  ok: 'good',
  active: 'good',
  confirmed: 'good',
  delivered: 'good',
  ready: 'good',
  // Amber is for what is pending, held or needs attention, and nothing else (brand/BRAND.md).
  pending: 'warn',
  submitted: 'warn',
  waiting: 'warn',
  waiting_for_customer: 'warn',
  unknown: 'plain',
  disabled: 'plain',
  failed: 'bad',
  mismatch: 'bad',
};

export function Status({ value }: { value: string }) {
  return <Badge tone={STATUS_TONES[value] ?? 'plain'}>{value.replaceAll('_', ' ')}</Badge>;
}

export function Banner({
  tone,
  title,
  children,
}: {
  tone: Exclude<Tone, 'plain'>;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div
      role={tone === 'bad' ? 'alert' : 'status'}
      className={`border border-l-4 border-line bg-sheet px-4 py-3 ${RULES[tone]}`}
    >
      <p className="font-semibold">{title}</p>
      {children && <div className="mt-1 text-sm">{children}</div>}
    </div>
  );
}

export function Figure({
  label,
  children,
  note,
}: {
  label: string;
  children: ReactNode;
  note?: ReactNode;
}) {
  return (
    <div className="bg-sheet px-4 py-3">
      <dt className="label">{label}</dt>
      <dd className="mt-1.5 font-mono text-xl tabular-nums">{children}</dd>
      {note && <dd className="mt-0.5 text-sm text-soft">{note}</dd>}
    </div>
  );
}

export function Figures({ children, columns = 4 }: { children: ReactNode; columns?: 2 | 4 }) {
  return (
    <dl
      className={`grid grid-cols-2 gap-px overflow-hidden border border-line bg-line ${
        columns === 2 ? '' : 'lg:grid-cols-4'
      }`}
    >
      {children}
    </dl>
  );
}

/**
 * An amount in JetBrains Mono. A change of a balance (`signed`) always shows its sign, and a
 * credit is green as well: colour is never the only clue.
 */
export function Amount({
  units,
  decimals,
  asset,
  signed = false,
}: {
  units: string;
  decimals: number;
  asset?: string;
  signed?: boolean;
}) {
  const credit = signed && !units.startsWith('-') && !/^0+$/.test(units);
  return (
    <span
      className={`font-mono whitespace-nowrap ${credit ? 'text-good' : ''}`}
      title={`${units} smallest units`}
    >
      {credit && '+'}
      {formatAmount(units, decimals)}
      {asset && <span className="ml-1 text-soft">{asset}</span>}
    </span>
  );
}

export function Mono({ text, full = false }: { text: string; full?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <code
        className={`font-mono text-[0.8125rem] ${full ? 'break-all' : 'whitespace-nowrap'}`}
        title={text}
      >
        {full ? text : shorten(text)}
      </code>
      <Copy text={text} />
    </span>
  );
}

export function TxLink({ hash, passphrase }: { hash: string; passphrase: string }) {
  const url = explorerUrl(passphrase, 'tx', hash);
  if (!url) return <Mono text={hash} />;
  return (
    <a className="link font-mono text-[0.8125rem]" href={url} target="_blank" rel="noreferrer">
      {shorten(hash)}
    </a>
  );
}

export function Pager({ next, params }: { next: string | null; params: Record<string, string> }) {
  if (!next) return null;
  const search = new URLSearchParams({ ...params, cursor: next });
  return (
    <p className="mt-3 text-right text-sm">
      <a className="link" href={`?${search}`}>
        Older
      </a>
    </p>
  );
}
