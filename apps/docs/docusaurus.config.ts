import path from 'node:path';
import type * as Preset from '@docusaurus/preset-classic';
import type { Config } from '@docusaurus/types';
import type { PrismTheme } from 'prism-react-renderer';

const REPOSITORY = 'https://bitbucket.org/crackedstudios/muxledger';

/** Code on Pine, in the brand's greens and greys (every colour at least 4.9:1 on Pine). */
const pine: PrismTheme = {
  plain: { color: '#F4F6F1', backgroundColor: '#0F3D2E' },
  styles: [
    {
      types: ['comment', 'prolog', 'doctype', 'cdata'],
      style: { color: '#9AA8A0', fontStyle: 'italic' },
    },
    { types: ['punctuation', 'operator'], style: { color: '#C4D1C9' } },
    {
      types: ['keyword', 'builtin', 'tag', 'selector', 'atrule', 'important'],
      style: { color: '#8FE3B8' },
    },
    {
      types: ['string', 'char', 'attr-value', 'regex', 'inserted', 'url'],
      style: { color: '#B7F0D2' },
    },
    { types: ['number', 'boolean', 'constant', 'symbol'], style: { color: '#C4D1C9' } },
    { types: ['function', 'class-name'], style: { color: '#F4F6F1', fontWeight: '500' } },
    { types: ['property', 'attr-name', 'variable', 'parameter'], style: { color: '#F4F6F1' } },
    { types: ['deleted'], style: { color: '#FF8D84' } },
  ],
};
const NPM = 'https://www.npmjs.com/package/@muxledger/sdk';
const ROOT = path.resolve(__dirname, '../..');
const DOCS = path.join(ROOT, 'docs');

interface MarkdownNode {
  type: string;
  url?: string;
  children?: MarkdownNode[];
}

/**
 * The pages live in the repository's docs/ folder and link to other files of it, such as
 * ../contracts/README.md. On the site, those links go to the file on Bitbucket.
 */
function repositoryLinks() {
  return (tree: MarkdownNode, file: { path?: string }) => {
    const from = path.dirname(file.path ?? path.join(DOCS, 'README.md'));
    const visit = (node: MarkdownNode) => {
      if (
        (node.type === 'link' || node.type === 'definition') &&
        node.url &&
        !/^([a-z][a-z0-9+.-]*:|#|\/)/i.test(node.url)
      ) {
        const [target = '', hash] = node.url.split('#', 2);
        const absolute = path.resolve(from, decodeURI(target));
        if (!absolute.startsWith(DOCS + path.sep)) {
          const relative = path.relative(ROOT, absolute).split(path.sep).join('/');
          node.url = `${REPOSITORY}/src/main/${relative}${hash ? `#${hash}` : ''}`;
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

const config: Config = {
  title: 'MuxLedger',
  tagline: 'One account. Every customer accounted for.',
  favicon: 'img/favicon.svg',
  headTags: [
    { tagName: 'link', attributes: { rel: 'apple-touch-icon', href: '/img/app-icon.png' } },
  ],
  // Where the site will be served. Until that is decided, a placeholder.
  url:
    process.env.DOCS_URL ??
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : 'https://docs.muxledger.example'),
  baseUrl: process.env.DOCS_BASE_URL ?? '/',
  trailingSlash: false,

  future: {
    v4: true,
    faster: true,
  },

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',
  markdown: {
    // The pages are plain Markdown, so that they read the same on Bitbucket.
    format: 'detect',
    hooks: {
      onBrokenMarkdownLinks: 'throw',
      onBrokenMarkdownImages: 'throw',
    },
  },

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  staticDirectories: ['static', path.join(DOCS, 'images')],

  presets: [
    [
      'classic',
      {
        docs: {
          path: DOCS,
          routeBasePath: 'docs',
          sidebarPath: './sidebars.ts',
          exclude: ['images/**'],
          editUrl: ({ docPath }) => `${REPOSITORY}/src/main/docs/${docPath}`,
          showLastUpdateTime: true,
          // Before Docusaurus resolves links between pages, which would call these broken.
          beforeDefaultRemarkPlugins: [repositoryLinks],
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  themeConfig: {
    image: 'img/social-card.png',
    metadata: [
      {
        name: 'keywords',
        content:
          'Stellar, Protocol 30, muxed address, W address, smart account, Soroban, virtual accounts, deposits, payouts, ledger',
      },
    ],
    colorMode: {
      defaultMode: 'light',
      respectPrefersColorScheme: true,
    },
    announcementBar: {
      id: 'beta-testnet',
      content:
        'Beta on Testnet, not audited. <a href="/docs/security#before-mainnet">What is left before Mainnet</a>',
      backgroundColor: 'var(--mux-bar-background)',
      textColor: 'var(--mux-bar-text)',
      isCloseable: true,
    },
    docs: {
      sidebar: {
        hideable: true,
      },
    },
    navbar: {
      title: 'MuxLedger',
      logo: {
        alt: 'MuxLedger',
        src: 'img/mark.svg',
        srcDark: 'img/mark-reversed.svg',
        width: 28,
        height: 28,
      },
      items: [
        { type: 'docSidebar', sidebarId: 'docs', position: 'left', label: 'Docs' },
        // Plain links: a `doc` item would look active on every page of the same sidebar.
        {
          to: '/docs/self-custody',
          label: 'Get started',
          position: 'left',
          activeBaseRegex: '^/docs/self-custody$',
        },
        { to: '/docs/sdk', label: 'SDK', position: 'left', activeBaseRegex: '^/docs/sdk$' },
        { to: '/docs/api', label: 'API', position: 'left', activeBaseRegex: '^/docs/api$' },
        { href: NPM, label: 'npm', position: 'right' },
        { href: REPOSITORY, label: 'Bitbucket', position: 'right' },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Start',
          items: [
            { label: 'Introduction', to: '/docs' },
            { label: 'Accounts customers hold', to: '/docs/self-custody' },
            { label: 'Pooled accounts (retired)', to: '/docs/pooled' },
          ],
        },
        {
          title: 'Build',
          items: [
            { label: 'Guides', to: '/docs/guides' },
            { label: 'TypeScript SDK', to: '/docs/sdk' },
            { label: 'REST API', to: '/docs/api' },
          ],
        },
        {
          title: 'Run',
          items: [
            { label: 'Self-hosting', to: '/docs/self-hosting' },
            { label: 'Operations', to: '/docs/operations' },
            { label: 'Security', to: '/docs/security' },
          ],
        },
        {
          title: 'Code',
          items: [
            { label: 'Bitbucket', href: REPOSITORY },
            { label: '@muxledger/sdk on npm', href: NPM },
            { label: 'Contributing', to: '/docs/contributing' },
          ],
        },
      ],
      copyright: 'MuxLedger is MIT-licensed. Beta, on Testnet, not audited.',
    },
    prism: {
      theme: pine,
      darkTheme: pine,
      additionalLanguages: ['bash', 'json', 'http', 'rust', 'sql', 'diff', 'toml'],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
