import { randomBytes } from "node:crypto";
import { appendFileSync, unwatchFile, watchFile } from "node:fs";
import { homedir, loadavg } from "node:os";
import { join } from "node:path";
import * as zmq from "zeromq";
import { newToken } from "../keys.js";
import { privateDir, writePrivateJson } from "../paths.js";
import { decode, decodeJoinCode, encode, type HubMessage, type MachineMessage, PROTOCOL_VERSION, type ToolName, type ToolResult } from "../protocol.js";
import { openRoute, type Route } from "./bridge.js";
import { configFile, type MachineConfig, machineInfo, readConfig, writeConfig } from "./config.js";
import { Executor } from "./executor.js";
import { SleepInhibitor } from "./inhibit.js";
import { captureShellEnv, preferredShell } from "./shell-env.js";

export interface MachineOptions {
  /** The machine's state directory: its configuration, status and log. */
  dir: string;
  heartbeatMs?: number;
  /** Ask the login shell for its environment at start. Default true. */
  captureEnv?: boolean;
  /** Keep the machine awake while a call runs. Default true. */
  inhibitSleep?: boolean;
  log?: (line: string) => void;
}

export interface MachineStatus {
  pid: number;
  name: string;
  hub: string;
  state: "connecting" | "connected" | "refused";
  /** Why the hub refused this machine, when it did. */
  reason?: string;
  lastContact: number | null;
  runningCalls: number;
  updatedAt: number;
}

export const statusFile = (dir: string): string => join(dir, "status.json");
export const logFile = (dir: string): string => join(dir, "log.jsonl");

const OUTPUT_INTERVAL_MS = 1000;
const OUTPUT_CHUNK_BYTES = 8 * 1024;

/**
 * The daemon on a machine: dials out to the hub, says who it is, sends heartbeats, and runs the calls the hub routes to
 * it with Pi's tools.
 */
export class Machine {
  private config: MachineConfig;
  private readonly context = new zmq.Context();
  private dealer: zmq.Dealer | undefined;
  private executor: Executor | undefined;
  private timer: NodeJS.Timeout | undefined;
  private sending: Promise<void> = Promise.resolve();
  private closed = false;
  private state: MachineStatus["state"] = "connecting";
  private reason: string | undefined;
  private lastContact: number | null = null;
  private graceMs = 60_000;
  private readLimit: number | undefined;
  private readonly calls = new Map<string, AbortController>();
  private route?: Route;
  private readonly inhibitor = new SleepInhibitor();
  private readonly heartbeatMs: number;
  private readonly log: (line: string) => void;

  constructor(private readonly options: MachineOptions) {
    const config = readConfig(options.dir);
    if (!config) throw new Error("This machine has not joined a hub. Run: srh machine join <code>");
    this.config = config;
    this.heartbeatMs = options.heartbeatMs ?? 5000;
    this.log = options.log ?? (() => {});
  }

  get name(): string {
    return this.config.name;
  }

  async start(): Promise<void> {
    const shellEnv = this.options.captureEnv === false ? undefined : await captureShellEnv();
    if (this.options.captureEnv !== false && !shellEnv) this.log("could not read the login shell's environment; commands run with the service's own");
    const shellPath = this.config.shell ?? preferredShell();
    this.executor = new Executor({
      defaultDir: this.config.defaultDir || homedir(),
      ...(shellEnv ? { shellEnv } : {}),
      ...(shellPath ? { shellPath } : {}),
    });

    this.dealer = new zmq.Dealer({
      context: this.context,
      curveServerKey: this.config.hubKey,
      curvePublicKey: this.config.publicKey,
      curveSecretKey: this.config.secretKey,
      // Random for this run and never shown: the hub ties it to this machine by the token in `hello`.
      routingId: randomBytes(16).toString("hex"),
      heartbeatInterval: 5000,
      heartbeatTimeout: 15_000,
      reconnectInterval: 1000,
      reconnectMaxInterval: 10_000,
      sendTimeout: 5000,
      linger: 0,
    });
    this.route = await openRoute(this.config.hub);
    this.dealer.connect(this.route.endpoint);
    void this.receive(this.dealer);
    this.hello();
    this.timer = setInterval(() => this.tick(), this.heartbeatMs);
    watchFile(configFile(this.options.dir), { interval: 2000 }, () => this.reload());
    this.writeStatus();
    this.log(`machine ${this.config.name} dialing ${this.config.hub}`);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    unwatchFile(configFile(this.options.dir));
    for (const controller of this.calls.values()) controller.abort();
    this.inhibitor.stop();
    await this.sending.catch(() => {});
    this.dealer?.close();
    await this.route?.close();
  }

  private send(message: MachineMessage): void {
    this.sending = this.sending
      .then(async () => {
        if (!this.closed && this.dealer) await this.dealer.send(encode(message));
      })
      .catch(() => {});
  }

  private hello(): void {
    this.send({ t: "hello", v: PROTOCOL_VERSION, token: this.config.token, info: machineInfo(this.config), calls: [...this.calls.keys()] });
  }

  /** The description or default directory changed on disk: tell the hub. */
  private reload(): void {
    const config = readConfig(this.options.dir);
    if (!config || this.closed) return;
    if (config.description === this.config.description && config.defaultDir === this.config.defaultDir) return;
    this.config = { ...this.config, description: config.description, defaultDir: config.defaultDir };
    if (this.state === "connected") this.hello();
  }

  private tick(): void {
    const now = Date.now();
    if (this.state === "connected") {
      this.send({ t: "heartbeat", load: loadavg()[0] ?? 0, calls: [...this.calls.keys()] });
      const silence = now - (this.lastContact ?? now);
      if (silence > this.heartbeatMs * 3) this.state = "connecting";
    } else if (this.state === "connecting") {
      this.hello();
    }
    // The hub has given up on these calls by now; a command must not keep working for a call that already failed.
    if (this.calls.size > 0 && this.lastContact !== null && now - this.lastContact > this.graceMs + this.heartbeatMs * 3) {
      this.log(`no contact with the hub for ${Math.round((now - this.lastContact) / 1000)} seconds: stopping ${this.calls.size} running call(s)`);
      for (const controller of this.calls.values()) controller.abort();
    }
    this.writeStatus();
  }

  private async receive(dealer: zmq.Dealer): Promise<void> {
    try {
      for await (const [payload] of dealer) {
        const message = payload && decode<HubMessage>(payload);
        if (message) this.handle(message);
      }
    } catch (error) {
      if (!this.closed) this.log(`machine socket stopped: ${String(error)}`);
    }
  }

  private handle(message: HubMessage): void {
    this.lastContact = Date.now();
    if (message.t === "welcome") {
      if (this.state !== "connected") this.log(`connected to the hub as ${message.name}`);
      this.state = "connected";
      this.reason = undefined;
      this.graceMs = message.graceMs;
      this.readLimit = message.readLimit;
      this.writeStatus();
    } else if (message.t === "who") {
      this.state = "connecting";
      this.hello();
    } else if (message.t === "refused" || message.t === "bye") {
      this.state = "refused";
      this.reason = message.reason;
      this.log(`the hub refused this machine: ${message.reason}`);
      for (const controller of this.calls.values()) controller.abort();
      this.writeStatus();
    } else if (message.t === "call") {
      void this.run(message.id, message.tool, message.args, message.cwd);
    } else if (message.t === "cancel") {
      this.calls.get(message.id)?.abort();
    }
  }

  private async run(id: string, tool: ToolName, args: Record<string, unknown>, cwd: string | undefined): Promise<void> {
    if (!this.executor || this.calls.has(id)) return;
    const controller = new AbortController();
    this.calls.set(id, controller);
    if (this.options.inhibitSleep !== false) this.inhibitor.update(this.calls.size);
    const started = Date.now();

    // Output goes to the hub at most once a second, and only its newest part: the result carries the output itself.
    let waiting = "";
    const flush = () => {
      if (waiting === "") return;
      const text = waiting.length > OUTPUT_CHUNK_BYTES ? waiting.slice(-OUTPUT_CHUNK_BYTES) : waiting;
      waiting = "";
      this.send({ t: "output", id, text });
    };
    const flusher = setInterval(flush, OUTPUT_INTERVAL_MS);

    let result: ToolResult;
    try {
      result = await this.executor.run(tool, args, cwd, {
        signal: controller.signal,
        onOutput: (text) => {
          waiting += text;
        },
        ...(this.readLimit === undefined ? {} : { readLimit: this.readLimit }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = { content: [{ type: "text", text: message }], structured: { error: message, code: "tool_error" }, isError: true };
    }
    clearInterval(flusher);
    this.calls.delete(id);
    if (this.options.inhibitSleep !== false) this.inhibitor.update(this.calls.size);
    this.send({ t: "result", id, result });
    this.record(tool, args, cwd, result, Date.now() - started);
  }

  /** One line per call in the machine's own log: what ran here, never file contents. */
  private record(tool: ToolName, args: Record<string, unknown>, cwd: string | undefined, result: ToolResult, durationMs: number): void {
    const entry = {
      time: new Date().toISOString(),
      tool,
      cwd: this.executor?.resolveDir(cwd),
      ...(tool === "bash" ? { command: args.command } : { path: args.path }),
      ...(typeof result.structured.exitCode === "number" ? { exitCode: result.structured.exitCode } : {}),
      ...(typeof result.structured.code === "string" ? { code: result.structured.code } : {}),
      isError: result.isError,
      durationMs,
    };
    try {
      appendFileSync(logFile(this.options.dir), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // The log is for the machine's owner; a call never fails because of it.
    }
  }

  private writeStatus(): void {
    const status: MachineStatus = {
      pid: process.pid,
      name: this.config.name,
      hub: this.config.hub,
      state: this.state,
      ...(this.reason ? { reason: this.reason } : {}),
      lastContact: this.lastContact,
      runningCalls: this.calls.size,
      updatedAt: Date.now(),
    };
    try {
      writePrivateJson(statusFile(this.options.dir), status);
    } catch {
      // Status is informative only.
    }
  }
}

/** One exchange with the hub outside the daemon: connect with `keys`, send `message`, wait for the first answer. */
async function exchange(
  hub: string,
  hubKey: string,
  keys: { publicKey: string; secretKey: string },
  message: MachineMessage,
  timeoutMs: number,
): Promise<HubMessage | undefined> {
  const dealer = new zmq.Dealer({
    context: new zmq.Context(),
    curveServerKey: hubKey,
    curvePublicKey: keys.publicKey,
    curveSecretKey: keys.secretKey,
    receiveTimeout: timeoutMs,
    sendTimeout: timeoutMs,
    linger: 0,
  });
  let route: Route | undefined;
  try {
    route = await openRoute(hub);
    dealer.connect(route.endpoint);
    await dealer.send(encode(message));
    const [payload] = await dealer.receive();
    return payload ? decode<HubMessage>(payload) : undefined;
  } catch {
    return undefined;
  } finally {
    dealer.close();
    await route?.close();
  }
}

/**
 * Joins the hub a code names. The machine connects once with the code's key and token, and replaces both with a key
 * pair and a token it creates here, so the code works once and the hub never holds this machine's secret key.
 */
export async function joinHub(
  code: string,
  options: { dir: string; defaultDir?: string; description?: string; shell?: string; timeoutMs?: number },
): Promise<MachineConfig> {
  const invite = decodeJoinCode(code);
  if (readConfig(options.dir)) throw new Error("This machine already joined a hub. Run `srh machine leave` first");
  const keys = zmq.curveKeyPair();
  const token = newToken();
  const base = { defaultDir: options.defaultDir ?? homedir(), description: options.description ?? "" };
  const answer = await exchange(
    invite.hub,
    invite.hubKey,
    { publicKey: invite.publicKey, secretKey: invite.secretKey },
    { t: "join", v: PROTOCOL_VERSION, invite: invite.token, publicKey: keys.publicKey, token, info: machineInfo(base) },
    options.timeoutMs ?? 15_000,
  );
  if (!answer) {
    throw new Error(`No answer from the hub at ${invite.hub}. The address may be unreachable from here, or the code was already used or has expired`);
  }
  if (answer.t === "refused") throw new Error(answer.reason);
  if (answer.t !== "joined") throw new Error(`The hub answered ${answer.t}, not joined`);
  const config: MachineConfig = {
    name: answer.name,
    hub: invite.hub,
    hubKey: invite.hubKey,
    publicKey: keys.publicKey,
    secretKey: keys.secretKey,
    token,
    ...base,
    ...(options.shell ? { shell: options.shell } : {}),
  };
  privateDir(options.dir);
  writeConfig(options.dir, config);
  return config;
}

/** Tells the hub this machine leaves the pool. Whether the hub confirmed; the caller deletes the local files either way. */
export async function leaveHub(config: MachineConfig, timeoutMs = 5000): Promise<boolean> {
  const answer = await exchange(config.hub, config.hubKey, config, { t: "leave", token: config.token }, timeoutMs);
  return answer?.t === "bye";
}
