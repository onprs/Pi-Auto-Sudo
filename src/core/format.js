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

/** 仅用于向用户展示，不会交给 shell 执行。 */
export function formatCommandForDisplay(argv) {
  if (!Array.isArray(argv)) return "";
  return argv.map((arg) => quoteArgument(String(arg))).join(" ");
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
