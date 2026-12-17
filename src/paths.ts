import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Where both roles keep their state: `$SRH_HOME`, else `~/.srh`. */
export function stateHome(): string {
  return process.env.SRH_HOME || join(homedir(), ".srh");
}
export const hubDir = (): string => join(stateHome(), "hub");
export const machineDir = (): string => join(stateHome(), "machine");

/** A directory only its owner can enter. */
export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Writes JSON readable only by its owner, replacing the file in one step. */
export function writePrivateJson(path: string, value: unknown): void {
  privateDir(dirname(path));
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}
