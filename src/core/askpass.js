// 桌面 askpass 支持：显式 SUDO_ASKPASS 优先；无图形环境时绝不弹出不可见提示。

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const helperPath = path.join(packageRoot, "bin", "pi-auto-sudo-askpass");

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

  if (platform === "darwin") {
    const script = [
      'display dialog "pi-auto-sudo needs your sudo password." default answer "" with hidden answer buttons {"Cancel", "OK"} default button "OK" with title "pi-auto-sudo"',
      "return text returned of result",
    ].join("\n");
    const result = spawnSync("/usr/bin/osascript", ["-e", script], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return finishAskpass(result);
  }

  const zenity = findInPath("zenity", env);
  if (zenity) {
    const result = spawnSync(zenity, ["--password", "--title=pi-auto-sudo", "--timeout=120"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return finishAskpass(result);
  }

  const kdialog = findInPath("kdialog", env);
  if (kdialog) {
    const result = spawnSync(kdialog, ["--password", "pi-auto-sudo needs your sudo password.", "--title", "pi-auto-sudo"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return finishAskpass(result);
  }

  process.stderr.write("pi-auto-sudo-askpass: install zenity or kdialog, or set SUDO_ASKPASS to your own askpass helper.\n");
  return 1;
}
