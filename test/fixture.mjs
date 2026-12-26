import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
export function fakeEnv(venue) {
  const name = venue.toUpperCase();
  const fake = () => randomBytes(32).toString("base64");
  const secret =
    venue === "coinbase"
      ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
          format: "pem",
          type: "sec1",
        })
      : fake();
  return {
    [`${name}_KEY`]: venue === "coinbase" ? "organizations/mock/apiKeys/mock" : fake(),
    [`${name}_SECRET`]: secret,
    [`${name}_PASSPHRASE`]: fake(),
    [`${name}_ACCOUNT_ID`]: "123",
    [`${name}_PRIVATE_KEY`]: `0x${randomBytes(32).toString("hex")}`,
    [`${name}_ADDRESS`]: `0x${randomBytes(20).toString("hex")}`,
  };
}
export async function fixture() {
  const calls = [];
  const state = { calls, age: 0, status: "NEW", filled: "0", count: 0 };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = req.url.split("?")[0];
    const data = body.startsWith("{") ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body));
    const query = Object.fromEntries(new URLSearchParams(req.url.split("?")[1]));
    const call = {
      host: req.headers["x-fixture-host"],
      headers: req.headers,
      path,
      method: req.method,
      data,
      query,
    };
    calls.push(call);
    const result = response(call, state);
    if (result === undefined || state.fail?.(call)) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.env.MOCK_PORT = String(server.address().port);
  return Object.assign(state, {
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  });
}
function response({ path: p, data, method, query }, state) {
  const ts = Date.now() - state.age,
    bids = [["99", "2"]],
    asks = [["101", "3"]],
    symbol = "BTCUSDT",
    instId = "BTC-USDT",
    currency_pair = "BTC_USDT",
    product_id = "BTC-USD";
  const book = { bids, asks, ts, time: ts };
  const ku = (data) => ({ code: "200000", data });
  const ok = (data) => ({ code: "0", msg: "", data: [data] });
  const bg = (value) => ({ code: "00000", data: value });
  const by = (value) => ({ retCode: 0, result: value, time: ts });
  const kr = (result) => ({ error: [], result });
  const hx = (value) => ({ status: "ok", ts, ...value });
  switch (p) {
    case "/api/v4/spot/orders/123":
      return { id: "123", currency_pair, status: "open", left: "0.2" };
    case "/api/v1/hf/orders/123":
      return ku({ id: "123", symbol: instId, active: true, dealSize: "0.1" });
    case "/api/v3/brokerage/orders/batch_cancel":
      return { results: [{ success: true, order_id: "123" }] };
    case "/api/v3/brokerage/orders/historical/123":
      return { order: { order_id: "123", product_id, status: "OPEN", filled_size: "0.1" } };
    case "/v1/order/orders/123/submitcancel":
      return hx({ data: "123" });
    case "/v1/order/orders/123":
      return hx({
        data: { id: 123, symbol: "btcusdt", state: "partial-filled", "field-amount": "0.1" },
      });
    case "/0/private/CancelOrder":
      return kr({ count: 1 });
    case "/0/private/QueryOrders":
      return kr({ 123: { status: "open", vol_exec: "0.1" } });
    case "/v5/order/cancel":
      return by({ orderId: "123" });
    case "/v5/order/history":
      return by({
        list: [{ symbol, orderId: "123", orderStatus: "PartiallyFilled", cumExecQty: "0.1" }],
      });
    case "/api/v5/trade/cancel-order":
      return ok({ sCode: "0", ordId: "123" });
    case "/api/v2/spot/trade/cancel-order":
      return bg({ orderId: "123" });
    case "/api/v2/spot/trade/orderInfo":
      return bg([{ orderId: "123", symbol, status: "partially_filled", baseVolume: "0.1" }]);

    case "/api/v4/spot/tickers":
      return [{ last: "100", currency_pair }];
    case "/api/v4/spot/order_book":
      return { ...book, current: ts, update: ts };
    case "/api/v4/spot/currency_pairs/BTC_USDT":
      return {
        id: currency_pair,
        trade_status: "tradable",
        precision: 2,
        amount_precision: 3,
        min_quote_amount: "5",
      };
    case "/api/v4/spot/orders":
      return { id: "123" };
    case "/api/v1/market/orderbook/level1":
      return ku({ price: "100", time: ts });
    case "/api/v1/market/orderbook/level2_20":
      return ku(book);
    case "/api/v2/symbols/BTC-USDT":
      return ku({
        symbol: instId,
        enableTrading: true,
        priceIncrement: "0.01",
        baseIncrement: "0.001",
        baseMinSize: "0.001",
        minFunds: "5",
      });
    case "/api/v1/hf/orders":
      return ku({ orderId: "123" });
    case "/api/v3/brokerage/market/products/BTC-USD":
      return {
        product_id,
        price: "100",
        status: "online",
        price_increment: "0.01",
        base_increment: "0.001",
        base_min_size: "0.001",
        quote_min_size: "5",
      };
    case "/api/v3/brokerage/market/product_book":
      return {
        pricebook: {
          product_id,
          bids: [{ price: "99", size: "2" }],
          asks: [{ price: "101", size: "3" }],
          time: new Date(ts).toISOString(),
        },
      };
    case "/api/v3/brokerage/orders":
      return { success: true, success_response: { order_id: "123" } };
    case "/market/detail/merged":
      return hx({ tick: { close: 100 } });
    case "/market/depth":
      return hx({ tick: book });
    case "/v1/settings/common/market-symbols":
      return hx({ data: [{ symbol: "btcusdt", state: "online", pp: 2, ap: 3, minov: 5 }] });
    case "/v1/order/orders/place":
      return hx({ data: "123" });
    case "/info":
      return {
        allMids: { BTC: "100" },
        l2Book: { coin: "BTC", time: ts, levels: [[{ px: "99", sz: "2" }], [{ px: "101", sz: "3" }]] },
        meta: { universe: [{ name: "BTC", szDecimals: 3, maxLeverage: 10 }] },
        spotMeta: { tokens: [], universe: [] },
        allPerpMetas: [{ universe: [{ name: "BTC", szDecimals: 3, maxLeverage: 10 }] }],
        perpDexs: [null],
        maxBuilderFee: 100,
        orderStatus: {
          status: "order",
          order: { status: "open", order: { oid: 123, coin: "BTC", sz: "0.2" } },
        },
      }[data.type];
    case "/exchange":
      return {
        status: "ok",
        response:
          data.action.type === "order"
            ? { type: "order", data: { statuses: [{ resting: { oid: 123 } }] } }
            : { type: "default" },
      };
    case "/0/public/Ticker":
      return kr({ XXBTZUSD: { c: ["100"] } });
    case "/0/public/Depth":
      return kr({ XXBTZUSD: book });
    case "/0/public/AssetPairs":
      return kr({
        XXBTZUSD: {
          altname: "XBTUSD",
          status: "online",
          quote: "ZUSD",
          tick_size: "0.01",
          lot_decimals: 3,
          ordermin: "0.001",
          costmin: "5",
        },
      });
    case "/0/private/AddOrder":
      return kr({ txid: ["123"] });
    case "/api/v3/ticker/price":
      return { symbol, price: "100" };
    case "/api/v3/depth":
      return book;
    case "/api/v3/exchangeInfo":
      return {
        symbols: [
          {
            symbol,
            status: "TRADING",
            quoteAsset: "USDT",
            filters: [
              { filterType: "LOT_SIZE", minQty: "0.001", stepSize: "0.001" },
              { filterType: "PRICE_FILTER", tickSize: "0.01" },
              { filterType: "NOTIONAL", minNotional: "5" },
            ],
          },
        ],
      };
    case "/api/v3/order":
      return {
        symbol,
        orderId: method === "POST" ? ++state.count : Number(query.orderId ?? state.count),
        clientOrderId: state.echo ? query.origClientOrderId : undefined,
        status: state.status,
        executedQty: state.filled,
      };
    case "/v5/market/tickers":
      return by({ list: [{ symbol, lastPrice: "100" }] });
    case "/v5/market/orderbook":
      return by({ s: symbol, b: bids, a: asks, ts });
    case "/v5/market/instruments-info":
      return by({
        list: [
          {
            symbol,
            status: "Trading",
            priceFilter: { tickSize: "0.01" },
            lotSizeFilter: { basePrecision: "0.001", minOrderQty: "0.001", minOrderAmt: "5" },
          },
        ],
      });
    case "/v5/order/create":
      return by({ orderId: "123" });
    case "/api/v5/market/ticker":
      return ok({ instId, last: "100", ts });
    case "/api/v5/market/books":
      return ok(book);
    case "/api/v5/public/instruments":
      return ok({ instId, state: "live", tickSz: "0.01", lotSz: "0.001", minSz: "0.001" });
    case "/api/v5/trade/order":
      return ok({ sCode: "0", ordId: "123", instId, state: "partially_filled", accFillSz: "0.1" });
    case "/api/v2/spot/market/tickers":
      return bg([{ symbol, lastPr: "100", ts }]);
    case "/api/v2/spot/market/orderbook":
      return bg(book);
    case "/api/v2/spot/public/symbols":
      return bg([
        {
          symbol,
          status: "online",
          pricePrecision: "2",
          quantityPrecision: "3",
          minTradeAmount: "0.001",
          minTradeUSDT: "5",
        },
      ]);
    case "/api/v2/spot/trade/place-order":
      return bg({ orderId: "123" });
  }
}
