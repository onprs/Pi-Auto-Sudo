// Pi 扩展入口：提供 sudo_exec 工具，拦截 bash 工具中的交互式 sudo。

import { Type } from "typebox";
import { SudoExecutor } from "../core/sudo.js";
import { normalizeConfig } from "../core/config.js";
import { analyzeSudoUsage } from "../core/guard.js";
import { formatDuration, formatExecutionResult } from "../core/format.js";
import { confirmPrivilegedCommand, promptForSudoPassword, renderSudoToolCall } from "./ui.js";

const UNAVAILABLE_HINT_HEADLESS =
  "No interactive sudo prompt is available in this session, so the command was not run. Run Pi in an interactive terminal, or configure SUDO_PASSWORD_FILE, SUDO_PASSWORD, or SUDO_ASKPASS.";

const SUDO_EXEC_PARAMETERS = Type.Object({
  command: Type.Array(Type.String(), {
    minItems: 1,
    description: "Command and arguments as an argv array, without a leading sudo.",
  }),
  reason: Type.String({
    minLength: 1,
    maxLength: 1000,
    description: "Short reason shown to the user explaining why elevated privileges are needed.",
  }),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 1000,
      maximum: 1800000,
      description: "Optional timeout in milliseconds.",
    }),
  ),
});

function readConfig(pi, env) {
  let settings = {};
  try {
    const all = pi.getSettings?.();
    if (all && typeof all === "object" && all.autoSudo && typeof all.autoSudo === "object") {
      settings = all.autoSudo;
    }
  } catch {
    // 设置不可用时回退到默认值与环境变量。
  }
  return normalizeConfig({ settings, env });
}

function emptyDetails(overrides = {}) {
  return {
    command: [],
    reason: "",
    status: "error",
    authMode: "none",
    exitCode: null,
    signal: null,
    durationMs: 0,
    timedOut: false,
    aborted: false,
    outputTruncated: false,
    confirmationSkipped: false,
    errorMessage: undefined,
    ...overrides,
  };
}

export function registerAutoSudo(pi, { env = process.env } = {}) {
  const executor = new SudoExecutor({
    env,
    config: normalizeConfig({ env }),
    unavailableHint: UNAVAILABLE_HINT_HEADLESS,
  });

  pi.registerTool({
    name: "sudo_exec",
    label: "Sudo Exec",
    description:
      "Run a command with sudo privileges without an interactive password prompt. Provide command as an argv array (no leading sudo) and a short reason. The user confirms in Pi and, when sudo requires it, enters the password in a masked dialog. Never pass passwords in command or reason.",
    promptSnippet: "Run a command with sudo without hanging on an interactive terminal prompt",
    promptGuidelines: [
      "Use sudo_exec instead of sudo inside bash when a command needs root privileges; pass the exact command as an argv array and a short reason.",
      "Never try to enter a sudo password through bash stdin; sudo_exec handles confirmation and the masked password prompt.",
    ],
    parameters: SUDO_EXEC_PARAMETERS,
    executionMode: "sequential",
    renderCall: renderSudoToolCall,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const config = readConfig(pi, env);
      executor.configure({ config, env });
      const interactive = ctx?.mode === "tui";
      const base = {
        command: Array.isArray(params?.command) ? [...params.command] : [],
        reason: typeof params?.reason === "string" ? params.reason : "",
      };

      try {
        let confirmationSkipped = false;

        const result = await executor.run({
          argv: params.command,
          reason: params.reason,
          timeoutMs: params.timeoutMs,
          cwd: ctx?.cwd ?? process.cwd(),
          signal,
          confirm: interactive
            ? async ({ argv, reason }) => {
                if (!config.confirmWhenCached && executor.credentialStatus().cached) {
                  confirmationSkipped = true;
                  return true;
                }
                return await confirmPrivilegedCommand(ctx, { argv, reason });
              }
            : undefined,
          passwordProvider: interactive
            ? async ({ argv, reason, command }) => {
                const password = await promptForSudoPassword(ctx, { argv, reason, command });
                return password ? { password, source: "ui-password" } : null;
              }
            : null,
          askpassMode: interactive ? "off" : "explicit",
          unavailableHint: interactive ? undefined : UNAVAILABLE_HINT_HEADLESS,
        });

        let text = formatExecutionResult(result);
        if (confirmationSkipped) {
          text = `[confirmation skipped: cached sudo credential is still valid]\n${text}`;
        }

        return {
          content: [{ type: "text", text }],
          details: emptyDetails({
            ...base,
            status: result.status,
            authMode: result.authMode,
            exitCode: result.exitCode,
            signal: result.signal,
            durationMs: result.durationMs,
            timedOut: result.timedOut,
            aborted: result.aborted,
            outputTruncated: result.outputTruncated,
            confirmationSkipped,
            errorMessage: result.errorMessage,
          }),
          isError: result.status !== "success",
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `sudo_exec: ${message}` }],
          details: emptyDetails({ ...base, errorMessage: message }),
          isError: true,
        };
      }
    },
  });

  pi.on("tool_call", (event) => {
    if (event?.toolName !== "bash") return;
    const command = event.input?.command;
    if (typeof command !== "string") return;
    const config = readConfig(pi, env);
    if (!config.interceptBash) return;
    const verdict = analyzeSudoUsage(command);
    if (!verdict.blocked) return;
    const detail = verdict.reason ? ` ${verdict.reason}.` : "";
    return {
      block: true,
      reason: `Interactive sudo is blocked so the command cannot hang waiting for a password.${detail} Use the sudo_exec tool with the command as an argv array and a reason instead.`,
    };
  });

  pi.on("session_start", () => {
    executor.forgetCredentials();
  });
  pi.on("session_shutdown", () => {
    executor.forgetCredentials();
  });

  pi.registerCommand("auto-sudo", {
    description: "Show or clear the pi-auto-sudo credential cache",
    getArgumentCompletions: (prefix) => {
      const typed = String(prefix ?? "").trim();
      const items = [
        { value: "status", label: "status", description: "Show cached credential state" },
        { value: "forget", label: "forget", description: "Clear the cached sudo password now" },
      ];
      const filtered = items.filter((item) => item.value.startsWith(typed));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const config = readConfig(pi, env);
      executor.configure({ config, env });
      const sub = String(args ?? "").trim().toLowerCase();
      if (sub === "" || sub === "status") {
        const cache = executor.credentialStatus();
        const ttl = formatDuration(config.ttlMs);
        ctx.ui.notify(
          cache.cached
            ? `pi-auto-sudo: password cached, ${formatDuration(cache.expiresInMs)} remaining (TTL ${ttl}).`
            : `pi-auto-sudo: no cached password (TTL ${ttl}).`,
          "info",
        );
        return;
      }
      if (sub === "forget") {
        executor.forgetCredentials();
        ctx.ui.notify("pi-auto-sudo: cached sudo password cleared.", "info");
        return;
      }
      ctx.ui.notify("Usage: /auto-sudo [status|forget]", "error");
    },
  });
}

export default function autoSudoExtension(pi) {
  registerAutoSudo(pi);
}
