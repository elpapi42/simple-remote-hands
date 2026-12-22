import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { tempDir, until } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const children = [];
after(() => {
  for (const child of children) child.kill("SIGTERM");
});

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const srh = (home, ...args) =>
  new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { env: { ...process.env, SRH_HOME: home } }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
    );
  });

const daemon = (home, role) => {
  const child = spawn(process.execPath, [cli, role, "run"], { env: { ...process.env, SRH_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
  child.output = "";
  child.stdout.on("data", (c) => (child.output += c));
  child.stderr.on("data", (c) => (child.output += c));
  children.push(child);
  return child;
};

test("the srh command runs a hub and a machine as separate processes", async () => {
  const hubHome = tempDir("cli-hub");
  const machineHome = tempDir("cli-machine");
  const workspace = tempDir("cli-work");
  const [zmqPort, mcpPort] = [await freePort(), await freePort()];

  // The settings are written by `hub start`; here only its settings file is needed, so the hub runs in the foreground.
  const { writeHubConfig } = await import("../dist/hub/config.js");
  writeHubConfig(`${hubHome}/hub`, { listen: `tcp://127.0.0.1:${zmqPort}`, mcp: `127.0.0.1:${mcpPort}` });
  const hub = daemon(hubHome, "hub");
  await until(() => hub.output.includes("MCP server on"), 10_000, "the hub to start");

  const none = await srh(hubHome, "hub", "machines");
  assert.equal(none.stdout.trim(), "No machine is registered.");

  const invited = await srh(hubHome, "hub", "invite", "laptop");
  const code = /srh machine join (srh1\.\S+)/.exec(invited.stdout)?.[1];
  assert.ok(code, invited.stdout + invited.stderr);
  assert.match((await srh(hubHome, "hub", "machines")).stdout, /laptop: invited, not joined yet/);

  const joined = await srh(machineHome, "machine", "join", code, "--dir", workspace, "--description", "The test laptop", "--no-service");
  assert.match(joined.stdout, /Joined the hub at tcp:\/\/127\.0\.0\.1:\d+ as laptop\./);
  const twice = await srh(machineHome, "machine", "join", code, "--no-service");
  assert.equal(twice.code, 1);
  assert.match(twice.stderr, /already joined a hub/);

  const machine = daemon(machineHome, "machine");
  await until(async () => /laptop: online/.test((await srh(hubHome, "hub", "machines")).stdout), 20_000, "the machine online");
  const listed = (await srh(hubHome, "hub", "machines")).stdout;
  assert.match(listed, new RegExp(`default directory ${workspace}`));
  assert.match(listed, /The test laptop/);

  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`)));
  const result = await client.callTool({ name: "bash", arguments: { machine: "laptop", command: "echo from $(basename $PWD); command -v node >/dev/null && echo has-node" } });
  assert.match(result.structuredContent.output, /^from srh-cli-work-/);
  assert.match(result.structuredContent.output, /has-node/, "commands get the login shell's path");
  await client.close();

  const shown = (await srh(machineHome, "machine", "log")).stdout;
  assert.match(shown, /bash\s+exit 0\s+[\d.]+s\s+\S+\s+echo from/);

  await srh(machineHome, "machine", "describe", "Now", "with", "a", "workspace");
  await until(async () => /Now with a workspace/.test((await srh(hubHome, "hub", "machines")).stdout), 10_000, "the new description");

  machine.kill("SIGTERM");
  await new Promise((r) => machine.once("exit", r));
  // --no-service: this machine ran without a service, and the real one on the computer running the tests is not ours.
  const left = await srh(machineHome, "machine", "leave", "--no-service");
  assert.match(left.stdout, /laptop left the pool\./, left.stdout + left.stderr);
  assert.equal((await srh(hubHome, "hub", "machines")).stdout.trim(), "No machine is registered.");
  assert.match((await srh(machineHome, "machine", "status")).stderr, /has not joined a hub/);
});

test("help, version and mistakes are answered plainly", async () => {
  const home = tempDir("cli-misc");
  assert.match((await srh(home, "--version")).stdout, /^\d+\.\d+\.\d+\n$/);
  assert.match((await srh(home, "help")).stdout, /srh hub invite <name>/);
  const down = await srh(home, "hub", "machines");
  assert.equal(down.code, 1);
  assert.match(down.stderr, /The hub is not running on this machine/);
  const bad = await srh(home, "machine", "join", "nonsense", "--no-service");
  assert.match(bad.stderr, /This is not a join code/);
});
