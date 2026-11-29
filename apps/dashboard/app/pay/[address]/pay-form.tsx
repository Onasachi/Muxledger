'use client';

import { isConnected, requestAccess, signTransaction } from '@stellar/freighter-api';
import { useState, useTransition } from 'react';
import { formatAmount, parseUnits, shorten } from '@/lib/format';
import type { PayInfo } from '@/lib/pay';
import { prepare, submit } from './actions';

type Asset = PayInfo['assets'][number];

/** The assets that a link asks for: by contract, CODE:ISSUER or code. All, if it does not ask. */
function wanted(assets: Asset[], ref: string): Asset[] {
  if (!ref) return assets;
  return assets.filter(
    (a) => a.asset_contract === ref || a.asset === ref || `${a.asset}:${a.issuer}` === ref,
  );
}

export function PayForm({ info, asset, amount }: { info: PayInfo; asset: string; amount: string }) {
  const asked = wanted(info.assets, asset);
  // Only if there is no doubt. Paying with something else than was asked for helps nobody.
  const [contract, setContract] = useState(asked.length === 1 ? asked[0]!.asset_contract : '');
  const [value, setValue] = useState(amount);
  const [step, setStep] = useState('');
  const [error, setError] = useState(
    asked.length === 0 && asset ? `You were asked for ${asset}, which is not accepted here.` : '',
  );
  const [done, setDone] = useState<{ hash: string; ledger: number } | null>(null);
  const [pending, start] = useTransition();
  const chosen = info.assets.find((a) => a.asset_contract === contract);
  const units = chosen && parseUnits(value, chosen.decimals);
  /** Codes can be shared. Issuers cannot. */
  const nameOf = (a: Asset) =>
    info.assets.filter((b) => b.asset === a.asset).length > 1
      ? `${a.asset} (${a.issuer ? shorten(a.issuer, 4, 4) : 'native'})`
      : a.asset;

  async function pay(): Promise<string | null> {
    setStep('Connecting to your wallet…');
    const wallet = await isConnected();
    if (wallet.error || !wallet.isConnected) {
      return 'No Stellar wallet was found in this browser. Use the address below instead.';
    }
    const access = await requestAccess();
    if (access.error) return 'The wallet did not share an account.';

    setStep('Preparing the payment…');
    const prepared = await prepare({
      address: info.address_w,
      assetContract: contract,
      amount: value,
      from: access.address,
    });
    if (!prepared.ok) return prepared.error;

    setStep('Confirm in your wallet…');
    const signed = await signTransaction(prepared.xdr, {
      networkPassphrase: info.network_passphrase,
      address: access.address,
    });
    if (signed.error) return 'The wallet did not sign. Nothing was sent.';

    setStep('Sending…');
    const sent = await submit({ address: info.address_w, signed: signed.signedTxXdr }).catch(
      // We lost touch after the wallet signed, so it may have been sent.
      () => ({
        ok: false as const,
        error: 'The outcome is not known. Look at your account before paying again.',
      }),
    );
    if (!sent.ok) return sent.error;
    setDone({ hash: sent.hash, ledger: sent.ledger });
    return null;
  }

  if (done) {
    return (
      <div role="status">
        <p className="text-lg font-semibold text-good">Paid</p>
        <p className="mt-1 text-sm text-soft">
          In ledger {done.ledger}. Transaction{' '}
          <code className="font-mono break-all">{done.hash}</code>
        </p>
      </div>
    );
  }
  if (info.assets.length === 0) return <p>No assets are accepted right now.</p>;

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        setError('');
        start(async () => {
          const problem = await pay().catch(() => 'Something went wrong. Nothing was sent.');
          setStep('');
          if (problem) setError(problem);
        });
      }}
    >
      <div className="grid grid-cols-[1fr_auto] gap-3">
        <label className="grid gap-1.5 text-sm font-medium" htmlFor="amount">
          Amount
          <input
            id="amount"
            className="input text-lg tabular-nums"
            inputMode="decimal"
            autoComplete="off"
            required
            maxLength={60}
            placeholder="0.00"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        <label className="grid gap-1.5 text-sm font-medium" htmlFor="asset">
          Asset
          <select
            id="asset"
            className="input text-lg"
            required
            value={contract}
            onChange={(e) => setContract(e.target.value)}
          >
            {!chosen && <option value="">Choose</option>}
            {info.assets.map((a) => (
              <option key={a.asset_contract} value={a.asset_contract}>
                {nameOf(a)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p aria-live="polite" className="text-sm text-soft empty:hidden">
        {chosen && units && `${formatAmount(units, chosen.decimals)} ${nameOf(chosen)}`}
        {chosen && value.trim() && !units && 'Enter an amount like 1250.50'}
      </p>
      <button type="submit" className="button py-3" disabled={pending}>
        {pending ? step || 'Working…' : 'Pay with wallet'}
      </button>
      <p aria-live="polite" className="text-sm text-bad empty:hidden">
        {error}
      </p>
    </form>
  );
}
