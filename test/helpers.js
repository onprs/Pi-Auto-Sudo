// 测试辅助：临时 fake sudo、环境隔离与异步轮询。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FAKE_SUDO_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const args = process.argv.slice(2);
const flag = args[0] || "";
const separator = args.indexOf("--");
const commandArgs = separator === -1 ? [] : args.slice(separator + 1);
const logFile = process.env.FAKE_SUDO_LOG;
const expectedPassword = process.env.FAKE_SUDO_PASSWORD || "fake-password";
const mode = process.env.FAKE_SUDO_MODE || "password";
const authMessage = process.env.FAKE_SUDO_AUTH_MESSAGE || "sudo: a password is required";
const failMessage = process.env.FAKE_SUDO_FAIL_MESSAGE || "sudo: Authentication failed, try again.";

function log(entry) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
  } catch {
    // 忽略测试日志失败。
  }
}

function baseEntry() {
  return {
    args,
    flag,
    secretInEnv: Object.prototype.hasOwnProperty.call(process.env, "SUDO_PASSWORD"),
    passwordFileInEnv: Object.prototype.hasOwnProperty.call(process.env, "SUDO_PASSWORD_FILE"),
    askpass: process.env.SUDO_ASKPASS || null,
  };
}

function finish(exitCode, output, error) {
  log({ ...baseEntry(), exitCode, output: output ? output.slice(0, 200) : null, error: error ? error.slice(0, 200) : null });
  if (output) process.stdout.write(output);
  if (error) process.stderr.write(error);
  process.exit(exitCode);
}

function successOutput() {
  let output = "fake-sudo: " + commandArgs.join(" ") + "\\n";
  if (process.env.FAKE_SUDO_LEAK_OUTPUT === "1") output += "leaked=" + expectedPassword + "\\n";
  return output;
}

function maybeDelay(then) {
  const sleepMs = Number(process.env.FAKE_SUDO_SLEEP_MS || "0");
  if (process.env.FAKE_SUDO_SPAWN_CHILD === "1") {
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    if (process.env.FAKE_SUDO_CHILD_PID_FILE) {
      fs.writeFileSync(process.env.FAKE_SUDO_CHILD_PID_FILE, String(child.pid));
    }
  }
  if (sleepMs > 0) {
    setTimeout(then, sleepMs);
    return true;
  }
  return false;
}

function succeed() {
  const exitCode = Number(process.env.FAKE_SUDO_EXIT || "0");
  if (maybeDelay(() => finish(exitCode, successOutput(), ""))) return;
  finish(exitCode, successOutput(), "");
}

if (flag === "-n") {
  if (mode === "nopasswd") succeed();
  else finish(1, "", authMessage + "\\n");
} else if (flag === "-S") {
  const raw = fs.readFileSync(0, "utf8");
  const supplied = raw.replace(/\\r?\\n$/, "");
  if (maybeDelay(() => finish(0, successOutput(), ""))) {
    // 延迟路径用于超时与取消测试。
  } else if (supplied !== expectedPassword) {
    finish(1, "", failMessage + "\\nsudo: Authentication required but not attempted\\n");
  } else {
    succeed();
  }
} else if (flag === "-A") {
  if (process.env.FAKE_SUDO_ASKPASS_FAIL === "1") {
    finish(1, "", "sudo: Authentication required but not attempted\\n");
  } else if (!process.env.SUDO_ASKPASS) {
    finish(1, "", "sudo: No askpass program specified in SUDO_ASKPASS\\n");
  } else {
    succeed();
  }
} else {
  finish(2, "", "fake-sudo: unsupported invocation " + args.join(" ") + "\\n");
}
`;

/** 构造干净环境，排除宿主可能已有的 sudo / 扩展变量。 */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("FAKE_SUDO_") ||
      key.startsWith("PI_AUTO_SUDO_") ||
      key === "SUDO_PASSWORD" ||
      key === "SUDO_PASSWORD_FILE" ||
      key === "SUDO_ASKPASS" ||
      key === "DISPLAY" ||
      key === "WAYLAND_DISPLAY"
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

export function stringEnv(env) {
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

export function createFakeSudo(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-test-"));
  const sudoPath = path.join(dir, "fake-sudo.cjs");
  fs.writeFileSync(sudoPath, FAKE_SUDO_SOURCE, { mode: 0o755 });
  const logPath = path.join(dir, "calls.jsonl");
  const env = cleanEnv({
    PI_AUTO_SUDO_SUDO_BIN: sudoPath,
    FAKE_SUDO_LOG: logPath,
    ...overrides,
  });
  return {
    dir,
    sudoPath,
    logPath,
    env,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function readCalls(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export async function waitFor(predicate, timeoutMs = 4000, intervalMs = 25) {
  const startedAt = Date.now();
  for (;;) {
    let value;
    try {
      value = await predicate();
    } catch {
      value = false;
    }
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) return null;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
