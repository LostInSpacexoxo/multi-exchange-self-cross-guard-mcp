import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "guard-consumer-"));
const name = "multi-exchange-self-cross-guard-mcp";
const run = (file, args, cwd = dir) =>
  execFileSync(file, args, { cwd, encoding: "utf8", maxBuffer: 8000000 });
run("npm", ["pack", "--pack-destination", dir], process.cwd());
const pack = join(dir, `${name}-0.1.0.tgz`);
const files = run("tar", ["-tzf", pack]).trim().split("\n");
const sensitive = [
  /\/(?:work[s]pace|home|Users|root|tmp|private|var\/folders)\//i,
  /[a-z]:[\\/]Users[\\/]/i,
  /-----BEGIN [\w ]*PRIVATE KEY-----/,
  /(?:gh[pousr]_|github_pat_|npm_|sk-)[a-zA-Z0-9_-]{20,}|AKIA[A-Z0-9]{16}/,
  /(?:password|bearer|secret|api[_-]?key|passphrase|token)\s*["']?\s*[:=]\s*["'][^"'\s]{6,}/i,
  /https?:\/\/[^\s/]+:[^\s/]+@/i,
];
for (const f of files) {
  assert.match(
    f,
    /^package\/(?:dist\/[\w.-]+\.(?:js|d.ts)|LICENSE|README.md|package.json|server.json)$/,
  );
  const text = run("tar", ["-xOzf", pack, f]);
  assert.ok(!sensitive.some((re) => re.test(text)), `Suspicious material in ${f}`);
}
for (const f of ["server.json", "README.md", "LICENSE"]) assert.ok(files.includes(`package/${f}`));
writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
run("npm", ["install", "--ignore-scripts", "--no-fund", "--no-audit", pack]);
assert.match(run(join(dir, "node_modules", ".bin", name), ["--help"]), /cancel-owned/);
run(process.execPath, [
  "--input-type=module",
  "-e",
  `import {Gateway,listVenues,venues} from '${name}'; if (venues.length!==10||!Gateway||!listVenues)process.exit(1)`,
]);
writeFileSync(
  join(dir, "consumer.ts"),
  `import { Gateway, type Intent, type Order, listVenues, fetchMarket } from '${name}'
const g = new Gateway()
const input:Intent={venue:'binance',market:'spot',symbol:'BTCUSDT',strategy:'A',side:'buy',price:'100',quantity:'0.3'}
const check: string=(await g.checkSelfCross(input)).notional
const orders: Order[]=g.listRegisteredOrders().orders
const submitted:Order|undefined=(await g.submitGuardedOrder(input)).order
await g.reconcileOrders()
await g.cancelOwnedOrder({id:orders[0].id,strategy:'A'})
await listVenues()
const kind:Intent["market"]=(await fetchMarket('bybit')).market
g.close()
`,
);
run(resolve("node_modules/.bin/tsc"), [
  "--strict",
  "--target",
  "ES2023",
  "--module",
  "NodeNext",
  "--noEmit",
  "consumer.ts",
]);
console.log(
  `Scanned ${files.length} packed files. Isolated install, CLI, ESM and strict consumer passed.`,
);
