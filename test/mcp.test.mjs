import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { fakeEnv, fixture } from "./fixture.mjs";
import { child, connect, database } from "./session.mjs";

const order = {
  venue: "binance",
  market: "spot",
  symbol: "BTCUSDT",
  side: "buy",
  strategy: "A",
  price: "100",
  quantity: "0.3",
};
const names = [
  "list_venues",
  "check_self_cross",
  "submit_guarded_order",
  "list_registered_orders",
  "reconcile_orders",
  "cancel_owned_order",
];
for (const http of [false, true])
  for (const live of [false, true]) {
    test(`${http ? "HTTP" : "stdio"} built MCP live=${live}`, { timeout: 20000 }, async (t) => {
      const f = await fixture();
      t.after(f.close);
      const env = { ...fakeEnv("binance"), GUARD_HTTP_TOKEN: randomUUID() };
      const s = await connect(http, { env, live });
      t.after(() => s.proc.kill());
      const tools = await s.init();
      assert.deepEqual(
        tools.map((x) => x.name),
        names,
      );
      for (const [i, tool] of tools.entries()) {
        assert.equal(tool.inputSchema.additionalProperties, false);
        assert.equal(tool.inputSchema.type, "object");
        assert.deepEqual(tool.annotations, {
          readOnlyHint: [0, 1, 3].includes(i),
          destructiveHint: [2, 5].includes(i),
          idempotentHint: i !== 2,
          openWorldHint: i !== 3 && (live || i < 3),
        });
      }
      assert.ok(tools[2].inputSchema.required.includes("strategy"));
      assert.ok(tools[2].inputSchema.properties.price.pattern);
      const read = await s.call("list_venues");
      assert.equal(read.structuredContent.venues.filter((m) => m.last === "100").length, 10);
      assert.ok((await s.call("check_self_cross", { ...order, unknown: true })).isError);
      assert.ok((await s.call("submit_guarded_order", { ...order, quantity: 1 })).isError);
      assert.ok((await s.call("unknown")).isError);
      if (live) assert.ok((await s.call("submit_guarded_order", order)).isError);
      const confirm = live ? { confirm: true } : {};
      const result = await s.call("submit_guarded_order", { ...order, ...confirm });
      const o = result.structuredContent.order;
      assert.equal(o.state, "open");
      assert.equal(
        (await s.call("check_self_cross", { ...order, side: "sell", strategy: "B" })).structuredContent
          .action,
        "reject",
      );
      assert.equal((await s.call("list_registered_orders")).structuredContent.orders.length, 1);
      assert.equal((await s.call("reconcile_orders", confirm)).structuredContent.orders.length, 1);
      f.status = "CANCELED";
      assert.equal(
        (await s.call("cancel_owned_order", { id: o.id, strategy: "A", ...confirm })).structuredContent
          .order.state,
        "cancelled",
      );
      assert.equal(f.count, Number(live));
      if (http) {
        async function post(headers = {}, body = "{}", url = s.url) {
          return (await fetch(url, { method: "POST", headers: { ...s.headers, ...headers }, body }))
            .status;
        }
        assert.equal(await post({ authorization: "" }), 401);
        assert.equal(await post({ origin: "https://invalid.example" }), 403);
        assert.equal(await post({}, "x".repeat(66000)), 413);
        assert.equal(await post({}, "{"), 400);
        assert.equal(await post({}, "{}", s.url.replace("127.0.0.1", "localhost")), 403);
      }
      await s.close(live ? "SIGINT" : http ? "SIGTERM" : undefined);
    });
  }
async function cli(args, env) {
  const proc = child(args, env);
  let out = "",
    err = "";
  proc.stdout.on("data", (d) => {
    out += d;
  });
  proc.stderr.on("data", (d) => {
    err += d;
  });
  const [code] = await once(proc, "exit");
  return { code, out, err };
}
test("CLI JSON persistence, strict flags and remote bind refusal", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const env = { GUARD_DB: database(), GUARD_HTTP_TOKEN: "" };
  const r = await cli(["submit", JSON.stringify(order)], env);
  assert.equal(JSON.parse(r.out).mode, "dry-run");
  assert.equal(JSON.parse((await cli(["list"], env)).out).orders.length, 1);
  assert.equal((await cli(["submit", JSON.stringify(order), "--live"], env)).code, 1);
  assert.equal((await cli(["list", "--key", "fake"], env)).code, 1);
  assert.equal((await cli(["serve", "--http", "--host", "0.0.0.0"], env)).code, 1);
});
test("two live CLI processes cannot reserve opposite orders in one file", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const env = { GUARD_DB: database(), ...fakeEnv("binance") };
  const results = await Promise.all(
    [order, { ...order, side: "sell", strategy: "B" }].map((o) =>
      cli(["submit", JSON.stringify(o), "--live", "--confirm"], env),
    ),
  );
  for (const result of results) {
    assert.equal(result.code, 0);
    assert.match(result.err, /referral code/);
    assert.ok(!result.err.includes(env.BINANCE_KEY) && !result.out.includes(env.BINANCE_SECRET));
  }
  assert.deepEqual(results.map((r) => JSON.parse(r.out).action).sort(), ["reject", "submit"]);
  assert.equal(f.count, 1);
});
