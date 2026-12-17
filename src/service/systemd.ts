import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { mustRun, type Role, run, type ServiceManager, type ServiceSpec, type ServiceState } from "./index.js";

export const unitName = (role: Role): string => `srh-${role}.service`;

/** One argument of a unit file, quoted so spaces and the characters systemd expands stay literal. */
function quote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
}

export function systemdUnit(spec: ServiceSpec): string {
  const environment = Object.entries(spec.env).map(([name, value]) => `Environment=${quote(`${name}=${value}`)}`);
  return [
    "# Managed by simple-remote-hands",
    "[Unit]",
    `Description=${spec.description}`,
    "After=network-online.target",
    "",
    "[Service]",
    "Type=exec",
    `ExecStart=${quote(spec.node)} ${quote(spec.script)} ${spec.role} run`,
    ...environment,
    "Restart=always",
    "RestartSec=3s",
    "KillMode=control-group",
    "UMask=0077",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export class SystemdManager implements ServiceManager {
  readonly kind = "systemd" as const;

  definitionPath(role: Role): string {
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", unitName(role));
  }

  logsCommand(role: Role): string {
    return `journalctl --user -u ${unitName(role)} -f`;
  }

  async install(spec: ServiceSpec): Promise<void> {
    const path = this.definitionPath(spec.role);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, systemdUnit(spec));
    await mustRun("systemctl", ["--user", "daemon-reload"], "reload the systemd user services");
    await mustRun("systemctl", ["--user", "enable", unitName(spec.role)], `enable ${unitName(spec.role)}`);
    await mustRun("systemctl", ["--user", "restart", unitName(spec.role)], `start ${unitName(spec.role)}`);
  }

  async uninstall(role: Role): Promise<void> {
    const path = this.definitionPath(role);
    if (!existsSync(path)) return;
    await run("systemctl", ["--user", "disable", "--now", unitName(role)]);
    rmSync(path, { force: true });
    await run("systemctl", ["--user", "daemon-reload"]);
  }

  async state(role: Role): Promise<ServiceState> {
    if (!existsSync(this.definitionPath(role))) return "not-installed";
    const result = await run("systemctl", ["--user", "is-active", unitName(role)]);
    return result.stdout.trim() === "active" ? "running" : "stopped";
  }

  /** A user service stops when its user logs out, unless the user lingers. Lingering is switched on when possible. */
  async notes(): Promise<string[]> {
    const user = userInfo().username;
    const linger = await run("loginctl", ["show-user", user, "--property=Linger", "--value"]);
    if (linger.stdout.trim() === "yes") return [];
    const enabled = await run("loginctl", ["enable-linger", user]);
    if (enabled.ok) return [];
    return [`The service stops when ${user} logs out. To keep it running, an administrator runs: loginctl enable-linger ${user}`];
  }
}
