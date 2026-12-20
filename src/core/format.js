// 面向模型与终端的结果/状态格式化。

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return "unknown";
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 1) return "<1s";
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 && hours === 0) parts.push(`${seconds}s`);
  return parts.join("") || "0s";
}

function quoteArgument(arg) {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

// 移除常见 ANSI 转义序列，防止终端控制符破坏预览布局。
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const LINE_BREAK_OR_TAB_RE = /[\r\n\t\u2028\u2029]+/g;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/g;

function isZeroWidthCodePoint(cp) {
  return (
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0xfeff ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function isWideCodePoint(cp) {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
      (cp >= 0x3250 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0xa4c6) ||
      (cp >= 0xa960 && cp <= 0xa97c) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6b) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1b000 && cp <= 0x1b001) ||
      (cp >= 0x1f200 && cp <= 0x1f251) ||
      (cp >= 0x1f300 && cp <= 0x1f9ff) ||
      (cp >= 0x1fa00 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

function charDisplayWidth(cp) {
  if (isZeroWidthCodePoint(cp)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

function stringDisplayWidth(text) {
  let width = 0;
  for (const ch of text) {
    width += charDisplayWidth(ch.codePointAt(0));
  }
  return width;
}

function sanitizeSingleLine(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(LINE_BREAK_OR_TAB_RE, " ")
    .replace(CONTROL_CHAR_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sliceToDisplayWidth(text, maxWidth) {
  if (maxWidth <= 0) return "";
  let out = "";
  let width = 0;
  for (const ch of text) {
    const w = charDisplayWidth(ch.codePointAt(0));
    if (width + w > maxWidth) break;
    out += ch;
    width += w;
  }
  return out.trimEnd();
}

/** 仅用于向用户展示，不会交给 shell 执行。 */
export function formatCommandForDisplay(argv) {
  if (!Array.isArray(argv)) return "";
  return argv.map((arg) => quoteArgument(String(arg))).join(" ");
}

/** 将任意文本清理为紧凑的单行预览，按显示列宽截断。 */
export function formatTextPreview(text, { maxWidth = 100 } = {}) {
  const normalized = sanitizeSingleLine(typeof text === "string" ? text : "");
  if (!normalized) return "";
  const limit = Number.isFinite(maxWidth) ? Math.max(1, Math.floor(maxWidth)) : 100;
  if (stringDisplayWidth(normalized) <= limit) return normalized;
  if (limit === 1) return "…";
  return `${sliceToDisplayWidth(normalized, limit - 1)}…`;
}

/** 生成用于确认框、密码框与折叠工具行的单行命令摘要，不展示完整超长或多行命令。 */
export function formatCommandPreview(argv, { maxWidth = 80 } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) return "";
  const full = formatCommandForDisplay(argv);
  const normalized = sanitizeSingleLine(full);
  if (!normalized) return "";
  const limit = Number.isFinite(maxWidth) ? Math.max(1, Math.floor(maxWidth)) : 80;
  if (stringDisplayWidth(normalized) <= limit) return normalized;
  if (limit === 1) return "…";

  const suffix = `… (${full.length} chars)`;
  const suffixWidth = stringDisplayWidth(suffix);
  if (limit - suffixWidth >= 12) {
    return `${sliceToDisplayWidth(normalized, limit - suffixWidth)}${suffix}`;
  }
  return `${sliceToDisplayWidth(normalized, limit - 1)}…`;
}

export function formatExecutionResult(result) {
  if (!result || typeof result !== "object") return "pi-auto-sudo: no result";
  if (result.status === "cancelled") return result.errorMessage || "Cancelled. The command was not run.";
  if (result.status === "unavailable") return result.errorMessage || "sudo is unavailable. The command was not run.";

  const header = [];
  if (result.status === "timeout") {
    header.push(`Command timed out after ${result.timeoutMs} ms and was terminated.`);
  } else if (result.status === "aborted") {
    header.push("Command cancelled.");
  } else if (result.status === "auth-failed") {
    header.push(result.errorMessage || "sudo authentication failed. The command was not run.");
  } else {
    header.push(`Exit code: ${result.exitCode ?? "none"}${result.signal ? ` (signal ${result.signal})` : ""}`);
    if (result.errorMessage) header.push(result.errorMessage);
  }

  const parts = [header.join("\n")];
  const stdout = (result.stdout ?? "").trimEnd();
  const stderr = (result.stderr ?? "").trimEnd();
  if (stdout || stderr) {
    const sections = [];
    if (stdout) sections.push(stdout);
    if (stderr) sections.push(`stderr:\n${stderr}`);
    parts.push(sections.join("\n\n"));
  } else if (result.status === "success") {
    parts.push("(no output)");
  }
  if (result.outputTruncated) parts.push("[output truncated]");
  return parts.join("\n\n");
}

export function formatStatus(status) {
  const lines = [];
  lines.push(`pi-auto-sudo${status.version ? ` ${status.version}` : ""}`);
  lines.push(`Platform: ${status.platform}`);
  lines.push(`sudo: ${status.sudoPath ?? "not found"}`);
  if (status.sudoPath) {
    if (status.passwordless === true) {
      lines.push("Non-interactive probe: sudo does not require a password (NOPASSWD or cached sudo ticket)");
    } else if (status.passwordless === false) {
      lines.push("Non-interactive probe: sudo requires a password");
    } else {
      const detail = status.probeDetail ? ` (${status.probeDetail})` : "";
      lines.push(`Non-interactive probe: inconclusive${detail}`);
    }
  } else if (status.probeDetail) {
    lines.push(`Detail: ${status.probeDetail}`);
  }
  lines.push(
    `Password cache: ${status.cache?.cached ? `active, ${formatDuration(status.cache.expiresInMs)} remaining` : "empty"}`,
  );
  lines.push(
    `TTL: ${formatDuration(status.ttlMs)} · Timeout: ${formatDuration(status.timeoutMs)} · Max output: ${status.maxOutputBytes} bytes per stream`,
  );

  const sources = status.sources ?? {};
  const sourceLines = [];
  if (sources.staticPassword) sourceLines.push(`static password (${sources.staticPassword})`);
  else sourceLines.push("no static password");
  if (sources.passwordError) sourceLines.push(`password error: ${sources.passwordError}`);
  sourceLines.push(sources.askpass ?? "no askpass helper available");
  if (sources.interactivePrompt) sourceLines.push("interactive password prompt available");
  lines.push("Credential sources:");
  for (const line of sourceLines) lines.push(`  - ${line}`);

  if (
    status.sudoPath &&
    status.passwordless !== true &&
    !sources.staticPassword &&
    !sources.askpass &&
    !sources.interactivePrompt
  ) {
    lines.push("");
    lines.push("No non-interactive credential source is available. sudo_exec returns an error instead of waiting.");
  }
  return lines.join("\n");
}
