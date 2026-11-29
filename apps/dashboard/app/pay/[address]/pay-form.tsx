'use client';

import { isConnected, requestAccess, signTransaction } from '@stellar/freighter-api';
import { useState, useTransition } from 'react';
import type { PayInfo } from '@/lib/pay';
import { prepare, submit } from './actions';

export function PayForm({ info, asset, amount }: { info: PayInfo; asset: string; amount: string }) {
  const preset = info.assets.find((a) => a.asset === asset) ?? info.assets[0];
  const [contract, setContract] = useState(preset?.asset_contract ?? '');
  const [value, setValue] = useState(amount);
  const [step, setStep] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ hash: string; ledger: number } | null>(null);
  const [pending, start] = useTransition();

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
    const sent = await submit({ address: info.address_w, signed: signed.signedTxXdr });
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
          const problem = await pay().catch(
            () => 'Something went wrong. Check your wallet before trying again.',
          );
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
            pattern="[0-9,]*\.?[0-9]*"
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
            value={contract}
            onChange={(e) => setContract(e.target.value)}
          >
            {info.assets.map((a) => (
              <option key={a.asset_contract} value={a.asset_contract}>
                {a.asset}
              </option>
            ))}
          </select>
        </label>
      </div>
      <button type="submit" className="button py-3" disabled={pending}>
        {pending ? step || 'Working…' : 'Pay with wallet'}
      </button>
      <p aria-live="polite" className="text-sm text-bad empty:hidden">
        {error}
      </p>
    </form>
  );
}
