// 非交互 sudo 执行器：先 sudo -n 尝试；只有在明确需要密码时才使用凭据或 askpass。

import fs from "node:fs";
import path from "node:path";
import { normalizeConfig } from "./config.js";
import { CredentialCache, CredentialError, loadStaticPassword } from "./credentials.js";
import { isExecutableFile, promptDesktopPassword, resolveAskpass } from "./askpass.js";
import { runProcess } from "./process.js";
import { redactSecrets } from "./redact.js";
import { formatCommandForDisplay } from "./format.js";

export const DEFAULT_UNAVAILABLE_HINT =
  "No non-interactive sudo credential is available, so the command was not run. Configure SUDO_PASSWORD_FILE (recommended), SUDO_PASSWORD, or an askpass helper, or allow the command with NOPASSWD in sudoers.";

// 同时覆盖经典 sudo 与 sudo-rs 的提示文案。
const AUTH_REQUIRED_RE =
  /^\s*sudo:\s*(?:a password is required|a terminal is required to read the password|no tty present and no askpass program specified|interactive authentication is required|authentication required but not attempted|a terminal is required to authenticate|no askpass program specified in SUDO_ASKPASS)/im;
const AUTH_FAILED_RE =
  /^(?:sudo:\s*(?:sorry, try again\.?|authentication failed, try again\.?|incorrect authentication attempt|maximum \d+ incorrect authentication attempts?|authentication required but not attempted|no password was provided|a password is required|\d+ incorrect password attempts?|incorrect password.*)|sorry, try again\.?)/im;

const MAX_ARG_COUNT = 512;
const MAX_ARG_TOTAL_CHARS = 32 * 1024;
const MAX_REASON_CHARS = 1000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_TIMEOUT_MS = 1000;

export class SudoError extends Error {
  constructor(message, code = "SUDO_ERROR") {
    super(message);
    this.name = "SudoError";
    this.code = code;
  }
}

export function findSudo(env = process.env, platform = process.platform) {
  const override = env?.PI_AUTO_SUDO_SUDO_BIN;
  if (override) {
    if (!isExecutableFile(override)) {
      throw new SudoError(`PI_AUTO_SUDO_SUDO_BIN is not an executable file: ${override}`, "SUDO_NOT_FOUND");
    }
    return override;
  }
  if (platform === "win32") return null;
  const dirs = String(env?.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, "sudo");
    if (isExecutableFile(candidate)) return candidate;
  }
  for (const candidate of ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo"]) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

// 子进程环境不携带任何密码，也不允许子进程再用我们自己的凭据来源。
function buildSudoEnv(env, extra = {}) {
  const out = { ...env };
  delete out.SUDO_PASSWORD;
  delete out.SUDO_PASSWORD_FILE;
  delete out.SUDO_ASKPASS;
  delete out.LC_ALL;
  delete out.PI_AUTO_SUDO_SUDO_BIN;
  out.LC_MESSAGES = "C";
  return Object.assign(out, extra);
}

export function isAuthRequired(stderr, exitCode) {
  return exitCode !== 0 && AUTH_REQUIRED_RE.test(stderr ?? "");
}

export function isAuthFailure(stderr, exitCode) {
  return exitCode !== 0 && AUTH_FAILED_RE.test(stderr ?? "");
}

function validateRequest(argv, reason, cwd, timeoutMs, config) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new SudoError("command must be a non-empty argv array, for example [\"apt-get\", \"update\"].", "INVALID_INPUT");
  }
  if (argv.length > MAX_ARG_COUNT) {
    throw new SudoError(`command has too many arguments (maximum ${MAX_ARG_COUNT}).`, "INVALID_INPUT");
  }
  let totalChars = 0;
  for (const arg of argv) {
    if (typeof arg !== "string") throw new SudoError("every command argument must be a string.", "INVALID_INPUT");
    if (arg.includes("\0")) throw new SudoError("command arguments must not contain NUL bytes.", "INVALID_INPUT");
    totalChars += arg.length;
  }
  if (argv[0].trim().length === 0) throw new SudoError("the first command argument must not be empty.", "INVALID_INPUT");
  if (totalChars > MAX_ARG_TOTAL_CHARS) {
    throw new SudoError(`command is too long (maximum ${MAX_ARG_TOTAL_CHARS} characters).`, "INVALID_INPUT");
  }
  if (path.basename(argv[0]) === "sudo") {
    throw new SudoError("command must not start with sudo; sudo_exec already runs the command with sudo.", "INVALID_INPUT");
  }
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw new SudoError("reason is required and must explain why the command needs elevated privileges.", "INVALID_INPUT");
  }
  if (reason.length > MAX_REASON_CHARS) {
    throw new SudoError(`reason must be at most ${MAX_REASON_CHARS} characters.`, "INVALID_INPUT");
  }

  const workingDir = typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
  let info;
  try {
    info = fs.statSync(workingDir);
  } catch {
    throw new SudoError(`working directory does not exist: ${workingDir}`, "INVALID_INPUT");
  }
  if (!info.isDirectory()) throw new SudoError(`working directory is not a directory: ${workingDir}`, "INVALID_INPUT");

  let resolvedTimeout = config.timeoutMs;
  if (timeoutMs !== undefined && timeoutMs !== null) {
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
      throw new SudoError("timeoutMs must be a finite number.", "INVALID_INPUT");
    }
    resolvedTimeout = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(timeoutMs)));
  }

  return { argv: [...argv], reason: reason.trim(), cwd: workingDir, timeoutMs: resolvedTimeout };
}

function sourceLabel(source) {
  switch (source) {
    case "cached-password":
      return "the cached credential";
    case "password-file":
      return "SUDO_PASSWORD_FILE";
    case "environment":
      return "SUDO_PASSWORD";
    case "ui-password":
      return "the password prompt";
    case "askpass-auto":
      return "the desktop password prompt";
    default:
      return "the configured credential";
  }
}

export class SudoExecutor {
  #env;
  #platform;
  #config;
  #options;
  #cache;
  #queue = Promise.resolve();

  constructor(options = {}) {
    this.#env = options.env ?? process.env;
    this.#platform = options.platform ?? process.platform;
    this.#config = normalizeConfig({ settings: options.config ?? {}, env: this.#env });
    this.#cache = new CredentialCache(options.now ?? (() => Date.now()));
    this.#options = {
      passwordProvider: options.passwordProvider ?? null,
      askpassMode: options.askpassMode ?? "auto",
      allowEnvPassword: options.allowEnvPassword ?? true,
      allowPasswordFile: options.allowPasswordFile ?? true,
      unavailableHint: options.unavailableHint ?? DEFAULT_UNAVAILABLE_HINT,
      interactivePrompt: options.interactivePrompt ?? Boolean(options.passwordProvider),
      killGraceMs: options.killGraceMs ?? 1500,
    };
  }

  configure({ config, env } = {}) {
    if (env) this.#env = env;
    if (config) this.#config = normalizeConfig({ settings: config, env: this.#env });
  }

  getConfig() {
    return { ...this.#config };
  }

  credentialStatus() {
    return this.#cache.snapshot();
  }

  forgetCredentials() {
    this.#cache.clear();
  }

  run(options = {}) {
    const task = () => this.#run(options);
    const result = this.#queue.then(task, task);
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async status() {
    const env = this.#env;
    const config = this.#config;
    const options = this.#options;
    const result = {
      platform: this.#platform,
      sudoPath: null,
      passwordless: null,
      probeDetail: undefined,
      cache: this.#cache.snapshot(),
      ttlMs: config.ttlMs,
      timeoutMs: config.timeoutMs,
      maxOutputBytes: config.maxOutputBytes,
      sources: {
        staticPassword: null,
        passwordError: null,
        askpass: null,
        interactivePrompt: Boolean(options.interactivePrompt),
      },
    };

    try {
      result.sudoPath = findSudo(env, this.#platform);
    } catch (error) {
      result.probeDetail = error.message;
      return result;
    }
    if (!result.sudoPath) return result;

    let probe = null;
    try {
      probe = await runProcess({
        file: result.sudoPath,
        args: ["-n", "--", "true"],
        cwd: process.cwd(),
        env: buildSudoEnv(env),
        stdinData: null,
        timeoutMs: 5000,
        maxOutputBytes: 8192,
        signal: undefined,
        killGraceMs: options.killGraceMs,
      });
    } catch (error) {
      result.probeDetail = `probe failed: ${error.message}`;
    }
    if (probe) {
      if (probe.exitCode === 0) {
        result.passwordless = true;
      } else if (isAuthRequired(probe.stderr, probe.exitCode)) {
        result.passwordless = false;
      } else {
        const detail =
          (probe.stderr || probe.stdout || "")
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .pop() ?? "";
        result.probeDetail = (detail || `exit code ${probe.exitCode}`).slice(0, 200);
      }
    }

    try {
      const staticPw = await loadStaticPassword(env, {
        allowEnv: options.allowEnvPassword,
        allowFile: options.allowPasswordFile,
        platform: this.#platform,
      });
      result.sources.staticPassword = staticPw?.source ?? null;
    } catch (error) {
      result.sources.passwordError = error.message;
    }

    const ask = resolveAskpass({ env, mode: options.askpassMode, config, platform: this.#platform });
    if (!ask) {
      result.sources.askpass = null;
    } else if (ask.kind === "invalid") {
      result.sources.askpass = `askpass: invalid (${ask.message})`;
    } else if (ask.kind === "auto") {
      result.sources.askpass = `askpass: automatic via ${ask.via}`;
    } else {
      result.sources.askpass = "askpass: explicit SUDO_ASKPASS";
    }

    return result;
  }

  async #run(options) {
    const env = this.#env;
    const config = this.#config;
    const settings = this.#options;
    const startedAt = Date.now();
    const request = validateRequest(options.argv, options.reason, options.cwd, options.timeoutMs, config);
    const { argv, reason, cwd, timeoutMs } = request;

    if (options.signal?.aborted) {
      return this.#cancelled("Command cancelled.", { argv, reason, timeoutMs, startedAt });
    }

    if (typeof options.confirm === "function") {
      let allowed = false;
      try {
        allowed = await options.confirm({ argv, reason, command: formatCommandForDisplay(argv) });
      } catch {
        allowed = false;
      }
      if (!allowed) {
        return this.#cancelled("Cancelled by user. The command was not run.", { argv, reason, timeoutMs, startedAt });
      }
    }

    let sudoPath;
    try {
      sudoPath = findSudo(env, this.#platform);
    } catch (error) {
      return this.#simple("unavailable", error.message, { argv, reason, timeoutMs, startedAt });
    }
    if (!sudoPath) {
      return this.#simple(
        "unavailable",
        "sudo was not found. Install sudo or set PI_AUTO_SUDO_SUDO_BIN to an executable sudo path. The command was not run.",
        { argv, reason, timeoutMs, startedAt },
      );
    }

    const baseEnv = buildSudoEnv(env);
    const secrets = new Set();
    if (typeof env.SUDO_PASSWORD === "string" && env.SUDO_PASSWORD.length > 0) secrets.add(env.SUDO_PASSWORD);
    const maxOutputBytes = config.maxOutputBytes;

    // 第一步：sudo -n 永不提示密码；如果目标命令本身允许免密，会在这里直接执行。
    let first;
    try {
      first = await runProcess({
        file: sudoPath,
        args: ["-n", "--", ...argv],
        cwd,
        env: baseEnv,
        stdinData: null,
        timeoutMs,
        signal: options.signal,
        maxOutputBytes,
        killGraceMs: settings.killGraceMs,
      });
    } catch (error) {
      return this.#simple("unavailable", `Failed to start sudo: ${error.message}`, {
        argv,
        reason,
        timeoutMs,
        startedAt,
      });
    }

    if (first.aborted) {
      return this.#finalize("aborted", "none", first, { argv, reason, timeoutMs, startedAt, secrets });
    }
    if (first.timedOut) {
      return this.#finalize("timeout", "none", first, { argv, reason, timeoutMs, startedAt, secrets });
    }
    if (!isAuthRequired(first.stderr, first.exitCode)) {
      const status = first.exitCode === 0 ? "success" : "failed";
      return this.#finalize(status, "nopasswd", first, { argv, reason, timeoutMs, startedAt, secrets });
    }

    // 第二步：明确需要密码后，才选择认证方式。
    let auth = null;
    const cached = this.#cache.get();
    if (cached) {
      auth = { kind: "password", password: cached, source: "cached-password" };
      secrets.add(cached);
    }

    if (!auth) {
      try {
        const staticPw = await loadStaticPassword(env, {
          allowEnv: settings.allowEnvPassword,
          allowFile: settings.allowPasswordFile,
          platform: this.#platform,
        });
        if (staticPw) {
          auth = { kind: "password", password: staticPw.password, source: staticPw.source };
          secrets.add(staticPw.password);
        }
      } catch (error) {
        if (error instanceof CredentialError) {
          return this.#simple("unavailable", error.message, { argv, reason, timeoutMs, startedAt, secrets });
        }
        throw error;
      }
    }

    let ask = null;
    if (!auth) {
      const mode = options.askpassMode ?? settings.askpassMode;
      ask = resolveAskpass({ env, mode, config, platform: this.#platform });
      if (ask?.kind === "invalid") {
        return this.#simple("unavailable", `${ask.message}. The command was not run.`, {
          argv,
          reason,
          timeoutMs,
          startedAt,
          secrets,
        });
      }
      if (ask?.kind === "explicit") {
        auth = {
          kind: "askpass",
          path: ask.path,
          source: "askpass",
        };
      }
    }

    if (!auth) {
      const provider = options.passwordProvider === undefined ? settings.passwordProvider : options.passwordProvider;
      if (typeof provider === "function") {
        let provided;
        try {
          provided = await provider({ argv, reason, command: formatCommandForDisplay(argv) });
        } catch (error) {
          return this.#simple("unavailable", `Password prompt failed: ${error.message}`, {
            argv,
            reason,
            timeoutMs,
            startedAt,
            secrets,
          });
        }
        if (provided == null) {
          return this.#cancelled("Cancelled: no sudo password was provided. The command was not run.", {
            argv,
            reason,
            timeoutMs,
            startedAt,
          });
        }
        const password = typeof provided === "string" ? provided : provided?.password;
        if (typeof password !== "string" || password.length === 0) {
          return this.#cancelled("Cancelled: no sudo password was provided. The command was not run.", {
            argv,
            reason,
            timeoutMs,
            startedAt,
          });
        }
        auth = {
          kind: "password",
          password,
          source: typeof provided === "object" && provided?.source ? provided.source : "ui-password",
        };
        secrets.add(password);
      }
    }

    if (!auth && ask?.kind === "auto") {
      const prompted = await promptDesktopPassword({
        env,
        platform: this.#platform,
        argv,
        reason,
        cwd,
        timeoutMs,
        signal: options.signal,
        killGraceMs: settings.killGraceMs,
      });
      if (prompted.status === "aborted") {
        return this.#finalize(
          "aborted",
          "askpass-auto",
          { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: true },
          { argv, reason, timeoutMs, startedAt, secrets },
        );
      }
      if (prompted.status === "timeout") {
        return this.#finalize(
          "timeout",
          "askpass-auto",
          { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: true, aborted: false },
          { argv, reason, timeoutMs, startedAt, secrets },
        );
      }
      if (prompted.status === "cancelled") {
        return this.#cancelled("Cancelled: no sudo password was provided. The command was not run.", {
          argv,
          reason,
          timeoutMs,
          startedAt,
        });
      }
      if (prompted.status === "error") {
        return this.#simple("unavailable", `Password prompt failed: ${prompted.message}`, {
          argv,
          reason,
          timeoutMs,
          startedAt,
          secrets,
        });
      }
      if (prompted.status === "ok") {
        auth = {
          kind: "password",
          password: prompted.password,
          source: "askpass-auto",
        };
        secrets.add(prompted.password);
      }
    }

    if (!auth) {
      const hint = options.unavailableHint ?? settings.unavailableHint;
      return this.#simple("unavailable", hint, { argv, reason, timeoutMs, startedAt, secrets });
    }

    if (auth.kind === "askpass") {
      let res;
      try {
        res = await runProcess({
          file: sudoPath,
          args: ["-A", "--", ...argv],
          cwd,
          env: buildSudoEnv(env, { SUDO_ASKPASS: auth.path }),
          stdinData: null,
          timeoutMs,
          signal: options.signal,
          maxOutputBytes,
          killGraceMs: settings.killGraceMs,
        });
      } catch (error) {
        return this.#simple("unavailable", `Failed to start sudo askpass: ${error.message}`, {
          argv,
          reason,
          timeoutMs,
          startedAt,
          secrets,
        });
      }
      if (res.aborted) return this.#finalize("aborted", auth.source, res, { argv, reason, timeoutMs, startedAt, secrets });
      if (res.timedOut) return this.#finalize("timeout", auth.source, res, { argv, reason, timeoutMs, startedAt, secrets });
      if (isAuthFailure(res.stderr, res.exitCode)) {
        return this.#finalize("auth-failed", auth.source, res, {
          argv,
          reason,
          timeoutMs,
          startedAt,
          secrets,
          errorMessage: "The askpass helper did not provide a password sudo accepted. The command was not run.",
        });
      }
      return this.#finalize(res.exitCode === 0 ? "success" : "failed", auth.source, res, {
        argv,
        reason,
        timeoutMs,
        startedAt,
        secrets,
      });
    }

    // 密码模式：sudo -n 刚刚明确报告需要密码，因此这里的 stdin 会被 sudo 读取。
    let res;
    try {
      res = await runProcess({
        file: sudoPath,
        args: ["-S", "-p", "", "--", ...argv],
        cwd,
        env: baseEnv,
        stdinData: `${auth.password}\n`,
        timeoutMs,
        signal: options.signal,
        maxOutputBytes,
        killGraceMs: settings.killGraceMs,
      });
    } catch (error) {
      return this.#simple("unavailable", `Failed to start sudo: ${error.message}`, {
        argv,
        reason,
        timeoutMs,
        startedAt,
        secrets,
      });
    }

    if (res.aborted) return this.#finalize("aborted", auth.source, res, { argv, reason, timeoutMs, startedAt, secrets });
    if (res.timedOut) return this.#finalize("timeout", auth.source, res, { argv, reason, timeoutMs, startedAt, secrets });

    if (isAuthFailure(res.stderr, res.exitCode)) {
      this.#cache.clear();
      const errorMessage =
        auth.source === "cached-password"
          ? "The cached sudo password was rejected and has been cleared. The command was not run."
          : `sudo rejected the password from ${sourceLabel(auth.source)}. The command was not run.`;
      return this.#finalize("auth-failed", auth.source, res, {
        argv,
        reason,
        timeoutMs,
        startedAt,
        secrets,
        errorMessage,
      });
    }

    if (auth.source !== "cached-password") {
      this.#cache.set(auth.password, config.ttlMs);
    }
    return this.#finalize(res.exitCode === 0 ? "success" : "failed", auth.source, res, {
      argv,
      reason,
      timeoutMs,
      startedAt,
      secrets,
    });
  }

  #finalize(status, authMode, res, { argv, reason, timeoutMs, startedAt, secrets, errorMessage }) {
    const scrub = (text) => redactSecrets(typeof text === "string" ? text : "", [...secrets]);
    return {
      status,
      authMode,
      argv,
      reason,
      exitCode: res.exitCode ?? null,
      signal: res.signal ?? null,
      stdout: scrub(res.stdout),
      stderr: scrub(res.stderr),
      stdoutTruncated: Boolean(res.stdoutTruncated),
      stderrTruncated: Boolean(res.stderrTruncated),
      outputTruncated: Boolean(res.outputTruncated),
      timedOut: Boolean(res.timedOut),
      aborted: Boolean(res.aborted),
      timeoutMs,
      durationMs: Date.now() - startedAt,
      errorMessage: errorMessage ? scrub(errorMessage) : undefined,
      cachedCredential: this.#cache.snapshot().cached,
    };
  }

  #simple(status, errorMessage, { argv, reason, timeoutMs, startedAt, secrets = [] }) {
    const scrub = (text) => redactSecrets(typeof text === "string" ? text : "", [...secrets]);
    return {
      status,
      authMode: "none",
      argv,
      reason,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      outputTruncated: false,
      timedOut: false,
      aborted: false,
      timeoutMs,
      durationMs: Date.now() - startedAt,
      errorMessage: scrub(errorMessage),
      cachedCredential: this.#cache.snapshot().cached,
    };
  }

  #cancelled(errorMessage, { argv, reason, timeoutMs, startedAt }) {
    return {
      status: "cancelled",
      authMode: "none",
      argv,
      reason,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      outputTruncated: false,
      timedOut: false,
      aborted: false,
      timeoutMs,
      durationMs: Date.now() - startedAt,
      errorMessage,
      cachedCredential: this.#cache.snapshot().cached,
    };
  }
}
