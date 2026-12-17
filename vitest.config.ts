import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('.', import.meta.url));

// Tests run against package sources, so there is nothing to build first.
const alias = Object.fromEntries(
  readdirSync(`${root}packages`).map((name) => [
    `@muxledger/${name === 'sdk-js' ? 'sdk' : name}`,
    `${root}packages/${name}/src/index.ts`,
  ]),
);

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          include: [
            'packages/*/src/**/*.test.ts',
            'apps/muxledger/src/**/*.test.ts',
            'apps/acme/src/**/*.test.ts',
            'apps/checkout/src/**/*.test.ts',
            'apps/dashboard/lib/**/*.test.ts',
          ],
          exclude: ['**/*.db.test.ts', '**/node_modules/**', '**/dist/**'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'db',
          include: ['packages/*/src/**/*.db.test.ts', 'test/db/**/*.test.ts'],
          globalSetup: ['test/setup/postgres.ts'],
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          globalSetup: ['test/setup/postgres.ts', 'test/setup/stellar.ts'],
          testTimeout: 180_000,
          hookTimeout: 300_000,
          // One local network, one friendbot: run files one after another.
          fileParallelism: false,
        },
      },
    ],
  },
});
