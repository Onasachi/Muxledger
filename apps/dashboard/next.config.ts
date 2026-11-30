import type { NextConfig } from 'next';

const config: NextConfig = {
  // A self-contained server for the Docker image. Vercel makes something of its own.
  output: process.env['VERCEL'] ? undefined : 'standalone',
  outputFileTracingRoot: new URL('../..', import.meta.url).pathname,
  poweredByHeader: false,
  reactStrictMode: true,
  // Nothing that a form sends is anywhere near this.
  experimental: { serverActions: { bodySizeLimit: '64kb' } },
  // `next dev` would otherwise write an AGENTS.md into the source tree.
  agentRules: false,
};

export default config;
