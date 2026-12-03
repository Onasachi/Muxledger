/**
 * What the business's server asked of MuxLedger, or was told by it, on behalf of one user; or what
 * it sent them on the network itself (test money).
 */
export interface Line {
  id: number;
  at: string;
  kind: 'call' | 'webhook' | 'chain';
  /** `POST /v1/accounts/:id/payments`, `payment.confirmed`, or what was sent on the network. */
  title: string;
  status: number | null;
  ms: number | null;
  request: unknown;
  response: unknown;
}

export type Update = { type: 'line'; line: Line } | { type: 'changed' };
type Listener = (update: Update) => void;

/** For the panel next to the app. Nobody sees what was done for somebody else. */
export class Journal {
  readonly #lines = new Map<string, Line[]>();
  readonly #listeners = new Map<string, Set<Listener>>();
  #next = 1;

  add(userId: string, line: Omit<Line, 'id' | 'at'>): void {
    const full: Line = { id: this.#next++, at: new Date().toISOString(), ...line };
    const lines = this.#lines.get(userId) ?? [];
    this.#lines.set(userId, [...lines, full].slice(-80));
    if (this.#lines.size > 2_000) this.#lines.delete(this.#lines.keys().next().value!);
    this.#tell(userId, { type: 'line', line: full });
  }

  /** Something about their money is different. */
  changed(userId: string): void {
    this.#tell(userId, { type: 'changed' });
  }

  lines(userId: string): Line[] {
    return this.#lines.get(userId) ?? [];
  }

  /** Null if there are too many already. */
  subscribe(userId: string, listener: Listener): (() => void) | null {
    const listeners = this.#listeners.get(userId) ?? new Set<Listener>();
    let total = 0;
    for (const set of this.#listeners.values()) total += set.size;
    if (listeners.size >= 4 || total >= 200) return null;
    listeners.add(listener);
    this.#listeners.set(userId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(userId);
    };
  }

  #tell(userId: string, update: Update): void {
    for (const listener of this.#listeners.get(userId) ?? []) listener(update);
  }
}
