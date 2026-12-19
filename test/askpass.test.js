import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectAutoAskpass, resolveAskpass } from "../src/core/askpass.js";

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
