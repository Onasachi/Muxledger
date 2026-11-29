import { describe, expect, it } from 'vitest';
import { archiveOf } from './services.js';

describe('where the reconciler looks for events that its RPC has no more', () => {
  const [reconcile, backfill, reconcileBackfill] = ['https://a', 'https://b', 'https://c'];
  it.each([
    // Never where ingestion has got them from,
    [{ reconcile, backfill }, null],
    [{ reconcile }, null],
    // unless there is one opinion anyway,
    [{ backfill }, 'backfill'],
    [{}, null],
    // or another one.
    [{ reconcile, backfill, reconcileBackfill }, 'reconcileBackfill'],
    [{ reconcile, reconcileBackfill }, 'reconcileBackfill'],
    [{ backfill, reconcileBackfill }, 'reconcileBackfill'],
  ] as const)('with %o: %s', (urls, expected) => {
    const none = { reconcile: null, backfill: undefined, reconcileBackfill: null };
    expect(archiveOf({ ...none, ...urls })).toBe(expected);
  });
});
