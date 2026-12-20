// Pi 交互界面：命令确认、遮罩密码输入与工具调用渲染。

import { Key, Text, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { formatCommandForDisplay, formatCommandPreview, formatTextPreview } from "../core/format.js";

const DEFAULT_COMMAND_PREVIEW_WIDTH = 80;
const DEFAULT_REASON_PREVIEW_WIDTH = 100;

function resolvePreviewWidth(defaultWidth, prefixWidth) {
  const cols = process.stdout?.columns;
  if (typeof cols === "number" && Number.isFinite(cols) && cols > 0) {
    // Pi 的 confirm 弹窗 Text 左右各有 1 列内边距，减去前缀宽度确保单行不折行。
    const available = Math.max(20, cols - 2 - prefixWidth);
    return Math.min(defaultWidth, available);
  }
  return defaultWidth;
}

export function maskInput(buffer) {
  return "•".repeat(Array.from(buffer).length);
}

function isPrintable(data) {
  if (typeof data !== "string" || data.length === 0) return false;
  if (data.startsWith("\x1b")) return false;
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * 在 Pi TUI 中弹出遮罩密码输入框。取消或空输入返回 null。
 * 非 TUI 模式不弹框，直接返回 null。
 */
export async function promptForSudoPassword(ctx, { argv, reason, command }) {
  if (ctx?.mode !== "tui") return null;
  const commandPreview =
    Array.isArray(argv) && argv.length > 0
      ? formatCommandPreview(argv, { maxWidth: DEFAULT_COMMAND_PREVIEW_WIDTH })
      : formatTextPreview(command, { maxWidth: DEFAULT_COMMAND_PREVIEW_WIDTH });
  const reasonPreview = formatTextPreview(reason, { maxWidth: DEFAULT_REASON_PREVIEW_WIDTH });

  const value = await ctx.ui.custom((tui, theme, _keybindings, done) => {
    let buffer = "";

    const render = (width) => {
      const lines = [];
      lines.push(truncateToWidth(theme.fg("warning", "  Sudo password required"), width));
      if (commandPreview) {
        lines.push(truncateToWidth(theme.fg("text", `  $ sudo ${commandPreview}`), width));
      }
      if (reasonPreview) {
        lines.push(truncateToWidth(theme.fg("muted", `  ${reasonPreview}`), width));
      }
      lines.push("");
      const masked = maskInput(buffer);
      lines.push(
        truncateToWidth(
          `  Password: ${theme.fg("accent", masked)}${masked.length > 0 ? "" : theme.fg("dim", "(hidden)")}`,
          width,
        ),
      );
      lines.push(truncateToWidth(theme.fg("dim", "  Enter confirm · Esc cancel · Input is masked"), width));
      return lines;
    };

    const handleInput = (data) => {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        done(null);
        return;
      }
      if (matchesKey(data, Key.enter)) {
        done(buffer.length > 0 ? buffer : null);
        return;
      }
      if (matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) {
        const chars = Array.from(buffer);
        chars.pop();
        buffer = chars.join("");
        tui.requestRender();
        return;
      }
      if (isPrintable(data)) {
        buffer += data;
        tui.requestRender();
      }
    };

    return {
      focused: true,
      render,
      invalidate: () => {},
      handleInput,
    };
  });

  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function confirmPrivilegedCommand(ctx, { argv, reason }) {
  if (ctx?.mode !== "tui") return true;
  const commandPreview = formatCommandPreview(argv, {
    maxWidth: resolvePreviewWidth(DEFAULT_COMMAND_PREVIEW_WIDTH, 7),
  });
  const reasonPreview = formatTextPreview(reason, {
    maxWidth: resolvePreviewWidth(DEFAULT_REASON_PREVIEW_WIDTH, 8),
  });
  const lines = [`$ sudo ${commandPreview}`];
  if (reasonPreview) lines.push(`Reason: ${reasonPreview}`);

  const options = { blockedKind: "permission" };
  if (ctx.signal) options.signal = ctx.signal;
  const confirmed = await ctx.ui.confirm("Run privileged command?", lines.join("\n"), options);
  return Boolean(confirmed);
}

/** 渲染 sudo_exec 工具调用行：默认仅显示紧凑单行摘要，展开时显示完整命令。 */
export function renderSudoToolCall(args, theme, context) {
  const argv = Array.isArray(args?.command) ? args.command : [];
  const reason = typeof args?.reason === "string" ? args.reason : "";
  const expanded = Boolean(context?.expanded);

  const commandText =
    argv.length > 0
      ? expanded
        ? formatCommandForDisplay(argv)
        : formatCommandPreview(argv, { maxWidth: DEFAULT_COMMAND_PREVIEW_WIDTH })
      : "...";
  const reasonText = expanded ? reason.trim() : formatTextPreview(reason, { maxWidth: DEFAULT_REASON_PREVIEW_WIDTH });

  const header = `${theme.fg("toolTitle", theme.bold("sudo_exec"))} ${theme.fg("text", `$ sudo ${commandText}`)}`;
  const content = reasonText ? `${header}\n${theme.fg("muted", reasonText)}` : header;

  if (context?.lastComponent && typeof context.lastComponent.setText === "function") {
    context.lastComponent.setText(content);
    return context.lastComponent;
  }
  return new Text(content, 0, 0);
}
