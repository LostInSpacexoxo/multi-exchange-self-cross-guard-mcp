import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Gateway } from "./index.js";
import { listVenues } from "./market.js";
import { assert, schemas } from "./model.js";

type Name = keyof typeof schemas;
const description: Record<Name, string> = {
  list_venues: "Read keyless reference tickers, best bids and asks, and rules with per-venue errors.",
  check_self_cross: "Preview a rounded limit order, conflicts and caps without reserving.",
  submit_guarded_order:
    "Reserve a guarded limit order. Dry-run unless started live. Live requires confirm=true. Decrement leaves resting orders in place.",
  list_registered_orders: "List local order history including pending and closed orders for this mode.",
  reconcile_orders: "Refresh active journal entries via SDK order status. Live requires confirm=true.",
  cancel_owned_order:
    "Cancel a registered order by local UUID and strategy. Live requires confirm=true and matching credentials.",
};
const names = Object.keys(schemas) as Name[];
function tools(g: Gateway): Tool[] {
  return names.map((name) => {
    const readOnlyHint = ["list_venues", "check_self_cross", "list_registered_orders"].includes(name);
    return {
      name,
      description: `[${g.mode}] ${description[name]}`,
      inputSchema: z.toJSONSchema(schemas[name], { target: "draft-7" }) as Tool["inputSchema"],
      annotations: {
        readOnlyHint,
        destructiveHint: name === "submit_guarded_order" || name === "cancel_owned_order",
        idempotentHint: name !== "submit_guarded_order",
        openWorldHint:
          name !== "list_registered_orders" &&
          (g.mode === "live" || !["reconcile_orders", "cancel_owned_order"].includes(name)),
      },
    };
  });
}
export async function execute(g: Gateway, name: Name, args: unknown) {
  switch (name) {
    case "list_venues":
      return { venues: await listVenues(schemas.list_venues.parse(args).venues) };
    case "check_self_cross":
      return g.checkSelfCross(schemas.check_self_cross.parse(args));
    case "submit_guarded_order":
      return g.submitGuardedOrder(schemas.submit_guarded_order.parse(args));
    case "list_registered_orders":
      return g.listRegisteredOrders(schemas.list_registered_orders.parse(args));
    case "reconcile_orders":
      return g.reconcileOrders(schemas.reconcile_orders.parse(args));
    case "cancel_owned_order":
      return g.cancelOwnedOrder(schemas.cancel_owned_order.parse(args));
  }
}
export function safeError(error: unknown) {
  if (error instanceof z.ZodError)
    return "Invalid input. Check required fields, decimal strings and unknown arguments.";
  if (
    error instanceof Error &&
    /^(Live operation|Missing venue|Strategy does|Order not owned|Public market|Use canonical|Unknown local|Unconfirmed submission|Concurrent change|Stale or invalid|HTTP requires)/.test(
      error.message,
    )
  )
    return error.message;
  return "Operation failed. Inspect the registry before retrying.";
}
const limit = 65536;
function authorized(req: IncomingMessage, token?: string) {
  if (!token) return true;
  const expected = Buffer.from(`Bearer ${token}`),
    actual = Buffer.from(req.headers.authorization ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
export async function serve(g: Gateway, http: boolean, host: string, port: number) {
  let stopping = false;
  const running = new Set<Promise<unknown>>();
  function session() {
    const server = new Server(
      { name: "multi-exchange-self-cross-guard-mcp", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools(g) }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        assert(!stopping && names.includes(params.name as Name));
        const task = execute(g, params.name as Name, params.arguments ?? {});
        running.add(task);
        try {
          const value = await task;
          return {
            content: [{ type: "text" as const, text: JSON.stringify(value) }],
            structuredContent: value,
          };
        } finally {
          running.delete(task);
        }
      } catch (error) {
        return { isError: true, content: [{ type: "text" as const, text: safeError(error) }] };
      }
    });
    return server;
  }
  const token = process.env.GUARD_HTTP_TOKEN;
  let authority = "";
  async function handler(req: IncomingMessage, res: ServerResponse) {
    function stop(code: number) {
      res.writeHead(code, { Connection: "close" });
      res.end();
    }
    if (stopping) return stop(503);
    if (
      req.headers.host !== authority ||
      (req.headers.origin !== undefined && req.headers.origin !== `http://${authority}`)
    )
      return stop(403);
    if (!authorized(req, token)) return stop(401);
    if (req.url !== "/mcp") return stop(404);
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return stop(405);
    }
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) return stop(415);
    if (Number(req.headers["content-length"]) > limit) return stop(413);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > limit) return stop(413);
      chunks.push(chunk);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return stop(400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return stop(400);
    const server = session();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.once("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
  const listener = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  const stdio = session();
  if (http) {
    assert(
      isIP(host) && Number.isInteger(port) && port >= 0 && port <= 65535,
      "HTTP requires an IP and valid port",
    );
    const loopback = host === "127.0.0.1" || host === "::1";
    assert(loopback || token?.trim(), "HTTP requires GUARD_HTTP_TOKEN outside loopback");
    const configured = process.env.GUARD_HTTP_AUTHORITY;
    assert(!configured || /^[a-zA-Z0-9.-]+(:\d+)?$/.test(configured), "HTTP requires a valid authority");
    await new Promise<void>((ok, fail) => {
      listener.once("error", fail);
      listener.listen(port, host, ok);
    });
    const addr = listener.address();
    assert(addr && typeof addr !== "string");
    authority = configured || `${isIP(host) === 6 ? `[${host}]` : host}:${addr.port}`;
    console.error(`Listening on http://${authority}/mcp`);
    process.stdin.resume();
  } else
    await stdio.connect(
      new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: limit }),
    );
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    process.stdin.pause();
    const drained = http
      ? new Promise<void>((resolve) => {
          listener.close(() => resolve());
          listener.closeIdleConnections();
        })
      : undefined;
    await Promise.allSettled(running);
    if (http) {
      listener.closeAllConnections();
      await drained;
    } else await stdio.close();
    g.close();
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
}
