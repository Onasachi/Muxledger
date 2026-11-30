import { fileURLToPath } from 'node:url';
import { Acme } from './acme.js';
import { loadConfig } from './config.js';
import { Journal } from './journal.js';
import { connect } from './muxledger.js';
import { serve } from './server.js';
import { Store } from './store.js';

const config = loadConfig();
const journal = new Journal();
const acme = new Acme(connect(config, journal), new Store(config.file), journal, config);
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

// MuxLedger may be slower to start than this is.
for (let wait = 1_000; ; wait = Math.min(wait * 2, 30_000)) {
  try {
    const house = await acme.start();
    console.log(`Acme's own money (what gifts are made from) is deposited at ${house.address}`);
    break;
  } catch (error) {
    console.error(`MuxLedger: ${error instanceof Error ? error.message : error}`);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}
