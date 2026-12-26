# Self-cross guard 0.1.0

## Goal
Provide one local gateway for limit orders across ten Siebly SDKs through typed ESM, CLI and six MCP tools over stdio and Streamable HTTP.

## Decisions
- Use native venue symbols, spot USD or dollar stablecoin quotes and Hyperliquid linear USD perpetuals. Use decimal strings, fresh public data, tick and lot rules. Treat a stablecoin as one dollar for the caps.
- Serialize decisions and durable reservations in SQLite. Separate simulations from live orders, compare across strategies and bind live ownership to an environment credential fingerprint. Keep uncertain exposure reserved. Never retry a write automatically. Poll only status for cancellation. Recover ambiguous submissions by matching client IDs where supported and hold all unresolved orders.
- Default to rejection and simulation. Explain price-time conflicts, decrement, bounded reprice and confirmed cancellation. Require explicit live opt-in and confirmation before private operations. Preserve SDK defaults and disclose fees.
- Use strict shared input validation, loopback HTTP by default, bounded bodies and authenticated remote access. Keep secrets out of responses.

## Acceptance and tests
Verify all policies, concurrent access, partial and uncertain outcomes, ownership and hard budgets. Exercise all SDKs against local HTTP including signed attribution. Spawn CLI and both MCP transports, verify exact tools, errors and shutdown. Gate separate public-only live sessions and record actual results. Check strict types, build, lint and an isolated packed consumer before release.
