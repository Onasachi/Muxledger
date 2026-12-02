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

## On Vercel

1. **Add New → Project**, import this repository, and set the **Root Directory** to `apps/docs`. Leave **Include files
   outside the root directory in the Build Step** switched on: the pages are in `docs/`. What to install and build, and
   how to serve it, is in [`vercel.json`](vercel.json).
2. **Deploy**, with Node.js 22 or 24. No environment variables are needed: the site's address comes from Vercel. With a
   domain of its own, set `DOCS_URL` to it (`https://docs.example.com`, without a slash at the end) and deploy again.
3. A push to `main` deploys again if it changed `docs/`, `apps/docs` or the lockfile.

Tried: a fresh clone, installed and built with these commands and with Vercel's variable for the address; the sitemap
and the preview image point to it.
