import { execFile } from "node:child_process";
import { LaunchdManager } from "./launchd.js";
import { SystemdManager } from "./systemd.js";

export type Role = "hub" | "machine";

/** What the service runs: this program with `<role> run`, and the environment it needs. */
export interface ServiceSpec {
  role: Role;
  description: string;
  /** The Node binary and the script, as absolute paths. */
  node: string;
  script: string;
  env: Record<string, string>;
}

export type ServiceState = "running" | "stopped" | "not-installed";

/** One way to keep a role running as a service of the current user: systemd on Linux, launchd on macOS. */
export interface ServiceManager {
  readonly kind: "systemd" | "launchd";
  /** Writes the definition, then starts the service, or restarts it when it runs already. */
  install(spec: ServiceSpec): Promise<void>;
  /** Stops the service and removes its definition. The role's state directory is kept. */
  uninstall(role: Role): Promise<void>;
  state(role: Role): Promise<ServiceState>;
  definitionPath(role: Role): string;
  /** How a person reads the service's log. */
  logsCommand(role: Role): string;
  /** Notes for the person installing, such as what the system does not let a user service do. */
  notes(role: Role): Promise<string[]>;
}

export function serviceManager(): ServiceManager {
  if (process.platform === "linux") return new SystemdManager();
  if (process.platform === "darwin") return new LaunchdManager();
  throw new Error(`Services are supported on Linux (systemd) and macOS (launchd), not on ${process.platform}. Run it in the foreground: srh <hub|machine> run`);
}

export interface Ran {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a program and returns its result; never throws. */
export function run(command: string, args: string[], timeoutMs = 20_000): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0;
      resolve({ ok: !error, code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export async function mustRun(command: string, args: string[], what: string): Promise<void> {
  const result = await run(command, args);
  if (!result.ok) throw new Error(`Could not ${what}: ${(result.stderr || result.stdout).trim() || `${command} failed`}`);
}
