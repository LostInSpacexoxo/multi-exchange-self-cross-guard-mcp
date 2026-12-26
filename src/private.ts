import { createHash } from "node:crypto";
import { SpotClient as Htx } from "@siebly/htx-api";
import { RestClient as Hyper } from "@siebly/hyperliquid-api";
import { SpotClient as Kraken } from "@siebly/kraken-api";
import { MainClient as Binance } from "binance";
import { RestClientV2 as Bitget } from "bitget-api";
import { RestClientV5 as Bybit } from "bybit-api";
import { CBAdvancedTradeClient as Coinbase } from "coinbase-api";
import { RestClient as Gate } from "gateio-api";
import { SpotClient as Ku } from "kucoin-api";
import { RestClient as Okx } from "okx-api";
import { assert, D, network, type Order, type Venue } from "./model.js";

function env(v: Venue, s: string) {
  const value = process.env[`${v.toUpperCase()}_${s}`];
  assert(typeof value === "string" && value.trim(), "Missing venue credentials");
  return value;
}
export function credentials(v: Venue) {
  const key = env(v, v === "hyperliquid" ? "ADDRESS" : "KEY");
  const secret = env(v, v === "hyperliquid" ? "PRIVATE_KEY" : "SECRET").replaceAll("\\n", "\n");
  const extra = ["kucoin", "okx", "bitget"].includes(v)
    ? env(v, "PASSPHRASE")
    : v === "htx"
      ? env(v, "ACCOUNT_ID")
      : "";
  return {
    key,
    secret,
    extra,
    owner: createHash("sha256")
      .update(JSON.stringify([v, key, secret, extra]))
      .digest("hex"),
  };
}

// Persist the request identifier before sending. Keep SDK-generated prefixes.
export function clientId(venue: Venue, id: string) {
  const compact = id.replaceAll("-", "");
  switch (venue) {
    case "binance":
      return new Binance({ disableTimeSync: true }, network).generateNewOrderId();
    case "coinbase":
      return new Coinbase({}, network).generateNewOrderId();
    case "htx":
      return new Htx({}, network).generateNewOrderID();
    case "gateio":
      return `t-${compact.slice(0, 24)}`;
    case "hyperliquid":
      return `0x${compact}`;
    case "kraken":
      return undefined;
    default:
      return compact;
  }
}
function integer(x: string) {
  const n = Number(x);
  assert(Number.isSafeInteger(n) && String(n) === x);
  return n;
}
function exact(x: string) {
  const n = Number(x);
  assert(new D(n).eq(x));
  return n;
}
function same(x: unknown, y: string) {
  assert((typeof x === "string" || Number.isSafeInteger(x)) && String(x) === y);
}
type Update = Pick<Order, "state" | "remaining" | "exchangeId">;
export function adapter(
  o: Order,
  auth: ReturnType<typeof credentials>,
): { place(): Promise<Update>; cancel(): Promise<unknown>; read(): Promise<Update> } {
  const { key, secret, extra } = auth;
  const options = { apiKey: key, apiSecret: secret };
  const { venue, symbol, side, price, quantity: size } = o;
  const id = o.exchangeId ?? "";
  const cid = o.clientId;
  // Lookup by client ID is safe only when the exchange echoes that exact ID.
  function identified(received: unknown, echo: unknown, update: Update) {
    if (id) {
      same(received, id);
      return update;
    }
    assert(cid);
    same(echo, cid);
    return { ...update, exchangeId: accepted(received).exchangeId };
  }
  const upper = side === "buy" ? "BUY" : "SELL";
  function accepted(x: unknown, filled = false): Update {
    assert(
      (typeof x === "string" || Number.isSafeInteger(x)) && /^[a-zA-Z0-9_-]{1,96}$/.test(String(x)),
    );
    return { exchangeId: String(x), state: filled ? "filled" : "open", remaining: filled ? "0" : size };
  }
  function status(raw: string | undefined, done?: string | number, left?: string): Update {
    const name = raw?.toLowerCase();
    if (
      name &&
      [
        "cancelled",
        "canceled",
        "partiallyfilledcanceled",
        "partial-canceled",
        "partially_canceled",
      ].includes(name)
    )
      return { state: "cancelled", remaining: "0" };
    if (name && ["expired", "expired_in_match", "deactivated", "rejected", "failed"].includes(name))
      return { state: "rejected", remaining: "0" };
    if (name === "filled" || name === "closed") return { state: "filled", remaining: "0" };
    assert(
      name &&
        [
          "new",
          "open",
          "live",
          "submitted",
          "partiallyfilled",
          "partially_filled",
          "partial_fill",
          "partial-filled",
          "pending",
        ].includes(name),
    );
    const value = left ?? done;
    assert(
      (typeof value === "number" || typeof value === "string") &&
        /^\d+(?:\.\d+)?(?:e-\d+)?$/.test(String(value)),
    );
    const remaining = left !== undefined ? new D(value) : new D(size).minus(value);
    assert(remaining.gt(0) && remaining.lte(o.remaining));
    return { state: o.state === "cancelling" ? "cancelling" : "open", remaining: remaining.toFixed() };
  }
  switch (venue) {
    case "gateio": {
      const c = new Gate(options, network),
        p = { currency_pair: symbol, order_id: id || cid || "" };
      return {
        place: async () =>
          accepted(
            (
              await c.submitSpotOrder({
                currency_pair: symbol,
                account: "spot",
                text: cid,
                side,
                type: "limit",
                amount: size,
                price,
              })
            ).id,
          ),
        cancel: () => c.cancelSpotOrder(p),
        read: async () => {
          const r = await c.getSpotOrder(p);

          same(r.currency_pair, symbol);
          return identified(r.id, r.text, status(r.status, undefined, r.left));
        },
      };
    }
    case "kucoin": {
      const c = new Ku({ ...options, apiPassphrase: extra }, network),
        p = { symbol, orderId: id };
      return {
        place: async () =>
          accepted(
            (await c.submitHFOrder({ clientOid: cid, symbol, side, type: "limit", size, price })).data
              .orderId,
          ),
        cancel: () => c.cancelHFOrder(p),
        read: async () => {
          const r = (
            id
              ? await c.getHFOrderDetailsByOrderId(p)
              : await c.getHFOrderDetailsByClientOid({ symbol, clientOid: cid ?? "" })
          ).data;

          same(r.symbol, symbol);
          assert(typeof r.active === "boolean" && (r.active || typeof r.cancelExist === "boolean"));
          return identified(
            r.id,
            r.clientOid,
            status(r.active ? "open" : r.cancelExist ? "cancelled" : "filled", r.dealSize),
          );
        },
      };
    }
    case "coinbase": {
      const c = new Coinbase(options, network);
      return {
        place: async () => {
          const r = await c.submitOrder({
            product_id: symbol,
            client_order_id: cid,
            side: upper,
            order_configuration: {
              limit_limit_gtc: { base_size: size, limit_price: price, post_only: false },
            },
          });
          assert(r.success);
          return accepted(r.success_response?.order_id);
        },
        cancel: () => c.cancelOrders({ order_ids: [id] }),
        read: async () => {
          const r = (await c.getOrder({ order_id: id })).order;
          same(r.order_id, id);
          same(r.product_id, symbol);
          return status(r.status, r.filled_size);
        },
      };
    }
    case "htx": {
      const c = new Htx(options, network),
        p = { orderId: id };
      return {
        place: async () =>
          accepted(
            (
              await c.submitOrder({
                "account-id": extra,
                "client-order-id": cid,
                symbol,
                type: `${side}-limit`,
                amount: size,
                price,
              })
            ).data,
          ),
        cancel: () => c.cancelOrderById(p),
        read: async () => {
          const r = (id ? await c.getOrder(p) : await c.getOrderByClientId({ clientOrderId: cid ?? "" }))
            .data;

          same(r.symbol, symbol);
          return identified(r.id, r["client-order-id"], status(r.state, r["field-amount"]));
        },
      };
    }
    case "hyperliquid": {
      const c = new Hyper({ privateKey: secret, accountAddress: key }, network);
      return {
        place: async () => {
          const r = await c.submitLimitOrder({ clientOrderId: cid, symbol, side, price, size });
          assert(r.status === "ok");
          const s = r.response.data.statuses[0];
          assert(!("error" in s));
          return "filled" in s ? accepted(s.filled.oid, true) : accepted(s.resting.oid);
        },
        cancel: () => c.cancelOrders({ cancels: [{ a: symbol, o: integer(id) }] }),
        read: async () => {
          const r = await c.getOrderStatus({ user: key, oid: id || cid || "" });
          assert(r.status === "order");

          same(r.order.order.coin, symbol);
          return identified(
            r.order.order.oid,
            r.order.order.cloid,
            status(r.order.status, undefined, r.order.order.sz),
          );
        },
      };
    }
    case "kraken": {
      const c = new Kraken(options, network),
        p = { txid: id };
      return {
        place: async () =>
          accepted(
            (await c.submitOrder({ pair: symbol, type: side, ordertype: "limit", volume: size, price }))
              .result.txid?.[0],
          ),
        cancel: () => c.cancelOrder(p),
        read: async () => {
          const r = (await c.getOrders(p)).result[id];
          return status(r.status, r.vol_exec);
        },
      };
    }
    case "binance": {
      const c = new Binance({ api_key: key, api_secret: secret, disableTimeSync: true }, network);
      return {
        place: async () =>
          accepted(
            (
              await c.submitNewOrder({
                symbol,
                side: upper,
                type: "LIMIT",
                timeInForce: "GTC",
                newClientOrderId: cid,
                quantity: exact(size),
                price: exact(price),
              })
            ).orderId,
          ),
        cancel: () => c.cancelOrder({ symbol, orderId: integer(id) }),
        read: async () => {
          const r = await c.getOrder(
            id ? { symbol, orderId: integer(id) } : { symbol, origClientOrderId: cid },
          );

          same(r.symbol, symbol);
          return identified(r.orderId, r.clientOrderId, status(r.status, r.executedQty));
        },
      };
    }
    case "bybit": {
      const c = new Bybit({ key, secret }, network),
        p = { category: "spot" as const, symbol, orderId: id };
      return {
        place: async () => {
          const r = await c.submitOrder({
            category: "spot",
            symbol,
            side: side === "buy" ? "Buy" : "Sell",
            orderType: "Limit",
            qty: size,
            orderLinkId: cid,
            price,
          });
          assert(r.retCode === 0);
          return accepted(r.result.orderId);
        },
        cancel: () => c.cancelOrder(p),
        read: async () => {
          const data = await c.getHistoricOrders(
            id ? p : { category: "spot", symbol, orderLinkId: cid },
          );
          assert(data.retCode === 0);
          const r = data.result.list[0];

          same(r.symbol, symbol);
          return identified(r.orderId, r.orderLinkId, status(r.orderStatus, r.cumExecQty));
        },
      };
    }
    case "okx": {
      const c = new Okx({ ...options, apiPass: extra }, network),
        p = { instId: symbol, ordId: id };
      return {
        place: async () => {
          const [r] = await c.submitOrder({
            instId: symbol,
            tdMode: "cash",
            clOrdId: cid,
            side,
            ordType: "limit",
            sz: size,
            px: price,
          });
          assert(r.sCode === "0");
          return accepted(r.ordId);
        },
        cancel: () => c.cancelOrder(p),
        read: async () => {
          const [r] = await c.getOrderDetails(id ? p : { instId: symbol, clOrdId: cid });

          same(r.instId, symbol);
          return identified(r.ordId, r.clOrdId, status(r.state, r.accFillSz));
        },
      };
    }
    case "bitget": {
      const c = new Bitget({ ...options, apiPass: extra }, network),
        p = { symbol, orderId: id };
      return {
        place: async () =>
          accepted(
            (
              await c.spotSubmitOrder({
                clientOid: cid,
                symbol,
                side,
                orderType: "limit",
                force: "gtc",
                price,
                size,
              })
            ).data.orderId,
          ),
        cancel: () => c.spotCancelOrder(p),
        read: async () => {
          const [r] = (await c.getSpotOrder(id ? { orderId: id } : { clientOid: cid })).data;

          same(r.symbol, symbol);
          return identified(r.orderId, r.clientOid, status(r.status, r.baseVolume));
        },
      };
    }
  }
}
