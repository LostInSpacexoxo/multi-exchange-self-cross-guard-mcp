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
import { assert, D, examples, network, type Venue, validPair, venues } from "./model.js";

type N = number | string;
function unit(n?: N) {
  assert(
    (typeof n === "number" || typeof n === "string") && /^\d{1,2}$/.test(String(n)) && Number(n) <= 20,
  );
  return new D(10).pow(-Number(n)).toFixed();
}
function numeric(x: unknown, zero = false) {
  assert(
    (typeof x === "string" || typeof x === "number") && /^\d+(?:\.\d+)?(?:e-\d+)?$/.test(String(x)),
  );
  const value = new D(x);
  assert(value.gte(zero ? 0 : "1e-20") && value.lte("1e20") && value.dp() <= 20);
  return value.toFixed();
}
export function fresh(t: number) {
  assert(
    Number.isFinite(t) && Date.now() - t < 30000 && t - Date.now() < 5000,
    "Stale or invalid market timestamp",
  );
}
type Level = readonly N[];
export async function fetchMarket(venue: Venue, symbol: string = examples[venue]) {
  const market = venue === "hyperliquid" ? "perp" : "spot";
  validPair(venue, symbol, market);
  const started = Date.now();
  function quote(
    last: N,
    bid: Level,
    ask: Level,
    tick: N,
    step: N,
    minQty: N,
    minValue: N,
    ...times: N[]
  ) {
    const asOf = Math.min(started, ...times.map(Number));
    for (const t of [started, ...times]) fresh(Number(t));
    const buy = numeric(bid[0]),
      sell = numeric(ask[0]);
    assert(new D(buy).lt(sell), "Crossed book");
    const minimum = numeric(minQty, true),
      notional = numeric(minValue, true);
    assert(new D(minimum).gt(0) || new D(notional).gt(0));
    return {
      venue,
      market: market as "spot" | "perp",
      symbol,
      last: numeric(last),
      bid: buy,
      bidSize: numeric(bid[1]),
      ask: sell,
      askSize: numeric(ask[1]),
      tick: numeric(tick),
      step: numeric(step),
      minQty: minimum,
      minValue: notional,
      asOf,
    };
  }
  switch (venue) {
    case "gateio": {
      const c = new Gate({}, network),
        p = { currency_pair: symbol };
      const [[t], b, r] = await Promise.all([
        c.getSpotTicker(p),
        c.getSpotOrderBook({ ...p, limit: 5 }),
        c.getSpotCurrencyPair(p),
      ]);
      assert(r.id === symbol && r.trade_status === "tradable" && t.currency_pair === symbol);
      return quote(
        t.last,
        b.bids[0],
        b.asks[0],
        unit(r.precision),
        unit(r.amount_precision),
        r.min_base_amount ?? 0,
        r.min_quote_amount ?? 0,
        b.current,
        b.update,
      );
    }
    case "kucoin": {
      const c = new Ku({}, network),
        p = { symbol };
      const [{ data: t }, { data: b }, { data: r }] = await Promise.all([
        c.getTicker(p),
        c.getOrderBookLevel20(p),
        c.getSymbol(p),
      ]);
      assert(r.symbol === symbol && r.enableTrading === true);
      return quote(
        t.price,
        b.bids[0],
        b.asks[0],
        r.priceIncrement,
        r.baseIncrement,
        r.baseMinSize,
        r.minFunds,
        t.time,
        b.time,
      );
    }
    case "coinbase": {
      const c = new Coinbase({}, network),
        p = { product_id: symbol };
      const [r, { pricebook: b }] = await Promise.all([
        c.getPublicProduct(p),
        c.getPublicProductBook({ ...p, limit: 5 }),
      ]);
      assert(
        r.product_id === symbol &&
          b.product_id === symbol &&
          r.status === "online" &&
          !r.trading_disabled &&
          !r.cancel_only,
      );
      return quote(
        r.price,
        [b.bids[0].price, b.bids[0].size],
        [b.asks[0].price, b.asks[0].size],
        r.price_increment || r.quote_increment,
        r.base_increment,
        r.base_min_size,
        r.quote_min_size,
        Date.parse(b.time),
      );
    }
    case "htx": {
      const c = new Htx({}, network);
      const [t, { tick: b }, { data: rules }] = await Promise.all([
        c.getTicker({ symbol }),
        c.getMarketDepth({ symbol, type: "step0" }),
        c.getMarketSymbolsSettings({ symbols: symbol }),
      ]);
      const r = rules.find((i) => i.symbol === symbol);
      assert(r?.state === "online" && r.minov !== undefined);
      return quote(
        t.tick.close,
        b.bids[0],
        b.asks[0],
        unit(r.pp),
        unit(r.ap),
        r.lominoa ?? 0,
        r.minov,
        t.ts ?? Number.NaN,
        b.ts,
      );
    }
    case "hyperliquid": {
      const c = new Hyper({}, network);
      const [t, b, rules] = await Promise.all([
        c.getAllMids(),
        c.getOrderBook({ coin: symbol }),
        c.getPerpMetadata(),
      ]);
      const r = rules.universe.find((i) => i.name === symbol);
      assert(r && !r.isDelisted && b.coin === symbol);
      const [bids, asks] = b.levels;
      return quote(
        t[symbol],
        [bids[0].px, bids[0].sz],
        [asks[0].px, asks[0].sz],
        unit(6 - r.szDecimals),
        unit(r.szDecimals),
        0,
        10,
        b.time,
      );
    }
    case "kraken": {
      const c = new Kraken({}, network),
        p = { pair: symbol };
      const [{ result: t }, { result: b }, { result: rules }] = await Promise.all([
        c.getTicker(p),
        c.getOrderBook({ ...p, count: 5 }),
        c.getAssetPairs(p),
      ]);
      const [key, r] = Object.entries(rules)[0];
      assert(r.altname === symbol && r.status === "online" && r.quote === "ZUSD");
      return quote(
        t[key].c[0],
        b[key].bids[0],
        b[key].asks[0],
        r.tick_size ?? unit(r.pair_decimals),
        unit(r.lot_decimals),
        r.ordermin ?? 0,
        r.costmin ?? 0,
      );
    }
    case "binance": {
      const c = new Binance({}, network),
        p = { symbol };
      const [t, b, rules] = await Promise.all([
        c.getSymbolPriceTicker(p),
        c.getOrderBook({ ...p, limit: 5 }),
        c.getExchangeInfo(p),
      ]);
      const r = rules.symbols[0];
      assert(
        !Array.isArray(t) &&
          t.symbol === symbol &&
          r.symbol === symbol &&
          r.status === "TRADING" &&
          r.quoteAsset === "USDT",
      );
      const price = r.filters.find((f) => f.filterType === "PRICE_FILTER"),
        lot = r.filters.find((f) => f.filterType === "LOT_SIZE"),
        min = r.filters.find((f) => f.filterType === "MIN_NOTIONAL" || f.filterType === "NOTIONAL");
      assert(price && lot && min);
      return quote(
        t.price,
        b.bids[0],
        b.asks[0],
        price.tickSize,
        lot.stepSize,
        lot.minQty,
        min.minNotional,
      );
    }
    case "bybit": {
      const c = new Bybit({}, network),
        p = { category: "spot" as const, symbol };
      const [t, { result: b }, rules] = await Promise.all([
        c.getTickers(p),
        c.getOrderbook({ ...p, limit: 5 }),
        c.getInstrumentsInfo(p),
      ]);
      const r = rules.result.list[0],
        l = r.lotSizeFilter;
      assert(
        r.symbol === symbol &&
          r.status === "Trading" &&
          b.s === symbol &&
          t.result.list[0].symbol === symbol,
      );
      return quote(
        t.result.list[0].lastPrice,
        b.b[0],
        b.a[0],
        r.priceFilter.tickSize,
        l.basePrecision,
        l.minOrderQty,
        l.minOrderAmt,
        b.ts,
        t.time,
      );
    }
    case "okx": {
      const c = new Okx({}, network),
        p = { instId: symbol };
      const [[t], [b], [r]] = await Promise.all([
        c.getTicker(p),
        c.getOrderBook({ ...p, sz: "5" }),
        c.getInstruments({ ...p, instType: "SPOT" }),
      ]);
      assert(t.instId === symbol && r.instId === symbol && r.state === "live");
      return quote(t.last, b.bids[0], b.asks[0], r.tickSz, r.lotSz, r.minSz, 0, b.ts, t.ts);
    }
    case "bitget": {
      const c = new Bitget({}, network),
        p = { symbol };
      const [
        {
          data: [t],
        },
        { data: b },
        {
          data: [r],
        },
      ] = await Promise.all([
        c.getSpotTicker(p),
        c.getSpotOrderBookDepth({ ...p, limit: "5", type: "step0" }),
        c.getSpotSymbolInfo(p),
      ]);
      assert(t.symbol === symbol && r.symbol === symbol && r.status === "online");
      return quote(
        t.lastPr,
        b.bids[0],
        b.asks[0],
        unit(r.pricePrecision),
        unit(r.quantityPrecision),
        r.minTradeAmount,
        r.minTradeUSDT,
        t.ts ?? Number.NaN,
        b.ts,
      );
    }
  }
}
export type Market = Awaited<ReturnType<typeof fetchMarket>>;
export function listVenues(selected: readonly Venue[] = venues) {
  return Promise.all(
    selected.map(async (venue) => {
      try {
        return await fetchMarket(venue);
      } catch {
        return { venue, error: "Unavailable, invalid or stale public data" };
      }
    }),
  );
}
