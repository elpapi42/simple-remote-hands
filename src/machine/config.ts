import { arch, cpus, homedir, hostname, platform, release, totalmem, userInfo } from "node:os";
import { join } from "node:path";
import { readJson, writePrivateJson } from "../paths.js";
import type { MachineInfo } from "../protocol.js";
import { VERSION } from "../version.js";

/** What a machine keeps after joining. The file holds its secret key and token, readable only by its owner. */
export interface MachineConfig {
  name: string;
  hub: string;
  hubKey: string;
  publicKey: string;
  secretKey: string;
  token: string;
  /** Where calls run when they name no `cwd`. */
  defaultDir: string;
  /** The owner's free text for agents, for example where a workspace lives. */
  description: string;
  /** The shell `bash` runs, when not Pi's default. */
  shell?: string;
}

export const configFile = (dir: string): string => join(dir, "machine.json");

export function readConfig(dir: string): MachineConfig | undefined {
  return readJson<MachineConfig>(configFile(dir));
}

export function writeConfig(dir: string, config: MachineConfig): void {
  writePrivateJson(configFile(dir), config);
}

export function machineInfo(config: Pick<MachineConfig, "defaultDir" | "description">): MachineInfo {
  const processors = cpus();
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    user = process.env.USER ?? "";
  }
  return {
    hostname: hostname(),
    user,
    platform: platform(),
    release: release(),
    arch: arch(),
    cpus: processors.length,
    cpuModel: processors[0]?.model.trim() ?? "",
    memoryBytes: totalmem(),
    defaultDir: config.defaultDir || homedir(),
    description: config.description,
    version: VERSION,
  };
}
