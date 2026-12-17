import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import { OutputBuffer } from "@earendil-works/chord/output";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import { compile } from "@earendil-works/pi-schema";
import { type ContentBlock, errorResult, type ToolName, type ToolResult } from "../protocol.js";

/** Pi's own limits on what a tool returns: the last or first 2,000 lines or 50 KB. */
const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;
/** The most bytes of a file `read` gives a program whole, unless the hub says otherwise. */
export const DEFAULT_READ_LIMIT = 1024 * 1024;

type Diagnostic = { severity: string; code?: string; message: string };
type Truncation = { truncated?: boolean; totalBytes?: number; outputLines?: number; firstLineExceedsLimit?: boolean };
type PiBlock = { type: string; text?: string; data?: string; mimeType?: string };
type PiResult = {
  output?: PiBlock[];
  structuredOutput?: unknown;
  isError?: boolean;
  details?: unknown;
  diagnostics?: Diagnostic[];
};
/** A Pi Durable tool, as far as this module uses one. */
type PiTool = {
  name: string;
  description: string;
  parameters: object;
  outputLimits?: { retain?: "head" | "tail"; maxBytes?: number; maxLines?: number };
  prepareArguments?: (args: unknown) => unknown;
  execute: (args: unknown, api: unknown, context: Context) => Promise<PiResult | undefined>;
};

export interface ExecutorOptions {
  /** Where a call runs when it names no `cwd`, and what a relative `cwd` is relative to. */
  defaultDir: string;
  /** The environment commands run with, on top of this process's own. */
  shellEnv?: NodeJS.ProcessEnv;
  /** The shell `bash` runs; Pi picks `/bin/bash` without one. */
  shellPath?: string;
  /** Prepares images for the model. Default: Pi's own processor. */
  images?: ImageProcessor;
}

export interface RunOptions {
  signal?: AbortSignal;
  /** Receives the command's output as it is produced. */
  onOutput?: (text: string) => void;
  /** The most bytes of a whole file `read` gives a program. */
  readLimit?: number;
}

/**
 * Runs Pi Durable's coding tools on this machine, outside a harness. Each call gets a local execution environment at
 * its working directory and a small stand-in for the part of the harness API the four tools use.
 */
export class Executor {
  private tools: Map<ToolName, PiTool> | undefined;
  private validators = new Map<ToolName, ReturnType<typeof compile>>();

  constructor(private readonly options: ExecutorOptions) {}

  private async load(): Promise<Map<ToolName, PiTool>> {
    if (this.tools) return this.tools;
    const images = this.options.images ?? (await createNodePiImages());
    const tools = new Map<ToolName, PiTool>([
      ["bash", createBashTool() as unknown as PiTool],
      ["read", createReadTool({ images }) as unknown as PiTool],
      ["write", createWriteTool() as unknown as PiTool],
      ["edit", createEditTool() as unknown as PiTool],
    ]);
    for (const [name, tool] of tools) this.validators.set(name, compile(tool.parameters as never));
    this.tools = tools;
    return tools;
  }

  /** The directory a call runs in: the default one, or `cwd` (with `~` as the home folder) resolved against it. */
  resolveDir(cwd: string | undefined): string {
    const base = this.options.defaultDir;
    if (cwd === undefined || cwd === "") return base;
    if (cwd === "~") return homedir();
    if (cwd.startsWith("~/")) return join(homedir(), cwd.slice(2));
    return isAbsolute(cwd) ? cwd : resolve(base, cwd);
  }

  async run(name: ToolName, rawArgs: Record<string, unknown>, cwd: string | undefined, options: RunOptions = {}): Promise<ToolResult> {
    const tool = (await this.load()).get(name);
    if (!tool) return errorResult("unknown_tool", `There is no tool named ${name}`);

    const dir = this.resolveDir(cwd);
    try {
      if (!statSync(dir).isDirectory()) return errorResult("bad_cwd", `${dir} is not a directory on this machine`);
    } catch {
      return errorResult("bad_cwd", `The directory ${dir} does not exist on this machine`);
    }

    let args: unknown = rawArgs;
    try {
      if (tool.prepareArguments) args = tool.prepareArguments(args);
    } catch {
      args = rawArgs;
    }
    const validator = this.validators.get(name);
    if (validator && !validator.check(args)) {
      const problems = validator.errors(args).map((problem) => JSON.stringify(problem)).join("; ");
      return errorResult("invalid_arguments", `Invalid arguments for ${name}: ${problems}`);
    }

    const limits = {
      maxBytes: tool.outputLimits?.maxBytes ?? MAX_BYTES,
      maxLines: tool.outputLimits?.maxLines ?? MAX_LINES,
      retain: tool.outputLimits?.retain ?? ("head" as const),
    };
    const buffer = new OutputBuffer(limits);
    const decoder = new TextDecoder();
    const diagnostics: Diagnostic[] = [];
    const env = new NodeExecutionEnv({
      cwd: dir,
      ...(this.options.shellPath ? { shellPath: this.options.shellPath } : {}),
      ...(this.options.shellEnv ? { shellEnv: this.options.shellEnv } : {}),
    });
    const retained = () => {
      const snapshot = buffer.snapshot();
      return { text: snapshot.text, truncated: snapshot.droppedBytes > 0 };
    };
    // The members of Pi Durable's `ToolExecutionApi` that `bash`, `read`, `write` and `edit` use.
    const api = {
      callId: "remote",
      env,
      now: () => Date.now(),
      output: (chunk: string | Uint8Array, skipped?: unknown) => {
        buffer.push(chunk as never, skipped as never);
        if (options.onOutput) options.onOutput(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
      },
      outputWindow:
        limits.retain === "tail"
          ? { maxBytes: limits.maxBytes, maxLines: limits.maxLines, minIntervalMs: 100, bytesPerSecond: 100 * 1024 }
          : undefined,
      retainedOutput: retained,
      diagnostic: (diagnostic: Diagnostic) => void diagnostics.push(diagnostic),
      // No model is known here: `read` then uses Pi's default image limits.
      agent: async () => ({ model: undefined }),
      models: { getModel: () => undefined },
    };
    const context = options.signal ? withAbortSignal(options.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;

    let result: PiResult;
    try {
      result = (await tool.execute(args, api, context)) ?? {};
    } catch (error) {
      const cancelled = options.signal?.aborted === true;
      const message = cancelled ? "The call was cancelled" : error instanceof Error ? error.message : String(error);
      const output = retained();
      const all = [...diagnostics, { severity: "error", message }];
      return {
        content: blocks(output.text === "" ? [] : [{ type: "text", text: output.text }], all),
        structured: { error: message, code: cancelled ? "cancelled" : "tool_error", ...(output.text === "" ? {} : { output: output.text }) },
        isError: true,
      };
    }

    const all = [...diagnostics, ...(result.diagnostics ?? [])];
    const output: PiBlock[] = result.output ?? (retained().text === "" ? [] : [{ type: "text", text: retained().text }]);
    const content = blocks(output, all);
    const isError = result.isError === true;

    if (name === "bash") {
      return { content, structured: (result.structuredOutput as Record<string, unknown>) ?? { output: retained().text }, isError };
    }
    if (name === "read") {
      const structured = await this.readForPrograms(args as ReadArgs, result, env, context, options.readLimit ?? DEFAULT_READ_LIMIT);
      return { content, structured: isError ? { error: textOf(output, all), code: "tool_error" } : structured, isError };
    }
    const message = textOf(output, all);
    if (isError) return { content, structured: { error: message, code: "tool_error" }, isError };
    const diff = (result.details as { diff?: unknown } | undefined)?.diff;
    return { content, structured: { message, ...(typeof diff === "string" ? { diff } : {}) }, isError };
  }

  /**
   * What a program calling `read` receives. Pi's `read` returns one page (2,000 lines or 50 KB) and says so only in
   * places a program does not see, so a program could take a part of a file for all of it. A read of a whole text file
   * therefore gives the whole file up to `limit` bytes, or an error naming its size; never a part.
   */
  private async readForPrograms(args: ReadArgs, result: PiResult, env: ExecutionEnv, context: Context, limit: number): Promise<Record<string, unknown>> {
    const value = result.structuredOutput;
    if (value !== null && typeof value === "object") return { image: value };
    if (typeof value !== "string") return { text: textOf(result.output ?? [], []) };
    const cut = (result.details as { truncation?: Truncation } | undefined)?.truncation;
    if (!cut?.truncated) return { text: value };
    if (args.offset !== undefined || args.limit !== undefined) return { text: value, truncated: true };
    const total = cut.totalBytes ?? 0;
    if (total > limit) {
      return {
        error: `${args.path} is ${size(total)}, more than the ${size(limit)} read gives a program at once. Read it in parts with offset and limit.`,
        code: "file_too_large",
      };
    }
    const whole = await readWhole(env, args.path, context);
    if (whole === undefined || Buffer.byteLength(whole, "utf8") > limit) {
      return { error: `${args.path} changed or could not be read whole. Read it in parts with offset and limit.`, code: "file_too_large" };
    }
    return { text: whole };
  }
}

type ReadArgs = { path: string; offset?: number; limit?: number };

/** Pi's content blocks as MCP content, followed by the diagnostics as one text block, as a Pi harness appends them. */
function blocks(output: PiBlock[], diagnostics: Diagnostic[]): ContentBlock[] {
  const content: ContentBlock[] = [];
  for (const block of output) {
    if (block.type === "text" && typeof block.text === "string") content.push({ type: "text", text: block.text });
    else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      content.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }
  if (diagnostics.length > 0) content.push({ type: "text", text: diagnostics.map((d) => `[${d.severity}] ${d.message}`).join("\n") });
  if (content.length === 0) content.push({ type: "text", text: "" });
  return content;
}

function textOf(output: PiBlock[], diagnostics: Diagnostic[]): string {
  const parts = output.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []));
  parts.push(...diagnostics.map((d) => d.message));
  return parts.join("\n");
}

const UNICODE_SPACES = /[  -   　]/g;

/**
 * The file's text, with its path resolved as Pi's `read` resolves one (its resolver is not exported): Unicode spaces as
 * spaces, a leading `@` dropped, then the first of its name variants that exists. A leading byte-order mark is dropped,
 * as Pi's decoder drops it. Undefined when the file cannot be read.
 */
async function readWhole(env: ExecutionEnv, path: string, context: Context): Promise<string | undefined> {
  const normalized = path.replace(UNICODE_SPACES, " ");
  const absolute = await env.absolutePath(normalized.startsWith("@") ? normalized.slice(1) : normalized, context);
  if (!absolute.ok) return undefined;
  const resolved = absolute.value;
  const variants = new Set([
    resolved,
    resolved.replace(/ (AM|PM)\./gi, " $1."),
    resolved.normalize("NFD"),
    resolved.replace(/'/g, "’"),
    resolved.normalize("NFD").replace(/'/g, "’"),
  ]);
  for (const variant of variants) {
    const exists = await env.exists(variant, context);
    if (!exists.ok || !exists.value) continue;
    const text = await env.readTextFile(variant, context);
    return text.ok ? text.value.replace(/^﻿/, "") : undefined;
  }
  return undefined;
}

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
  return `${Math.ceil(bytes / 1024)} KB`;
}
