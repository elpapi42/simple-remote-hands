import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import type { ToolName } from "../protocol.js";
import type { MachineView } from "./hub.js";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

type PiTool = { description: string; parameters: { properties: Record<string, unknown>; required?: string[] } };

const MACHINE = { type: "string", description: "Name of the machine to run on, from the machines tool" };
const CWD = {
  type: "string",
  description:
    "Directory to run in on that machine: absolute, relative to the machine's default directory, or starting with ~. Default: the machine's default directory",
};
const FAILURE = {
  error: { type: "string", description: "Present when the call failed: why" },
  code: { type: "string", description: "Present with error: a short name of the failure" },
};

function size(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Number((bytes / (1024 * 1024)).toFixed(1))} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/** The five tools the hub offers: `machines`, and Pi's four coding tools with a `machine` and an optional `cwd`. */
export function toolDefinitions(readLimit: number): ToolDefinition[] {
  const remote = (name: ToolName, pi: PiTool, suffix: string, output: Record<string, unknown>): ToolDefinition => ({
    name,
    description: `${pi.description} ${suffix}`,
    inputSchema: {
      type: "object",
      properties: { machine: MACHINE, ...pi.parameters.properties, cwd: CWD },
      required: ["machine", ...(pi.parameters.required ?? [])],
    },
    outputSchema: { type: "object", properties: { ...output, ...FAILURE } },
  });
  return [
    {
      name: "machines",
      description:
        "List the machines of the pool: each one's name, whether it is online, its owner's description, its default directory, operating system, processors, memory and load. The other tools run on the machine you name; nothing chooses a machine for you.",
      inputSchema: { type: "object", properties: {} },
      outputSchema: {
        type: "object",
        properties: {
          machines: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                online: { type: "boolean" },
                lastSeen: { type: ["string", "null"], description: "When the hub last heard from it" },
                description: { type: "string", description: "Its owner's words about it, for example where a workspace lives" },
                defaultDir: { type: "string", description: "Where calls run when they name no cwd" },
                platform: { type: "string" },
                arch: { type: "string" },
                hostname: { type: "string" },
                user: { type: "string" },
                cpus: { type: "number" },
                memoryBytes: { type: "number" },
                load: { type: ["number", "null"], description: "Its one-minute load average at the last heartbeat" },
                runningCalls: { type: "number" },
              },
              required: ["name", "online"],
            },
          },
        },
        required: ["machines"],
      },
    },
    remote("bash", createBashTool() as unknown as PiTool, "Runs on the machine named in `machine`, in `cwd` or the machine's default directory.", {
      output: { type: "string", description: "Combined stdout and stderr: the retained tail" },
      truncated: { type: "boolean", description: "Whether earlier output was dropped" },
      fullOutputPath: { type: "string", description: "File on that machine with all of the output, when it was truncated" },
      exitCode: { type: "number" },
    }),
    remote(
      "read",
      createReadTool() as unknown as PiTool,
      `Reads from the machine named in \`machine\`. Scripts receive the whole file, up to ${size(readLimit)}.`,
      {
        text: { type: "string", description: "The file's text: the whole file, or the lines asked for with offset and limit" },
        truncated: { type: "boolean", description: "Present and true when a read with offset or limit was cut at Pi's page size" },
        image: {
          type: "object",
          properties: { type: { const: "image" }, data: { type: "string" }, mimeType: { type: "string" } },
          description: "Present when the file is an image",
        },
      },
    ),
    remote("write", createWriteTool() as unknown as PiTool, "Writes on the machine named in `machine`.", { message: { type: "string" } }),
    remote("edit", createEditTool() as unknown as PiTool, "Edits on the machine named in `machine`.", {
      message: { type: "string" },
      diff: { type: "string", description: "The change, as a diff" },
    }),
  ];
}

/** A machine as the `machines` tool gives it to a program. */
export function machineEntry(view: MachineView): Record<string, unknown> {
  return {
    name: view.name,
    online: view.online,
    lastSeen: view.lastSeen === null ? null : new Date(view.lastSeen).toISOString(),
    description: view.info?.description ?? "",
    defaultDir: view.info?.defaultDir ?? "",
    platform: view.info?.platform ?? "",
    arch: view.info?.arch ?? "",
    hostname: view.info?.hostname ?? "",
    user: view.info?.user ?? "",
    cpus: view.info?.cpus ?? 0,
    memoryBytes: view.info?.memoryBytes ?? 0,
    load: view.load,
    runningCalls: view.runningCalls,
  };
}

/** The pool as text, for a model or a person. */
export function machinesText(views: MachineView[], now = Date.now()): string {
  if (views.length === 0) return "No machine is registered.";
  return views
    .map((view) => {
      const info = view.info;
      const state = view.online
        ? `online, load ${view.load === null ? "unknown" : view.load.toFixed(2)}${view.runningCalls > 0 ? `, ${view.runningCalls} call(s) running` : ""}`
        : `offline${view.lastSeen === null ? "" : `, last seen ${ago(now - view.lastSeen)} ago`}`;
      const facts = info
        ? `${info.cpus} processors, ${Math.round(info.memoryBytes / 1024 ** 3)} GB, ${info.platform} ${info.arch}, ${info.user}@${info.hostname}, default directory ${info.defaultDir}`
        : "";
      const description = info?.description ? `\n  ${info.description}` : "";
      return `${view.name}: ${state}${facts ? `\n  ${facts}` : ""}${description}`;
    })
    .join("\n");
}

function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds} seconds`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} minutes`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} hours`;
  return `${Math.round(seconds / 86_400)} days`;
}
