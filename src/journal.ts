import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assert, type Filter, type Order } from "./model.js";
import { active } from "./plan.js";

export function matches(o: Order, f: Filter) {
  return (
    (!f.venue || f.venue === o.venue) &&
    (!f.symbol || f.symbol === o.symbol) &&
    (!f.market || f.market === o.market) &&
    (!f.strategy || f.strategy === o.strategy)
  );
}

export class Journal {
  private db: DatabaseSync;
  private mode: string;
  constructor(live: boolean) {
    const path = resolve(process.env.GUARD_DB || join(homedir(), ".self-cross-guard", "orders.sqlite"));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.mode = live ? "live" : "dry";
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS orders(
seq INTEGER PRIMARY KEY, mode TEXT NOT NULL, owner TEXT NOT NULL,
id TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, active INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS recent ON orders(mode,created);
CREATE INDEX IF NOT EXISTS resting ON orders(mode,active);`);
  }
  close() {
    this.db.close();
  }
  transaction<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  list(start?: number): Order[] {
    const rows =
      start === undefined
        ? this.db.prepare("SELECT payload FROM orders WHERE mode=? ORDER BY seq").all(this.mode)
        : this.db
            .prepare("SELECT payload FROM orders WHERE mode=? AND (active=1 OR created>=?) ORDER BY seq")
            .all(this.mode, start);
    return rows.map((r) => JSON.parse(String(r.payload)));
  }
  owned(id: string, owner: string): Order {
    const row = this.db
      .prepare("SELECT payload FROM orders WHERE mode=? AND owner=? AND id=?")
      .get(this.mode, owner, id);
    assert(row, "Order not owned by current credentials");
    return JSON.parse(String(row.payload));
  }
  reserve(o: Order, owner: string) {
    this.db
      .prepare("INSERT INTO orders(mode,owner,id,created,active,payload) VALUES(?,?,?,?,1,?)")
      .run(this.mode, owner, o.id, o.created, JSON.stringify(o));
  }
  update(o: Order, change: Partial<Order>) {
    const next = { ...o, ...change };
    // Compare with the observed snapshot so a delayed response cannot reopen a closed order.
    const result = this.db
      .prepare("UPDATE orders SET active=?,payload=? WHERE mode=? AND id=? AND payload=?")
      .run(Number(active(next)), JSON.stringify(next), this.mode, o.id, JSON.stringify(o));
    assert(result.changes === 1, "Concurrent change, reconcile before continuing");
    return next;
  }
}
