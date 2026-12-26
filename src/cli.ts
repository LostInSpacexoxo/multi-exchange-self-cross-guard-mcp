#!/usr/bin/env node
import { parseArgs } from "node:util";
import { disclosure, Gateway } from "./index.js";
import { execute, safeError, serve } from "./server.js";

const commands = {
  "list-venues": "list_venues",
  check: "check_self_cross",
  submit: "submit_guarded_order",
  list: "list_registered_orders",
  reconcile: "reconcile_orders",
  "cancel-owned": "cancel_owned_order",
} as const;
const help = `multi-exchange-self-cross-guard-mcp [serve] [--http --host 127.0.0.1 --port 8787] [--live]
Commands: list-venues | check | submit | list | reconcile | cancel-owned
Supply a JSON object as the second positional argument. Output is JSON.
Example: check '{"venue":"binance","market":"spot","symbol":"BTCUSDT","strategy":"A","side":"buy","quantity":"0.001","price":"50000"}'
Default: dry-run. Use --live and --confirm for private calls. Credentials come from environment only.
${disclosure}`;
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      live: { type: "boolean" },
      confirm: { type: "boolean" },
      http: { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  if (values.live) console.error(`LIVE mode. ${disclosure}`);
  const [command = "serve", json = "{}"] = positionals;
  const g = new Gateway({ live: values.live });
  if (command === "serve" && positionals.length <= 1 && !values.confirm) {
    await serve(g, !!values.http, values.host ?? "127.0.0.1", Number(values.port ?? 8787));
    return;
  }
  try {
    if (
      !Object.hasOwn(commands, command) ||
      positionals.length > 2 ||
      values.http ||
      values.port ||
      values.host
    )
      throw Error();
    const args = JSON.parse(json);
    if (!args || Array.isArray(args) || typeof args !== "object" || "confirm" in args) throw Error();
    if (values.confirm) args.confirm = true;
    console.log(JSON.stringify(await execute(g, commands[command as keyof typeof commands], args)));
  } finally {
    g.close();
  }
}
main().catch((e) => {
  console.error(JSON.stringify({ error: safeError(e) }));
  process.exitCode = 1;
});
