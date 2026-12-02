# Contributing

MuxLedger is open: the code is on [Bitbucket](https://bitbucket.org/crackedstudios/muxledger), under the
[MIT licence](../LICENSE) (but for `packages/stellar` and `packages/ingestor`, which are Apache-2.0). Improvements to the
SDK, the docs and the tests are welcome.

## Set up

Node 24 (22.12 or later works), and pnpm, which Corepack provides:

```sh
git clone https://bitbucket.org/crackedstudios/muxledger.git && cd muxledger
corepack enable
pnpm install
pnpm build:ts
```

## Work on the SDK

The SDK is in [`packages/sdk-js`](../packages/sdk-js/README.md): `src/client.ts` (the calls), `src/types.ts` (what they
return, and the webhooks), `src/webhooks.ts` (verification). It must keep having no dependencies and needing nothing but
web standards, so that it runs in Node, Deno, Bun and edge runtimes.

```sh
npx vitest run packages/sdk-js     # its tests, with a fake fetch: nothing else needs to run
pnpm lint && pnpm typecheck
```

A change to what the API returns belongs in `types.ts` as well, and a new call in `client.ts` comes with a test. To try
it against a real MuxLedger, run the local one (below) and point a script at it. What changed goes into
`packages/sdk-js/CHANGELOG.md`; releasing is described in [Releasing the SDK](publishing.md).

## Work on the rest

| Command                 | Needs    | Runs                                                       |
| ----------------------- | -------- | ---------------------------------------------------------- |
| `pnpm test`             | nothing  | Unit tests                                                 |
| `pnpm dev:up`           | Docker   | Postgres, Vault and a Stellar network on Protocol 30       |
| `pnpm test:db`          | `dev:up` | The ledger, the API, lying RPCs, failovers, the model test |
| `pnpm test:integration` | `dev:up` | Real contracts and transactions on the local network       |
| `pnpm test:contracts`   | Rust     | The contracts                                              |
| `pnpm demo`             | `dev:up` | A whole MuxLedger with data in it, to look around          |

[Testing](testing.md) explains what each of them covers. A change to how money is booked or paid out needs a test that
fails without it.

## Work on these docs

The pages are the Markdown files in [`docs/`](README.md); the website around them is in `apps/docs`.

```sh
pnpm --filter @muxledger/docs start     # http://localhost:3000, reloads as you edit
pnpm --filter @muxledger/docs build     # fails on a broken link
```

A new page goes into `apps/docs/sidebars.ts`; its first heading is its title. Some pages are also copied into the
[agent skill](agent-skills.md): after changing one, run `pnpm --filter @muxledger/docs skill`, or the docs do not build. Keep the pages plain Markdown (no front
matter, no MDX), so that they read the same on Bitbucket, and link to other pages by their file name.

## Send a change

Fork the repository on Bitbucket, make the change on a branch, and open a pull request against `main`. Say what it
changes and how you tested it. `pnpm lint`, `pnpm typecheck` and the tests have to pass.

**Security problems** are not for pull requests or public issues: report them in private, as [Security](security.md)
says.
