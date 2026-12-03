/**
 * Copies pages of the developer docs into the agent skill (skills/muxledger/references), so that
 * coding agents read what developers read.
 *
 *   node scripts/skill.mjs           writes them
 *   node scripts/skill.mjs --check   fails if they are not what the docs say (the docs build runs this)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const DOCS = path.join(ROOT, 'docs');
const OUT = path.join(ROOT, 'skills/muxledger/references');
const REPOSITORY = 'https://bitbucket.org/crackedstudios/muxledger/src/main/';

/** Page in docs/ → file in references/. */
const PAGES = {
  'quickstart.md': 'quickstart.md',
  'self-custody.md': 'self-custody.md',
  'guides/customers.md': 'customers.md',
  'guides/deposits.md': 'deposits.md',
  'guides/transfers.md': 'transfers.md',
  'guides/payouts.md': 'payouts.md',
  'guides/webhooks.md': 'webhooks.md',
  'guides/errors-and-retries.md': 'errors-and-retries.md',
  'guides/going-live.md': 'going-live.md',
  'sdk.md': 'sdk.md',
  'api.md': 'api.md',
  'wallets.md': 'wallets.md',
  'architecture.md': 'architecture.md',
  'security.md': 'security.md',
};

/** Links to other copied pages stay relative; everything else goes to Bitbucket. */
function relink(text, page) {
  const from = path.dirname(path.join(DOCS, page));
  const lines = text.split('\n');
  let code = false;
  return lines
    .map((line) => {
      if (/^\s*```/.test(line)) code = !code;
      if (code) return line;
      return line.replace(/(!?)\]\(([^)\s]+)\)/g, (whole, image, url) => {
        if (/^([a-z][a-z0-9+.-]*:|#)/i.test(url)) return whole;
        const [target, hash] = url.split('#', 2);
        const absolute = path.resolve(from, decodeURI(target));
        const inDocs = path.relative(DOCS, absolute).split(path.sep).join('/');
        const copied = !image && PAGES[inDocs];
        const to = copied ?? REPOSITORY + path.relative(ROOT, absolute).split(path.sep).join('/');
        return `${image}](${to}${hash ? `#${hash}` : ''})`;
      });
    })
    .join('\n');
}

const expected = new Map(
  Object.entries(PAGES).map(([page, file]) => [
    file,
    `<!-- Copied from docs/${page} by apps/docs/scripts/skill.mjs. Edit that page, then run \`pnpm --filter @muxledger/docs skill\`. -->\n\n${relink(readFileSync(path.join(DOCS, page), 'utf8'), page)}`,
  ]),
);

const present = existsSync(OUT) ? readdirSync(OUT) : [];
if (process.argv.includes('--check')) {
  const stale = [
    ...[...expected]
      .filter(
        ([file, text]) =>
          !present.includes(file) || readFileSync(path.join(OUT, file), 'utf8') !== text,
      )
      .map(([file]) => file),
    ...present.filter((file) => !expected.has(file)),
  ];
  if (stale.length > 0) {
    console.error(
      `The agent skill is out of date with docs/: ${stale.join(', ')}.\nRun: pnpm --filter @muxledger/docs skill`,
    );
    process.exit(1);
  }
  console.log(`The agent skill matches docs/ (${expected.size} pages).`);
} else {
  if (existsSync(OUT)) rmSync(OUT, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  for (const [file, text] of expected) writeFileSync(path.join(OUT, file), text);
  console.log(`Wrote ${expected.size} pages to skills/muxledger/references.`);
}
