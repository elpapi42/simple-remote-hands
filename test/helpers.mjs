import { execSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../dist/hub/hub.js";
import { joinHub, Machine } from "../dist/machine/machine.js";

export const tempDir = (label) => realpathSync(mkdtempSync(join(tmpdir(), `srh-${label}-`)));

export async function until(check, timeoutMs = 8000, label = "condition") {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A hub on a free loopback port with short timings. */
export async function startHub(overrides = {}) {
  const hub = new Hub({ dir: tempDir("hub"), listen: "tcp://127.0.0.1:0", offlineAfterMs: 600, graceMs: 800, ...overrides });
  await hub.start();
  return hub;
}

/** Joins a new machine named `name` and starts its daemon. */
export async function addMachine(hub, name, options = {}) {
  const dir = options.dir ?? tempDir(`machine-${name}`);
  const workspace = options.workspace ?? tempDir(`work-${name}`);
  const { code } = hub.invite(name);
  await joinHub(code, { dir, defaultDir: workspace, description: options.description ?? "", timeoutMs: 3000 });
  const machine = await startMachine(dir);
  await until(() => hub.machines().find((m) => m.name === name)?.online, 8000, `${name} online`);
  return { machine, dir, workspace, code };
}

export async function startMachine(dir) {
  const machine = new Machine({ dir, heartbeatMs: 150, captureEnv: false, inhibitSleep: false });
  await machine.start();
  return machine;
}

/** How many `sleep <seconds>` processes run. The pattern is written so the shell that runs pgrep does not match it. */
export function sleeping(seconds) {
  const pattern = `sleep ${seconds.slice(0, -1)}[${seconds.slice(-1)}]`;
  return Number(execSync(`pgrep -f '${pattern}' | wc -l`).toString().trim());
}

/**
 * A WebSocket server that carries each connection to a TCP port, as a Cloudflare Tunnel route with a `tcp://` service
 * does. `stop()` drops every connection; `start()` listens again on the same port.
 */
export async function startWebSocketProxy(targetPort, path = "/srh") {
  const { WebSocketServer } = await import("ws");
  const { connect } = await import("node:net");
  let server;
  let port = 0;
  const listen = () =>
    new Promise((resolve) => {
      server = new WebSocketServer({ host: "127.0.0.1", port, path }, () => {
        port = server.address().port;
        resolve();
      });
      server.on("connection", (ws) => {
        const tcp = connect(targetPort, "127.0.0.1");
        ws.on("message", (data) => tcp.write(data));
        tcp.on("data", (chunk) => ws.send(chunk));
        ws.on("close", () => tcp.destroy());
        ws.on("error", () => tcp.destroy());
        tcp.on("close", () => ws.close());
        tcp.on("error", () => ws.close());
      });
    });
  await listen();
  return {
    get url() {
      return `ws://127.0.0.1:${port}${path}`;
    },
    start: listen,
    stop: () =>
      new Promise((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}
