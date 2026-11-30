# Publishing the SDK

`@muxledger/sdk` is the only package that is meant to be on npm for now. Once a version is there, its number is taken
for good, and after 72 hours it can hardly be removed. So, before that:

```sh
pnpm lint && pnpm typecheck && npx vitest run packages/sdk-js
cd packages/sdk-js
npm pack --dry-run        # compiles it afresh; dist, src, README, CHANGELOG and LICENSE, and nothing else
```

The version is in `package.json`, and what changed in `CHANGELOG.md`. As long as it is a beta, `publishConfig` gives it
the tag `beta`; the first version of a package becomes `latest` all the same. Then, by a member of the npm
organization `muxledger`, with two-factor authentication:

```sh
npm login
npm publish
git tag sdk-v<version> && git push origin sdk-v<version>
```

Not with `pnpm -r publish`: `packages/stellar` and `packages/ingestor` are not marked as private either, and nobody has
looked into what would be in them.
