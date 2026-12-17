import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HubHttp, parseListen } from "../dist/hub/server.js";
import { addMachine, startHub } from "./helpers.mjs";

let hub, web, alpha, client, url;

before(async () => {
  hub = await startHub();
  alpha = await addMachine(hub, "alpha", { description: "Workspace at ~/project" });
  web = new HubHttp({ hub, listen: "127.0.0.1:0", readLimit: 1024 * 1024, keepaliveMs: 300 });
  await web.start();
  url = `http://127.0.0.1:${web.port}`;
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
});

after(async () => {
  await client.close().catch(() => {});
  await web.close();
  await alpha.machine.close();
  await hub.close();
});

const request = (path, { method = "GET", headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(`${url}${path}`, { method, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });

test("the server offers five tools, each remote one with machine and cwd", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["machines", "bash", "read", "write", "edit"]);
  const bash = tools.find((t) => t.name === "bash");
  assert.deepEqual(Object.keys(bash.inputSchema.properties), ["machine", "command", "timeout", "cwd"]);
  assert.deepEqual(bash.inputSchema.required, ["machine", "command"]);
  assert.match(tools.find((t) => t.name === "read").description, /Scripts receive the whole file, up to 1 MB\./);
});

test("machines lists the pool for the model and for programs", async () => {
  const result = await client.callTool({ name: "machines", arguments: {} });
  assert.match(result.content[0].text, /^alpha: online, load /);
  assert.match(result.content[0].text, /Workspace at ~\/project/);
  const [machine] = result.structuredContent.machines;
  assert.equal(machine.name, "alpha");
  assert.equal(machine.online, true);
  assert.equal(machine.defaultDir, alpha.workspace);
});

test("the four tools run on the named machine", async () => {
  const written = await client.callTool({ name: "write", arguments: { machine: "alpha", path: "a.txt", content: "one\n" } });
  assert.equal(written.isError, false);
  const edited = await client.callTool({ name: "edit", arguments: { machine: "alpha", path: "a.txt", edits: [{ oldText: "one", newText: "two" }] } });
  assert.equal(typeof edited.structuredContent.diff, "string");
  const read = await client.callTool({ name: "read", arguments: { machine: "alpha", path: "a.txt" } });
  assert.deepEqual(read.structuredContent, { text: "two\n" });
  assert.equal(read.content[0].text, "two\n");
  const bash = await client.callTool({ name: "bash", arguments: { machine: "alpha", command: "cat a.txt; pwd", cwd: "." } });
  assert.deepEqual(bash.structuredContent, { output: `two\n${alpha.workspace}\n`, truncated: false, exitCode: 0 });
});

test("a program reading a large file gets all of it while the model gets a page", async () => {
  const whole = `${Array.from({ length: 5000 }, (_, i) => `row ${i} ${"y".repeat(40)}`).join("\n")}\n`;
  writeFileSync(join(alpha.workspace, "large.txt"), whole);
  const read = await client.callTool({ name: "read", arguments: { machine: "alpha", path: "large.txt" } });
  assert.equal(read.structuredContent.text, whole);
  assert.ok(read.content[0].text.length < whole.length);
});

test("failures come back as results that say what happened", async () => {
  const unknown = await client.callTool({ name: "bash", arguments: { machine: "nope", command: "true" } });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.structuredContent.code, "unknown_machine");
  const missing = await client.callTool({ name: "bash", arguments: { command: "true" } });
  assert.equal(missing.structuredContent.code, "invalid_arguments");
  const failed = await client.callTool({ name: "bash", arguments: { machine: "alpha", command: "exit 7" } });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.exitCode, 7);
});

test("a long command outlives the caller's time limit through progress messages", async () => {
  const messages = [];
  const result = await client.callTool(
    { name: "bash", arguments: { machine: "alpha", command: "sleep 1.3; echo late; sleep 1.3; echo done" } },
    undefined,
    { timeout: 1000, resetTimeoutOnProgress: true, onprogress: (p) => messages.push(p.message) },
  );
  assert.equal(result.structuredContent.output, "late\ndone\n");
  assert.ok(messages.some((m) => /^Still running on alpha/.test(m)), "silence is covered by keep-alive messages");
  assert.ok(messages.includes("late\n"), "output is passed on while the command runs");
});

test("cancelling the MCP call kills the command", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 500);
  await assert.rejects(client.callTool({ name: "bash", arguments: { machine: "alpha", command: "sleep 6161" } }, undefined, { signal: controller.signal }));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(execSync("pgrep -x sleep -a | grep -c 'sleep 6161' || true").toString().trim(), "0");
});

test("web pages and other hosts are refused, and it listens only on loopback", async () => {
  assert.equal((await request("/admin/machines", { headers: { Origin: "https://example.com" } })).status, 403);
  assert.equal((await request("/admin/machines", { headers: { Host: "example.com" } })).status, 403);
  assert.equal((await request("/mcp", { method: "POST", headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" }, body: {} })).status, 403);
  assert.throws(() => parseListen("0.0.0.0:24746"), /only on this machine/);
});

test("the admin routes invite, list and revoke", async () => {
  const invite = await request("/admin/invite", { method: "POST", body: { name: "beta" } });
  assert.equal(invite.status, 200);
  assert.match(invite.body.code, /^srh1\./);
  const list = await request("/admin/machines");
  assert.deepEqual(list.body.machines.map((m) => m.name), ["alpha"]);
  assert.deepEqual(list.body.invites.map((i) => i.name), ["beta"]);
  assert.equal((await request("/admin/invite", { method: "POST", body: { name: "alpha" } })).status, 400);
  assert.deepEqual((await request("/admin/revoke", { method: "POST", body: { name: "beta" } })).body, { removed: true });
  assert.equal((await request("/admin/info")).body.publicKey, hub.publicKey);
});
