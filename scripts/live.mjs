import assert from "node:assert/strict";
import { connect } from "../test/session.mjs";

if (process.env.RUN_LIVE_TESTS !== "1") {
  console.error("Set RUN_LIVE_TESTS=1 for keyless public MCP sessions");
  process.exit(1);
}
const { venues } = await import("../dist/index.js");
for (const http of [false, true]) {
  const transport = http ? "HTTP" : "stdio";
  console.log(`## ${transport} / public endpoints`);
  function trace(request, response) {
    if (!process.argv.includes("--trace") || request.method !== "tools/call") return;
    console.log(">>>", JSON.stringify(request));
    console.log("<<<", JSON.stringify(response));
  }
  const session = await connect(http, { offline: false, trace });
  try {
    const tools = await session.init();
    assert.equal(tools.length, 6);
    const { structuredContent: markets } = await session.call("list_venues");
    for (const v of venues) {
      const ok = markets?.venues.some((m) => m.venue === v && m.last && !m.error);
      console.log(transport, v, ok ? "PASS" : "FAIL");
      if (!ok) process.exitCode = 1;
    }
    const market =
      markets?.venues.find((m) => m.venue === "binance" && !m.error) ??
      markets?.venues.find((m) => !m.error);
    if (!market) {
      console.log("Experiment unavailable without a valid market");
      continue;
    }
    const { venue, symbol, market: kind, last: price } = market;
    const qty = (50 / Number(price)).toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
    const maker = { venue, market: kind, symbol, price, quantity: qty, strategy: "maker", side: "sell" };
    const placed = (await session.call("submit_guarded_order", maker)).structuredContent;
    assert.equal(placed.mode, "dry-run");
    assert.equal(placed.order.state, "open");
    const taker = { ...maker, price: placed.price, side: "buy", strategy: "taker" };
    assert.equal((await session.call("check_self_cross", taker)).structuredContent.action, "reject");
    assert.equal(
      (await session.call("check_self_cross", { ...taker, policy: "reprice", maxDeviation: price }))
        .structuredContent.action,
      "reprice",
    );
    assert.equal(
      (await session.call("cancel_owned_order", { id: placed.order.id, strategy: "maker" }))
        .structuredContent.order.state,
      "cancelled",
    );
    assert.equal((await session.call("check_self_cross", taker)).structuredContent.action, "submit");
    console.log(transport, "dry-run experiment PASS");
  } catch {
    process.exitCode = 1;
    console.log(transport, "session or experiment FAIL");
  } finally {
    await session.close();
  }
}
