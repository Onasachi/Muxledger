import type { NextConfig } from 'next';

const config: NextConfig = {
  // A self-contained server for the Docker image.
  output: 'standalone',
  outputFileTracingRoot: new URL('../..', import.meta.url).pathname,
  poweredByHeader: false,
  reactStrictMode: true,
  // `next dev` would otherwise write an AGENTS.md into the source tree.
  agentRules: false,
};

export default config;
