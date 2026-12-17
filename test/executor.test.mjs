import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Executor } from "../dist/machine/executor.js";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "srh-exec-")));
mkdirSync(join(dir, "sub"));
const executor = new Executor({ defaultDir: dir });
const text = (result) => result.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");

test("write, read and edit a file", async () => {
  const written = await executor.run("write", { path: "a/hello.txt", content: "one\ntwo\nthree\n" }, undefined);
  assert.equal(written.isError, false);
  assert.match(written.structured.message, /Successfully wrote/);
  const read = await executor.run("read", { path: "a/hello.txt" }, undefined);
  assert.deepEqual(read.structured, { text: "one\ntwo\nthree\n" });
  assert.equal(text(read), "one\ntwo\nthree\n");
  const edited = await executor.run("edit", { path: "a/hello.txt", edits: [{ oldText: "two", newText: "TWO" }] }, undefined);
  assert.equal(edited.isError, false);
  assert.equal(typeof edited.structured.diff, "string");
  assert.equal(readFileSync(join(dir, "a/hello.txt"), "utf8"), "one\nTWO\nthree\n");
});

test("bash runs in the default directory, in cwd, and reports the exit code", async () => {
  const here = await executor.run("bash", { command: "pwd" }, undefined);
  assert.deepEqual(here.structured, { output: `${dir}\n`, truncated: false, exitCode: 0 });
  const sub = await executor.run("bash", { command: "pwd" }, "sub");
  assert.equal(sub.structured.output, `${join(dir, "sub")}\n`);
  const absolute = await executor.run("bash", { command: "pwd" }, "/tmp");
  assert.equal(absolute.structured.output.trim(), realpathSync("/tmp"));
  const failed = await executor.run("bash", { command: "echo oops >&2; exit 3" }, undefined);
  assert.equal(failed.isError, true);
  assert.equal(failed.structured.exitCode, 3);
  assert.match(text(failed), /oops\n[\s\S]*Command exited with code 3/);
});

test("a missing cwd and invalid arguments are errors that name the problem", async () => {
  const missing = await executor.run("bash", { command: "pwd" }, "nowhere");
  assert.equal(missing.structured.code, "bad_cwd");
  const invalid = await executor.run("bash", { timeout: 3 }, undefined);
  assert.equal(invalid.structured.code, "invalid_arguments");
  const noFile = await executor.run("read", { path: "missing.txt" }, undefined);
  assert.equal(noFile.isError, true);
  assert.match(noFile.structured.error, /missing\.txt/);
});

test("long output keeps the tail and names the file with all of it", async () => {
  const result = await executor.run("bash", { command: "seq 1 200000" }, undefined);
  assert.equal(result.structured.truncated, true);
  assert.match(result.structured.output, /200000\n$/);
  const full = readFileSync(result.structured.fullOutputPath, "utf8");
  assert.equal(full.split("\n").length, 200001);
});

test("output streams while the command runs, and a timeout ends it", async () => {
  const chunks = [];
  const result = await executor.run("bash", { command: "echo first; sleep 30", timeout: 1 }, undefined, { onOutput: (c) => chunks.push(c) });
  assert.equal(result.isError, true);
  assert.match(result.structured.error, /timed out after 1 seconds/);
  assert.equal(result.structured.output, "first\n");
  assert.equal(chunks.join(""), "first\n");
});

test("cancelling kills the command", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 400);
  const result = await executor.run("bash", { command: "echo start; sleep 4242" }, undefined, { signal: controller.signal });
  assert.equal(result.structured.code, "cancelled");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(execSync("pgrep -x sleep -a | grep -c 'sleep 4242' || true").toString().trim(), "0");
});

test("a process left running survives the call, and a later call stops it", async () => {
  const started = await executor.run("bash", { command: "nohup sleep 4343 >/dev/null 2>&1 & echo $! > pid; echo started" }, undefined);
  assert.equal(started.structured.output, "started\n");
  const alive = await executor.run("bash", { command: "kill -0 $(cat pid) && echo alive" }, undefined);
  assert.equal(alive.structured.output, "alive\n");
  const stopped = await executor.run("bash", { command: "kill $(cat pid) && echo stopped" }, undefined);
  assert.equal(stopped.structured.output, "stopped\n");
});

test("read gives a program the whole file, a page to the model, and never a part", async () => {
  const lines = Array.from({ length: 6000 }, (_, i) => `line ${i + 1} ${"x".repeat(30)}`);
  const whole = `${lines.join("\n")}\n`;
  writeFileSync(join(dir, "big.txt"), whole);
  const result = await executor.run("read", { path: "big.txt" }, undefined);
  assert.equal(result.isError, false);
  assert.equal(result.structured.text, whole);
  assert.ok(text(result).length < whole.length, "the model gets Pi's page");
  const page = await executor.run("read", { path: "big.txt", offset: 10, limit: 5 }, undefined);
  assert.equal(page.structured.text.split("\n")[0], lines[9]);
  const tooBig = await executor.run("read", { path: "big.txt" }, undefined, { readLimit: 60 * 1024 });
  assert.equal(tooBig.isError, false);
  assert.equal(tooBig.structured.code, "file_too_large");
  assert.equal(tooBig.structured.text, undefined);
  assert.match(tooBig.structured.error, /Read it in parts with offset and limit/);
});

test("read returns an image as an image", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  writeFileSync(join(dir, "dot.png"), png);
  const result = await executor.run("read", { path: "dot.png" }, undefined);
  assert.equal(result.isError, false);
  assert.ok(result.content.some((b) => b.type === "image" && b.mimeType.startsWith("image/")));
  assert.equal(result.structured.image.type, "image");
});
