// Test processes only. Forward SDK HTTPS requests to the loopback fixture server.
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

for (const k of Object.keys(process.env)) if (/_proxy$/i.test(k)) delete process.env[k];
const request = http.request;
http.request = (opts, ...rest) => {
  if (!["127.0.0.1", "localhost"].includes(opts.hostname)) throw Error("offline only");
  return request(opts, ...rest);
};
https.request = (opts, cb) => {
  if (!process.env.MOCK_PORT) throw Error("offline only");
  return request(
    {
      hostname: "127.0.0.1",
      port: Number(process.env.MOCK_PORT),
      path: opts.path,
      method: opts.method,
      headers: { ...opts.headers, "x-fixture-host": opts.hostname },
    },
    cb,
  );
};
syncBuiltinESMExports();
