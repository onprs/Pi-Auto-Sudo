// 凭据缓存与静态密码来源（密码文件 / 环境变量）。

import { readFile, stat } from "node:fs/promises";

export class CredentialError extends Error {
  constructor(message, code = "CREDENTIAL_ERROR") {
    super(message);
    this.name = "CredentialError";
    this.code = code;
  }
}

/** 仅保存在当前进程内存中的密码缓存，按 TTL 过期。 */
export class CredentialCache {
  #entry = null;
  #now;

  constructor(now = () => Date.now()) {
    this.#now = now;
  }

  set(password, ttlMs) {
    if (typeof password !== "string" || password.length === 0 || !(ttlMs > 0)) {
      this.clear();
      return;
    }
    this.#entry = { password, expiresAt: this.#now() + ttlMs };
  }

  get() {
    if (!this.#entry) return null;
    if (this.#now() >= this.#entry.expiresAt) {
      this.#entry = null;
      return null;
    }
    return this.#entry.password;
  }

  clear() {
    this.#entry = null;
  }

  snapshot() {
    if (!this.#entry) return { cached: false, expiresInMs: 0 };
    const remaining = this.#entry.expiresAt - this.#now();
    if (remaining <= 0) {
      this.#entry = null;
      return { cached: false, expiresInMs: 0 };
    }
    return { cached: true, expiresInMs: remaining };
  }
}

function stripTrailingLineEndings(value) {
  return value.replace(/[\r\n]+$/, "");
}

/**
 * 读取显式配置的静态密码。优先级：SUDO_PASSWORD_FILE > SUDO_PASSWORD。
 * 返回 { password, source } 或 null；文件权限不安全时抛出 CredentialError。
 */
export async function loadStaticPassword(
  env = process.env,
  { allowEnv = true, allowFile = true, platform = process.platform } = {},
) {
  if (allowFile && typeof env.SUDO_PASSWORD_FILE === "string" && env.SUDO_PASSWORD_FILE.length > 0) {
    const file = env.SUDO_PASSWORD_FILE;
    let info;
    try {
      info = await stat(file);
    } catch (error) {
      throw new CredentialError(`Cannot read SUDO_PASSWORD_FILE (${file}): ${error.message}`);
    }
    if (!info.isFile()) {
      throw new CredentialError(`SUDO_PASSWORD_FILE is not a regular file: ${file}`);
    }
    if (platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new CredentialError(
        `SUDO_PASSWORD_FILE must not be accessible by group or others. Run "chmod 600 ${file.replace(/"/g, '\\"')}" and try again.`,
      );
    }
    let raw;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      throw new CredentialError(`Cannot read SUDO_PASSWORD_FILE (${file}): ${error.message}`);
    }
    const password = stripTrailingLineEndings(raw);
    if (password.length === 0) {
      throw new CredentialError(`SUDO_PASSWORD_FILE is empty: ${file}`);
    }
    return { password, source: "password-file" };
  }

  if (allowEnv && typeof env.SUDO_PASSWORD === "string" && env.SUDO_PASSWORD.length > 0) {
    return { password: env.SUDO_PASSWORD, source: "environment" };
  }

  return null;
}
