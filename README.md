# multi-exchange-self-cross-guard-mcp

```sh
npm install multi-exchange-self-cross-guard-mcp
npx -y multi-exchange-self-cross-guard-mcp list-venues
```

From GitHub, use `npm install github:LostInSpacexoxo/multi-exchange-self-cross-guard-mcp`. The npm commands assume publication. To use a checkout immediately, run `npm ci` and replace `npx -y multi-exchange-self-cross-guard-mcp` with `node dist/cli.js`. Requires Node.js 24 or newer.

**Hyperliquid fee disclosure** — `@siebly/hyperliquid-api` 1.2.0 sets a referral code and may approve a **0.1% builder fee**. The SDK can send additional signed actions for referral and approval. Review those effects before enabling live access.

This gateway checks limit orders against other orders recorded in a shared local SQLite journal. It runs as a CLI, typed ESM library or MCP server. Public reads need no keys. **Dry-run is the default** and records simulated orders so a second strategy can detect them. There is no simulated matching engine. No telemetry or postinstall scripts.

## Try two strategies

Use a fresh simulation journal for this shell. These commands fetch public data and make no private requests. All commands accept one JSON object. Prices and quantities are positive decimal strings in quote units per base unit and base units respectively.

```sh
export GUARD_DB="$(mktemp -d)/orders.sqlite"
npx -y multi-exchange-self-cross-guard-mcp list-venues '{"venues":["binance"]}'
npx -y multi-exchange-self-cross-guard-mcp submit '{"venue":"binance","market":"spot","symbol":"BTCUSDT","strategy":"maker","side":"sell","price":"49314.3","quantity":"0.001013904689"}'
npx -y multi-exchange-self-cross-guard-mcp check '{"venue":"binance","market":"spot","symbol":"BTCUSDT","strategy":"taker","side":"buy","price":"49314.3","quantity":"0.001013904689"}'
npx -y multi-exchange-self-cross-guard-mcp check '{"venue":"binance","market":"spot","symbol":"BTCUSDT","strategy":"taker","side":"buy","price":"49314.3","quantity":"0.001013904689","policy":"reprice","maxDeviation":"0.02"}'
npx -y multi-exchange-self-cross-guard-mcp list '{"strategy":"maker"}'
npx -y multi-exchange-self-cross-guard-mcp reconcile
```

To cancel the simulated sell, take the local UUID from `list`. This shell example extracts it with Node.js.

```sh
id=$(npx -y multi-exchange-self-cross-guard-mcp list '{"strategy":"maker"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).orders[0].id')
npx -y multi-exchange-self-cross-guard-mcp cancel-owned "{\"id\":\"$id\",\"strategy\":\"maker\"}"
```

### Recorded public-data experiment

Both MCP transports returned valid data from all ten venues during the [keyless run](docs/test-report.md). The gateway registered a simulated sell, rejected an equal-price buy, previewed a buy one tick lower, cancelled the sell and cleared the original buy for submission. The report includes all tool call requests and responses. Here is the stdio collision request and its actual `result.structuredContent`, formatted for readability. Prices and local IDs will vary.

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "tools/call",
  "params": {
    "name": "check_self_cross",
    "arguments": {
      "venue": "binance",
      "market": "spot",
      "symbol": "BTCUSDT",
      "price": "49314.3",
      "quantity": "0.001013904689",
      "strategy": "taker",
      "side": "buy"
    }
  }
}
```

```json
{
  "mode": "dry-run",
  "input": {
    "venue": "binance",
    "market": "spot",
    "symbol": "BTCUSDT",
    "strategy": "taker",
    "side": "buy",
    "price": "49314.3",
    "quantity": "0.001013904689"
  },
  "action": "reject",
  "reason": "Crosses a registered order",
  "price": "49314.3",
  "quantity": "0.00101",
  "notional": "49.807443",
  "conflicts": [
    {
      "id": "2d7c6493-8c36-4748-a838-26328ab5f230",
      "strategy": "maker",
      "price": "49314.3",
      "remaining": "0.00101",
      "state": "open",
      "deducted": "0"
    }
  ],
  "checks": {
    "positive": true,
    "minimum": true,
    "order": true,
    "hour": true,
    "day": true,
    "open": true
  },
  "usage": {
    "hour": "49.807443",
    "day": "49.807443",
    "open": 1
  },
  "caps": {
    "order": 100,
    "hour": 250,
    "day": 500,
    "open": 3
  },
  "marketData": {
    "venue": "binance",
    "market": "spot",
    "symbol": "BTCUSDT",
    "last": "49314.31",
    "bid": "49314.3",
    "bidSize": "3.97657",
    "ask": "49314.31",
    "askSize": "4.97393",
    "tick": "0.01",
    "step": "0.00001",
    "minQty": "0.00001",
    "minValue": "5",
    "asOf": 1798326736876
  }
}
```

## Decisions and limits

A buy crosses at or above a resting sell. A sell crosses at or below a resting buy. Opposite orders in the same venue, market and canonical symbol count, including those from the same strategy. Decimal arithmetic rounds buys down, sells up and quantities down. The result includes every conflict in best-price then insertion order, the rounded plan, notional, limits, usage and market snapshot.

| Policy | Behavior |
| --- | --- |
| `reject` | Default. Refuse the full incoming order on any conflict. |
| `decrement` | Deduct each crossing remaining quantity in priority order, floor the remainder to lots and reject zero or below-minimum results. Resting orders remain unchanged. **A positive remainder keeps its limit and can still match those orders on the venue.** Use reject or reprice when you need price separation. |
| `cancel-resting` | Check ownership of the full conflict set, request cancellations in order, then poll status. Recheck conflicts, freshness and caps under lock before placing. A fill, timeout, unconfirmed cancellation or new conflict stops the sequence. Earlier cancellations stay effective. |
| `reprice` | Move just beyond the most competitive conflict. Supply `maxDeviation` as an absolute quote amount from the original price. Reject an excessive adjustment. |

- A check is a preview. Submission always checks again. SQLite `BEGIN IMMEDIATE` serializes decisions and reservations across processes sharing the same file. A pending record commits before a private placement. No lock is held during network calls.
- Use one trusted local file for all participating strategies. The default is `~/.self-cross-guard/orders.sqlite`. Protect it and its parent directory. Different files, other gateways and orders submitted elsewhere are outside the guard. Strategy names identify local owners and are supplied by trusted callers.
- Dry and live records use separate namespaces. Each applies caps across venues and strategies of **100 per order, 250 per rolling hour, 500 per UTC day and three active orders**. USDT is counted at one USD. Limits use rounded limit-price notional and omit fees. Cancellations and fills do not refund window usage.
- `pending`, `ambiguous`, `open` and `cancelling` consume slots. Reconcile explicitly to refresh partial fills and terminal states. No background worker retries orders. On an uncertain result inspect `order.state` and `unresolved` before taking further action. Reconciliation can recover by echoed client ID except on Coinbase and Kraken, where it requires an exchange ID. Unknown outcomes stay reserved. Verify them directly with the venue before further trading.
- The gateway validates instrument availability, tick and lot sizes, minimums, positive top levels and an uncrossed book. It rejects data aged 30 seconds or more and timestamps over five seconds ahead. For endpoints without snapshot timestamps, freshness uses local request start time. Kraken and Binance snapshots therefore cannot prove source age. Hyperliquid uses mid price and adds its five-significant-figure rule with the integer exception. Public errors are isolated per venue. Venues may enforce additional limits.

## MCP configuration

Start with `npx -y multi-exchange-self-cross-guard-mcp` for stdio. Only JSON-RPC goes to stdout in server mode.

**Claude Code**

```sh
claude mcp add --transport stdio self-cross -- npx -y multi-exchange-self-cross-guard-mcp
```

**Claude Desktop** in `claude_desktop_config.json` or **Cursor** in `.cursor/mcp.json`

```json
{
  "mcpServers": {
    "self-cross": {
      "command": "npx",
      "args": ["-y", "multi-exchange-self-cross-guard-mcp"]
    }
  }
}
```

**Codex** in `~/.codex/config.toml`

```toml
[mcp_servers.self-cross]
command = "npx"
args = ["-y", "multi-exchange-self-cross-guard-mcp"]
```

**Streamable HTTP**

```sh
npx -y multi-exchange-self-cross-guard-mcp serve --http --host 127.0.0.1 --port 8787
```

POST JSON-RPC to `http://127.0.0.1:8787/mcp` with `Content-Type: application/json` and `Accept: application/json, text/event-stream`. The stateless transport returns JSON. It validates Host and any Origin against the listening authority. For a wildcard bind set `GUARD_HTTP_AUTHORITY` to the expected host and port. Use a trusted TLS proxy for remote access and preserve matching headers. Non-loopback binding requires `GUARD_HTTP_TOKEN`. When set, every request requires that bearer token, including on loopback. Keep stdin open. EOF, SIGINT and SIGTERM initiate shutdown. The input limit is 64 KiB.

| Tool | CLI | Arguments |
| --- | --- | --- |
| `list_venues` | `list-venues` | Optional `venues` array. Reads the reference symbols below. |
| `check_self_cross` | `check` | Order object as shown above. No reservation. |
| `submit_guarded_order` | `submit` | Order object and live confirmation when applicable. |
| `list_registered_orders` | `list` | Optional filters by venue, market, symbol and strategy. Includes closed history. |
| `reconcile_orders` | `reconcile` | Same filters. Updates active records. |
| `cancel_owned_order` | `cancel-owned` | Local `id` and matching `strategy`. |

### Live controls

CLI operations require `--live` and private operations also require `--confirm`. Start an MCP server with `--live` and pass `"confirm":true` on each submission, cancellation or reconciliation. Live operations can spend funds and cancel orders. Only grant access to trusted clients. Credentials come exclusively from the environment. Rotation changes the journal fingerprint and blocks old-order cancellation with the new credentials.

Use the uppercase venue name followed by `_KEY` and `_SECRET`. KuCoin, OKX and Bitget also require `_PASSPHRASE`. HTX needs `HTX_ACCOUNT_ID`. Coinbase uses an API key name and PEM signing key in `COINBASE_SECRET`. Kraken expects a base64 secret. Hyperliquid uses `HYPERLIQUID_ADDRESS` and `HYPERLIQUID_PRIVATE_KEY` instead. Never pass credentials in arguments.

## Typed ESM

```ts
import { Gateway, fetchMarket, type Intent } from "multi-exchange-self-cross-guard-mcp"

const guard = new Gateway()
try {
  const market = await fetchMarket("binance")
  const order: Intent = {
    venue: "binance", market: "spot", symbol: market.symbol,
    side: "buy", strategy: "A", price: market.bid, quantity: "0.001"
  }
  console.log(await guard.checkSelfCross(order))
  console.log(await guard.submitGuardedOrder(order))
  console.log(guard.listRegisteredOrders({ strategy: "A" }))
} finally {
  guard.close()
}
```

The library equivalent of live startup is `new Gateway({ live: true })`. Each private method also needs `confirm: true`. Exports include `listVenues`, `venues`, `examples`, `caps`, `disclosure` and typed orders, markets and filters.

## SDKs and attribution

This project uses the Siebly SDKs because their TypeScript request types and built-in signing make exchange integration easy. The gateway calls their REST clients directly. The table shows the signed placement attribution observed at the local HTTP fixture. Use native symbol formatting, with USD on Coinbase and Kraken, USDT on other spot venues, and USD perpetuals on Hyperliquid.

| Venue | Reference market | SDK and source | Observed attribution |
| --- | --- | --- | --- |
| gateio | spot BTC_USDT | [gateio-api 1.9.0](https://www.npmjs.com/package/gateio-api) · [GitHub](https://github.com/sieblyio/gateio-api) | X-Gate-Channel-Id |
| kucoin | spot BTC-USDT | [kucoin-api 2.8.1](https://www.npmjs.com/package/kucoin-api) · [GitHub](https://github.com/sieblyio/kucoin-api) | KC-API-PARTNER and KC-API-PARTNER-SIGN |
| coinbase | spot BTC-USD | [coinbase-api 1.6.0](https://www.npmjs.com/package/coinbase-api) · [GitHub](https://github.com/sieblyio/coinbase-api) | cbnode client_order_id prefix |
| hyperliquid | perp BTC | [@siebly/hyperliquid-api 1.2.0](https://www.npmjs.com/package/@siebly/hyperliquid-api) · [GitHub](https://github.com/sieblyio/hyperliquid-api) | setReferrer and builder on approved orders |
| kraken | spot XBTUSD | [@siebly/kraken-api 1.3.1](https://www.npmjs.com/package/@siebly/kraken-api) · [GitHub](https://github.com/sieblyio/kraken-api) | broker |
| htx | spot btcusdt | [@siebly/htx-api 1.2.1](https://www.npmjs.com/package/@siebly/htx-api) · [GitHub](https://github.com/sieblyio/htx-api) | channel_code and client-order-id prefix |
| binance | spot BTCUSDT | [binance 3.9.0](https://www.npmjs.com/package/binance) · [GitHub](https://github.com/sieblyio/binance) | x-C5MUFJUJ newClientOrderId prefix |
| bybit | spot BTCUSDT | [bybit-api 4.10.2](https://www.npmjs.com/package/bybit-api) · [GitHub](https://github.com/sieblyio/bybit-api) | X-Referer |
| okx | spot BTC-USDT | [okx-api 3.4.0](https://www.npmjs.com/package/okx-api) · [GitHub](https://github.com/sieblyio/okx-api) | tag |
| bitget | spot BTCUSDT | [bitget-api 3.4.1](https://www.npmjs.com/package/bitget-api) · [GitHub](https://github.com/sieblyio/bitget-api) | X-CHANNEL-API-CODE |

## Verification

Run `npm ci`, `npm run typecheck`, `npm run build`, `npm run lint`, `npm test` and `npm run verify:package`. Offline tests redirect SDK traffic to a loopback server and generate temporary signing material. The package check needs npm registry access. Run `RUN_LIVE_TESTS=1 npm run test:live -- --trace` for public-only checks over both transports. It fails if any venue fails. No private exchange request is part of the live test.

MIT licensed. See [LICENSE](LICENSE).
