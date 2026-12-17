import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as zmq from "zeromq";
import { z85Encode } from "../keys.js";
import { privateDir, readJson, writePrivateJson } from "../paths.js";
import {
  decode,
  encode,
  encodeJoinCode,
  errorResult,
  type HubMessage,
  type MachineInfo,
  type MachineMessage,
  PROTOCOL_VERSION,
  type ToolName,
  type ToolResult,
} from "../protocol.js";
import { Registry } from "./registry.js";

export interface HubOptions {
  /** The hub's state directory: its key and its registry. */
  dir: string;
  /** Where the hub listens for machines, as a ZeroMQ endpoint, for example `tcp://0.0.0.0:24745`. */
  listen: string;
  /** The address machines dial, written into join codes, for example `tcp://hub.example.com:24745`. */
  address?: string;
  /** How long a call waits for a machine that dropped off before it fails. */
  graceMs?: number;
  /** A machine is offline after this long without a heartbeat. */
  offlineAfterMs?: number;
  /** The most bytes of a whole file `read` gives a program. */
  readLimit?: number;
  /** How long a join code works. */
  inviteTtlMs?: number;
  /** The largest message accepted from a machine. */
  maxMessageBytes?: number;
  log?: (line: string) => void;
}

export interface MachineView {
  name: string;
  online: boolean;
  lastSeen: number | null;
  load: number | null;
  runningCalls: number;
  createdAt: number;
  info: MachineInfo | null;
}

interface Live {
  routingId: Buffer | undefined;
  lastSeen: number;
  online: boolean;
  load: number | null;
}

interface Pending {
  machine: string;
  sentAt: number;
  offlineSince: number | undefined;
  onOutput: ((text: string) => void) | undefined;
  finish: (result: ToolResult) => void;
}

export const DEFAULTS = {
  graceMs: 60_000,
  offlineAfterMs: 15_000,
  readLimit: 1024 * 1024,
  inviteTtlMs: 15 * 60_000,
  maxMessageBytes: 64 * 1024 * 1024,
};

/** A call younger than this is not yet expected in a machine's list of running calls. */
const CALL_SETTLE_MS = 3000;
/** How long a cancelled call waits for the machine to say the command is dead. */
const CANCEL_WAIT_MS = 5000;

/**
 * The hub: accepts machines over ZeroMQ with CURVE, knows which are online, and routes each tool call to the machine it
 * names. It selects nothing and schedules nothing.
 */
export class Hub {
  readonly registry: Registry;
  readonly publicKey: string;
  private readonly secretKey: string;
  private readonly context = new zmq.Context();
  private router: zmq.Router | undefined;
  private zap: zmq.Reply | undefined;
  private timer: NodeJS.Timeout | undefined;
  private sending: Promise<void> = Promise.resolve();
  private closed = false;
  /** Connections that said who they are, by routing identity. */
  private readonly sessions = new Map<string, string>();
  private readonly live = new Map<string, Live>();
  private readonly pending = new Map<string, Pending>();
  private readonly settings: Required<Omit<HubOptions, "dir" | "listen" | "address" | "log">>;
  private readonly log: (line: string) => void;

  constructor(private readonly options: HubOptions) {
    privateDir(options.dir);
    this.registry = new Registry(options.dir);
    const keyFile = join(options.dir, "hub-key.json");
    let keys = readJson<{ publicKey: string; secretKey: string }>(keyFile);
    if (!keys) {
      keys = zmq.curveKeyPair();
      writePrivateJson(keyFile, keys);
    }
    this.publicKey = keys.publicKey;
    this.secretKey = keys.secretKey;
    this.settings = {
      graceMs: options.graceMs ?? DEFAULTS.graceMs,
      offlineAfterMs: options.offlineAfterMs ?? DEFAULTS.offlineAfterMs,
      readLimit: options.readLimit ?? DEFAULTS.readLimit,
      inviteTtlMs: options.inviteTtlMs ?? DEFAULTS.inviteTtlMs,
      maxMessageBytes: options.maxMessageBytes ?? DEFAULTS.maxMessageBytes,
    };
    this.log = options.log ?? (() => {});
  }

  /** The endpoint the hub is bound to, with the real port when it asked for any. */
  get endpoint(): string {
    return this.router?.lastEndpoint ?? this.options.listen;
  }

  async start(): Promise<void> {
    // The key check runs inside ZeroMQ's handshake, before any message reaches this class. It must be bound first.
    this.zap = new zmq.Reply({ context: this.context, linger: 0 });
    await this.zap.bind("inproc://zeromq.zap.01");
    void this.authenticate(this.zap);

    this.router = new zmq.Router({
      context: this.context,
      curveServer: true,
      curveSecretKey: this.secretKey,
      zapDomain: "srh",
      mandatory: true,
      handover: true,
      maxMessageSize: this.settings.maxMessageBytes,
      handshakeInterval: 5000,
      heartbeatInterval: 5000,
      heartbeatTimeout: 15_000,
      sendTimeout: 2000,
      linger: 0,
    });
    await this.router.bind(this.options.listen);
    void this.receive(this.router);
    this.timer = setInterval(() => this.tick(), Math.max(50, Math.min(1000, Math.floor(this.settings.offlineAfterMs / 3))));
    this.log(`hub listening on ${this.endpoint}`);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const [id, call] of this.pending) {
      this.pending.delete(id);
      call.finish(errorResult("hub_stopped", "The hub stopped during the call; the command's outcome is unknown"));
    }
    await this.sending.catch(() => {});
    this.router?.close();
    this.zap?.close();
    this.registry.close();
  }

  /** Answers ZeroMQ's authentication requests: a CURVE key is accepted when the registry lists it. */
  private async authenticate(zap: zmq.Reply): Promise<void> {
    try {
      for await (const frames of zap) {
        const [version, sequence, , , , mechanism, key] = frames;
        let allowed = false;
        try {
          allowed = mechanism?.toString() === "CURVE" && key !== undefined && key.length === 32 && this.registry.isAllowedKey(z85Encode(key));
        } catch {
          allowed = false;
        }
        await zap.send([version ?? "1.0", sequence ?? "", allowed ? "200" : "400", allowed ? "OK" : "Unknown key", "", ""]);
      }
    } catch (error) {
      if (!this.closed) this.log(`authentication handler stopped: ${String(error)}`);
    }
  }

  private async receive(router: zmq.Router): Promise<void> {
    try {
      for await (const frames of router) {
        const [routingId, payload] = frames;
        if (!routingId || !payload || frames.length !== 2) continue;
        const message = decode<MachineMessage>(payload);
        if (!message) continue;
        try {
          this.handle(Buffer.from(routingId), message);
        } catch (error) {
          this.log(`could not handle a ${message.t} message: ${String(error)}`);
        }
      }
    } catch (error) {
      if (!this.closed) this.log(`hub socket stopped: ${String(error)}`);
    }
  }

  private send(routingId: Buffer, message: HubMessage): Promise<void> {
    const attempt = this.sending.then(async () => {
      if (this.closed || !this.router) throw new Error("The hub is stopped");
      await this.router.send([routingId, encode(message)]);
    });
    this.sending = attempt.catch(() => {});
    return attempt;
  }

  private reply(routingId: Buffer, message: HubMessage): void {
    this.send(routingId, message).catch(() => {});
  }

  private handle(routingId: Buffer, message: MachineMessage): void {
    const key = routingId.toString("hex");
    const now = Date.now();

    if (message.t === "join") {
      if (message.v !== PROTOCOL_VERSION) return this.reply(routingId, { t: "refused", reason: versionMismatch(message.v) });
      try {
        const name = this.registry.consumeInvite(message.invite, message.publicKey, message.token, message.info, now);
        this.log(`machine ${name} joined`);
        this.reply(routingId, { t: "joined", name });
      } catch (error) {
        this.reply(routingId, { t: "refused", reason: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    if (message.t === "hello") {
      if (message.v !== PROTOCOL_VERSION) return this.reply(routingId, { t: "refused", reason: versionMismatch(message.v) });
      const name = this.registry.machineByToken(message.token);
      if (!name) return this.reply(routingId, { t: "refused", reason: "This machine is not registered with the hub. Join again with a new code" });
      for (const [other, owner] of this.sessions) if (owner === name && other !== key) this.sessions.delete(other);
      this.sessions.set(key, name);
      const before = this.live.get(name);
      this.live.set(name, { routingId, lastSeen: now, online: true, load: before?.load ?? null });
      this.registry.seen(name, message.info, now);
      if (!before?.online) this.log(`machine ${name} online`);
      this.reply(routingId, { t: "welcome", name, graceMs: this.settings.graceMs, readLimit: this.settings.readLimit });
      this.reconcile(name, message.calls, now);
      return;
    }

    if (message.t === "leave") {
      const name = this.registry.machineByToken(message.token);
      if (name) this.revoke(name, "The machine left the pool");
      this.reply(routingId, { t: "bye", reason: "left" });
      return;
    }

    const name = this.sessions.get(key);
    if (!name) return this.reply(routingId, { t: "who" });
    const live = this.live.get(name);
    if (!live) return this.reply(routingId, { t: "who" });
    if (!live.online) this.log(`machine ${name} online`);
    live.lastSeen = now;
    live.online = true;
    for (const call of this.pending.values()) if (call.machine === name) call.offlineSince = undefined;

    if (message.t === "heartbeat") {
      live.load = message.load;
      this.reply(routingId, { t: "ack" });
      this.reconcile(name, message.calls, now);
    } else if (message.t === "output") {
      const call = this.pending.get(message.id);
      if (call?.machine === name) call.onOutput?.(message.text);
    } else if (message.t === "result") {
      const call = this.pending.get(message.id);
      if (call?.machine === name) {
        this.pending.delete(message.id);
        call.finish(message.result);
      }
    }
  }

  /** Fails the calls the hub still waits for that the machine no longer runs: its service restarted, or the call never arrived. */
  private reconcile(name: string, running: string[], now: number): void {
    const alive = new Set(running);
    for (const [id, call] of this.pending) {
      if (call.machine !== name || alive.has(id) || now - call.sentAt < CALL_SETTLE_MS) continue;
      this.pending.delete(id);
      call.finish(errorResult("call_lost", `${name} is no longer running this call (its service restarted, or the call did not arrive). The command's outcome is unknown`));
    }
  }

  private tick(): void {
    const now = Date.now();
    for (const [name, live] of this.live) {
      if (live.online && now - live.lastSeen > this.settings.offlineAfterMs) {
        live.online = false;
        this.registry.seen(name, undefined, live.lastSeen);
        this.log(`machine ${name} offline`);
        for (const call of this.pending.values()) if (call.machine === name) call.offlineSince ??= now;
      }
    }
    for (const [id, call] of this.pending) {
      if (call.offlineSince !== undefined && now - call.offlineSince > this.settings.graceMs) {
        this.pending.delete(id);
        call.finish(
          errorResult("connection_lost", `The connection to ${call.machine} was lost during the call and did not come back in ${Math.round(this.settings.graceMs / 1000)} seconds. The command's outcome is unknown`),
        );
      }
    }
  }

  /** Runs one tool on one machine. Failures of the call itself come back as error results, never as exceptions. */
  async call(
    machine: string,
    tool: ToolName,
    args: Record<string, unknown>,
    cwd: string | undefined,
    options: { signal?: AbortSignal; onOutput?: (text: string) => void } = {},
  ): Promise<ToolResult> {
    const known = this.registry.machines().map((record) => record.name);
    if (!known.includes(machine)) {
      const list = known.length > 0 ? `The machines are: ${known.join(", ")}` : "No machine is registered";
      return errorResult("unknown_machine", `There is no machine named ${machine}. ${list}`);
    }
    const live = this.live.get(machine);
    if (!live?.online || !live.routingId) return errorResult("machine_offline", `${machine} is offline${lastSeenText(live?.lastSeen)}`);
    if (options.signal?.aborted) return errorResult("cancelled", "The call was cancelled");

    const id = randomUUID();
    const routingId = live.routingId;
    return new Promise<ToolResult>((resolve) => {
      let cancelTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        this.reply(routingId, { t: "cancel", id });
        cancelTimer = setTimeout(() => {
          if (this.pending.delete(id)) finish(errorResult("cancelled", "The call was cancelled"));
        }, CANCEL_WAIT_MS);
      };
      const finish = (result: ToolResult) => {
        if (cancelTimer) clearTimeout(cancelTimer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      this.pending.set(id, { machine, sentAt: Date.now(), offlineSince: undefined, onOutput: options.onOutput, finish });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.send(routingId, { t: "call", id, tool, args, ...(cwd === undefined ? {} : { cwd }) }).catch(() => {
        if (this.pending.delete(id)) finish(errorResult("machine_offline", `${machine} could not be reached`));
      });
    });
  }

  machines(): MachineView[] {
    return this.registry.machines().map((record) => {
      const live = this.live.get(record.name);
      let runningCalls = 0;
      for (const call of this.pending.values()) if (call.machine === record.name) runningCalls++;
      return {
        name: record.name,
        online: live?.online ?? false,
        lastSeen: live?.lastSeen ?? record.lastSeen,
        load: live?.online ? live.load : null,
        runningCalls,
        createdAt: record.createdAt,
        info: record.info,
      };
    });
  }

  /** A join code for a new machine named `name`. It works once, for a few minutes. */
  invite(name: string, address?: string): { code: string; expiresAt: number } {
    const hub = normalizeAddress(address ?? this.options.address ?? publicFromListen(this.endpoint));
    const invite = this.registry.createInvite(name, zmq.curveKeyPair(), this.settings.inviteTtlMs);
    const code = encodeJoinCode({ v: 1, hub, hubKey: this.publicKey, publicKey: invite.publicKey, secretKey: invite.secretKey, token: invite.token, name });
    return { code, expiresAt: invite.expiresAt };
  }

  /** Removes a machine: its key and token stop working, and its calls fail. Whether there was one. */
  revoke(name: string, reason = "The machine was removed from the pool"): boolean {
    const live = this.live.get(name);
    if (live?.routingId) this.reply(live.routingId, { t: "bye", reason });
    for (const [key, owner] of this.sessions) if (owner === name) this.sessions.delete(key);
    this.live.delete(name);
    for (const [id, call] of this.pending) {
      if (call.machine !== name) continue;
      this.pending.delete(id);
      call.finish(errorResult("machine_removed", `${name} was removed from the pool during the call`));
    }
    const removed = this.registry.revoke(name);
    if (removed) this.log(`machine ${name} removed`);
    return removed;
  }
}

function versionMismatch(theirs: number): string {
  return `The machine speaks protocol ${theirs} and the hub speaks ${PROTOCOL_VERSION}. Install the same version of simple-remote-hands on both`;
}

function lastSeenText(lastSeen: number | undefined): string {
  if (!lastSeen) return "";
  const seconds = Math.max(0, Math.round((Date.now() - lastSeen) / 1000));
  if (seconds < 120) return ` (last seen ${seconds} seconds ago)`;
  if (seconds < 7200) return ` (last seen ${Math.round(seconds / 60)} minutes ago)`;
  return ` (last seen ${Math.round(seconds / 3600)} hours ago)`;
}

/** `host:port` or a full endpoint, as the endpoint a machine connects to. */
/**
 * The address machines dial: `host:port` for the hub's own port, or `wss://host/path` when the hub is behind a proxy
 * that carries TCP as a WebSocket, such as a Cloudflare Tunnel.
 */
export function normalizeAddress(address: string): string {
  if (/^wss?:\/\//.test(address)) {
    if (!URL.canParse(address) || /\s/.test(address)) throw new Error(`"${address}" is not a WebSocket address: give wss://host/path`);
    return address;
  }
  const endpoint = address.includes("://") ? address : `tcp://${address}`;
  if (!/^tcp:\/\/[^:/\s]+:\d+$/.test(endpoint) && !/^tcp:\/\/\[[0-9a-fA-F:]+\]:\d+$/.test(endpoint)) {
    throw new Error(`"${address}" is not an address machines can dial: give host:port, or wss://host/path`);
  }
  return endpoint;
}

function publicFromListen(endpoint: string): string {
  if (/^tcp:\/\/(0\.0\.0\.0|\*|\[::\])[:]/.test(endpoint)) {
    throw new Error("The hub does not know the address machines should dial. Give it: srh hub invite <name> --address host:port");
  }
  return endpoint;
}
