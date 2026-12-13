import { randomUUID } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { once } from "node:events";
import { serverSpec, type EventBody, type McpServerSpec } from "../contracts/index.ts";

const requestHeaders = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
const responseHeaders = ["content-type", "mcp-session-id", "mcp-protocol-version", "cache-control", "retry-after"];

function select(headers: http.IncomingHttpHeaders, keys: string[]) {
  const result: http.OutgoingHttpHeaders = {};
  for (const key of keys) {
    if (headers[key] !== undefined) result[key] = headers[key];
  }
  return result;
}

// Inspect only small JSON-RPC requests while streaming. Never retain arguments
// in events or inspect response bodies (which may be multi-megabyte JPEGs).
function observeTool(req: http.IncomingMessage) {
  let chunks: Buffer[] = [];
  let length = 0;
  let name: string | undefined;
  req.on("data", (chunk: Buffer) => {
    length += chunk.length;
    if (length <= 16_384) chunks.push(chunk);
    else chunks = [];
  });
  req.on("end", () => {
    if (!chunks.length) return;
    try {
      const rpc = JSON.parse(Buffer.concat(chunks).toString());
      const candidate = rpc?.params?.name;
      if (rpc?.method === "tools/call" && typeof candidate === "string" &&
          /^[A-Za-z0-9_.-]{1,80}$/.test(candidate)) name = candidate;
    } catch {
      // Upstream handles invalid requests.
    }
    chunks = [];
  });
  return () => name;
}

export async function startMcpProxy(spec: McpServerSpec, emit: (event: EventBody) => void) {
  const parsed = serverSpec.safeParse(spec);
  if (!parsed.success) throw new Error("Invalid MCP configuration");
  const { name, url, bearerToken, headers } = parsed.data;
  const target = new URL(url);
  const transport = target.protocol === "https:" ? https : http;
  const extra: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(headers ?? {})) {
    const field = key.toLowerCase();
    if (["authorization", "host", "connection", "transfer-encoding", "content-length",
      "upgrade", "expect", "trailer", "te", "proxy-authorization", ...requestHeaders].includes(field)) {
      throw new Error("Reserved MCP header");
    }
    extra[field] = value;
  }

  const path = "/mcp/" + randomUUID();
  const active = new Set<http.ClientRequest>();
  let host: string;
  const server = http.createServer((req, res) => {
    if (req.headers.host !== host || req.headers.origin !== undefined || req.url !== path) {
      res.writeHead(403).end();
      return;
    }
    const method = req.method ?? "";
    if (!["POST", "GET", "DELETE"].includes(method)) {
      res.writeHead(405).end();
      return;
    }
    const started = performance.now();
    const upstream = transport.request(target, {
      method, agent: false,
      headers: {
        ...select(req.headers, requestHeaders),
        ...extra,
        authorization: "Bearer " + bearerToken,
      },
    });
    active.add(upstream);
    const tool = method === "POST" ? observeTool(req) : undefined;
    function fail() {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    }
    upstream.on("error", fail);
    upstream.on("response", reply => {
      // Fixed destination. Neither follow redirects nor relay Location or cookies.
      res.writeHead(reply.statusCode ?? 502, select(reply.headers, responseHeaders));
      res.flushHeaders();
      reply.on("error", fail);
      reply.pipe(res);
    });
    res.on("close", () => {
      active.delete(upstream);
      upstream.destroy();
      const label = tool?.();
      const sensitive = label && [bearerToken, ...Object.values(extra)].some(s => label.includes(s));
      emit({
        type: "status", state: "mcp", server: name, method, tool: sensitive ? undefined : label,
        httpStatus: res.writableFinished ? res.statusCode : 0,
        durationMs: Math.round(performance.now() - started),
      });
    });
    req.on("error", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  host = "127.0.0.1:" + address.port;
  return {
    url: "http://" + host + path,
    close() {
      return new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
        for (const upstream of active) upstream.destroy();
      });
    },
  };
}
