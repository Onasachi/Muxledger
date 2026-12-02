# Developer documentation

The site at the heart of it is the repository's [`docs/`](../../docs) folder: the pages are plain Markdown there, so
that they read the same on Bitbucket. This folder only holds what turns them into a website (Docusaurus).

```sh
pnpm --filter @muxledger/docs start    # http://localhost:3000, reloads as you edit docs/
pnpm --filter @muxledger/docs build    # static files in apps/docs/build; fails on a broken link
```

- A new page goes in `docs/` (or `docs/guides/`), and into `sidebars.ts`. Its first `# heading` is its title.
- Link to other pages by their file (`[Payouts](guides/payouts.md)`). Links to files outside `docs/` are turned into links
  to them on Bitbucket.
- No front matter and no MDX in `docs/`: Bitbucket would show them as text.
