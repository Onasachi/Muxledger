import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';

/** Somebody who has signed up. In a real app, this is a row of the business's own database. */
export interface User {
  id: string;
  name: string;
  /** Never the password itself. */
  password: string;
  /** Who they are to MuxLedger, as soon as they are known there. */
  customer?: { id: string; address: string };
  gifted?: boolean;
  createdAt: string;
}

interface Data {
  users: User[];
  /** The business's own money: what gifts are made from. */
  house?: { id: string; address: string };
  /** Webhooks that were handled. */
  seen: string[];
  /** Of deposits: the transaction, by what is known of the entry in the books. */
  deposits: [key: string, txHash: string][];
}

/** A file, because this is an example. Balances are not in it: MuxLedger is asked for them. */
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
      deposits: [],
      ...(existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Partial<Data>) : {}),
    };
  }

  get count(): number {
    return this.#data.users.length;
  }

  get house(): Data['house'] {
    return this.#data.house;
  }

  byId(id: string): User | undefined {
    return this.#data.users.find((u) => u.id === id);
  }

  byName(name: string): User | undefined {
    return this.#data.users.find((u) => u.name === name);
  }

  byCustomer(customerId: string): User | undefined {
    return this.#data.users.find((u) => u.customer?.id === customerId);
  }

  /** Null if somebody has that name already. */
  async add(name: string, password: string): Promise<User | null> {
    if (this.byName(name)) return null;
    const user: User = { id: randomUUID(), name, password, createdAt: new Date().toISOString() };
    this.#data.users.push(user);
    await this.save();
    return user;
  }

  async setHouse(house: { id: string; address: string }): Promise<void> {
    this.#data.house = house;
    await this.save();
  }

  seen(eventId: string): boolean {
    return this.#data.seen.includes(eventId);
  }

  async handled(eventId: string, deposit?: { key: string; txHash: string }): Promise<void> {
    this.#data.seen = [...this.#data.seen, eventId].slice(-5_000);
    if (deposit) {
      this.#data.deposits = [
        ...this.#data.deposits,
        [deposit.key, deposit.txHash] as [string, string],
      ].slice(-5_000);
    }
    await this.save();
  }

  depositTx(key: string): string | null {
    return this.#data.deposits.find(([k]) => k === key)?.[1] ?? null;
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
