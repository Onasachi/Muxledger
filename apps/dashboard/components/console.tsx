import type { ReactNode } from 'react';
import { Copy } from './copy';

/** A part of a page about one thing: first what it is, then what there is. */
export function Panel({
  id,
  title,
  description,
  action,
  children,
  footer,
}: {
  id: string;
  title: string;
  description: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="border border-line bg-sheet">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line px-5 py-4">
        <div className="max-w-prose">
          <h2 id={`${id}-title`} className="font-display text-lg leading-7 font-semibold">
            {title}
          </h2>
          <div className="mt-1 text-sm text-soft">{description}</div>
        </div>
        {action}
      </header>
      <div className="px-5 py-4">{children}</div>
      {footer && (
        <footer className="border-t border-line px-5 py-3 text-sm text-soft">{footer}</footer>
      )}
    </section>
  );
}

export function Facts({ children }: { children: ReactNode }) {
  return <dl className="divide-y divide-line">{children}</dl>;
}

/** One fact, and what it means. */
export function Fact({
  label,
  tag,
  help,
  children,
}: {
  label: string;
  tag?: ReactNode;
  help?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5 py-3.5 first:pt-0 last:pb-0 sm:grid-cols-[13rem_minmax(0,1fr)] sm:gap-6">
      <dt className="flex flex-wrap items-center gap-2 self-start text-sm font-medium sm:pt-0.5">
        {label}
        {tag}
      </dt>
      <dd className="min-w-0">
        <div className="min-w-0">{children}</div>
        {help && <p className="mt-1.5 max-w-prose text-sm text-soft">{help}</p>}
      </dd>
    </div>
  );
}

/** Steps to take, and which of them are done. */
export function Steps({ steps }: { steps: { title: string; text: ReactNode; done: boolean }[] }) {
  return (
    <ol className="grid gap-px overflow-hidden border border-line bg-line md:grid-cols-3">
      {steps.map((step, at) => (
        <li key={step.title} className="bg-sheet px-4 py-3.5">
          <p className="flex items-center gap-2.5 font-medium">
            <span
              aria-hidden="true"
              className={`inline-flex size-6 shrink-0 items-center justify-center border font-mono text-xs ${
                step.done ? 'border-good bg-good-bg text-good' : 'border-line text-soft'
              }`}
            >
              {step.done ? '✓' : at + 1}
            </span>
            {step.title}
            {step.done && <span className="sr-only">(done)</span>}
          </p>
          <div className="mt-1.5 text-sm text-soft">{step.text}</div>
        </li>
      ))}
    </ol>
  );
}

/** A value to copy whole: a URL, a header. */
export function CopyLine({ text }: { text: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-2">
      <code className="font-mono text-[0.8125rem] break-all">{text}</code>
      <Copy text={text} />
    </span>
  );
}
