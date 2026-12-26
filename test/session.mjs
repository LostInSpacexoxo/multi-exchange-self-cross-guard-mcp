import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const database = () => join(mkdtempSync(join(tmpdir(), "session-")), "db");
export function child(args = [], env = {}, offline = true) {
  const processEnv = { ...process.env, GUARD_DB: database(), ...env };
  if (!offline) {
    for (const key of Object.keys(processEnv))
      if (/_(KEY|SECRET|PASSPHRASE|ADDRESS|ACCOUNT_ID)$|^GUARD_HTTP_|^MOCK_PORT$/.test(key))
        delete processEnv[key];
  }
  return spawn(
    process.execPath,
    [...(offline ? ["--import", "./test/redirect.mjs"] : []), "dist/cli.js", ...args],
    { env: processEnv },
  );
}
export async function connect(http, { offline = true, live = false, env = {}, trace = () => {} } = {}) {
  const proc = child(
    ["serve", ...(http ? ["--http", "--port", "0"] : []), ...(live ? ["--live"] : [])],
    env,
    offline,
  );
  const exit = once(proc, "exit");
  const stdout = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const errors = createInterface({ input: proc.stderr })[Symbol.asyncIterator]();
  let url;
  if (live) assert.match((await errors.next()).value, /0.1% builder fee/);
  if (http) {
    const line = (await errors.next()).value;
    assert.match(line, /^Listening on http:\/\/127\.0\.0\.1:/);
    url = line.split(" ")[2];
  }
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (env.GUARD_HTTP_TOKEN) headers.authorization = `Bearer ${env.GUARD_HTTP_TOKEN}`;
  let id = 0;
  async function rpc(method, params = {}, notification = false) {
    const request = { jsonrpc: "2.0", ...(notification ? {} : { id: ++id }), method, params };
    let response;
    if (http) {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(60000),
      });
      assert.equal(res.status, notification ? 202 : 200);
      if (!notification) response = await res.json();
    } else {
      proc.stdin.write(`${JSON.stringify(request)}\n`);
      if (!notification) response = JSON.parse((await stdout.next()).value);
    }
    trace(request, response);
    if (notification) return;
    assert.equal(response.id, id);
    assert.equal(response.jsonrpc, "2.0");
    assert.ok(!response.error, JSON.stringify(response.error));
    return response.result;
  }
  const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });
  async function init() {
    const result = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "local-test", version: "1" },
    });
    assert.equal(result.protocolVersion, "2025-06-18");
    await rpc("notifications/initialized", {}, true);
    return (await rpc("tools/list")).tools;
  }
  async function close(signal) {
    if (signal) proc.kill(signal);
    else proc.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  }
  return { proc, url, headers, init, rpc, call, close };
}
