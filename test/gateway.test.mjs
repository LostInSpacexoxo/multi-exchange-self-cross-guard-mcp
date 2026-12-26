import "./redirect.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { caps, Gateway } from "../dist/index.js";
import { plan } from "../dist/plan.js";
import { fakeEnv, fixture } from "./fixture.mjs";

const order = {
  venue: "binance",
  symbol: "BTCUSDT",
  market: "spot",
  side: "buy",
  price: "100",
  quantity: "0.3",
  strategy: "A",
};
const sell = { ...order, side: "sell", strategy: "B" };
const rules = { tick: "0.01", step: "0.001", minQty: "0.001", minValue: "5" };
const now = Date.UTC(2026, 1, 1, 12);
const resting = { ...sell, state: "open", notional: "10", remaining: "0.1", created: now - 50 };
test("decimal rounding, price-time decrement, symmetric bounds and scope", () => {
  const rows = [
    resting,
    { ...resting, price: "99", created: now - 10, id: "second" },
    { ...resting, price: "99", id: "first" },
  ];
  const result = plan({ ...order, policy: "decrement", quantity: "0.4009" }, rules, rows, now);
  assert.deepEqual(
    result.conflicts.map((c) => c.id),
    ["first", "second", undefined],
  );
  assert.equal(result.quantity, "0.1");
  assert.equal(
    plan({ ...order, quantity: "0.11", policy: "decrement" }, rules, [resting], now).action,
    "reject",
  );
  assert.equal(plan({ ...order, price: "100.009" }, rules, [resting], now).price, "100");
  assert.equal(plan({ ...sell, price: "100.001" }, rules, [], now).price, "100.01");
  for (const [incoming, side, price] of [
    [order, "sell", "99.99"],
    [sell, "buy", "100.01"],
  ]) {
    const args = { ...incoming, policy: "reprice" };
    assert.equal(
      plan({ ...args, maxDeviation: "0.01" }, rules, [{ ...resting, side }], now).price,
      price,
    );
    assert.equal(
      plan({ ...args, maxDeviation: "0.009" }, rules, [{ ...resting, side }], now).action,
      "reject",
    );
  }
  for (const change of [
    { venue: "bybit" },
    { symbol: "ETHUSDT" },
    { market: "perp" },
    { side: "buy" },
    { state: "filled" },
  ])
    assert.equal(plan(order, rules, [{ ...resting, ...change }], now).action, "submit");
});
test("conservative windows retain cancelled and filled spend across midnight", () => {
  const closed = { ...resting, state: "cancelled", created: now - 3600001, notional: "100" };
  assert.equal(plan(order, rules, Array(5).fill(closed), now).checks.day, false);
  assert.equal(plan(order, rules, Array(5).fill(closed), now + 43200000).checks.day, true);
  const midnight = now + 43200000;
  assert.equal(
    plan(order, rules, Array(3).fill({ ...closed, created: midnight - 1 }), midnight).checks.hour,
    false,
  );
  assert.equal(plan({ ...order, quantity: "1.01" }, rules, [], now).checks.order, false);
  assert.equal(caps.open, 3);
});

async function setup(t, live = false) {
  process.env.GUARD_DB = join(mkdtempSync(join(tmpdir(), "guard-")), "db");
  const f = await fixture();
  t.after(f.close);
  Object.assign(process.env, fakeEnv("binance"));
  const g = new Gateway({ live });
  t.after(() => g.close());
  return { g, f };
}
test("two connections serialize decisions and dry runs never sign", async (t) => {
  const { f, g } = await setup(t);
  const other = new Gateway();
  t.after(() => other.close());
  const results = await Promise.all([g.submitGuardedOrder(order), other.submitGuardedOrder(sell)]);
  assert.deepEqual(results.map((r) => r.action).sort(), ["reject", "submit"]);
  assert.equal(other.listRegisteredOrders().orders.length, 1);
  assert.ok(f.calls.every((c) => c.method === "GET" && !c.query.signature));
  const [o] = g.listRegisteredOrders().orders;
  const next = await g.submitGuardedOrder({
    ...(o.side === "buy" ? sell : order),
    policy: "cancel-resting",
  });
  assert.equal(next.cancellations[0].state, "cancelled");
  assert.equal(next.order.state, "open");
});
const live = { ...order, confirm: true };
test("live confirmation, credential ownership, partial fill, uncertain cancel and reconciliation", async (t) => {
  const { g, f } = await setup(t, true);
  await assert.rejects(g.submitGuardedOrder(order), /confirmation/);
  const { order: o } = await g.submitGuardedOrder(live);
  const dry = new Gateway();
  t.after(() => dry.close());
  assert.deepEqual(dry.listRegisteredOrders().orders, []);
  const cancel = { id: o.id, strategy: "A", confirm: true };
  await assert.rejects(g.cancelOwnedOrder({ ...cancel, strategy: "B" }));
  const key = process.env.BINANCE_KEY;
  process.env.BINANCE_KEY = "other";
  await assert.rejects(g.cancelOwnedOrder(cancel), /credentials/);
  process.env.BINANCE_KEY = key;
  f.filled = "0.1";
  f.status = "PARTIALLY_FILLED";
  assert.equal((await g.reconcileOrders({ confirm: true })).orders[0].remaining, "0.2");
  const attempt = await g.submitGuardedOrder({ ...sell, policy: "cancel-resting", confirm: true });
  assert.equal(attempt.action, "reject");
  assert.equal(attempt.cancellations[0].state, "cancelling");
  assert.equal((await g.checkSelfCross(sell)).action, "reject");
  f.status = "CANCELED";
  assert.equal((await g.reconcileOrders({ confirm: true })).orders[0].state, "cancelled");
  assert.equal((await g.checkSelfCross(sell)).action, "submit");
  assert.equal(f.count, 1);
});
test("confirmed cancellation permits placement, errors hold budget and never retry", async (t) => {
  const { g, f } = await setup(t, true);
  await g.submitGuardedOrder(live);
  f.status = "CANCELED";
  assert.equal(
    (await g.submitGuardedOrder({ ...sell, policy: "cancel-resting", confirm: true })).order.state,
    "open",
  );
  f.fail = (c) => c.method === "POST";
  assert.equal((await g.submitGuardedOrder({ ...sell, confirm: true })).order.state, "ambiguous");
  assert.equal((await g.reconcileOrders({ confirm: true })).unresolved.length, 1);
  assert.equal(f.count, 3);
  assert.equal((await g.checkSelfCross(order)).action, "reject");
  f.echo = true;
  f.status = "NEW";
  const recovered = await g.reconcileOrders({ confirm: true });
  assert.equal(recovered.orders[0].exchangeId, "3");
  assert.equal(recovered.orders[0].state, "open");
  assert.equal(f.count, 3);
});
for (const liveMode of [true, false])
  test(`durable rolling and open caps live=${liveMode}`, async (t) => {
    const { g } = await setup(t, liveMode);
    for (let i = 0; i < 3; i++)
      assert.ok((await g.submitGuardedOrder({ ...live, quantity: "0.8" })).order);
    const r = await g.submitGuardedOrder(live);
    assert.equal(r.action, "reject");
    assert.equal(r.checks.open, false);
    assert.equal(r.checks.hour, false);
  });
test("partial cancellation sequence stops before placement and does not repeat either write", async (t) => {
  const { g, f } = await setup(t, true);
  await g.submitGuardedOrder({ ...live, price: "99" });
  await g.submitGuardedOrder(live);
  f.status = "CANCELED";
  f.fail = (c) => c.method === "DELETE" && c.query.orderId === "1";
  const attempt = await g.submitGuardedOrder({
    ...sell,
    price: "99",
    policy: "cancel-resting",
    confirm: true,
  });
  assert.equal(attempt.action, "reject");
  assert.deepEqual(
    attempt.cancellations.map((c) => c.state),
    ["cancelled", "cancelling"],
  );
  assert.deepEqual(
    f.calls.filter((c) => c.method === "DELETE").map((c) => c.query.orderId),
    ["2", "1"],
  );
  assert.equal(f.count, 2);
});
test("a different terminal state cannot confirm cancel-resting", async (t) => {
  const { g, f } = await setup(t, true);
  await g.submitGuardedOrder(live);
  f.status = "EXPIRED";
  const r = await g.submitGuardedOrder({ ...sell, policy: "cancel-resting", confirm: true });
  assert.equal(r.action, "reject");
  assert.equal(f.count, 1);
});
test("missing credentials reject before reservation or private traffic", async (t) => {
  const { g, f } = await setup(t, true);
  delete process.env.BINANCE_SECRET;
  await assert.rejects(g.submitGuardedOrder(live), /credentials/);
  assert.equal(g.listRegisteredOrders().orders.length, 0);
  assert.equal(f.calls.length, 0);
});
test("Hyperliquid rounds significant figures across a power of ten", () => {
  const args = {
    ...order,
    venue: "hyperliquid",
    symbol: "BTC",
    market: "perp",
    price: "10000",
    quantity: "0.001",
    policy: "reprice",
    maxDeviation: "0.1",
  };
  const result = plan(args, { ...rules, tick: "0.1" }, [{ ...resting, ...args, side: "sell" }], now);
  assert.equal(result.price, "9999.9");
  assert.equal(
    plan({ ...args, price: "49331.2", side: "sell" }, { ...rules, tick: "0.1" }, [], now).price,
    "49332",
  );
});
