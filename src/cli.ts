#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type HubConfig, readHubConfig, writeHubConfig } from "./hub/config.js";
import { DEFAULTS, Hub, type MachineView, normalizeAddress } from "./hub/hub.js";
import { HubHttp, parseListen } from "./hub/server.js";
import { machinesText } from "./hub/tools.js";
import { configFile, readConfig, writeConfig } from "./machine/config.js";
import { joinHub, leaveHub, logFile, Machine, type MachineStatus, statusFile } from "./machine/machine.js";
import { hubDir, machineDir, readJson } from "./paths.js";
import { type Role, serviceManager, type ServiceSpec } from "./service/index.js";
import { VERSION } from "./version.js";

const HELP = `Simple Remote Hands ${VERSION}: a pool of remote machines for AI agents.

On the hub (the machine the agent runs on):
  srh hub start [--address <host:port | wss://host/path>] [--listen <host:port>] [--mcp 127.0.0.1:<port>] [--grace <seconds>]
                                 Install and start the hub as a service
  srh hub invite <name> [--address <host:port | wss://host/path>]
                                 Print a join code for a new machine (works once, for 15 minutes)
  srh hub machines [--json]      List the machines and whether each is online
  srh hub revoke <name>          Remove a machine from the pool
  srh hub status                 Show the service, the addresses and the MCP URL
  srh hub stop                   Stop the service and remove it (the registry is kept)
  srh hub run                    Run the hub in this terminal

On each machine of the pool:
  srh machine join <code> [--dir <path>] [--description <text>] [--shell <path>] [--no-service]
                                 Join the hub and start the machine's service
  srh machine describe <text>    Say what agents should know about this machine
  srh machine dir <path>         Set where calls run when they name no directory
  srh machine status             Show the connection to the hub
  srh machine log [-n <count>] [--json]
                                 Show the calls that ran on this machine
  srh machine start | stop       Install and start, or stop and remove, the service (membership is kept)
  srh machine leave [--no-service]
                                 Leave the pool and remove the service (--no-service leaves the service alone)
  srh machine run                Run the machine's daemon in this terminal

State is kept in ~/.srh (or $SRH_HOME).`;

class Failure extends Error {}

function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

function serviceSpec(role: Role): ServiceSpec {
  const env: Record<string, string> = {};
  // The service gets the installer's own path and shell, so it finds the same programs this terminal does.
  for (const name of ["PATH", "SHELL", "SRH_HOME"]) if (process.env[name]) env[name] = process.env[name] as string;
  return {
    role,
    description: role === "hub" ? "Simple Remote Hands hub" : "Simple Remote Hands machine",
    node: process.execPath,
    script: realpathSync(fileURLToPath(import.meta.url)),
    env,
  };
}

async function installService(role: Role): Promise<string[]> {
  const manager = serviceManager();
  await manager.install(serviceSpec(role));
  return manager.notes(role);
}

async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, timeoutMs: number): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > end) return undefined;
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function untilStopped(close: () => Promise<void>): Promise<void> {
  await new Promise<void>((done) => {
    const stop = () => void close().finally(done);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

// ---- hub -------------------------------------------------------------------

async function admin<T>(path: string, body?: unknown): Promise<T> {
  const config = readHubConfig(hubDir());
  let response: Response;
  try {
    response = await fetch(`http://${config.mcp}${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new Failure("The hub is not running on this machine. Start it: srh hub start");
  }
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Failure(result.error ?? `The hub answered ${response.status}`);
  return result;
}

function endpointOf(value: string): string {
  return value.includes("://") ? value : `tcp://${value}`;
}

async function hubCommand(command: string | undefined, args: string[]): Promise<void> {
  const dir = hubDir();
  if (command === "run") {
    const config = readHubConfig(dir);
    const readLimit = config.readLimitBytes ?? DEFAULTS.readLimit;
    const hub = new Hub({
      dir,
      listen: config.listen,
      ...(config.address ? { address: config.address } : {}),
      ...(config.graceSeconds === undefined ? {} : { graceMs: config.graceSeconds * 1000 }),
      readLimit,
      log,
    });
    await hub.start();
    const web = new HubHttp({ hub, listen: config.mcp, readLimit });
    await web.start();
    log(`MCP server on http://${config.mcp}/mcp`);
    await untilStopped(async () => {
      await web.close();
      await hub.close();
    });
    return;
  }
  if (command === "start") {
    const { values } = parseArgs({
      args,
      options: { listen: { type: "string" }, mcp: { type: "string" }, address: { type: "string" }, grace: { type: "string" } },
    });
    const config: HubConfig = { ...readHubConfig(dir) };
    if (values.listen) config.listen = endpointOf(values.listen);
    if (values.mcp) config.mcp = values.mcp;
    if (values.address) config.address = normalizeAddress(values.address);
    if (values.grace) {
      const seconds = Number(values.grace);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Failure("--grace takes a number of seconds");
      config.graceSeconds = seconds;
    }
    parseListen(config.mcp);
    writeHubConfig(dir, config);
    const notes = await installService("hub");
    const info = await waitFor(() => admin<{ endpoint: string }>("/admin/info").catch(() => undefined), 15_000);
    if (!info) throw new Failure(`The hub's service did not come up. Read its log: ${serviceManager().logsCommand("hub")}`);
    console.log(`The hub is running.
  Machines connect to: ${info.endpoint}${config.address ? ` (dialed as ${config.address})` : ""}
  MCP server:          http://${config.mcp}/mcp (this machine only)

Next: srh hub invite <name>, then run the printed command on that machine.`);
    if (!config.address && /\/\/(0\.0\.0\.0|\*|\[::\])/.test(info.endpoint)) {
      console.log("\nThe hub does not know its public address yet. Give it once: srh hub start --address <host:port>");
    }
    for (const note of notes) console.log(`\nNote: ${note}`);
    return;
  }
  if (command === "stop") {
    await serviceManager().uninstall("hub");
    console.log("The hub's service is stopped and removed. Its registry is kept.");
    return;
  }
  if (command === "status") {
    const config = readHubConfig(dir);
    const state = await serviceManager().state("hub");
    console.log(`Service: ${state}`);
    const info = await admin<{ endpoint: string; version: string }>("/admin/info").catch(() => undefined);
    if (!info) return console.log("The hub does not answer on this machine.");
    const { machines } = await admin<{ machines: MachineView[] }>("/admin/machines");
    console.log(`Version: ${info.version}
Machines connect to: ${info.endpoint}${config.address ? ` (dialed as ${config.address})` : ""}
MCP server: http://${config.mcp}/mcp
Machines: ${machines.length} registered, ${machines.filter((machine) => machine.online).length} online`);
    return;
  }
  if (command === "invite") {
    const { values, positionals } = parseArgs({ args, options: { address: { type: "string" } }, allowPositionals: true });
    const name = positionals[0];
    if (!name) throw new Failure("Name the machine: srh hub invite <name>");
    const invite = await admin<{ code: string; expiresAt: number }>("/admin/invite", { name, ...(values.address ? { address: values.address } : {}) });
    const minutes = Math.round((invite.expiresAt - Date.now()) / 60_000);
    console.log(`On the machine, run:

  srh machine join ${invite.code}

The code works once and expires in ${minutes} minutes. Whoever has it can register as ${name}, so send it privately.`);
    return;
  }
  if (command === "machines") {
    const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
    const list = await admin<{ machines: MachineView[]; invites: { name: string; expiresAt: number }[] }>("/admin/machines");
    if (values.json) return console.log(JSON.stringify(list, null, 2));
    console.log(machinesText(list.machines));
    for (const invite of list.invites) {
      console.log(`${invite.name}: invited, not joined yet (the code expires in ${Math.max(0, Math.round((invite.expiresAt - Date.now()) / 60_000))} minutes)`);
    }
    return;
  }
  if (command === "revoke") {
    const name = args[0];
    if (!name) throw new Failure("Name the machine: srh hub revoke <name>");
    const { removed } = await admin<{ removed: boolean }>("/admin/revoke", { name });
    console.log(removed ? `${name} is removed from the pool.` : `There is no machine or invitation named ${name}.`);
    return;
  }
  throw new Failure(`Unknown command: srh hub ${command ?? ""}\n\n${HELP}`);
}

// ---- machine ---------------------------------------------------------------

function requireConfig(dir: string) {
  const config = readConfig(dir);
  if (!config) throw new Failure("This machine has not joined a hub. Run: srh machine join <code>");
  return config;
}

function existingDir(path: string): string {
  const absolute = resolve(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path === "~" ? homedir() : path);
  if (!existsSync(absolute)) throw new Failure(`${absolute} does not exist`);
  return realpathSync(absolute);
}

/** On macOS, background programs cannot open these folders without Full Disk Access. */
function protectedFolder(dir: string): boolean {
  if (process.platform !== "darwin") return false;
  const home = homedir();
  return ["Desktop", "Documents", "Downloads", "Library/Mobile Documents"].some((name) => dir === join(home, name) || dir.startsWith(`${join(home, name)}/`)) || dir.startsWith("/Volumes/");
}

async function machineCommand(command: string | undefined, args: string[]): Promise<void> {
  const dir = machineDir();
  if (command === "run") {
    const machine = new Machine({ dir, log });
    await machine.start();
    await untilStopped(() => machine.close());
    return;
  }
  if (command === "join") {
    const { values, positionals } = parseArgs({
      args,
      options: { dir: { type: "string" }, description: { type: "string" }, shell: { type: "string" }, "no-service": { type: "boolean" } },
      allowPositionals: true,
    });
    const code = positionals[0];
    if (!code) throw new Failure("Give the join code: srh machine join <code>");
    const config = await joinHub(code, {
      dir,
      defaultDir: values.dir ? existingDir(values.dir) : homedir(),
      ...(values.description ? { description: values.description } : {}),
      ...(values.shell ? { shell: values.shell } : {}),
    });
    console.log(`Joined the hub at ${config.hub} as ${config.name}.`);
    if (values["no-service"]) return console.log("No service was installed. Run the daemon yourself: srh machine run");
    const notes = await installService("machine");
    const status = await waitFor(() => {
      const current = readJson<MachineStatus>(statusFile(dir));
      return current && current.state !== "connecting" ? current : undefined;
    }, 20_000);
    if (status?.state === "connected") console.log("The machine's service is running and connected.");
    else console.log(`The service is installed but not connected yet. Check: srh machine status, and its log: ${serviceManager().logsCommand("machine")}`);
    console.log(`Calls run in ${config.defaultDir} unless they name a directory. Tell agents about this machine: srh machine describe "<text>"`);
    if (protectedFolder(config.defaultDir)) notes.push(`${config.defaultDir} is one of the folders macOS protects: calls there fail until Node has Full Disk Access.`);
    for (const note of notes) console.log(`\nNote: ${note}`);
    return;
  }
  if (command === "describe") {
    const config = requireConfig(dir);
    const text = args.join(" ").trim();
    writeConfig(dir, { ...config, description: text });
    console.log(text ? "The description is saved; the hub has it within a few seconds." : "The description is cleared.");
    return;
  }
  if (command === "dir") {
    const config = requireConfig(dir);
    if (!args[0]) throw new Failure("Give the directory: srh machine dir <path>");
    const defaultDir = existingDir(args[0]);
    writeConfig(dir, { ...config, defaultDir });
    console.log(`Calls now run in ${defaultDir} unless they name a directory. Restart the service for it to apply: srh machine start`);
    return;
  }
  if (command === "status") {
    const config = requireConfig(dir);
    const manager = serviceManager();
    const state = await manager.state("machine");
    const status = readJson<MachineStatus>(statusFile(dir));
    const fresh = status && Date.now() - status.updatedAt < 30_000 && state === "running";
    console.log(`Machine: ${config.name}
Hub: ${config.hub}
Service: ${state}
Connection: ${fresh ? status.state : "unknown (the daemon is not running)"}${fresh && status.reason ? ` (${status.reason})` : ""}
Running calls: ${fresh ? status.runningCalls : 0}
Default directory: ${config.defaultDir}
Description: ${config.description || "(none)"}`);
    const definition = manager.definitionPath("machine");
    if (existsSync(definition)) {
      const text = readFileSync(definition, "utf8");
      const spec = serviceSpec("machine");
      if (!text.includes(spec.node) || !text.includes(spec.script)) {
        console.log("\nNote: the service was installed with another Node or from another location. Rewrite it: srh machine start");
      }
    }
    if (protectedFolder(config.defaultDir)) console.log(`\nNote: ${config.defaultDir} is one of the folders macOS protects: calls there fail until Node has Full Disk Access.`);
    return;
  }
  if (command === "log") {
    const { values } = parseArgs({ args, options: { n: { type: "string", short: "n" }, json: { type: "boolean" } } });
    const count = Number(values.n ?? 50);
    if (!existsSync(logFile(dir))) return console.log("No call has run on this machine.");
    const lines = readFileSync(logFile(dir), "utf8").trim().split("\n").slice(-count);
    if (values.json) return console.log(lines.join("\n"));
    for (const line of lines) {
      const entry = JSON.parse(line) as { time: string; tool: string; cwd?: string; command?: string; path?: string; exitCode?: number; code?: string; isError: boolean; durationMs: number };
      const outcome = entry.exitCode !== undefined ? `exit ${entry.exitCode}` : entry.isError ? (entry.code ?? "error") : "ok";
      console.log(`${entry.time}  ${entry.tool.padEnd(5)} ${outcome.padEnd(8)} ${(entry.durationMs / 1000).toFixed(1).padStart(7)}s  ${entry.cwd ?? ""}  ${entry.command ?? entry.path ?? ""}`);
    }
    return;
  }
  if (command === "start") {
    requireConfig(dir);
    const notes = await installService("machine");
    console.log("The machine's service is installed and started.");
    for (const note of notes) console.log(`\nNote: ${note}`);
    return;
  }
  if (command === "stop") {
    await serviceManager().uninstall("machine");
    console.log("The machine's service is stopped and removed. It is still a member of the pool: srh machine start brings it back.");
    return;
  }
  if (command === "leave") {
    const { values } = parseArgs({ args, options: { "no-service": { type: "boolean" } } });
    const config = requireConfig(dir);
    // The service belongs to the user, not to this state directory: a machine that ran without one (join --no-service,
    // a second SRH_HOME) must not remove another's.
    if (!values["no-service"]) await serviceManager().uninstall("machine").catch(() => {});
    const confirmed = await leaveHub(config);
    rmSync(configFile(dir), { force: true });
    rmSync(statusFile(dir), { force: true });
    console.log(confirmed ? `${config.name} left the pool.` : `The hub did not answer. This machine's keys are deleted; on the hub, run: srh hub revoke ${config.name}`);
    return;
  }
  throw new Failure(`Unknown command: srh machine ${command ?? ""}\n\n${HELP}`);
}

async function main(): Promise<void> {
  const [group, command, ...rest] = process.argv.slice(2);
  if (group === "--version" || group === "-v") return console.log(VERSION);
  if (group === undefined || group === "help" || group === "--help" || group === "-h") return console.log(HELP);
  if (group === "hub") return hubCommand(command, rest);
  if (group === "machine") return machineCommand(command, rest);
  throw new Failure(`Unknown command: srh ${group}\n\n${HELP}`);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
