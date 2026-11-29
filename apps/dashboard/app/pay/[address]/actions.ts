'use server';

import { parseUnits } from '@/lib/format';
import { PayError, payInfo, preparePayment, type Receipt, submitPayment } from '@/lib/pay';

// Public: anyone may pay. Everything from the browser is untrusted, including the address.

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

async function guarded<T>(otherwise: string, run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, ...(await run()) };
  } catch (error) {
    if (error instanceof PayError) return { ok: false, error: error.message };
    console.error(error);
    return { ok: false, error: otherwise };
  }
}

async function infoFor(address: string) {
  const info = await payInfo(String(address));
  if (!info) throw new PayError('This address does not accept payments.');
  return info;
}

export async function prepare(input: {
  address: string;
  assetContract: string;
  amount: string;
  from: string;
}): Promise<Result<{ xdr: string }>> {
  return guarded('Something went wrong. Nothing was sent.', async () => {
    const info = await infoFor(input.address);
    const asset = info.assets.find((a) => a.asset_contract === input.assetContract);
    const units = asset && parseUnits(String(input.amount), asset.decimals);
    if (!asset) throw new PayError('Choose what to pay with.');
    if (!units) throw new PayError('Enter an amount like 1250.50.');
    return {
      xdr: await preparePayment({
        info,
        assetContract: asset.asset_contract,
        amount: units,
        from: String(input.from),
      }),
    };
  });
}

export async function submit(input: { address: string; signed: string }): Promise<Result<Receipt>> {
  return guarded('The outcome is not known. Look at your account before paying again.', async () =>
    submitPayment(await infoFor(input.address), String(input.signed)),
  );
}
