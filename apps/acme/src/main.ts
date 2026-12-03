import { fileURLToPath } from 'node:url';
import { Acme } from './acme.js';
import { loadConfig } from './config.js';
import { networkGifter } from './gift.js';
import { Journal } from './journal.js';
import { connect } from './muxledger.js';
import { serve } from './server.js';
import { Store } from './store.js';

const config = loadConfig();
const journal = new Journal();
const gifter =
  config.giftSecret && config.rpcUrl && config.gift > 0n
    ? networkGifter({
        secret: config.giftSecret,
        rpcUrl: config.rpcUrl,
        networkPassphrase: config.networkPassphrase,
      })
    : null;
const acme = new Acme(connect(config, journal), new Store(config.file), journal, config, gifter);
const server = serve(acme, fileURLToPath(new URL('../public', import.meta.url)));

server.listen(config.port, config.host, () =>
  console.log(`Acme Pay is at http://localhost:${config.port}`),
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}

if (gifter) console.log(`Test money is sent from ${gifter.address}, on Testnet`);
// MuxLedger may be slower to start than this is.
for (let wait = 1_000; ; wait = Math.min(wait * 2, 30_000)) {
  try {
    const { business, pooled } = await acme.start();
    console.log(`MuxLedger: the business "${business}"`);
    if (pooled) {
      console.warn(
        'It has a pooled account: Acme Pay shows accounts that customers hold. Use a key of a business made since December 2026.',
      );
    }
    break;
  } catch (error) {
    console.error(`MuxLedger: ${error instanceof Error ? error.message : error}`);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}
