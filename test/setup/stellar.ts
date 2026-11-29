import type { TestProject } from 'vitest/node';

const RPC_URL = process.env['TEST_RPC_URL'] ?? 'http://localhost:8000/rpc';
const PASSPHRASE = process.env['TEST_NETWORK_PASSPHRASE'] ?? 'Standalone Network ; February 2017';

declare module 'vitest' {
  interface ProvidedContext {
    rpcUrl: string;
    networkPassphrase: string;
  }
}

/** Checks that a local Protocol 30 network is running (`pnpm dev:up`). */
export default async function setup(project: TestProject): Promise<void> {
  const network = await call('getNetwork').catch((error: Error) => {
    throw new Error(`no Stellar RPC at ${RPC_URL} (run "pnpm dev:up"): ${error.message}`);
  });
  if (network.passphrase !== PASSPHRASE) {
    throw new Error(`refusing to run against "${network.passphrase}"`);
  }
  if (Number(network.protocolVersion) < 30) {
    throw new Error(`Protocol 30 is required, network is on ${network.protocolVersion}`);
  }
  project.provide('rpcUrl', RPC_URL);
  project.provide('networkPassphrase', PASSPHRASE);
}

async function call(method: string): Promise<{ passphrase: string; protocolVersion: unknown }> {
  const response = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
  });
  return ((await response.json()) as { result: never }).result;
}
