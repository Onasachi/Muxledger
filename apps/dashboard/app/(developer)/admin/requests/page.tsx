import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RequestActions } from '@/components/request-actions';
import { Badge, Mono, Page, Section, Table } from '@/components/ui';
import { formatTime } from '@/lib/format';
import { type AccessRequest, asDeveloper, OnboardingError } from '@/lib/onboarding';
import { approveRequest, declineRequest } from './actions';

export const metadata: Metadata = { title: 'Requests for a code' };

export default async function Requests() {
  const developer = await asDeveloper();
  const read = (decided: boolean) =>
    developer.accessRequests(decided).catch((error: unknown) => {
      // Somebody who does not decide requests sees nothing here.
      if (error instanceof OnboardingError && error.status === 404) notFound();
      throw error;
    });
  const [open, decided] = await Promise.all([read(false), read(true)]);
  const project = (r: AccessRequest) => (
    <p className="max-w-md text-sm break-words whitespace-pre-line">{r.project}</p>
  );
  return (
    <Page
      title="Requests for a code"
      intro="Developers who asked for an invitation, on the sign-in page. Approving makes a code for one of them, for two weeks, and an email with it, ready for your mail program."
    >
      <Table
        rows={open.data}
        rowKey={(r) => r.id}
        empty="Nobody is waiting."
        columns={[
          {
            head: 'Who',
            cell: (r) => (
              <div className="grid gap-0.5">
                <span className="font-medium">{r.name}</span>
                <span className="text-sm text-soft">{r.email}</span>
              </div>
            ),
          },
          { head: 'What they build', cell: project },
          { head: 'Wallet', cell: (r) => (r.address ? <Mono text={r.address} /> : '—') },
          { head: 'Asked', cell: (r) => formatTime(r.created_at) },
          {
            head: '',
            cell: (r) => (
              <div className="min-w-52">
                <RequestActions
                  id={r.id}
                  name={r.name}
                  email={r.email}
                  approve={approveRequest}
                  decline={declineRequest}
                />
              </div>
            ),
          },
        ]}
      />
      <Section title="Decided">
        <Table
          rows={decided.data}
          rowKey={(r) => r.id}
          empty="None yet."
          columns={[
            {
              head: 'Who',
              cell: (r) => (
                <div className="grid gap-0.5">
                  <span className="font-medium">{r.name}</span>
                  <span className="text-sm text-soft">{r.email}</span>
                </div>
              ),
            },
            { head: 'What they build', cell: project },
            {
              head: 'Decision',
              cell: (r) => (
                <Badge tone={r.decision === 'approved' ? 'good' : 'plain'}>{r.decision}</Badge>
              ),
            },
            { head: 'Decided', cell: (r) => (r.decided_at ? formatTime(r.decided_at) : '') },
          ]}
        />
      </Section>
    </Page>
  );
}
