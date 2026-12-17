import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";

const MARK = "__SRH_ENV__";

/**
 * The environment of the user's login shell, or undefined when it cannot be read in time. A service started by systemd
 * or launchd does not get it (launchd gives `/usr/bin:/bin:/usr/sbin:/sbin` as the path), so commands would not find
 * the tools the user installed. The shell runs this same Node to print the environment, which works in any shell.
 */
export function captureShellEnv(timeoutMs = 10_000): Promise<NodeJS.ProcessEnv | undefined> {
  const shell = process.env.SHELL || loginShell();
  if (!shell || !existsSync(shell)) return Promise.resolve(undefined);
  const script = `process.stdout.write(${JSON.stringify(MARK)}+JSON.stringify(process.env)+${JSON.stringify(MARK)})`;
  const command = `'${process.execPath.replaceAll("'", `'\\''`)}' -e '${script}'`;
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const done = (value: NodeJS.ProcessEnv | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const child = spawn(shell, ["-l", "-i", "-c", command], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      done(undefined);
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", () => done(undefined));
    child.on("close", () => {
      const start = output.indexOf(MARK);
      const end = output.lastIndexOf(MARK);
      if (start === -1 || end <= start) return done(undefined);
      try {
        const env = JSON.parse(output.slice(start + MARK.length, end)) as NodeJS.ProcessEnv;
        // Left by the shell that printed it, and wrong for the commands that will run.
        for (const name of ["_", "SHLVL", "PWD", "OLDPWD"]) delete env[name];
        done(env);
      } catch {
        done(undefined);
      }
    });
  });
}

function loginShell(): string | undefined {
  try {
    return userInfo().shell ?? undefined;
  } catch {
    return undefined;
  }
}

/** macOS ships bash 3.2 as `/bin/bash`; a newer one, when installed, is the better shell for `bash`. */
export function preferredShell(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  return ["/opt/homebrew/bin/bash", "/usr/local/bin/bash"].find((path) => existsSync(path));
}
