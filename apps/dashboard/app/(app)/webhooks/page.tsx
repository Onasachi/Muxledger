import type { Delivery } from '@muxledger/sdk';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Mono, Page, Pager, Status, Table } from '@/components/ui';
import { api } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { redeliver } from '../actions';

export const metadata: Metadata = { title: 'Webhooks' };

const FILTERS = ['all', 'pending', 'delivered', 'failed'] as const;

export default async function Webhooks({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; cursor?: string }>;
}) {
  const { status: filter = 'all', cursor } = await searchParams;
  const known = FILTERS.includes(filter as never) && filter !== 'all';
  const page = await (await api()).webhooks.deliveries({
    limit: 50,
    ...(known && { status: filter as Delivery['status'] }),
    ...(cursor && { cursor }),
  });
  return (
    <Page
      title="Webhooks"
      intro="Tried for 24 hours with growing pauses. Delivering one again is safe: receivers ignore IDs they know."
    >
      <div>
        <nav aria-label="Filter by status" className="mb-3 flex gap-4 text-sm">
          {FILTERS.map((f) => (
            <Link
              key={f}
              href={f === 'all' ? '/webhooks' : `/webhooks?status=${f}`}
              aria-current={f === filter ? 'page' : undefined}
              className={f === filter ? 'font-semibold' : 'link'}
            >
              {f}
            </Link>
          ))}
        </nav>
        <Table
          rows={page.data}
          rowKey={(d) => d.event_id}
          empty="No deliveries here."
          columns={[
            { head: 'Created', cell: (d) => formatTime(d.created_at) },
            {
              head: 'Event',
              cell: (d) => (
                <>
                  <span className="font-medium">{d.type}</span>
                  <br />
                  <Mono text={d.event_id} />
                </>
              ),
            },
            { head: 'Tries', align: 'right', cell: (d) => d.attempts },
            {
              head: 'Status',
              cell: (d) => (
                <>
                  <Status value={d.status} />
                  {d.status !== 'delivered' && d.last_error && (
                    <span className="mt-1 block max-w-64 text-bad">{d.last_error}</span>
                  )}
                  {d.next_try_at && d.attempts > 0 && (
                    <span className="block text-soft">next try {formatTime(d.next_try_at)}</span>
                  )}
                </>
              ),
            },
            {
              head: '',
              cell: (d) => (
                <ActionForm
                  action={redeliver}
                  idempotencyKey={crypto.randomUUID()}
                  submit="Deliver again"
                  variant="button-quiet"
                >
                  <input type="hidden" name="event_id" value={d.event_id} />
                </ActionForm>
              ),
            },
          ]}
        />
        <Pager next={page.next_cursor} params={known ? { status: filter } : {}} />
      </div>
    </Page>
  );
}
