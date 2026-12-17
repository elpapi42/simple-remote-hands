import { join } from "node:path";
import { readJson, writePrivateJson } from "../paths.js";

/** The hub's saved settings, changed with `srh hub start`. */
export interface HubConfig {
  /** Where machines connect, as a ZeroMQ endpoint. */
  listen: string;
  /** Where the MCP server and the `srh hub` commands talk to the hub: a loopback `host:port`. */
  mcp: string;
  /** The address machines dial, written into join codes. */
  address?: string;
  graceSeconds?: number;
  readLimitBytes?: number;
}

export const DEFAULT_HUB_CONFIG: HubConfig = { listen: "tcp://0.0.0.0:24745", mcp: "127.0.0.1:24746" };

const file = (dir: string): string => join(dir, "config.json");

export function readHubConfig(dir: string): HubConfig {
  return { ...DEFAULT_HUB_CONFIG, ...(readJson<Partial<HubConfig>>(file(dir)) ?? {}) };
}

export function writeHubConfig(dir: string, config: HubConfig): void {
  writePrivateJson(file(dir), config);
}
