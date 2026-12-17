// Bundles the wallet's code for the pay page: public/wallet.js.
import { build } from 'esbuild';

await build({
  entryPoints: ['browser/wallet.js'],
  outfile: 'public/wallet.js',
  bundle: true,
  format: 'esm',
  minify: true,
  target: 'es2022',
  legalComments: 'none',
});
