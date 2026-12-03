import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';

/** Somebody who has signed up. In a real app, this is a row of the business's own database. */
export interface User {
  id: string;
  name: string;
  /** Never the password itself. */
  password: string;
  /**
   * Their account at MuxLedger, which they alone control: its ID, as soon as it was asked for; the
   * link where they make it, and when that was given; once it is made, its address, and the
   * address that they are given to be paid at (W..., their account with their number).
   */
  account?: {
    id: string;
    setUp: string | null;
    setUpAt: string | null;
    address: string | null;
    depositAddress?: string | null;
  };
  /** Payments that wait for them to approve, and the link to do it, by ID. */
  waiting?: Record<string, string>;
  gifted?: boolean;
  createdAt: string;
}

interface Data {
  users: User[];
  /** Webhooks that were handled. */
  seen: string[];
}

/**
 * A file, because this is an example. No money is in it, nor what anybody holds: their accounts are
 * their own, and MuxLedger is asked what is in them.
 */
export class Store {
  readonly #file: string;
  readonly #data: Data;
  #dirty = false;
  #writing: Promise<void> | null = null;

  constructor(file: string) {
    this.#file = file;
    this.#data = {
      users: [],
      seen: [],
      ...(existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Partial<Data>) : {}),
    };
  }

  get count(): number {
    return this.#data.users.length;
  }

  byId(id: string): User | undefined {
    return this.#data.users.find((u) => u.id === id);
  }

  byName(name: string): User | undefined {
    return this.#data.users.find((u) => u.name === name);
  }

  byAccount(accountId: string): User | undefined {
    return this.#data.users.find((u) => u.account?.id === accountId);
  }

  /** By either address of their account: its own, or the one they are paid at. */
  byAddress(address: string): User | undefined {
    return this.#data.users.find(
      (u) => u.account?.address === address || u.account?.depositAddress === address,
    );
  }

  /** Null if somebody has that name already. */
  async add(name: string, password: string): Promise<User | null> {
    if (this.byName(name)) return null;
    const user: User = { id: randomUUID(), name, password, createdAt: new Date().toISOString() };
    this.#data.users.push(user);
    await this.save();
    return user;
  }

  seen(eventId: string): boolean {
    return this.#data.seen.includes(eventId);
  }

  async handled(eventId: string): Promise<void> {
    this.#data.seen = [...this.#data.seen, eventId].slice(-5_000);
    await this.save();
  }

  /** Resolves when what is there now is on disk. One write at a time, and never half of one. */
  async save(): Promise<void> {
    this.#dirty = true;
    while (this.#dirty) {
      if (this.#writing) {
        await this.#writing;
        continue;
      }
      this.#dirty = false;
      this.#writing = this.#write().finally(() => {
        this.#writing = null;
      });
      await this.#writing;
    }
    if (this.#writing) await this.#writing;
  }

  async #write(): Promise<void> {
    const next = `${this.#file}.next`;
    const file = await open(next, 'w', 0o600);
    try {
      await file.writeFile(JSON.stringify(this.#data, null, 1));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(next, this.#file);
  }
}
