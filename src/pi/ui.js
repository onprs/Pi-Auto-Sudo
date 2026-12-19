// Pi 交互界面：命令确认与遮罩密码输入。

import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { formatCommandForDisplay } from "../core/format.js";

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
  const displayCommand = command || formatCommandForDisplay(argv);

  const value = await ctx.ui.custom((tui, theme, _keybindings, done) => {
    let buffer = "";

    const render = (width) => {
      const lines = [];
      lines.push(truncateToWidth(theme.fg("warning", "  Sudo password required"), width));
      if (displayCommand) {
        lines.push(truncateToWidth(theme.fg("text", `  $ ${displayCommand}`), width));
      }
      if (reason) {
        lines.push(truncateToWidth(theme.fg("muted", `  ${reason}`), width));
      }
      lines.push("");
      const masked = maskInput(buffer);
      lines.push(
        truncateToWidth(
          `  Password: ${theme.fg("accent", masked)}${masked.length > 0 ? "" : theme.fg("dim", "(hidden)")}`,
          width,
        ),
      );
      lines.push(theme.fg("dim", "  Enter confirm · Esc cancel · Input is masked"));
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
  const lines = ["This command will run with elevated privileges:", "", `$ sudo ${formatCommandForDisplay(argv)}`];
  if (reason) lines.push("", `Reason: ${reason}`);
  lines.push("", "If sudo needs a password, Pi will ask in a masked dialog. The password is never shown in the chat.");

  const options = { blockedKind: "permission" };
  if (ctx.signal) options.signal = ctx.signal;
  const confirmed = await ctx.ui.confirm("Run privileged command?", lines.join("\n"), options);
  return Boolean(confirmed);
}
