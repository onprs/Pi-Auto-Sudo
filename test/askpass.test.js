import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectAutoAskpass, promptDesktopPassword, resolveAskpass } from "../src/core/askpass.js";

const askpassBin = fileURLToPath(new URL("../bin/pi-auto-sudo-askpass", import.meta.url));

test("detectAutoAskpass requires a display and a GUI helper", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-askpass-"));
  try {
    const env = { PATH: dir };
    assert.equal(detectAutoAskpass(env, "linux"), null);

    const zenity = path.join(dir, "zenity");
    fs.writeFileSync(zenity, "#!/bin/sh\nprintf 'gui-secret\\n'\n", { mode: 0o755 });
    assert.equal(detectAutoAskpass({ PATH: dir, DISPLAY: ":0" }, "linux")?.via, "zenity");
    assert.equal(detectAutoAskpass({ PATH: dir, WAYLAND_DISPLAY: "wayland-0" }, "linux")?.via, "zenity");
    assert.equal(detectAutoAskpass({ PATH: dir }, "linux"), null);
    assert.equal(detectAutoAskpass({ PATH: dir, DISPLAY: ":0" }, "win32"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveAskpass respects mode and explicit SUDO_ASKPASS", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-askpass-"));
  try {
    const helper = path.join(dir, "askpass-helper");
    fs.writeFileSync(helper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const env = { PATH: dir, DISPLAY: ":0", SUDO_ASKPASS: helper };
    assert.equal(resolveAskpass({ env, mode: "off", config: {} }), null);
    assert.deepEqual(resolveAskpass({ env, mode: "explicit", config: {} }), { kind: "explicit", path: helper });
    assert.equal(resolveAskpass({ env: { PATH: dir, DISPLAY: ":0", SUDO_ASKPASS: path.join(dir, "nope") }, mode: "auto", config: {} }).kind, "invalid");
    assert.equal(resolveAskpass({ env: { PATH: dir, DISPLAY: ":0" }, mode: "explicit", config: {} }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("askpass bin prints only the GUI password to stdout", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-askpass-"));
  try {
    const zenity = path.join(dir, "zenity");
    fs.writeFileSync(zenity, "#!/bin/sh\nprintf 'gui-secret\\n'\n", { mode: 0o755 });
    const nodeDir = path.dirname(process.execPath);
    const result = spawnSync(askpassBin, [], {
      env: { PATH: `${nodeDir}${path.delimiter}${dir}`, DISPLAY: ":0" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "gui-secret\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("askpass bin exits non-zero and prints nothing when the GUI is cancelled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-askpass-"));
  try {
    const zenity = path.join(dir, "zenity");
    fs.writeFileSync(zenity, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const nodeDir = path.dirname(process.execPath);
    const result = spawnSync(askpassBin, [], {
      env: { PATH: `${nodeDir}${path.delimiter}${dir}`, DISPLAY: ":0" },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("promptDesktopPassword uses zenity asynchronously, strips secrets from env, and handles cancel/timeout/abort", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-prompt-"));
  try {
    const argsLog = path.join(dir, "zenity-args.json");
    const zenity = path.join(dir, "zenity");
    fs.writeFileSync(
      zenity,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify({
  argv: process.argv.slice(2),
  hasPassword: "SUDO_PASSWORD" in process.env,
  hasFile: "SUDO_PASSWORD_FILE" in process.env,
  hasAskpass: "SUDO_ASKPASS" in process.env,
}));
const mode = process.env.FAKE_GUI_MODE || "ok";
if (mode === "cancel") process.exit(1);
if (mode === "empty") { process.stdout.write("\\n"); process.exit(0); }
if (mode === "timeout-exit") process.exit(5);
if (mode === "hang") { setTimeout(() => {}, 30000); }
else { process.stdout.write((process.env.FAKE_GUI_OUT || "gui secret ") + "\\n"); }
`,
      { mode: 0o755 },
    );

    const baseEnv = {
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${dir}`,
      DISPLAY: ":0",
      SUDO_PASSWORD: "must-not-leak-to-gui",
      SUDO_PASSWORD_FILE: "/tmp/nope",
      SUDO_ASKPASS: "/tmp/nope",
    };

    const noDisplay = await promptDesktopPassword({ env: { PATH: baseEnv.PATH }, platform: "linux" });
    assert.equal(noDisplay.status, "unavailable");

    const ok = await promptDesktopPassword({
      env: baseEnv,
      platform: "linux",
      argv: ["apt-get", "update"],
      reason: "Refresh",
      timeoutMs: 5000,
    });
    assert.deepEqual(ok, { status: "ok", password: "gui secret ", via: "zenity" });
    const recorded = JSON.parse(fs.readFileSync(argsLog, "utf8"));
    assert.deepEqual(recorded.argv, ["--password", "--title=pi-auto-sudo", "--timeout=5"]);
    assert.equal(recorded.hasPassword, false);
    assert.equal(recorded.hasFile, false);
    assert.equal(recorded.hasAskpass, false);

    assert.equal(
      (await promptDesktopPassword({ env: { ...baseEnv, FAKE_GUI_MODE: "cancel" }, platform: "linux" })).status,
      "cancelled",
    );
    assert.equal(
      (await promptDesktopPassword({ env: { ...baseEnv, FAKE_GUI_MODE: "empty" }, platform: "linux" })).status,
      "cancelled",
    );
    assert.equal(
      (await promptDesktopPassword({ env: { ...baseEnv, FAKE_GUI_MODE: "timeout-exit" }, platform: "linux" })).status,
      "timeout",
    );
    assert.equal(
      (
        await promptDesktopPassword({
          env: { ...baseEnv, FAKE_GUI_MODE: "hang" },
          platform: "linux",
          timeoutMs: 120,
          killGraceMs: 50,
        })
      ).status,
      "timeout",
    );

    const controller = new AbortController();
    const pending = promptDesktopPassword({
      env: { ...baseEnv, FAKE_GUI_MODE: "hang" },
      platform: "linux",
      timeoutMs: 10000,
      signal: controller.signal,
      killGraceMs: 50,
    });
    setTimeout(() => controller.abort(), 50);
    assert.equal((await pending).status, "aborted");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("promptDesktopPassword passes command and reason preview to kdialog", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-kdialog-"));
  try {
    const argsLog = path.join(dir, "kdialog-args.json");
    const kdialog = path.join(dir, "kdialog");
    fs.writeFileSync(
      kdialog,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write("kde-secret\\n");
`,
      { mode: 0o755 },
    );

    const res = await promptDesktopPassword({
      env: { PATH: `${path.dirname(process.execPath)}${path.delimiter}${dir}`, WAYLAND_DISPLAY: "wayland-0" },
      platform: "linux",
      argv: ["systemctl", "restart", "nginx"],
      reason: "Apply updated TLS config",
    });
    assert.deepEqual(res, { status: "ok", password: "kde-secret", via: "kdialog" });
    const argv = JSON.parse(fs.readFileSync(argsLog, "utf8"));
    assert.equal(argv[0], "--password");
    assert.match(argv[1], /\$ sudo systemctl restart nginx/);
    assert.match(argv[1], /Apply updated TLS config/);
    assert.deepEqual(argv.slice(2), ["--title", "pi-auto-sudo"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
