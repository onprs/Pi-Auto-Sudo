import test from "node:test";
import assert from "node:assert/strict";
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
