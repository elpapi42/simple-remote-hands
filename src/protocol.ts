/** The private protocol between the hub and the machines: one JSON object per ZeroMQ message. */
export const PROTOCOL_VERSION = 1;

export const TOOL_NAMES = ["bash", "read", "write", "edit"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** What a tool call returns, already in the shape the MCP result takes. */
export interface ToolResult {
  content: ContentBlock[];
  structured: Record<string, unknown>;
  isError: boolean;
}

/** What a machine says about itself. `description` is its owner's free text for agents. */
export interface MachineInfo {
  hostname: string;
  user: string;
  platform: string;
  release: string;
  arch: string;
  cpus: number;
  cpuModel: string;
  memoryBytes: number;
  defaultDir: string;
  description: string;
  version: string;
}

export type MachineMessage =
  | { t: "join"; v: number; invite: string; publicKey: string; token: string; info: MachineInfo }
  | { t: "hello"; v: number; token: string; info: MachineInfo; calls: string[] }
  | { t: "heartbeat"; load: number; calls: string[] }
  | { t: "output"; id: string; text: string }
  | { t: "result"; id: string; result: ToolResult }
  | { t: "leave"; token: string };

export type HubMessage =
  | { t: "joined"; name: string }
  | { t: "refused"; reason: string }
  | { t: "welcome"; name: string; graceMs: number; readLimit: number }
  | { t: "who" }
  | { t: "ack" }
  | { t: "call"; id: string; tool: ToolName; args: Record<string, unknown>; cwd?: string }
  | { t: "cancel"; id: string }
  | { t: "bye"; reason: string };

export function encode(message: MachineMessage | HubMessage): Buffer {
  return Buffer.from(JSON.stringify(message), "utf8");
}

export function decode<T extends MachineMessage | HubMessage>(frame: Uint8Array): T | undefined {
  try {
    const value = JSON.parse(Buffer.from(frame).toString("utf8")) as { t?: unknown };
    return value !== null && typeof value === "object" && typeof value.t === "string" ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

/** A tool result that reports a failure of the call itself, for programs (`structured.error`) and for the model. */
export function errorResult(code: string, message: string): ToolResult {
  return { content: [{ type: "text", text: message }], structured: { error: message, code }, isError: true };
}

/** A join code: everything a machine needs to reach the hub once, as one line of text. */
export interface JoinCode {
  v: number;
  hub: string;
  hubKey: string;
  publicKey: string;
  secretKey: string;
  token: string;
  name: string;
}

export function encodeJoinCode(code: JoinCode): string {
  return `srh1.${Buffer.from(JSON.stringify(code), "utf8").toString("base64url")}`;
}

export function decodeJoinCode(text: string): JoinCode {
  const trimmed = text.trim();
  if (!trimmed.startsWith("srh1.")) throw new Error("This is not a join code (it should start with srh1.)");
  let code: JoinCode;
  try {
    code = JSON.parse(Buffer.from(trimmed.slice(5), "base64url").toString("utf8")) as JoinCode;
  } catch {
    throw new Error("The join code is damaged: copy it again, whole");
  }
  for (const key of ["hub", "hubKey", "publicKey", "secretKey", "token", "name"] as const) {
    if (typeof code[key] !== "string" || code[key] === "") throw new Error("The join code is damaged: copy it again, whole");
  }
  return code;
}
