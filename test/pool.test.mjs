import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import * as zmq from "zeromq";
import { readConfig, writeConfig } from "../dist/machine/config.js";
import { joinHub, leaveHub, logFile, statusFile } from "../dist/machine/machine.js";
import { encode, decode } from "../dist/protocol.js";
import { addMachine, startHub, startMachine, tempDir, until } from "./helpers.mjs";

const closers = [];
after(async () => {
  for (const close of closers.reverse()) await close().catch(() => {});
});

test("a machine joins, comes online, and runs the four tools", async () => {
  const hub = await startHub();
  closers.push(() => hub.close());
  const { machine, workspace, dir } = await addMachine(hub, "alpha", { description: "The test machine" });
  closers.push(() => machine.close());

  const [view] = hub.machines();
  assert.equal(view.name, "alpha");
  assert.equal(view.online, true);
  assert.equal(view.info.description, "The test machine");
  assert.equal(view.info.defaultDir, workspace);
  assert.ok(view.info.cpus > 0);

  const written = await hub.call("alpha", "write", { path: "note.txt", content: "hello\n" }, undefined);
  assert.equal(written.isError, false);
  const read = await hub.call("alpha", "read", { path: "note.txt" }, undefined);
  assert.deepEqual(read.structured, { text: "hello\n" });
  const edited = await hub.call("alpha", "edit", { path: "note.txt", edits: [{ oldText: "hello", newText: "bye" }] }, undefined);
  assert.equal(edited.isError, false);
  const bash = await hub.call("alpha", "bash", { command: "cat note.txt; pwd" }, undefined);
  assert.deepEqual(bash.structured, { output: `bye\n${workspace}\n`, truncated: false, exitCode: 0 });
  const elsewhere = await hub.call("alpha", "bash", { command: "pwd" }, "/");
  assert.equal(elsewhere.structured.output, "/\n");

  const log = readFileSync(logFile(dir), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(log.length, 5);
  assert.equal(log[3].command, "cat note.txt; pwd");
  assert.equal(log[3].exitCode, 0);
  assert.equal(JSON.stringify(log).includes("hello"), false, "the log holds no file contents");
  assert.equal(JSON.parse(readFileSync(statusFile(dir), "utf8")).state, "connected");
});

test("a join code works once, and an unknown machine is named as such", async () => {
  const hub = await startHub();
  closers.push(() => hub.close());
  const { machine, code } = await addMachine(hub, "alpha");
  closers.push(() => machine.close());
  await assert.rejects(joinHub(code, { dir: tempDir("again"), timeoutMs: 1200 }), /No answer from the hub/);
  assert.throws(() => hub.invite("alpha"), /already registered/);
  assert.throws(() => hub.invite("Bad Name"), /not a valid machine name/);
  const result = await hub.call("beta", "bash", { command: "true" }, undefined);
  assert.equal(result.structured.code, "unknown_machine");
  assert.match(result.structured.error, /The machines are: alpha/);
});

test("a key the hub does not list gets no answer, even with a valid token", async () => {
  const hub = await startHub();
  closers.push(() => hub.close());
  const { machine, dir } = await addMachine(hub, "alpha");
  closers.push(() => machine.close());
  const config = readConfig(dir);
  const stranger = zmq.curveKeyPair();
  const dealer = new zmq.Dealer({ context: new zmq.Context(), curveServerKey: config.hubKey, curvePublicKey: stranger.publicKey, curveSecretKey: stranger.secretKey, receiveTimeout: 1200, linger: 0 });
  dealer.connect(config.hub);
  await dealer.send(encode({ t: "hello", v: 1, token: config.token, info: {}, calls: [] }));
  await assert.rejects(dealer.receive());
  dealer.close();
  // A listed key with a wrong token is refused by name.
  const other = new zmq.Dealer({ context: new zmq.Context(), curveServerKey: config.hubKey, curvePublicKey: config.publicKey, curveSecretKey: config.secretKey, receiveTimeout: 3000, linger: 0 });
  other.connect(config.hub);
  await other.send(encode({ t: "hello", v: 1, token: "wrong", info: {}, calls: [] }));
  const [answer] = await other.receive();
  assert.equal(decode(answer).t, "refused");
  other.close();
  assert.equal(hub.machines()[0].online, true, "the real machine keeps its place");
});

test("output arrives while a command runs, and a cancel kills it", async () => {
  const hub = await startHub();
  closers.push(() => hub.close());
  const { machine } = await addMachine(hub, "alpha");
  closers.push(() => machine.close());
  const chunks = [];
  const slow = await hub.call("alpha", "bash", { command: "for i in 1 2 3; do echo tick $i; sleep 0.7; done" }, undefined, { onOutput: (text) => chunks.push(text) });
  assert.equal(slow.structured.exitCode, 0);
  assert.ok(chunks.length >= 2, `expected output in parts, got ${chunks.length}`);
  assert.equal(chunks.join(""), "tick 1\ntick 2\ntick 3\n");

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 400);
  const cancelled = await hub.call("alpha", "bash", { command: "sleep 5151" }, undefined, { signal: controller.signal });
  assert.equal(cancelled.structured.code, "cancelled");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(execSync("pgrep -x sleep -a | grep -c 'sleep 5151' || true").toString().trim(), "0");
});

test("an offline machine fails at once; a lost connection fails after the grace period", async () => {
  const hub = await startHub();
  closers.push(() => hub.close());
  const { machine, dir } = await addMachine(hub, "alpha");
  const started = Date.now();
  const running = hub.call("alpha", "bash", { command: "sleep 5252" }, undefined);
  await new Promise((r) => setTimeout(r, 300));
  await machine.close();
  const lost = await running;
  assert.equal(lost.structured.code, "connection_lost");
  assert.ok(Date.now() - started >= 1300, "it waited for the machine before failing");
  const offline = await hub.call("alpha", "bash", { command: "true" }, undefined);
  assert.equal(offline.structured.code, "machine_offline");
  assert.match(offline.structured.error, /alpha is offline \(last seen/);

  const again = await startMachine(dir);
  closers.push(() => again.close());
  await until(() => hub.machines()[0].online, 8000, "alpha back online");
  const back = await hub.call("alpha", "bash", { command: "echo back" }, undefined);
  assert.equal(back.structured.output, "back\n");
});

test("a machine that restarts during a call ends the call as lost", async () => {
  const hub = await startHub({ graceMs: 30_000 });
  closers.push(() => hub.close());
  const { machine, dir } = await addMachine(hub, "alpha");
  const running = hub.call("alpha", "bash", { command: "sleep 5353" }, undefined);
  await new Promise((r) => setTimeout(r, 300));
  await machine.close();
  const again = await startMachine(dir);
  closers.push(() => again.close());
  const lost = await running;
  assert.equal(lost.structured.code, "call_lost");
});

test("a new description reaches the hub, and revoking or leaving removes the machine", async () => {
  const hub = await startHub();
  closers.push(() => hub.close());
  const alpha = await addMachine(hub, "alpha");
  closers.push(() => alpha.machine.close());
  const beta = await addMachine(hub, "beta");
  closers.push(() => beta.machine.close());

  writeConfig(alpha.dir, { ...readConfig(alpha.dir), description: "Workspace at ~/project" });
  await until(() => hub.machines().find((m) => m.name === "alpha").info.description === "Workspace at ~/project", 8000, "the new description");

  assert.equal(hub.revoke("alpha"), true);
  assert.deepEqual(hub.machines().map((m) => m.name), ["beta"]);
  await until(() => JSON.parse(readFileSync(statusFile(alpha.dir), "utf8")).state === "refused", 5000, "alpha told it was removed");
  const gone = await hub.call("alpha", "bash", { command: "true" }, undefined);
  assert.equal(gone.structured.code, "unknown_machine");

  await beta.machine.close();
  assert.equal(await leaveHub(readConfig(beta.dir), 3000), true);
  assert.deepEqual(hub.machines(), []);
});
