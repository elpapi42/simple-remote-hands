import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { errorResult, TOOL_NAMES, type ToolName, type ToolResult } from "../protocol.js";
import { VERSION } from "../version.js";
import type { Hub } from "./hub.js";
import { machineEntry, machinesText, toolDefinitions } from "./tools.js";

/** A running call tells its caller it is alive at least this often, so a caller's time limit never ends a long command. */
const KEEPALIVE_MS = 15_000;
const MAX_BODY_BYTES = 80 * 1024 * 1024;
const SESSION_IDLE_MS = 60 * 60_000;

export interface HubHttpOptions {
  hub: Hub;
  /** `host:port` on a loopback address. */
  listen: string;
  readLimit: number;
  keepaliveMs?: number;
}

/**
 * The hub's local HTTP server: the MCP endpoint (`/mcp`) agents call, and the routes the `srh hub` commands use
 * (`/admin/...`). It is for this machine only. Whoever can call it can run commands on every machine of the pool, so it
 * refuses to listen anywhere but loopback and refuses requests that come from web pages.
 */
export class HubHttp {
  private readonly http: HttpServer;
  private readonly keepaliveMs: number;
  private readonly sessions = new Map<string, Session>();
  private sweeper: NodeJS.Timeout | undefined;

  constructor(private readonly options: HubHttpOptions) {
    this.keepaliveMs = options.keepaliveMs ?? KEEPALIVE_MS;
    this.http = createServer((request, response) => {
      this.route(request, response).catch((error) => {
        if (!response.headersSent) json(response, 500, { error: error instanceof Error ? error.message : String(error) });
        else response.end();
      });
    });
  }

  get port(): number {
    return (this.http.address() as AddressInfo).port;
  }

  async start(): Promise<void> {
    const { host, port } = parseListen(this.options.listen);
    await new Promise<void>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(port, host, () => resolve());
    });
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    for (const session of [...this.sessions.values()]) await session.transport.close().catch(() => {});
    this.http.closeAllConnections();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // A web page can make a browser call a loopback address. Browsers send `Origin` on such requests, and a page that
    // points its own name at 127.0.0.1 sends that name as `Host`. Local programs send neither.
    if (request.headers.origin !== undefined) return json(response, 403, { error: "Requests from web pages are refused" });
    if (!isLoopbackHost(request.headers.host)) return json(response, 403, { error: "This server answers only on its loopback address" });

    const path = (request.url ?? "/").split("?")[0];
    if (path === "/mcp") {
      return this.mcp(request, response);
    }
    const hub = this.options.hub;
    if (path === "/admin/info" && request.method === "GET") {
      return json(response, 200, { version: VERSION, endpoint: hub.endpoint, publicKey: hub.publicKey, pid: process.pid });
    }
    if (path === "/admin/machines" && request.method === "GET") {
      return json(response, 200, { machines: hub.machines(), invites: hub.registry.pendingInvites() });
    }
    if (path === "/admin/invite" && request.method === "POST") {
      const body = (await readBody(request)) as { name?: unknown; address?: unknown };
      if (typeof body.name !== "string") return json(response, 400, { error: "Give the machine a name" });
      try {
        return json(response, 200, hub.invite(body.name, typeof body.address === "string" ? body.address : undefined));
      } catch (error) {
        return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (path === "/admin/revoke" && request.method === "POST") {
      const body = (await readBody(request)) as { name?: unknown };
      if (typeof body.name !== "string") return json(response, 400, { error: "Name the machine" });
      return json(response, 200, { removed: hub.revoke(body.name) });
    }
    return json(response, 404, { error: "Not found" });
  }

  /**
   * One MCP request. A client opens a session with `initialize` and names it on every later request, so a cancellation
   * sent as its own request finds the call it cancels.
   */
  private async mcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = request.method === "POST" ? await readBody(request) : undefined;
    const sessionId = request.headers["mcp-session-id"];
    let session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (!session) {
      if (typeof sessionId === "string") return rpcError(response, 404, -32001, "Session not found. Initialize again");
      if (request.method !== "POST" || !messages(body).some((message) => message.method === "initialize")) {
        return rpcError(response, 400, -32000, "No session. Send initialize first");
      }
      session = await this.openSession();
    }
    session.lastUsed = Date.now();

    // A caller that hangs up cannot receive the result, so its commands stop instead of running unseen.
    const calls = messages(body).flatMap((message) => (message.method === "tools/call" && message.id !== undefined ? [message.id] : []));
    const opened = session;
    for (const id of calls) opened.gone.set(id, new AbortController());
    response.on("close", () => {
      for (const id of calls) {
        if (!response.writableFinished) opened.gone.get(id)?.abort();
        opened.gone.delete(id);
      }
    });
    await session.transport.handleRequest(request, response, body);
  }

  private async openSession(): Promise<Session> {
    const session: Session = {
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => void this.sessions.set(id, session),
      }),
      gone: new Map(),
      running: 0,
      lastUsed: Date.now(),
    };
    session.transport.onclose = () => {
      const id = session.transport.sessionId;
      if (id) this.sessions.delete(id);
    };
    await this.mcpServer(session).connect(session.transport);
    return session;
  }

  /** Closes sessions nobody used for an hour. */
  private sweep(): void {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (session.running === 0 && now - session.lastUsed > SESSION_IDLE_MS) void session.transport.close();
    }
  }

  private mcpServer(session: Session): Server {
    const hub = this.options.hub;
    const server = new Server({ name: "simple-remote-hands", version: VERSION }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolDefinitions(this.options.readLimit) }));
    server.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
      const name = call.params.name;
      if (name === "machines") {
        const views = hub.machines();
        return { content: [{ type: "text", text: machinesText(views) }], structuredContent: { machines: views.map(machineEntry) } };
      }
      if (!(TOOL_NAMES as readonly string[]).includes(name)) return toMcp(errorResult("unknown_tool", `There is no tool named ${name}`));
      const { machine, cwd, ...args } = (call.params.arguments ?? {}) as Record<string, unknown>;
      if (typeof machine !== "string" || machine === "") {
        return toMcp(errorResult("invalid_arguments", "Name the machine to run on in `machine`. The machines tool lists them"));
      }
      if (cwd !== undefined && typeof cwd !== "string") return toMcp(errorResult("invalid_arguments", "`cwd` must be a string"));

      // Progress keeps the caller waiting for as long as the command runs, and shows its newest output.
      const token = call.params._meta?.progressToken;
      const started = Date.now();
      let progress = 0;
      let lastSent = 0;
      const notify = (message: string) => {
        if (token === undefined) return;
        lastSent = Date.now();
        extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++progress, message } }).catch(() => {});
      };
      const keepalive = setInterval(() => {
        if (Date.now() - lastSent >= this.keepaliveMs) notify(`Still running on ${machine} (${Math.round((Date.now() - started) / 1000)} s)`);
      }, Math.max(20, Math.floor(this.keepaliveMs / 3)));
      const gone = session.gone.get(extra.requestId)?.signal;
      session.running++;
      try {
        const result = await hub.call(machine, name as ToolName, args, cwd, {
          signal: gone ? AbortSignal.any([extra.signal, gone]) : extra.signal,
          onOutput: notify,
        });
        return toMcp(result);
      } finally {
        session.running--;
        session.lastUsed = Date.now();
        clearInterval(keepalive);
      }
    });
    return server;
  }
}

interface Session {
  transport: StreamableHTTPServerTransport;
  /** For each tool call in flight, by its request id: aborted when its caller hangs up. */
  gone: Map<string | number, AbortController>;
  running: number;
  lastUsed: number;
}

type RpcMessage = { method?: string; id?: string | number };

/** The JSON-RPC messages of a request body, which is one message or a batch. */
function messages(body: unknown): RpcMessage[] {
  const list = Array.isArray(body) ? body : [body];
  return list.filter((message): message is RpcMessage => message !== null && typeof message === "object");
}

function rpcError(response: ServerResponse, status: number, code: number, message: string): void {
  json(response, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

function toMcp(result: ToolResult): { content: ToolResult["content"]; structuredContent: Record<string, unknown>; isError: boolean } {
  return { content: result.content, structuredContent: result.structured, isError: result.isError };
}

export function parseListen(listen: string): { host: string; port: number } {
  const match = /^(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/.exec(listen);
  if (!match) throw new Error(`The MCP server listens only on this machine: give 127.0.0.1:<port>, not "${listen}"`);
  return { host: match[1] === "[::1]" ? "::1" : (match[1] as string), port: Number(match[2]) };
}

function isLoopbackHost(host: string | undefined): boolean {
  return host !== undefined && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new Error("The request is too large");
    chunks.push(chunk as Buffer);
  }
  if (total === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
