/**
 * What each scope of an API key lets it do, in full: what it reads, what it changes, and what it
 * sends away. The API checks the same list (packages/api/src/routes.ts).
 */
const SCOPES = [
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

export function ScopeOptions() {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 text-sm font-medium">Scopes: what the key may do</legend>
      {SCOPES.map((s) => (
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
        Which to choose: a backend that signs customers up and takes deposits needs read and write.
        One that pays out as well needs all three. A report needs read alone.
      </p>
    </fieldset>
  );
}
