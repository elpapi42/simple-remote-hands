import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mustRun, type Role, run, type ServiceManager, type ServiceSpec, type ServiceState } from "./index.js";

export const launchdLabel = (role: Role): string => `com.simple-remote-hands.${role}`;
const logPath = (role: Role): string => join(homedir(), "Library", "Logs", "simple-remote-hands", `${role}.log`);

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function launchdPlist(spec: ServiceSpec, log = logPath(spec.role)): string {
  const environment = Object.entries(spec.env)
    .map(([name, value]) => `    <key>${xml(name)}</key>\n    <string>${xml(value)}</string>`)
    .join("\n");
  const args = [spec.node, spec.script, spec.role, "run"].map((arg) => `    <string>${xml(arg)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Managed by simple-remote-hands -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${launchdLabel(spec.role)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

/**
 * A launchd agent of the logged-in user. Written from launchd's documentation and not yet run on a Mac by the author:
 * `bootstrap` loads the agent into the user's graphical session, `bootout` removes it, `print` reports it.
 */
export class LaunchdManager implements ServiceManager {
  readonly kind = "launchd" as const;
  private readonly domain = `gui/${process.getuid?.() ?? 501}`;

  definitionPath(role: Role): string {
    return join(homedir(), "Library", "LaunchAgents", `${launchdLabel(role)}.plist`);
  }

  logsCommand(role: Role): string {
    return `tail -f "${logPath(role)}"`;
  }

  async install(spec: ServiceSpec): Promise<void> {
    const path = this.definitionPath(spec.role);
    mkdirSync(join(path, ".."), { recursive: true });
    mkdirSync(join(logPath(spec.role), ".."), { recursive: true });
    writeFileSync(path, launchdPlist(spec));
    // Loading an agent that is loaded already fails, so it is removed first; that fails harmlessly when it was not.
    await run("launchctl", ["bootout", `${this.domain}/${launchdLabel(spec.role)}`]);
    await mustRun("launchctl", ["bootstrap", this.domain, path], `load ${launchdLabel(spec.role)} (run this in a terminal on the Mac itself, logged in as its user, not over SSH)`);
    await run("launchctl", ["kickstart", `${this.domain}/${launchdLabel(spec.role)}`]);
  }

  async uninstall(role: Role): Promise<void> {
    const path = this.definitionPath(role);
    if (!existsSync(path)) return;
    await run("launchctl", ["bootout", `${this.domain}/${launchdLabel(role)}`]);
    rmSync(path, { force: true });
  }

  async state(role: Role): Promise<ServiceState> {
    if (!existsSync(this.definitionPath(role))) return "not-installed";
    const result = await run("launchctl", ["print", `${this.domain}/${launchdLabel(role)}`]);
    return result.ok && /state = running/.test(result.stdout) ? "running" : "stopped";
  }

  async notes(role: Role): Promise<string[]> {
    const notes = ["The service runs while you are logged in to this Mac. macOS lists it under System Settings, General, Login Items, where it can be switched off."];
    if (role === "machine") {
      notes.push(
        "macOS keeps background programs out of Desktop, Documents, Downloads, iCloud Drive and external disks unless Node has Full Disk Access (System Settings, Privacy & Security). Workspaces elsewhere in your home folder need nothing.",
      );
    }
    return notes;
  }
}
