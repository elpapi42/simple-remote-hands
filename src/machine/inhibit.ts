import { type ChildProcess, spawn } from "node:child_process";

/**
 * Keeps the machine from going to sleep for being idle while a call runs: `systemd-inhibit` on Linux, `caffeinate` on
 * macOS. Closing the lid still sleeps it. Where neither program exists, nothing happens.
 */
export class SleepInhibitor {
  private child: ChildProcess | undefined;
  private release: NodeJS.Timeout | undefined;

  /** Call with the number of running calls each time it changes. */
  update(running: number): void {
    if (running > 0) {
      if (this.release) clearTimeout(this.release);
      this.release = undefined;
      if (!this.child) this.child = start();
    } else if (this.child && !this.release) {
      // Calls often follow each other; holding on for a moment avoids starting the program for each.
      this.release = setTimeout(() => this.stop(), 30_000);
      this.release.unref();
    }
  }

  stop(): void {
    if (this.release) clearTimeout(this.release);
    this.release = undefined;
    this.child?.kill();
    this.child = undefined;
  }
}

function start(): ChildProcess | undefined {
  const command =
    process.platform === "darwin"
      ? ["caffeinate", "-i", "-w", String(process.pid)]
      : process.platform === "linux"
        ? ["systemd-inhibit", "--what=idle", "--who=simple-remote-hands", "--why=A remote call is running", "--mode=block", "sleep", "infinity"]
        : undefined;
  if (!command) return undefined;
  try {
    const child = spawn(command[0] as string, command.slice(1), { stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return child;
  } catch {
    return undefined;
  }
}
