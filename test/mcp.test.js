import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createFakeSudo, readCalls, stringEnv } from "./helpers.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function connectMcp(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, "mcp"],
    env: stringEnv(env),
    stderr: "pipe",
  });
  const client = new Client({ name: "pi-auto-sudo-test", version: "0.0.0" });
  await client.connect(transport);
  return { client, transport };
}

test("MCP server lists tools and reports status without secrets", async (t) => {
  const password = "mcp-status-secret";
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: password,
    SUDO_PASSWORD: password,
  });
  t.after(fake.cleanup);
  const { client } = await connectMcp(fake.env);
  t.after(async () => {
    await client.close().catch(() => {});
  });

  const listed = await client.listTools();
  assert.deepEqual(
    listed.tools.map((tool) => tool.name).sort(),
    ["sudo_exec", "sudo_status"],
  );

  const status = await client.callTool({ name: "sudo_status", arguments: {} });
  assert.notEqual(status.isError, true);
  const text = status.content[0].text;
  assert.match(text, /pi-auto-sudo/);
  assert.match(text, /Password cache: empty/);
  assert.match(text, /static password \(environment\)/);
  assert.equal(text.includes(password), false);
});

test("MCP sudo_exec authenticates with SUDO_PASSWORD and redacts leaked output", async (t) => {
  const password = "mcp-exec-secret";
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: password,
    SUDO_PASSWORD: password,
    FAKE_SUDO_LEAK_OUTPUT: "1",
  });
  t.after(fake.cleanup);
  const { client } = await connectMcp(fake.env);
  t.after(async () => {
    await client.close().catch(() => {});
  });

  const result = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["id"], reason: "MCP integration test" },
  });
  assert.notEqual(result.isError, true);
  const text = result.content[0].text;
  assert.match(text, /Exit code: 0/);
  assert.match(text, /fake-sudo: id/);
  assert.match(text, /\[redacted\]/);
  assert.equal(text.includes(password), false);
});

test("MCP sudo_exec fails fast instead of waiting when no credential is available", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: "unused" });
  t.after(fake.cleanup);
  const { client } = await connectMcp(fake.env);
  t.after(async () => {
    await client.close().catch(() => {});
  });

  const startedAt = Date.now();
  const result = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["apt-get", "update"], reason: "No credential test" },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No non-interactive sudo credential/);
  assert.ok(Date.now() - startedAt < 3000);
  assert.deepEqual(readCalls(fake.logPath).map((call) => call.flag), ["-n"]);
});

test("MCP sudo_exec runs NOPASSWD commands without a password source", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "nopasswd" });
  t.after(fake.cleanup);
  const { client } = await connectMcp(fake.env);
  t.after(async () => {
    await client.close().catch(() => {});
  });

  const result = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["apt-get", "update"], reason: "NOPASSWD test" },
  });
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /fake-sudo: apt-get update/);
});

test("MCP sudo_exec rejects invalid arguments without crashing", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "nopasswd" });
  t.after(fake.cleanup);
  const { client } = await connectMcp(fake.env);
  t.after(async () => {
    await client.close().catch(() => {});
  });

  let rejected = false;
  try {
    const result = await client.callTool({
      name: "sudo_exec",
      arguments: { command: [], reason: "Invalid empty command" },
    });
    rejected = result.isError === true || /error|invalid|expected/i.test(JSON.stringify(result));
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true);

  const status = await client.callTool({ name: "sudo_status", arguments: {} });
  assert.notEqual(status.isError, true);
});

function createFakeZenity(fake, scriptBody) {
  const guiLog = path.join(fake.dir, "zenity-count.txt");
  const zenity = path.join(fake.dir, "zenity");
  fs.writeFileSync(
    zenity,
    `#!/usr/bin/env node
const fs = require("node:fs");
const countFile = ${JSON.stringify(guiLog)};
const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) + 1 : 1;
fs.writeFileSync(countFile, String(count));
${scriptBody}
`,
    { mode: 0o755 },
  );
  const env = {
    ...fake.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${fake.dir}${path.delimiter}${fake.env.PATH ?? ""}`,
    DISPLAY: ":0",
  };
  return { guiLog, env };
}

test("MCP desktop prompt caches password across calls, updates sudo_status, and redacts leaked output", async (t) => {
  const password = "mcp-desktop-secret";
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: password,
    FAKE_SUDO_LEAK_OUTPUT: "1",
  });
  t.after(fake.cleanup);
  const { guiLog, env } = createFakeZenity(fake, `process.stdout.write(${JSON.stringify(password)} + "\\n");`);

  const { client } = await connectMcp(env);
  t.after(async () => {
    await client.close().catch(() => {});
  });

  const before = await client.callTool({ name: "sudo_status", arguments: {} });
  assert.match(before.content[0].text, /Password cache: empty/);
  assert.match(before.content[0].text, /askpass: automatic via zenity/);

  const first = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["id"], reason: "First MCP desktop prompt call" },
  });
  assert.notEqual(first.isError, true);
  assert.match(first.content[0].text, /Exit code: 0/);
  assert.match(first.content[0].text, /\[redacted\]/);
  assert.equal(first.content[0].text.includes(password), false);
  assert.equal(fs.readFileSync(guiLog, "utf8"), "1");

  const after = await client.callTool({ name: "sudo_status", arguments: {} });
  assert.match(after.content[0].text, /Password cache: active,/);

  // 后续调用应直接复用内存缓存，不再弹出桌面密码框。
  const second = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["whoami"], reason: "Second MCP desktop prompt call" },
  });
  assert.notEqual(second.isError, true);
  assert.match(second.content[0].text, /fake-sudo: whoami/);
  assert.equal(second.content[0].text.includes(password), false);
  assert.equal(fs.readFileSync(guiLog, "utf8"), "1");
  assert.deepEqual(
    readCalls(fake.logPath).map((call) => call.flag),
    ["-n", "-n", "-S", "-n", "-n", "-S"],
  );
});

test("MCP desktop prompt clears cache on wrong password, re-prompts once, and handles cancel", async (t) => {
  const password = "mcp-retry-secret";
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: password,
  });
  t.after(fake.cleanup);
  const modeFile = path.join(fake.dir, "zenity-mode.txt");
  const { guiLog, env } = createFakeZenity(
    fake,
    `const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() : "ok";
if (mode === "cancel") process.exit(1);
if (mode === "wrong-first" && count === 1) { process.stdout.write("bad-pw\\n"); }
else { process.stdout.write(${JSON.stringify(password)} + "\\n"); }`,
  );

  const { client } = await connectMcp(env);
  t.after(async () => {
    await client.close().catch(() => {});
  });

  fs.writeFileSync(modeFile, "cancel");
  const cancelled = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["id"], reason: "Cancel desktop dialog" },
  });
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content[0].text, /no sudo password was provided/);
  assert.deepEqual(readCalls(fake.logPath).map((call) => call.flag), ["-n"]);

  // 下一次输入错误密码应报错且不缓存；再下一次输入正确密码应成功并缓存。
  fs.unlinkSync(guiLog);
  fs.writeFileSync(modeFile, "wrong-first");
  const wrong = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["id"], reason: "Wrong desktop password" },
  });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /rejected the password from the desktop password prompt/);

  const statusAfterWrong = await client.callTool({ name: "sudo_status", arguments: {} });
  assert.match(statusAfterWrong.content[0].text, /Password cache: empty/);

  const ok = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["id"], reason: "Retry with right password" },
  });
  assert.notEqual(ok.isError, true);
  assert.equal(fs.readFileSync(guiLog, "utf8"), "2");

  const cached = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["whoami"], reason: "Reuse cached desktop password" },
  });
  assert.notEqual(cached.isError, true);
  assert.equal(fs.readFileSync(guiLog, "utf8"), "2");
});

test("MCP desktop prompt respects PI_AUTO_SUDO_TTL_MS=0 by not caching", async (t) => {
  const password = "mcp-nocache-secret";
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: password,
  });
  t.after(fake.cleanup);
  const { guiLog, env } = createFakeZenity(fake, `process.stdout.write(${JSON.stringify(password)} + "\\n");`);

  const { client } = await connectMcp({ ...env, PI_AUTO_SUDO_TTL_MS: "0" });
  t.after(async () => {
    await client.close().catch(() => {});
  });

  const first = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["id"], reason: "No cache call 1" },
  });
  assert.notEqual(first.isError, true);
  const second = await client.callTool({
    name: "sudo_exec",
    arguments: { command: ["whoami"], reason: "No cache call 2" },
  });
  assert.notEqual(second.isError, true);
  assert.equal(fs.readFileSync(guiLog, "utf8"), "2");
});
