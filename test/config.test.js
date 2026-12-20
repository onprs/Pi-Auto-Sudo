import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, normalizeConfig } from "../src/core/config.js";

test("returns defaults with empty inputs", () => {
  const config = normalizeConfig({ settings: {}, env: {} });
  assert.deepEqual(config, { ...DEFAULT_CONFIG });
  assert.equal(config.confirmWhenCached, false);
});

test("reads Pi settings values", () => {
  const config = normalizeConfig({
    settings: {
      ttlMs: 60_000,
      timeoutMs: 5_000,
      maxOutputBytes: 2048,
      confirmWhenCached: true,
      interceptBash: false,
      autoAskpass: false,
    },
    env: {},
  });
  assert.deepEqual(config, {
    ttlMs: 60_000,
    timeoutMs: 5_000,
    maxOutputBytes: 2048,
    confirmWhenCached: true,
    interceptBash: false,
    autoAskpass: false,
  });
});

test("environment variables override settings", () => {
  const config = normalizeConfig({
    settings: { ttlMs: 60_000, interceptBash: false, confirmWhenCached: false },
    env: {
      PI_AUTO_SUDO_TTL_MS: "120000",
      PI_AUTO_SUDO_INTERCEPT_BASH: "true",
      PI_AUTO_SUDO_TIMEOUT_MS: "3000",
      PI_AUTO_SUDO_CONFIRM_WHEN_CACHED: "1",
    },
  });
  assert.equal(config.ttlMs, 120_000);
  assert.equal(config.interceptBash, true);
  assert.equal(config.timeoutMs, 3000);
  assert.equal(config.confirmWhenCached, true);

  const disabledByEnv = normalizeConfig({
    settings: { confirmWhenCached: true },
    env: { PI_AUTO_SUDO_CONFIRM_WHEN_CACHED: "0" },
  });
  assert.equal(disabledByEnv.confirmWhenCached, false);
});

test("clamps numeric values and ignores invalid values", () => {
  const config = normalizeConfig({
    settings: { ttlMs: -5, timeoutMs: 1, maxOutputBytes: 99, confirmWhenCached: "not-a-bool" },
    env: { PI_AUTO_SUDO_TTL_MS: "not-a-number" },
  });
  assert.equal(config.ttlMs, 0);
  assert.equal(config.timeoutMs, 1000);
  assert.equal(config.maxOutputBytes, 1024);
  assert.equal(config.confirmWhenCached, false);
});

test("clamps above maximum values", () => {
  const config = normalizeConfig({
    settings: { ttlMs: 10 * 24 * 3600 * 1000, timeoutMs: 99999999, maxOutputBytes: 99999999 },
    env: {},
  });
  assert.equal(config.ttlMs, 24 * 3600 * 1000);
  assert.equal(config.timeoutMs, 30 * 60 * 1000);
  assert.equal(config.maxOutputBytes, 4 * 1024 * 1024);
});
