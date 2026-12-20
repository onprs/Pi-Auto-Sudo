// 配置归一化：同时接受 Pi settings 与环境变量，环境变量优先级更高。

export const DEFAULT_CONFIG = Object.freeze({
  ttlMs: 15 * 60 * 1000,
  timeoutMs: 120 * 1000,
  maxOutputBytes: 64 * 1024,
  confirmWhenCached: false,
  interceptBash: true,
  autoAskpass: true,
});

export const CONFIG_LIMITS = Object.freeze({
  ttlMs: { min: 0, max: 24 * 60 * 60 * 1000 },
  timeoutMs: { min: 1000, max: 30 * 60 * 1000 },
  maxOutputBytes: { min: 1024, max: 4 * 1024 * 1024 },
});

function parseBoolean(value) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") return false;
  return undefined;
}

function parseNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function clamp(value, { min, max }) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function pickValue(settings, env, settingsKey, envKey, kind) {
  const parse = kind === "boolean" ? parseBoolean : parseNumber;
  const envRaw = env?.[envKey];
  if (envRaw !== undefined && envRaw !== "") {
    const parsed = parse(envRaw);
    if (parsed !== undefined) return parsed;
  }
  const settingsRaw = settings?.[settingsKey];
  if (settingsRaw !== undefined) {
    const parsed = parse(settingsRaw);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

/**
 * 生成完整配置。settings 来自 Pi 的 autoSudo 配置块；env 默认 process.env。
 */
export function normalizeConfig({ settings = {}, env = process.env } = {}) {
  const source = settings && typeof settings === "object" ? settings : {};
  const ttlRaw = pickValue(source, env, "ttlMs", "PI_AUTO_SUDO_TTL_MS", "number");
  const timeoutRaw = pickValue(source, env, "timeoutMs", "PI_AUTO_SUDO_TIMEOUT_MS", "number");
  const maxOutputRaw = pickValue(source, env, "maxOutputBytes", "PI_AUTO_SUDO_MAX_OUTPUT_BYTES", "number");
  const confirmRaw = pickValue(source, env, "confirmWhenCached", "PI_AUTO_SUDO_CONFIRM_WHEN_CACHED", "boolean");
  const interceptRaw = pickValue(source, env, "interceptBash", "PI_AUTO_SUDO_INTERCEPT_BASH", "boolean");
  const autoAskpassRaw = pickValue(source, env, "autoAskpass", "PI_AUTO_SUDO_AUTO_ASKPASS", "boolean");

  return {
    ttlMs: ttlRaw === undefined ? DEFAULT_CONFIG.ttlMs : clamp(ttlRaw, CONFIG_LIMITS.ttlMs),
    timeoutMs: timeoutRaw === undefined ? DEFAULT_CONFIG.timeoutMs : clamp(timeoutRaw, CONFIG_LIMITS.timeoutMs),
    maxOutputBytes:
      maxOutputRaw === undefined ? DEFAULT_CONFIG.maxOutputBytes : clamp(maxOutputRaw, CONFIG_LIMITS.maxOutputBytes),
    confirmWhenCached: confirmRaw ?? DEFAULT_CONFIG.confirmWhenCached,
    interceptBash: interceptRaw ?? DEFAULT_CONFIG.interceptBash,
    autoAskpass: autoAskpassRaw ?? DEFAULT_CONFIG.autoAskpass,
  };
}
