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
```

npm does not put it out yet: it is staged. Until a maintainer approves it, the package shows a placeholder,
`0.0.0-stage`, to everybody. Approve it on npmjs.com, under **Staged Packages** in the account settings, with
two-factor authentication; with npm 11.15 or later, `npm stage list` and `npm stage approve <stage-id>` do the same.
Check what it says first: the version, the tag, and the number of files that `npm pack --dry-run` listed. For the
first version, `latest` and `beta` both moved to it on approval (0.1.0-beta.1, 2 December 2026).

After the first version, only `beta` moves on approval; `latest` stays where it was. To make the new version what a
plain `npm install @muxledger/sdk` gets:

```sh
npm dist-tag add @muxledger/sdk@<version> latest
```

Then compare it with what was tested, and tag the commit:

```sh
npm view @muxledger/sdk@<version> dist.shasum   # the same as npm pack printed
git tag sdk-v<version> && git push origin sdk-v<version>
```

Not with `pnpm -r publish`: `packages/stellar` and `packages/ingestor` are not marked as private either, and nobody has
looked into what would be in them.
