import type { LookupAddress } from 'node:dns';

export type Lookup = (hostname: string) => Promise<LookupAddress[]>;

interface Known {
  at: number;
  addresses: LookupAddress[];
}

/**
 * Looks names up without letting one of them get in the way of the rest.
 *
 * The system resolves names on a handful of threads that the whole process shares, and a
 * name server that does not answer keeps one busy for long. So a name is looked up by one
 * at a time, only so many are looked up at once, nobody waits for longer than `timeoutMs`,
 * and what was known before serves while there is no newer answer.
 */
export class Names {
  readonly #lookup: Lookup;
  readonly #atOnce: number;
  readonly #timeoutMs: number;
  readonly #freshMs: number;
  readonly #usableMs: number;
  readonly #running = new Map<string, Promise<LookupAddress[]>>();
  readonly #known = new Map<string, Known>();
  readonly #queue: (() => void)[] = [];
  #busy = 0;

  constructor(
    lookup: Lookup,
    options: { atOnce?: number; timeoutMs?: number; freshMs?: number; usableMs?: number } = {},
  ) {
    this.#lookup = lookup;
    this.#atOnce = options.atOnce ?? 2;
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    this.#freshMs = options.freshMs ?? 30_000;
    this.#usableMs = options.usableMs ?? 3_600_000;
  }

  async resolve(hostname: string): Promise<LookupAddress[]> {
    const known = this.#known.get(hostname);
    const age = known ? Date.now() - known.at : Number.POSITIVE_INFINITY;
    if (known && age < this.#freshMs) return known.addresses;
    try {
      return await this.#withTimeout(hostname);
    } catch (error) {
      if (known && age < this.#usableMs) return known.addresses;
      throw error;
    }
  }

  #withTimeout(hostname: string): Promise<LookupAddress[]> {
    let running = this.#running.get(hostname);
    if (!running) {
      running = this.#run(hostname).finally(() => this.#running.delete(hostname));
      running.catch(() => {});
      this.#running.set(hostname, running);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${hostname} could not be resolved in time`)),
        this.#timeoutMs,
      );
      running.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  async #run(hostname: string): Promise<LookupAddress[]> {
    if (this.#busy >= this.#atOnce) {
      await new Promise<void>((resolve) => this.#queue.push(resolve));
    }
    this.#busy += 1;
    try {
      const addresses = await this.#lookup(hostname);
      for (const oldest of this.#known.keys()) {
        if (this.#known.size < 1_000) break;
        this.#known.delete(oldest);
      }
      this.#known.set(hostname, { at: Date.now(), addresses });
      return addresses;
    } finally {
      this.#busy -= 1;
      this.#queue.shift()?.();
    }
  }
}
