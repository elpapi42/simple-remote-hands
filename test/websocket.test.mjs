import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeAddress } from "../dist/hub/hub.js";
import { joinHub, leaveHub } from "../dist/machine/machine.js";
import { readConfig } from "../dist/machine/config.js";
import { startHub, startMachine, startWebSocketProxy, tempDir, until } from "./helpers.mjs";

const hubPort = (hub) => Number(new URL(hub.endpoint.replace("tcp://", "http://")).port);
const online = (hub, name) => hub.machines().find((m) => m.name === name)?.online;

test("a machine joins and works through a WebSocket address", async () => {
  const hub = await startHub();
  const proxy = await startWebSocketProxy(hubPort(hub));
  const dir = tempDir("ws-machine");
  const workspace = tempDir("ws-work");

  const { code } = hub.invite("far", proxy.url);
  const config = await joinHub(code, { dir, defaultDir: workspace, timeoutMs: 3000 });
  assert.equal(config.hub, proxy.url, "the machine keeps the WebSocket address, not a local port");
  const machine = await startMachine(dir);
  await until(() => online(hub, "far"), 8000, "far online");

  const bash = await hub.call("far", "bash", { command: "echo through && pwd" }, undefined);
  assert.equal(bash.structured.output, `through\n${workspace}\n`);

  // Larger than one WebSocket frame's worth of anything, both ways.
  const content = "0123456789abcdef".repeat(60_000);
  const written = await hub.call("far", "write", { path: "big.txt", content }, undefined);
  assert.equal(written.isError, false);
  const read = await hub.call("far", "read", { path: "big.txt" }, undefined);
  assert.equal(read.structured.text, content);

  await machine.close();
  assert.equal(await leaveHub(readConfig(dir), 3000), true, "leaving goes through the WebSocket too");
  assert.equal(hub.machines().length, 0);
  await proxy.stop();
  await hub.close();
});

test("a machine comes back when the WebSocket path returns", async () => {
  const hub = await startHub();
  const proxy = await startWebSocketProxy(hubPort(hub));
  const dir = tempDir("ws-machine");
  const { code } = hub.invite("far", proxy.url);
  await joinHub(code, { dir, defaultDir: tempDir("ws-work"), timeoutMs: 3000 });
  const machine = await startMachine(dir);
  await until(() => online(hub, "far"), 8000, "far online");

  await proxy.stop();
  await until(() => !online(hub, "far"), 8000, "far offline");
  await new Promise((r) => setTimeout(r, 1500)); // several refused attempts
  await proxy.start();
  await until(() => online(hub, "far"), 30_000, "far online again");
  const bash = await hub.call("far", "bash", { command: "echo back" }, undefined);
  assert.equal(bash.structured.output, "back\n");

  await machine.close();
  await proxy.stop();
  await hub.close();
});

test("addresses are host:port or a WebSocket URL", () => {
  assert.equal(normalizeAddress("hub.example.com:24745"), "tcp://hub.example.com:24745");
  assert.equal(normalizeAddress("wss://hub.example.com/srh"), "wss://hub.example.com/srh");
  assert.equal(normalizeAddress("ws://127.0.0.1:8080/srh"), "ws://127.0.0.1:8080/srh");
  assert.throws(() => normalizeAddress("https://hub.example.com/srh"), /not an address machines can dial/);
  assert.throws(() => normalizeAddress("wss://"), /not a WebSocket address/);
  assert.throws(() => normalizeAddress("hub.example.com"), /host:port, or wss:\/\/host\/path/);
});
