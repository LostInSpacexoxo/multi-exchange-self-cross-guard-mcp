import type { Market } from "./market.js";
import { D, type Intent, type Order } from "./model.js";

export const caps = Object.freeze({ order: 100, hour: 250, day: 500, open: 3 } as const);
export function active(o: Order) {
  return ["pending", "ambiguous", "open", "cancelling"].includes(o.state);
}

export function plan(input: Intent, m: Market, history: Order[], now: number) {
  const buy = input.side === "buy",
    policy = input.policy ?? "reject";
  const raw = new D(input.price);
  function tickAt(p: InstanceType<typeof D>) {
    if (input.venue !== "hyperliquid") return new D(m.tick);
    // Perpetual prices allow five significant figures or any integer.
    return D.max(m.tick, D.min(1, new D(10).pow(p.e - 4)));
  }
  function round(p: InstanceType<typeof D>) {
    const tick = tickAt(p),
      ticks = p.div(tick);
    return (buy ? ticks.floor() : ticks.ceil()).mul(tick);
  }
  let price = round(raw);
  function lots(q: InstanceType<typeof D>) {
    return q.div(m.step).floor().mul(m.step);
  }
  let quantity = lots(new D(input.quantity));
  const open = history.filter(active);
  const crossing = open
    .filter(
      (o) =>
        o.venue === input.venue &&
        o.market === input.market &&
        o.symbol === input.symbol &&
        o.side !== input.side &&
        (buy ? price.gte(o.price) : price.lte(o.price)),
    )
    .sort((a, b) => (buy ? 1 : -1) * new D(a.price).cmp(b.price) || a.created - b.created);
  let reason = "";
  const conflicts = crossing.map((o) => {
    const deducted = policy === "decrement" ? D.min(quantity, o.remaining) : new D(0);
    quantity = quantity.minus(deducted);
    return {
      id: o.id,
      strategy: o.strategy,
      price: o.price,
      remaining: o.remaining,
      state: o.state,
      deducted: deducted.toFixed(),
    };
  });
  quantity = lots(quantity);
  if (crossing.length) {
    if (policy === "reject") reason = "Crosses a registered order";
    else if (policy === "reprice") {
      const boundary = new D(crossing[0].price);
      price = round(buy ? boundary.minus(m.tick) : boundary.plus(m.tick));
      if (!input.maxDeviation || price.minus(raw).abs().gt(input.maxDeviation))
        reason = "Reprice exceeds allowed deviation";
    } else if (crossing.some((o) => o.state !== "open"))
      reason = "Conflicting order still pending or uncertain";
  }
  const notional = price.mul(quantity);
  const since = (start: number) =>
    history.reduce((sum, o) => (o.created >= start ? sum.plus(o.notional) : sum), new D(0));
  const hour = since(now - 3600000),
    day = since(now - (now % 86400000));
  const checks = {
    positive: price.gt(0) && quantity.gt(0),
    minimum: quantity.gte(m.minQty) && notional.gte(m.minValue),
    order: notional.lte(caps.order),
    hour: hour.plus(notional).lte(caps.hour),
    day: day.plus(notional).lte(caps.day),
    open: open.length - (policy === "cancel-resting" ? crossing.length : 0) < caps.open,
  };
  for (const [name, ok] of Object.entries(checks)) if (!reason && !ok) reason = `Failed ${name} check`;
  const action: NonNullable<Intent["policy"]> | "submit" = reason
    ? "reject"
    : crossing.length
      ? policy
      : "submit";
  return {
    input,
    action,
    reason:
      reason ||
      (crossing.length
        ? {
            reject: "Crossing",
            decrement: "Subtract crossing quantities and leave resting orders intact",
            reprice: "Move one tick beyond best conflict",
            "cancel-resting": "Require confirmed cancellation of all conflicts",
          }[policy]
        : "No crossing orders"),
    price: price.toFixed(),
    quantity: quantity.toFixed(),
    notional: notional.toFixed(),
    conflicts,
    checks,
    usage: { hour: hour.toFixed(), day: day.toFixed(), open: open.length },
    caps,
    marketData: m,
  };
}
