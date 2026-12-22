import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SudoError, SudoExecutor, isAuthFailure, isAuthRequired } from "../src/core/sudo.js";
import { formatExecutionResult, formatStatus } from "../src/core/format.js";
import { cleanEnv, createFakeSudo, isProcessAlive, readCalls, waitFor } from "./helpers.js";

test("recognizes auth-required and auth-failed messages from sudo and sudo-rs", () => {
  assert.equal(isAuthRequired("sudo: a password is required\n", 1), true);
  assert.equal(isAuthRequired("sudo: interactive authentication is required\n", 1), true);
  assert.equal(isAuthRequired("sudo: Authentication required but not attempted\n", 1), true);
  assert.equal(isAuthRequired("sudo: A terminal is required to authenticate\n", 1), true);
  assert.equal(isAuthRequired("sudo: a password is required\n", 0), false);
  assert.equal(isAuthRequired("sudo: command failed\n", 1), false);

  assert.equal(isAuthFailure("Sorry, try again.\n", 1), true);
  assert.equal(isAuthFailure("sudo: Authentication failed, try again.\n", 1), true);
  assert.equal(isAuthFailure("sudo: maximum 3 incorrect authentication attempts\n", 1), true);
  assert.equal(isAuthFailure("sudo: Authentication required but not attempted\n", 1), true);
  assert.equal(isAuthFailure("sudo: 1 incorrect password attempt\n", 1), true);
  assert.equal(isAuthFailure("error: incorrect password in app\n", 1), false);
});

test("runs directly with sudo -n when NOPASSWD is available", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "nopasswd" });
  t.after(fake.cleanup);
  let prompted = false;
  const executor = new SudoExecutor({ env: fake.env, askpassMode: "off", allowEnvPassword: false, allowPasswordFile: false });
  const result = await executor.run({
    argv: ["apt-get", "update"],
    reason: "Refresh package lists",
    passwordProvider: async () => {
      prompted = true;
      return null;
    },
  });

  assert.equal(result.status, "success");
  assert.equal(result.authMode, "nopasswd");
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /fake-sudo: apt-get update/);
  assert.equal(prompted, false);
  const calls = readCalls(fake.logPath);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 2), ["-n", "--"]);
});

test("uses SUDO_PASSWORD after sudo -n asks for one, caches it, and scrubs output", async (t) => {
  const password = "p@ss w0rd!";
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: password,
    FAKE_SUDO_LEAK_OUTPUT: "1",
    SUDO_PASSWORD: password,
  });
  t.after(fake.cleanup);
  const executor = new SudoExecutor({ env: fake.env, askpassMode: "off" });

  const first = await executor.run({ argv: ["id"], reason: "Check user" });
  assert.equal(first.status, "success");
  assert.equal(first.authMode, "environment");
  assert.match(first.stdout, /\[redacted\]/);
  assert.equal(first.stdout.includes(password), false);
  assert.equal(first.cachedCredential, true);
  assert.equal(executor.credentialStatus().cached, true);

  const second = await executor.run({ argv: ["whoami"], reason: "Check user again" });
  assert.equal(second.status, "success");
  assert.equal(second.authMode, "cached-password");

  const calls = readCalls(fake.logPath);
  assert.deepEqual(calls.map((call) => call.flag), ["-n", "-S", "-n", "-S"]);
  for (const call of calls) {
    assert.equal(call.secretInEnv, false, "SUDO_PASSWORD must not be passed to sudo");
    assert.equal(call.passwordFileInEnv, false);
    assert.equal(JSON.stringify(call.args).includes(password), false, "password must not be in argv");
  }
});

test("handles sudo-rs auth-required wording", async (t) => {
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: "rs-password",
    FAKE_SUDO_AUTH_MESSAGE: "sudo: interactive authentication is required",
    SUDO_PASSWORD: "rs-password",
  });
  t.after(fake.cleanup);
  const executor = new SudoExecutor({ env: fake.env, askpassMode: "off" });
  const result = await executor.run({ argv: ["id"], reason: "Check sudo-rs flow" });
  assert.equal(result.status, "success");
  assert.equal(result.authMode, "environment");
});

test("rejects a wrong password, clears the cache, and prompts again on the next call", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: "right-password" });
  t.after(fake.cleanup);
  let attempts = 0;
  const provider = async () => ({ password: attempts++ === 0 ? "wrong-password" : "right-password", source: "ui-password" });
  const executor = new SudoExecutor({
    env: fake.env,
    askpassMode: "off",
    allowEnvPassword: false,
    allowPasswordFile: false,
  });

  const first = await executor.run({ argv: ["id"], reason: "Test wrong password", passwordProvider: provider });
  assert.equal(first.status, "auth-failed");
  assert.match(first.errorMessage ?? "", /rejected/);
  assert.equal(first.cachedCredential, false);
  assert.equal(executor.credentialStatus().cached, false);

  const second = await executor.run({ argv: ["id"], reason: "Test retry", passwordProvider: provider });
  assert.equal(second.status, "success");
  assert.equal(second.authMode, "ui-password");
  assert.equal(attempts, 2);
  assert.equal(second.cachedCredential, true);
});

test("reads a 600 password file and rejects an insecure password file", async (t) => {
  const good = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: "file-password" });
  t.after(good.cleanup);
  const goodFile = path.join(good.dir, "good.pw");
  fs.writeFileSync(goodFile, "file-password\n", { mode: 0o600 });
  fs.chmodSync(goodFile, 0o600);
  const goodExecutor = new SudoExecutor({
    env: { ...good.env, SUDO_PASSWORD_FILE: goodFile },
    askpassMode: "off",
  });
  const success = await goodExecutor.run({ argv: ["id"], reason: "Use password file" });
  assert.equal(success.status, "success");
  assert.equal(success.authMode, "password-file");
  assert.equal(readCalls(good.logPath)[1].passwordFileInEnv, false);

  const bad = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: "file-password" });
  t.after(bad.cleanup);
  const badFile = path.join(bad.dir, "bad.pw");
  fs.writeFileSync(badFile, "file-password\n", { mode: 0o644 });
  fs.chmodSync(badFile, 0o644);
  const badExecutor = new SudoExecutor({
    env: { ...bad.env, SUDO_PASSWORD_FILE: badFile },
    askpassMode: "off",
  });
  const failure = await badExecutor.run({ argv: ["id"], reason: "Use insecure password file" });
  assert.equal(failure.status, "unavailable");
  assert.match(failure.errorMessage ?? "", /chmod 600/);
  assert.deepEqual(readCalls(bad.logPath).map((call) => call.flag), ["-n"]);
});

test("stops before executing anything when confirmation is declined", async (t) => {
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: "pw",
    SUDO_PASSWORD: "pw",
  });
  t.after(fake.cleanup);
  const executor = new SudoExecutor({ env: fake.env, askpassMode: "off" });
  const result = await executor.run({
    argv: ["id"],
    reason: "Test decline",
    confirm: async () => false,
  });
  assert.equal(result.status, "cancelled");
  assert.match(result.errorMessage ?? "", /Cancelled by user/);
  assert.equal(readCalls(fake.logPath).length, 0);
});

test("cancelling the password provider stops after the -n probe", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: "pw" });
  t.after(fake.cleanup);
  const executor = new SudoExecutor({
    env: fake.env,
    askpassMode: "off",
    allowEnvPassword: false,
    allowPasswordFile: false,
  });
  const result = await executor.run({
    argv: ["id"],
    reason: "Test cancelled password",
    confirm: async () => true,
    passwordProvider: async () => null,
  });
  assert.equal(result.status, "cancelled");
  assert.match(result.errorMessage ?? "", /no sudo password was provided/);
  assert.deepEqual(readCalls(fake.logPath).map((call) => call.flag), ["-n"]);
});

test("returns immediately with guidance when no credential source exists", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: "pw" });
  t.after(fake.cleanup);
  const executor = new SudoExecutor({
    env: fake.env,
    askpassMode: "off",
    allowEnvPassword: false,
    allowPasswordFile: false,
    unavailableHint: "configure a credential source",
  });
  const startedAt = Date.now();
  const result = await executor.run({ argv: ["apt-get", "update"], reason: "Test no credentials" });
  assert.equal(result.status, "unavailable");
  assert.equal(result.errorMessage, "configure a credential source");
  assert.ok(Date.now() - startedAt < 1000);
  assert.deepEqual(readCalls(fake.logPath).map((call) => call.flag), ["-n"]);
});

test("uses explicit SUDO_ASKPASS without passing a password", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: "pw" });
  t.after(fake.cleanup);
  const helper = path.join(fake.dir, "askpass-helper");
  fs.writeFileSync(helper, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const executor = new SudoExecutor({
    env: { ...fake.env, SUDO_ASKPASS: helper },
    askpassMode: "explicit",
    allowEnvPassword: false,
    allowPasswordFile: false,
  });
  const result = await executor.run({ argv: ["id"], reason: "Test askpass" });
  assert.equal(result.status, "success");
  assert.equal(result.authMode, "askpass");
  const calls = readCalls(fake.logPath);
  assert.deepEqual(calls.map((call) => call.flag), ["-n", "-A"]);
  assert.equal(calls[1].askpass, helper);
  assert.equal(calls[1].secretInEnv, false);
});

test("validates input before running sudo", async () => {
  const executor = new SudoExecutor({ env: cleanEnv() });
  await assert.rejects(() => executor.run({ argv: [], reason: "x" }), SudoError);
  await assert.rejects(() => executor.run({ argv: ["sudo", "id"], reason: "x" }), /must not start with sudo/);
  await assert.rejects(() => executor.run({ argv: ["id"], reason: "   " }), /reason is required/);
  await assert.rejects(() => executor.run({ argv: ["id"], reason: "x", timeoutMs: "fast" }), /timeoutMs/);
  await assert.rejects(() => executor.run({ argv: ["id"], reason: "x", cwd: "/definitely/not/a/dir" }), SudoError);
});

test("reports command failures after successful authentication", async (t) => {
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: "pw",
    SUDO_PASSWORD: "pw",
    FAKE_SUDO_EXIT: "7",
  });
  t.after(fake.cleanup);
  const executor = new SudoExecutor({ env: fake.env, askpassMode: "off" });
  const result = await executor.run({ argv: ["false"], reason: "Test command failure" });
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 7);
  assert.equal(result.authMode, "environment");
  assert.equal(result.cachedCredential, true);
  const text = formatExecutionResult(result);
  assert.match(text, /Exit code: 7/);
  assert.match(text, /fake-sudo: false/);
});

test("times out and kills the whole sudo process group", async (t) => {
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: "pw",
    SUDO_PASSWORD: "pw",
    FAKE_SUDO_SLEEP_MS: "30000",
    FAKE_SUDO_SPAWN_CHILD: "1",
  });
  t.after(fake.cleanup);
  const childPidFile = path.join(fake.dir, "child.pid");
  fake.env.FAKE_SUDO_CHILD_PID_FILE = childPidFile;
  const executor = new SudoExecutor({ env: fake.env, askpassMode: "off", killGraceMs: 200 });

  const result = await executor.run({ argv: ["sleep", "30"], reason: "Test timeout", timeoutMs: 1000 });
  assert.equal(result.status, "timeout");
  assert.equal(result.timedOut, true);
  const pidText = await waitFor(() => (fs.existsSync(childPidFile) ? fs.readFileSync(childPidFile, "utf8").trim() : null));
  assert.ok(pidText, "fake sudo should have spawned a child process");
  const gone = await waitFor(() => !isProcessAlive(Number(pidText)), 4000);
  assert.equal(gone, true, "child process should be terminated with the sudo process group");
});

test("abort signal terminates the running sudo process group", async (t) => {
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: "pw",
    SUDO_PASSWORD: "pw",
    FAKE_SUDO_SLEEP_MS: "30000",
    FAKE_SUDO_SPAWN_CHILD: "1",
  });
  t.after(fake.cleanup);
  const childPidFile = path.join(fake.dir, "child.pid");
  fake.env.FAKE_SUDO_CHILD_PID_FILE = childPidFile;
  const executor = new SudoExecutor({ env: fake.env, askpassMode: "off", killGraceMs: 200 });
  const controller = new AbortController();
  const promise = executor.run({
    argv: ["sleep", "30"],
    reason: "Test abort",
    timeoutMs: 10000,
    signal: controller.signal,
  });
  const pidText = await waitFor(() => (fs.existsSync(childPidFile) ? fs.readFileSync(childPidFile, "utf8").trim() : null), 4000);
  assert.ok(pidText, "fake sudo should have started");
  controller.abort();
  const result = await promise;
  assert.equal(result.status, "aborted");
  assert.equal(result.aborted, true);
  const gone = await waitFor(() => !isProcessAlive(Number(pidText)), 4000);
  assert.equal(gone, true);
});

test("status reports sudo availability and credential sources without secrets", async (t) => {
  const passwordless = createFakeSudo({ FAKE_SUDO_MODE: "nopasswd" });
  t.after(passwordless.cleanup);
  const passwordlessExecutor = new SudoExecutor({ env: passwordless.env, askpassMode: "off" });
  const passwordlessStatus = await passwordlessExecutor.status();
  assert.equal(passwordlessStatus.passwordless, true);
  assert.equal(passwordlessStatus.sudoPath, passwordless.sudoPath);
  assert.deepEqual(readCalls(passwordless.logPath).map((call) => call.flag), ["-n"]);

  const password = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: "s3cr3t-status-value",
    SUDO_PASSWORD: "s3cr3t-status-value",
  });
  t.after(password.cleanup);
  const passwordExecutor = new SudoExecutor({ env: password.env, askpassMode: "off" });
  const status = await passwordExecutor.status();
  assert.equal(status.passwordless, false);
  assert.equal(status.sources.staticPassword, "environment");
  const text = formatStatus({ ...status, version: "0.1.0" });
  assert.match(text, /sudo requires a password/);
  assert.match(text, /static password \(environment\)/);
  assert.equal(text.includes("s3cr3t-status-value"), false);
});

test("autoAskpass caches the desktop password, redacts output, handles failures, and respects autoAskpass=false", async (t) => {
  const password = "desktop-gui-secret";
  const fake = createFakeSudo({
    FAKE_SUDO_MODE: "password",
    FAKE_SUDO_PASSWORD: password,
    FAKE_SUDO_LEAK_OUTPUT: "1",
  });
  t.after(fake.cleanup);

  const guiLog = path.join(fake.dir, "zenity-calls.log");
  const zenity = path.join(fake.dir, "zenity");
  fs.writeFileSync(
    zenity,
    `#!/usr/bin/env node
const fs = require("node:fs");
const countFile = ${JSON.stringify(guiLog)};
const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) + 1 : 1;
fs.writeFileSync(countFile, String(count));
const modeFile = ${JSON.stringify(path.join(fake.dir, "gui-mode"))};
const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8").trim() : "right";
if (mode === "cancel") process.exit(1);
if (mode === "timeout") process.exit(5);
if (mode === "wrong-first") {
  process.stdout.write((count === 1 ? "wrong-gui-pw" : ${JSON.stringify(password)}) + "\\n");
} else {
  process.stdout.write(${JSON.stringify(password)} + "\\n");
}
`,
    { mode: 0o755 },
  );

  const env = {
    ...fake.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${fake.dir}${path.delimiter}${fake.env.PATH ?? ""}`,
    DISPLAY: ":0",
  };

  // autoAskpass=false 时不弹窗，直接失败。
  const disabledExecutor = new SudoExecutor({
    env,
    config: { autoAskpass: false },
    askpassMode: "auto",
    unavailableHint: "no credential",
  });
  const disabledRes = await disabledExecutor.run({ argv: ["id"], reason: "Disabled autoAskpass" });
  assert.equal(disabledRes.status, "unavailable");
  assert.equal(fs.existsSync(guiLog), false);

  // 显式 passwordProvider 优先于自动桌面弹窗。
  const providerExecutor = new SudoExecutor({
    env,
    askpassMode: "auto",
    passwordProvider: async () => ({ password, source: "ui-password" }),
  });
  const providerRes = await providerExecutor.run({ argv: ["id"], reason: "Prefer explicit provider" });
  assert.equal(providerRes.status, "success");
  assert.equal(providerRes.authMode, "ui-password");
  assert.equal(fs.existsSync(guiLog), false);

  // 首次弹窗输入密码后，后续调用复用内存缓存且不再弹窗。
  const executor = new SudoExecutor({ env, askpassMode: "auto" });
  const first = await executor.run({ argv: ["id"], reason: "First desktop run" });
  assert.equal(first.status, "success");
  assert.equal(first.authMode, "askpass-auto");
  assert.equal(first.cachedCredential, true);
  assert.match(first.stdout, /\[redacted\]/);
  assert.equal(first.stdout.includes(password), false);
  assert.equal(fs.readFileSync(guiLog, "utf8"), "1");

  const second = await executor.run({ argv: ["whoami"], reason: "Second desktop run" });
  assert.equal(second.status, "success");
  assert.equal(second.authMode, "cached-password");
  assert.equal(second.cachedCredential, true);
  assert.equal(fs.readFileSync(guiLog, "utf8"), "1");
  assert.deepEqual(readCalls(fake.logPath).slice(-4).map((call) => call.flag), ["-n", "-S", "-n", "-S"]);

  // 取消与超时不应触发 sudo -S，也不应写入缓存。
  executor.forgetCredentials();
  fs.writeFileSync(path.join(fake.dir, "gui-mode"), "cancel");
  const cancelled = await executor.run({ argv: ["id"], reason: "Cancel desktop prompt" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cachedCredential, false);

  fs.writeFileSync(path.join(fake.dir, "gui-mode"), "timeout");
  const timedOut = await executor.run({ argv: ["id"], reason: "Timeout desktop prompt" });
  assert.equal(timedOut.status, "timeout");
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.cachedCredential, false);

  // 密码错误时清缓存并提示，下次重新弹窗成功后缓存。
  fs.unlinkSync(guiLog);
  fs.writeFileSync(path.join(fake.dir, "gui-mode"), "wrong-first");
  const retryExecutor = new SudoExecutor({ env, askpassMode: "auto" });
  const bad = await retryExecutor.run({ argv: ["id"], reason: "Wrong desktop password" });
  assert.equal(bad.status, "auth-failed");
  assert.match(bad.errorMessage ?? "", /desktop password prompt/);
  assert.equal(bad.cachedCredential, false);
  assert.equal(retryExecutor.credentialStatus().cached, false);

  const recovered = await retryExecutor.run({ argv: ["id"], reason: "Retry desktop password" });
  assert.equal(recovered.status, "success");
  assert.equal(recovered.authMode, "askpass-auto");
  assert.equal(recovered.cachedCredential, true);
  assert.equal(fs.readFileSync(guiLog, "utf8"), "2");
});
