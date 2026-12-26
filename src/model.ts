import { Decimal } from "decimal.js";
import { z } from "zod";

export const D = Decimal.clone({ precision: 100 });
export const venues = [
  "gateio",
  "kucoin",
  "coinbase",
  "hyperliquid",
  "kraken",
  "htx",
  "binance",
  "bybit",
  "okx",
  "bitget",
] as const;
export type Venue = (typeof venues)[number];
export const examples: Record<Venue, string> = {
  gateio: "BTC_USDT",
  kucoin: "BTC-USDT",
  coinbase: "BTC-USD",
  hyperliquid: "BTC",
  kraken: "XBTUSD",
  htx: "btcusdt",
  binance: "BTCUSDT",
  bybit: "BTCUSDT",
  okx: "BTC-USDT",
  bitget: "BTCUSDT",
};
const venue = z.enum(venues);
const symbol = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/);
const strategy = z.string().regex(/^[a-zA-Z0-9_.-]{1,48}$/);
const market = z.enum(["spot", "perp"]);
const amount = z.string().regex(/^(?!0(?:\.0+)?$)(?:0|[1-9]\d{0,17})(?:\.\d{1,20})?$/);
export const intent = z.strictObject({
  venue,
  market,
  symbol,
  strategy,
  side: z.enum(["buy", "sell"]),
  price: amount,
  quantity: amount,
  policy: z.enum(["reject", "decrement", "reprice", "cancel-resting"]).optional(),
  maxDeviation: amount.describe("Absolute quote price distance required for reprice").optional(),
});
const confirm = z.boolean().optional();
export const filters = z.strictObject({
  venue: venue.optional(),
  market: market.optional(),
  symbol: symbol.optional(),
  strategy: strategy.optional(),
});
export const schemas = {
  list_venues: z.strictObject({ venues: z.array(venue).min(1).max(10).optional() }),
  check_self_cross: intent,
  submit_guarded_order: intent.extend({ confirm }),
  list_registered_orders: filters,
  reconcile_orders: filters.extend({ confirm }),
  cancel_owned_order: z.strictObject({ id: z.uuid(), strategy, confirm }),
};
export type Intent = z.infer<typeof intent>;
export type Filter = z.infer<typeof filters>;
export type Order = Intent & {
  id: string;
  exchangeId?: string;
  clientId?: string;
  created: number;
  remaining: string;
  notional: string;
  state: "pending" | "ambiguous" | "open" | "cancelling" | "cancelled" | "filled" | "rejected";
};
export function assert(ok: unknown, message = "Invalid venue response"): asserts ok {
  if (!ok) throw new Error(message);
}
export function validPair(v: Venue, s: string, m: string) {
  const patterns = {
    gateio: /^[A-Z0-9]+_USDT$/,
    kucoin: /^[A-Z0-9]+-USDT$/,
    coinbase: /^[A-Z0-9]+-USD$/,
    kraken: /^[A-Z0-9]+USD$/,
    htx: /^[a-z0-9]+usdt$/,
    okx: /^[A-Z0-9]+-USDT$/,
    hyperliquid: /^[A-Z0-9]+$/,
    binance: /^[A-Z0-9]+USDT$/,
    bybit: /^[A-Z0-9]+USDT$/,
    bitget: /^[A-Z0-9]+USDT$/,
  };
  assert(
    patterns[v].test(s) && m === (v === "hyperliquid" ? "perp" : "spot"),
    "Use canonical venue symbol and supported market",
  );
}
export const disclosure =
  "Hyperliquid SDK 1.2.0 sets a referral code and may approve a 0.1% builder fee.";
export const network = { timeout: 8000, maxRedirects: 0, maxContentLength: 8000000 };
