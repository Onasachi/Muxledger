import { fileURLToPath } from 'node:url';
import { MuxLedger } from '@muxledger/sdk';
import { Checkout } from './checkout.js';
import { networkCollector } from './collector.js';
import { loadConfig } from './config.js';
import { networkGifter } from './gift.js';
import { serve } from './server.js';
import { Store } from './store.js';
import { networkWallets } from './wallet.js';

const config = loadConfig();
const gifter =
  config.giftSecret && config.gift > 0n
    ? networkGifter({
        secret: config.giftSecret,
        rpcUrl: config.rpcUrl,
        networkPassphrase: config.networkPassphrase,
      })
    : null;
const mux = new MuxLedger({ baseUrl: config.muxledgerUrl, apiKey: config.apiKey });
const wallets = networkWallets({
  rpcUrl: config.rpcUrl,
  networkPassphrase: config.networkPassphrase,
});
const collector = config.collectorSecret
  ? networkCollector({
      secret: config.collectorSecret,
      rpcUrl: config.rpcUrl,
      networkPassphrase: config.networkPassphrase,
    })
  : null;
const checkout = new Checkout(mux, new Store(config.file), config, gifter, wallets, collector);
const server = serve(checkout, fileURLToPath(new URL('../public', import.meta.url)));

server.listen(config.port, config.host, () =>
  console.log(`Checkout is at http://localhost:${config.port}`),
);

let timer: NodeJS.Timeout | undefined;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}

if (gifter) console.log(`Test money is sent from ${gifter.address}, on Testnet`);
if (collector) console.log(`Subscriptions are taken by ${collector.publicKey}`);
// MuxLedger may be slower to start than this is.
for (let wait = 1_000; ; wait = Math.min(wait * 2, 30_000)) {
  try {
    const { business, pooled } = await checkout.start();
    console.log(`MuxLedger: the business "${business}"`);
    if (pooled) {
      console.warn('It has a pooled account: use a key of a business made since December 2026.');
    }
    break;
  } catch (error) {
    console.error(`MuxLedger: ${error instanceof Error ? error.message : error}`);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

// With a webhook, payments show at once; this finds what it missed, and everything without one.
timer = setInterval(() => {
  checkout.sync().catch((error) => console.error(`sync: ${error.message ?? error}`));
}, config.syncSeconds * 1_000);
