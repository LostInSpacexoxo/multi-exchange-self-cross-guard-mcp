import { randomUUID } from "node:crypto";
import "./redirect.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { listVenues } from "../dist/market.js";
import { examples, venues } from "../dist/model.js";
import { adapter, clientId, credentials } from "../dist/private.js";
import { fakeEnv, fixture } from "./fixture.mjs";

test("keyless SDKs parse live-shaped markets and isolate stale/failed venues", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const markets = await listVenues();
  for (const m of markets) {
    assert.equal(m.last, "100", m.venue);
    assert.equal(m.ask, "101");
    assert.equal(m.bid, "99");
    assert.equal(m.step, "0.001");
    assert.equal(m.tick, m.venue === "hyperliquid" ? "0.001" : "0.01");
  }
  assert.equal(markets.length, 10);
  assert.ok(
    f.calls.every(
      (c) =>
        (c.method === "GET" || c.path === "/info") &&
        !Object.keys(c.headers).some((h) => /key|sign|authorization/.test(h)),
    ),
  );
  f.age = 40000;
  f.fail = (c) => c.path.endsWith("/Depth");
  const [stale, failed, good] = await listVenues(["bybit", "kraken", "binance"]);
  assert.ok(stale.error && failed.error && !good.error);
});

test("SDK signed orders carry native attribution on the wire", async (t) => {
  const f = await fixture();
  t.after(f.close);
  for (const v of venues) {
    Object.assign(process.env, fakeEnv(v));
    f.calls.length = 0;
    const result = await adapter(
      {
        venue: v,
        clientId: clientId(v, randomUUID()),
        symbol: examples[v],
        price: "100",
        quantity: "0.1",
        side: "buy",
      },
      credentials(v),
    ).place();
    assert.equal(result.state, "open");
    const {
      headers: h,
      query: q,
      data: d,
    } = f.calls.find(
      (c) => c.method === "POST" && (v !== "hyperliquid" || c.data.action?.type === "order"),
    );
    switch (v) {
      case "gateio":
        assert.ok(h.sign);
        assert.equal(h["x-gate-channel-id"], "gateapinode");
        break;
      case "kucoin":
        assert.ok(h["kc-api-sign"] && h["kc-api-partner-sign"]);
        assert.equal(h["kc-api-partner"], "NODESDK");
        break;
      case "coinbase":
        assert.ok(h.authorization?.startsWith("Bearer "));
        assert.match(d.client_order_id, /^cbnode/);
        break;
      case "kraken":
        assert.ok(h["api-sign"]);
        assert.equal(d.broker, "AA56 N84G TOOP ELJQ");
        break;
      case "htx":
        assert.ok(q.Signature);
        assert.match(d["client-order-id"], /^AA8568bd0c/);
        assert.equal(d.channel_code, "AA8568bd0c");
        break;
      case "binance":
        assert.ok(q.signature);
        assert.match(q.newClientOrderId, /^x-C5MUFJUJ/);
        break;
      case "bybit":
        assert.ok(h["x-bapi-sign"]);
        assert.equal(h["x-referer"], "bybitapinode");
        break;
      case "okx":
        assert.ok(h["ok-access-sign"]);
        assert.equal(d.tag, "159881cb7207BCDE");
        break;
      case "bitget":
        assert.ok(h["access-sign"]);
        assert.equal(h["x-channel-api-code"], "hbnni");
        break;
      case "hyperliquid": {
        const ref = f.calls.find((c) => c.data.action?.type === "setReferrer");
        assert.ok(ref.data.signature.r && d.signature.s);
        assert.equal(ref.data.action.code, "SIEBLY");
        assert.deepEqual(d.action.builder, { b: "0x72f1ad41b790228c4bc4c08eb1e007bf6e4448c2", f: 100 });
        break;
      }
    }
  }
});
test("all ten SDKs parse partial fills and sign owned cancellations", async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.filled = "0.1";
  for (const v of venues) {
    Object.assign(process.env, fakeEnv(v));
    const c = adapter(
      {
        venue: v,
        symbol: examples[v],
        price: "100",
        quantity: "0.3",
        side: "buy",
        exchangeId: "123",
        remaining: "0.3",
      },
      credentials(v),
    );
    assert.equal((await c.read()).remaining, "0.2", v);
    await c.cancel();
    const last = f.calls.at(-1);
    assert.ok(
      last.path !== "/info" &&
        (last.query.signature ||
          last.query.Signature ||
          last.data.signature ||
          Object.keys(last.headers).some((h) => /authorization|sign$/.test(h))),
      v,
    );
  }
});
