// 桌面 askpass 支持：显式 SUDO_ASKPASS 优先；无图形环境时绝不弹出不可见提示。

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { formatCommandPreview, formatTextPreview } from "./format.js";
import { runProcess } from "./process.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const helperPath = path.join(packageRoot, "bin", "pi-auto-sudo-askpass");
const DEFAULT_ASKPASS_MESSAGE = "pi-auto-sudo needs your sudo password.";
const DEFAULT_ASKPASS_TIMEOUT_MS = 120 * 1000;

export function isExecutableFile(file) {
  try {
    const info = fs.statSync(file);
    if (!info.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findInPath(name, env = process.env) {
  const dirs = String(env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * 自动 askpass 只在存在图形显示与会弹窗工具时启用。
 * 返回 { path, via } 或 null。
 */
export function detectAutoAskpass(env = process.env, platform = process.platform) {
  if (platform === "win32") return null;
  if (!isExecutableFile(helperPath)) return null;
  if (platform === "darwin") {
    if (!isExecutableFile("/usr/bin/osascript")) return null;
    return { path: helperPath, via: "osascript" };
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  const gui = findInPath("zenity", env) ?? findInPath("kdialog", env);
  if (!gui) return null;
  return { path: helperPath, via: path.basename(gui) };
}

/**
 * 解析 askpass 策略。
 * mode: "off" | "explicit" | "auto"
 */
function resolveAskpassPath(value, env) {
  if (value.includes("/") || value.includes("\\")) {
    const absolute = path.resolve(value);
    return isExecutableFile(absolute) ? absolute : null;
  }
  return findInPath(value, env);
}

export function resolveAskpass({ env = process.env, mode = "auto", config = {}, platform = process.platform } = {}) {
  if (mode === "off") return null;
  if (typeof env.SUDO_ASKPASS === "string" && env.SUDO_ASKPASS.length > 0) {
    const resolved = resolveAskpassPath(env.SUDO_ASKPASS, env);
    if (!resolved) {
      return {
        kind: "invalid",
        path: env.SUDO_ASKPASS,
        message: `SUDO_ASKPASS is not an executable file: ${env.SUDO_ASKPASS}`,
      };
    }
    return { kind: "explicit", path: resolved };
  }
  if (mode === "auto" && config.autoAskpass !== false) {
    const auto = detectAutoAskpass(env, platform);
    if (auto) return { kind: "auto", ...auto };
  }
  return null;
}

function buildAskpassEnv(env) {
  const out = { ...env };
  delete out.SUDO_PASSWORD;
  delete out.SUDO_PASSWORD_FILE;
  delete out.SUDO_ASKPASS;
  delete out.PI_AUTO_SUDO_SUDO_BIN;
  return out;
}

function buildPromptLines({ argv, reason } = {}) {
  const lines = [DEFAULT_ASKPASS_MESSAGE];
  const commandPreview = Array.isArray(argv) && argv.length > 0 ? formatCommandPreview(argv, { maxWidth: 80 }) : "";
  const reasonPreview = formatTextPreview(reason, { maxWidth: 100 });
  if (commandPreview || reasonPreview) {
    lines.push("");
    if (commandPreview) lines.push(`$ sudo ${commandPreview}`);
    if (reasonPreview) lines.push(reasonPreview);
  }
  return lines;
}

function quoteAppleScriptString(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function buildDesktopGuiCommand({ env = process.env, platform = process.platform, argv, reason, timeoutMs } = {}) {
  if (platform === "win32") return null;

  if (platform === "darwin") {
    if (!isExecutableFile("/usr/bin/osascript")) return null;
    const promptExpr = buildPromptLines({ argv, reason }).map(quoteAppleScriptString).join(" & linefeed & ");
    const script = [
      `display dialog ${promptExpr} default answer "" with hidden answer buttons {"Cancel", "OK"} default button "OK" with title "pi-auto-sudo"`,
      "return text returned of result",
    ].join("\n");
    return { gui: "osascript", file: "/usr/bin/osascript", args: ["-e", script] };
  }

  const zenity = findInPath("zenity", env);
  if (zenity) {
    const timeoutSec =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.max(1, Math.ceil(timeoutMs / 1000))
        : 120;
    return {
      gui: "zenity",
      file: zenity,
      args: ["--password", "--title=pi-auto-sudo", `--timeout=${timeoutSec}`],
    };
  }

  const kdialog = findInPath("kdialog", env);
  if (kdialog) {
    const promptText = buildPromptLines({ argv, reason }).join("\n");
    return {
      gui: "kdialog",
      file: kdialog,
      args: ["--password", promptText, "--title", "pi-auto-sudo"],
    };
  }

  return null;
}

function finishAskpass(result) {
  if (result.error) {
    process.stderr.write(`pi-auto-sudo-askpass: ${result.error.message}\n`);
    return 1;
  }
  if (result.status !== 0) {
    const message = String(result.stderr ?? "").trim();
    if (message) process.stderr.write(`${message}\n`);
    return result.status || 1;
  }
  const password = String(result.stdout ?? "").replace(/\r?\n$/, "");
  process.stdout.write(`${password}\n`);
  return 0;
}

/** 供 bin/pi-auto-sudo-askpass 调用；只把密码写到 stdout，不读写文件。 */
export function runAskpass(_args = [], { env = process.env, platform = process.platform } = {}) {
  if (platform === "win32") {
    process.stderr.write("pi-auto-sudo-askpass is not supported on native Windows.\n");
    return 1;
  }

  const cmd = buildDesktopGuiCommand({ env, platform, timeoutMs: DEFAULT_ASKPASS_TIMEOUT_MS });
  if (!cmd) {
    process.stderr.write("pi-auto-sudo-askpass: install zenity or kdialog, or set SUDO_ASKPASS to your own askpass helper.\n");
    return 1;
  }

  const result = spawnSync(cmd.file, cmd.args, {
    env: buildAskpassEnv(env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return finishAskpass(result);
}

/**
 * 异步弹出内置桌面密码输入框并收回密码，供执行器经 sudo -S 使用与缓存。
 */
export async function promptDesktopPassword({
  env = process.env,
  platform = process.platform,
  argv = [],
  reason = "",
  cwd = process.cwd(),
  timeoutMs = DEFAULT_ASKPASS_TIMEOUT_MS,
  signal,
  killGraceMs = 1500,
} = {}) {
  if (signal?.aborted) {
    return { status: "aborted" };
  }
  if (platform !== "darwin" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return { status: "unavailable", message: "No graphical display is available." };
  }

  const cmd = buildDesktopGuiCommand({ env, platform, argv, reason, timeoutMs });
  if (!cmd) {
    return { status: "unavailable", message: "No desktop password dialog helper is available." };
  }

  let res;
  try {
    res = await runProcess({
      file: cmd.file,
      args: cmd.args,
      cwd,
      env: buildAskpassEnv(env),
      stdinData: null,
      timeoutMs,
      signal,
      maxOutputBytes: 4096,
      killGraceMs,
    });
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }

  if (res.aborted) return { status: "aborted" };
  if (res.timedOut || (cmd.gui === "zenity" && res.exitCode === 5)) {
    return { status: "timeout" };
  }
  if (res.exitCode !== 0) {
    return { status: "cancelled" };
  }

  const password = String(res.stdout ?? "").replace(/\r?\n$/, "");
  if (password.length === 0) {
    return { status: "cancelled" };
  }
  return { status: "ok", password, via: cmd.gui };
}
