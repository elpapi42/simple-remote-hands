#!/usr/bin/env node
// Installs the hub and one machine as real services of the current user (systemd or launchd), runs every tool through
// the MCP endpoint, then removes both. It uses its own state folders and free ports, and nothing in ~/.srh.
// Run it after `npm run build`: node scripts/service-check.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const temp = (label) => realpathSync(mkdtempSync(join(tmpdir(), `srh-check-${label}-`)));
const hubHome = temp("hub");
const machineHome = temp("machine");
const workspace = temp("work");
const srh = (home, ...args) => {
  try {
    return execFileSync(process.execPath, [cli, ...args], { env: { ...process.env, SRH_HOME: home }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`srh ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? ""}`);
  }
};
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
const step = (text) => console.log(`\n== ${text}`);
const expect = (condition, text) => {
  if (!condition) throw new Error(`Expected: ${text}`);
  console.log(`ok: ${text}`);
};

let failed = false;
try {
  const [zmqPort, mcpPort] = [await freePort(), await freePort()];
  step("hub start");
  console.log(srh(hubHome, "hub", "start", "--listen", `127.0.0.1:${zmqPort}`, "--mcp", `127.0.0.1:${mcpPort}`));
  step("invite and join");
  const code = /srh1\.[A-Za-z0-9_-]+/.exec(srh(hubHome, "hub", "invite", "checked"))?.[0];
  console.log(srh(machineHome, "machine", "join", code, "--dir", workspace, "--description", "Service check"));
  const status = srh(machineHome, "machine", "status");
  console.log(status);
  expect(/Service: running/.test(status), "the machine's service runs");
  expect(/Connection: connected/.test(status), "the machine is connected to the hub");
  expect(/checked: online/.test(srh(hubHome, "hub", "machines")), "the hub lists the machine as online");

  step("the tools, through MCP");
  const client = new Client({ name: "service-check", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`)));
  const call = async (name, args) => (await client.callTool({ name, arguments: { machine: "checked", ...args } })).structuredContent;
  expect((await call("write", { path: "note.txt", content: "one\n" })).message !== undefined, "write");
  expect((await call("edit", { path: "note.txt", edits: [{ oldText: "one", newText: "two" }] })).diff !== undefined, "edit");
  expect((await call("read", { path: "note.txt" })).text === "two\n", "read");
  const bash = await call("bash", { command: "cat note.txt; pwd; command -v node" });
  console.log(bash.output);
  expect(bash.exitCode === 0 && bash.output.startsWith(`two\n${workspace}\n`), "bash runs in the default directory");
  expect(bash.output.trim().split("\n").length === 3, "bash finds node on the login shell's path");
  await client.close();
  console.log(srh(machineHome, "machine", "log"));
} catch (error) {
  failed = true;
  console.error(`\nFAILED: ${error.message}`);
} finally {
  step("clean up");
  for (const [home, args] of [[machineHome, ["machine", "leave"]], [hubHome, ["hub", "stop"]]]) {
    try {
      console.log(srh(home, ...args).trim());
    } catch (error) {
      console.error(error.message);
    }
  }
}
console.log(failed ? "\nThe service check FAILED." : "\nThe service check passed.");
process.exit(failed ? 1 : 0);
