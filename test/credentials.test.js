import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialCache, CredentialError, loadStaticPassword } from "../src/core/credentials.js";

test("credential cache expires after ttl", () => {
  let now = 1000;
  const cache = new CredentialCache(() => now);
  cache.set("secret", 500);
  assert.equal(cache.get(), "secret");
  assert.deepEqual(cache.snapshot(), { cached: true, expiresInMs: 500 });
  now = 1500;
  assert.equal(cache.get(), null);
  assert.deepEqual(cache.snapshot(), { cached: false, expiresInMs: 0 });
});

test("credential cache ignores empty passwords and zero ttl", () => {
  const cache = new CredentialCache();
  cache.set("", 500);
  assert.equal(cache.get(), null);
  cache.set("secret", 0);
  assert.equal(cache.get(), null);
  cache.set("secret", 500);
  cache.clear();
  assert.equal(cache.get(), null);
});

test("loadStaticPassword prefers SUDO_PASSWORD_FILE and strips trailing newlines", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-cred-"));
  try {
    const file = path.join(dir, "password");
    fs.writeFileSync(file, "file secret \n", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    const result = await loadStaticPassword({ SUDO_PASSWORD_FILE: file, SUDO_PASSWORD: "env secret" }, { platform: "linux" });
    assert.deepEqual(result, { password: "file secret ", source: "password-file" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadStaticPassword falls back to SUDO_PASSWORD", async () => {
  const result = await loadStaticPassword({ SUDO_PASSWORD: "env secret" }, { platform: "linux" });
  assert.deepEqual(result, { password: "env secret", source: "environment" });
  assert.equal(await loadStaticPassword({}, { platform: "linux" }), null);
});

test("loadStaticPassword rejects group/world-readable files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-cred-"));
  try {
    const file = path.join(dir, "password");
    fs.writeFileSync(file, "secret\n");
    fs.chmodSync(file, 0o644);
    await assert.rejects(
      () => loadStaticPassword({ SUDO_PASSWORD_FILE: file }, { platform: "linux" }),
      (error) => error instanceof CredentialError && /chmod 600/.test(error.message),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadStaticPassword reports missing and empty files without leaking contents", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-sudo-cred-"));
  try {
    await assert.rejects(
      () => loadStaticPassword({ SUDO_PASSWORD_FILE: path.join(dir, "missing") }, { platform: "linux" }),
      /Cannot read SUDO_PASSWORD_FILE/,
    );
    const empty = path.join(dir, "empty");
    fs.writeFileSync(empty, "\n", { mode: 0o600 });
    fs.chmodSync(empty, 0o600);
    await assert.rejects(
      () => loadStaticPassword({ SUDO_PASSWORD_FILE: empty }, { platform: "linux" }),
      /is empty/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
