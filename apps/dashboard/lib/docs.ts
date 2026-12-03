import 'server-only';

/**
 * Where the developer docs are: the docs site, if this dashboard was told (`DASHBOARD_DOCS_URL`),
 * or the pages in the public repository.
 */
export function docsUrl(page: string): string {
  const site = process.env['DASHBOARD_DOCS_URL']?.replace(/\/+$/, '');
  if (site) return `${site}/${page === 'README' ? '' : page}`;
  return `https://bitbucket.org/crackedstudios/muxledger/src/main/docs/${page}.md`;
}

/** Where developers call the API, as the internet sees it, if this dashboard was told. */
export function publicApiUrl(): string | null {
  return process.env['MUXLEDGER_PUBLIC_URL']?.replace(/\/+$/, '') || null;
}
