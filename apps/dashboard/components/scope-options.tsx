/**
 * What each scope of an API key lets it do, in full, for a business whose customers hold their own
 * accounts: what it reads, and what it asks of them. The API checks the same list
 * (packages/api/src/routes.ts). Nothing pays out of their accounts but they themselves.
 */
const OWN_SCOPES = [
  {
    scope: 'read',
    summary: 'See everything, change nothing',
    can: [
      "Your customers' accounts, what they hold, and what arrived in them",
      'Payments, and whether your customers approved them',
      'Your fee account, and who pays the network fees',
      'The webhooks that were sent, and whether they arrived',
    ],
    note: 'For reports, support tools and dashboards.',
    careful: false,
    checked: true,
  },
  {
    scope: 'write',
    summary: 'Ask your customers. Nothing moves without them',
    can: [
      'Ask a customer to make an account, or to add a backup device',
      'Ask a customer to approve a payment out of their account, and call it off while it waits',
      'Choose who pays the network fees: your fee account, or your customers',
      'Send a webhook again',
    ],
    note: 'Nothing leaves an account unless its customer approves it, but a key with write can ask them for anything, in your name. Keep it on your server, never in an app or a browser.',
    careful: false,
    checked: true,
  },
] as const;

/**
 * The same, for a business with a pooled account, made before they were retired: what each scope
 * reads, what it changes, and what it sends away.
 */
const POOLED_SCOPES = [
  {
    scope: 'read',
    summary: 'See everything, change nothing',
    can: [
      'Customers, their balances and the history of each balance',
      'Deposits, transfers between customers, and payouts',
      'Money waiting in suspense, and the reconciliation of the books against Stellar',
      'The webhooks that were sent, and whether they arrived',
    ],
    note: 'For reports, support tools and dashboards.',
    careful: false,
    checked: true,
  },
  {
    scope: 'write',
    summary: 'Change the books. No money leaves the pooled account',
    can: [
      'Create customers, and disable or enable them',
      'Move a balance from one customer to another: transfers, and fees that you collect',
      'Give a deposit that arrived without an owner to a customer',
      'Start a reconciliation, and send a webhook again',
    ],
    note: 'The money stays in the pooled account, but a key with write decides whose it is. Keep it on your server, never in an app or a browser.',
    careful: false,
    checked: true,
  },
  {
    scope: 'withdraw',
    summary: 'Send money out of the pooled account',
    can: [
      "Ask for payouts from a customer's balance to any Stellar address, up to the payout limits",
      'Pause all payouts, and resume them',
    ],
    note: "Only for the service that pays out. Guard it like the key to a bank account: whoever has it can send your customers' money away, up to the limits.",
    careful: true,
    checked: false,
  },
] as const;

export function ScopeOptions({ pooled }: { pooled: boolean }) {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 text-sm font-medium">Scopes: what the key may do</legend>
      {(pooled ? POOLED_SCOPES : OWN_SCOPES).map((s) => (
        <label
          key={s.scope}
          className="flex cursor-pointer items-start gap-3 border border-line px-4 py-3 has-[:checked]:border-accent"
        >
          <input
            type="checkbox"
            name="scopes"
            value={s.scope}
            defaultChecked={s.checked}
            className="mt-1 shrink-0"
          />
          <span className="grid gap-1.5">
            <span className="font-medium">
              <code className="font-mono">{s.scope}</code>
              <span className="text-soft"> · </span>
              {s.summary}
            </span>
            <ul className="grid list-disc gap-0.5 pl-5 text-sm text-soft">
              {s.can.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <span
              className={
                s.careful
                  ? 'border-l-4 border-l-warn-bg pl-2.5 text-sm font-medium'
                  : 'text-sm text-soft'
              }
            >
              {s.careful && 'Careful. '}
              {s.note}
            </span>
          </span>
        </label>
      ))}
      <p className="text-sm text-soft">
        {pooled
          ? 'Which to choose: a backend that signs customers up and takes deposits needs read and write. One that pays out as well needs all three. A report needs read alone.'
          : 'Which to choose: a backend that signs customers up and asks them for payments needs read and write. A report needs read alone.'}
      </p>
    </fieldset>
  );
}
