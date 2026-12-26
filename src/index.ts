import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Journal, matches } from "./journal.js";
import { fetchMarket, fresh, listVenues, type Market } from "./market.js";
import { assert, type Filter, type Intent, type Order, schemas, validPair } from "./model.js";
import { active, plan } from "./plan.js";
import { adapter, clientId, credentials } from "./private.js";

export {
  disclosure,
  examples,
  type Filter,
  type Intent,
  type Order,
  type Venue,
  venues,
} from "./model.js";
export { caps } from "./plan.js";
export { fetchMarket, listVenues, type Market };

export type Mode = "dry-run" | "live";
export type Plan = ReturnType<typeof plan> & { mode: Mode };
export type Submission = Plan & { cancellations: Order[]; order?: Order };
type Confirm = { confirm?: boolean };
type Auth = ReturnType<typeof credentials>;
async function marketFor(o: Intent) {
  validPair(o.venue, o.symbol, o.market);
  try {
    return await fetchMarket(o.venue, o.symbol);
  } catch {
    throw new Error("Public market unavailable, invalid or stale");
  }
}
export class Gateway {
  readonly #live: boolean;
  readonly #db: Journal;
  constructor(options: { live?: boolean } = {}) {
    this.#live = options.live === true;
    this.#db = new Journal(this.#live);
  }
  close() {
    this.#db.close();
  }
  get mode() {
    return this.#live ? "live" : "dry-run";
  }
  #require(confirm?: boolean) {
    assert(!this.#live || confirm === true, "Live operation requires explicit confirmation");
  }
  #plan(input: Intent, m: Market): Plan {
    fresh(m.asOf);
    const now = Date.now();
    return {
      mode: this.mode,
      ...plan(input, m, this.#db.list(Math.min(now - (now % 86400000), now - 3600000)), now),
    };
  }
  listRegisteredOrders(filter: Filter = {}): { mode: Mode; orders: Order[] } {
    const f = schemas.list_registered_orders.parse(filter);
    return { mode: this.mode, orders: this.#db.list().filter((o) => matches(o, f)) };
  }
  async checkSelfCross(order: Intent): Promise<Plan> {
    const o = schemas.check_self_cross.parse(order);
    return this.#plan(o, await marketFor(o));
  }
  async submitGuardedOrder(order: Intent & Confirm): Promise<Submission> {
    const { confirm, ...o } = schemas.submit_guarded_order.parse(order);
    this.#require(confirm);
    const auth = this.#live ? credentials(o.venue) : undefined,
      owner = auth?.owner ?? "dry";
    const market = await marketFor(o);
    const reserve = (afterCancel = false) =>
      this.#db.transaction(() => {
        const decision = this.#plan(o, market);
        if (decision.action === "reject" || (afterCancel && decision.conflicts.length))
          return { decision };
        if (decision.action === "cancel-resting") {
          // Check ownership of the entire set before cancelling even one leg.
          for (const c of decision.conflicts) this.#db.owned(c.id, owner);
          return { decision };
        }
        const { price, quantity, notional } = decision;
        const id = randomUUID();
        const entry: Order = {
          ...o,
          id,
          ...(auth ? { clientId: clientId(o.venue, id) } : {}),
          price,
          quantity,
          remaining: quantity,
          notional,
          state: auth ? "pending" : "open",
          created: Date.now(),
        };
        this.#db.reserve(entry, owner);
        return { decision, entry };
      });
    const initial = reserve();
    const { decision } = initial;
    let entry = initial.entry;
    const cancellations: Order[] = [];
    if (decision.action === "cancel-resting") {
      for (const c of decision.conflicts) {
        try {
          const result = await this.#cancel(c.id, c.strategy, auth);
          cancellations.push(result);
          if (result.state !== "cancelled") break;
        } catch {
          break;
        }
      }
      if (
        cancellations.length !== decision.conflicts.length ||
        cancellations.some((r) => r.state !== "cancelled")
      ) {
        return {
          ...decision,
          action: "reject",
          reason: "Cancellation not confirmed for every conflict",
          cancellations,
        };
      }
      try {
        entry = reserve(true).entry;
      } catch {
        entry = undefined;
      }
      if (!entry)
        return {
          ...decision,
          action: "reject",
          reason: "Safety checks changed after cancellation",
          cancellations,
        };
    }
    if (entry && auth) {
      let update: Partial<Order>;
      try {
        update = await adapter(entry, auth).place();
      } catch {
        update = { state: "ambiguous" };
      }
      entry = this.#db.update(entry, update);
    }
    return { ...decision, cancellations, order: entry };
  }

  async #cancel(id: string, strategy: string, auth?: Auth) {
    const row = this.#db.transaction(() => {
      const o = this.#db.owned(id, auth?.owner ?? "dry");
      assert(o.strategy === strategy, "Strategy does not own order");
      if (!active(o)) return o;
      assert(
        o.state === "open" && (!auth || o.exchangeId),
        "Unconfirmed submission cannot be cancelled",
      );
      return auth
        ? this.#db.update(o, { state: "cancelling" })
        : this.#db.update(o, { state: "cancelled", remaining: "0" });
    });
    if (!auth || row.state !== "cancelling") return row;
    const client = adapter(row, auth);
    try {
      await client.cancel();
    } catch {
      return row;
    }
    // Acknowledgements may precede the matching engine. Poll status only.
    let latest = row;
    for (const wait of [0, 250, 750]) {
      if (wait) await delay(wait);
      try {
        const update = await adapter(latest, auth).read();
        latest = this.#db.update(latest, update);
        if (latest.state !== "cancelling") break;
      } catch {
        break;
      }
    }
    return latest;
  }
  async cancelOwnedOrder(
    input: { id: string; strategy: string } & Confirm,
  ): Promise<{ mode: Mode; order: Order }> {
    const { confirm, id, strategy } = schemas.cancel_owned_order.parse(input);
    this.#require(confirm);
    const row = this.#db.list().find((o) => o.id === id);
    assert(row, "Unknown local order");
    return {
      mode: this.mode,
      order: await this.#cancel(id, strategy, this.#live ? credentials(row.venue) : undefined),
    };
  }
  async reconcileOrders(
    input: Filter & Confirm = {},
  ): Promise<{ mode: Mode; orders: Order[]; unresolved: string[] }> {
    const { confirm, ...filter } = schemas.reconcile_orders.parse(input);
    this.#require(confirm);
    const orders: Order[] = [],
      unresolved: string[] = [];
    for (const o of this.#db.list().filter((o) => matches(o, filter) && active(o))) {
      if (!this.#live) {
        orders.push(o);
        continue;
      }
      try {
        const auth = credentials(o.venue);
        this.#db.owned(o.id, auth.owner);
        assert(o.exchangeId || (o.clientId && o.venue !== "coinbase"));
        orders.push(this.#db.update(o, await adapter(o, auth).read()));
      } catch {
        unresolved.push(o.id);
      }
    }
    return { mode: this.mode, orders, unresolved };
  }
}
