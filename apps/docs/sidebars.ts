import type { SidebarsConfig } from '@docusaurus/plugin-content-docs';

// The pages are in the repository's docs/ folder; their first heading is their title.
const sidebars: SidebarsConfig = {
  docs: [
    {
      type: 'category',
      label: 'Get started',
      collapsed: false,
      items: [
        { type: 'doc', id: 'README', label: 'Introduction' },
        { type: 'doc', id: 'self-custody', label: 'Accounts customers hold' },
      ],
    },
    {
      type: 'category',
      label: 'Guides',
      collapsed: false,
      link: { type: 'doc', id: 'guides/README' },
      items: [
        'guides/your-own-business',
        'guides/webhooks',
        'guides/errors-and-retries',
        'guides/going-live',
      ],
    },
    {
      type: 'category',
      label: 'Reference',
      collapsed: false,
      items: [
        { type: 'doc', id: 'sdk', label: 'TypeScript SDK' },
        'agent-skills',
        { type: 'doc', id: 'api', label: 'REST API and webhooks' },
      ],
    },
    {
      type: 'category',
      label: 'Run MuxLedger',
      items: [
        'self-hosting',
        { type: 'doc', id: 'vps', label: 'On one server' },
        { type: 'doc', id: 'render', label: 'On Render' },
        { type: 'doc', id: 'vercel', label: 'Dashboard on Vercel' },
        { type: 'doc', id: 'onboarding', label: 'Sign-in with a wallet' },
        'operations',
      ],
    },
    {
      type: 'category',
      label: 'Security and trust',
      items: ['security', { type: 'doc', id: 'verified', label: 'Verified facts' }, 'testing'],
    },
    {
      type: 'category',
      label: 'Pooled accounts (retired)',
      link: { type: 'doc', id: 'pooled' },
      items: [
        'quickstart',
        { type: 'doc', id: 'architecture', label: 'How it works' },
        'guides/customers',
        'guides/deposits',
        'guides/transfers',
        'guides/payouts',
        { type: 'doc', id: 'wallets', label: 'Wallets' },
      ],
    },
    {
      type: 'category',
      label: 'Contribute',
      items: ['contributing', { type: 'doc', id: 'publishing', label: 'Releasing the SDK' }],
    },
  ],
};

export default sidebars;
