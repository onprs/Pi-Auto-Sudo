import test from "node:test";
import assert from "node:assert/strict";
import { registerAutoSudo } from "../src/pi/index.js";
import { promptForSudoPassword, renderSudoToolCall } from "../src/pi/ui.js";
import { createFakeSudo, readCalls } from "./helpers.js";

function setupPi({ settings = {}, env } = {}) {
  const tools = new Map();
  const events = new Map();
  const commands = new Map();
  const state = { settings: { ...settings } };
  const pi = {
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on(eventName, handler) {
      const handlers = events.get(eventName) ?? [];
      handlers.push(handler);
      events.set(eventName, handlers);
      return () => {};
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    getSettings() {
      return { autoSudo: { ...state.settings } };
    },
  };
  registerAutoSudo(pi, { env });
  return { pi, tools, events, commands, state };
}

function makeTuiCtx({ cwd = process.cwd(), confirmResult = true, password = null, cancel = false, renderWidth = 80 } = {}) {
  const calls = { confirm: [], custom: 0, lastRender: "", lastRenderLines: [], notifications: [] };
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd,
    ui: {
      async confirm(title, message, options) {
        calls.confirm.push({ title, message, options });
        return typeof confirmResult === "function" ? await confirmResult() : confirmResult;
      },
      async custom(factory) {
        calls.custom++;
        return await new Promise((resolve) => {
          const tui = { requestRender() {} };
          const theme = { fg: (_color, text) => text };
          const component = factory(tui, theme, {}, (value) => resolve(value));
          if (cancel) {
            component.handleInput("\x1b");
            return;
          }
          if (password !== null) {
            for (const ch of password) component.handleInput(ch);
            calls.lastRenderLines = component.render(renderWidth);
            calls.lastRender = calls.lastRenderLines.join("\n");
            component.handleInput("\r");
          }
        });
      },
      notify(message, level) {
        calls.notifications.push({ message, level });
      },
    },
  };
  return { ctx, calls };
}

function makeHeadlessCtx(cwd = process.cwd()) {
  return {
    mode: "print",
    hasUI: false,
    cwd,
    ui: {
      async confirm() {
        throw new Error("confirm must not be called in headless mode");
      },
      async custom() {
        throw new Error("custom must not be called in headless mode");
      },
      notify() {},
    },
  };
}

function makeCommandCtx() {
  const notifications = [];
  return {
    notifications,
    ctx: {
      ui: {
        notify(message, level) {
          notifications.push({ message, level });
        },
      },
    },
  };
}

test("registers sudo_exec, bash guard, lifecycle hooks, and /auto-sudo", (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "nopasswd" });
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const tool = harness.tools.get("sudo_exec");
  assert.ok(tool);
  assert.equal(tool.executionMode, "sequential");
  assert.ok(tool.parameters.properties.command);
  assert.ok(tool.parameters.properties.reason);
  assert.ok(tool.parameters.properties.timeoutMs);
  assert.ok(harness.commands.has("auto-sudo"));
  assert.ok((harness.events.get("tool_call") ?? []).length === 1);
  assert.ok((harness.events.get("session_start") ?? []).length === 1);
  assert.ok((harness.events.get("session_shutdown") ?? []).length === 1);
});

test("tool_call guard blocks interactive sudo and respects interceptBash", (t) => {
  const fake = createFakeSudo();
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const guard = harness.events.get("tool_call")[0];

  assert.equal(guard({ toolName: "bash", input: { command: "sudo apt update" } })?.block, true);
  assert.equal(guard({ toolName: "bash", input: { command: "sudo id" }, parentToolCallId: "nested-1" })?.block, true);
  assert.equal(guard({ toolName: "bash", input: { command: "sudo -n true" } }), undefined);
  assert.equal(guard({ toolName: "read", input: { path: "sudo" } }), undefined);

  harness.state.settings.interceptBash = false;
  assert.equal(guard({ toolName: "bash", input: { command: "sudo apt update" } }), undefined);
});

test("TUI execution confirms, runs NOPASSWD command, and respects decline", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "nopasswd" });
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const tool = harness.tools.get("sudo_exec");

  const { ctx, calls } = makeTuiCtx({ confirmResult: true });
  const result = await tool.execute("call-1", { command: ["apt-get", "update"], reason: "Refresh package lists" }, undefined, undefined, ctx);
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /Exit code: 0/);
  assert.match(result.content[0].text, /fake-sudo: apt-get update/);
  assert.equal(result.details.status, "success");
  assert.equal(result.details.authMode, "nopasswd");
  assert.equal(calls.confirm.length, 1);
  assert.match(calls.confirm[0].message, /sudo apt-get update/);
  assert.match(calls.confirm[0].message, /Refresh package lists/);
  assert.equal(calls.custom, 0);

  const declined = makeTuiCtx({ confirmResult: false });
  const cancelled = await tool.execute("call-2", { command: ["apt-get", "update"], reason: "Refresh again" }, undefined, undefined, declined.ctx);
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content[0].text, /Cancelled by user/);
  assert.equal(cancelled.details.status, "cancelled");
  assert.equal(readCalls(fake.logPath).length, 1);
});

test("TUI masked password prompt authenticates, never renders plaintext, caches, and skips later confirmations by default", async (t) => {
  const password = "right-password";
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: password });
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const tool = harness.tools.get("sudo_exec");

  const first = makeTuiCtx({ confirmResult: true, password });
  const result = await tool.execute("call-1", { command: ["id"], reason: "Check identity" }, undefined, undefined, first.ctx);
  assert.equal(result.isError, false);
  assert.equal(result.details.status, "success");
  assert.equal(result.details.authMode, "ui-password");
  assert.equal(result.details.confirmationSkipped, false);
  assert.equal(first.calls.confirm.length, 1);
  assert.equal(first.calls.custom, 1);
  assert.match(first.calls.lastRender, /•+/);
  assert.equal(first.calls.lastRender.includes(password), false);

  // 默认在缓存有效期内不再弹出确认框，也不再弹出密码框。
  const second = makeTuiCtx({ confirmResult: false, cancel: true });
  const cached = await tool.execute("call-2", { command: ["whoami"], reason: "Check identity again" }, undefined, undefined, second.ctx);
  assert.equal(cached.isError, false);
  assert.equal(cached.details.authMode, "cached-password");
  assert.equal(cached.details.confirmationSkipped, true);
  assert.match(cached.content[0].text, /^\[confirmation skipped/);
  assert.equal(second.calls.confirm.length, 0);
  assert.equal(second.calls.custom, 0);

  // 清除缓存后应重新要求确认与密码。
  const command = harness.commands.get("auto-sudo");
  await command.handler("forget", makeCommandCtx().ctx);
  const third = makeTuiCtx({ confirmResult: false });
  const afterForget = await tool.execute("call-3", { command: ["whoami"], reason: "Check after forget" }, undefined, undefined, third.ctx);
  assert.equal(afterForget.isError, true);
  assert.equal(afterForget.details.status, "cancelled");
  assert.equal(third.calls.confirm.length, 1);
});

test("TUI password cancellation does not execute the command", async (t) => {
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: "pw" });
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const tool = harness.tools.get("sudo_exec");
  const { ctx } = makeTuiCtx({ confirmResult: true, cancel: true });
  const result = await tool.execute("call-1", { command: ["id"], reason: "Check identity" }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /no sudo password was provided/);
  assert.equal(result.details.status, "cancelled");
  assert.deepEqual(readCalls(fake.logPath).map((call) => call.flag), ["-n"]);
});

test("confirmWhenCached=true requires confirmation on every call even while cached", async (t) => {
  const password = "cached-password";
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: password, SUDO_PASSWORD: password });
  t.after(fake.cleanup);
  const harness = setupPi({ settings: { confirmWhenCached: true }, env: fake.env });
  const tool = harness.tools.get("sudo_exec");

  const first = makeTuiCtx({ confirmResult: true });
  const run1 = await tool.execute("call-1", { command: ["id"], reason: "First run" }, undefined, undefined, first.ctx);
  assert.equal(run1.isError, false);
  assert.equal(first.calls.confirm.length, 1);
  assert.equal(run1.details.confirmationSkipped, false);

  const second = makeTuiCtx({ confirmResult: true });
  const run2 = await tool.execute("call-2", { command: ["id"], reason: "Second run" }, undefined, undefined, second.ctx);
  assert.equal(run2.isError, false);
  assert.equal(run2.details.confirmationSkipped, false);
  assert.equal(second.calls.confirm.length, 1);
  assert.equal(run2.content[0].text.startsWith("[confirmation skipped"), false);
});

test("queued TUI calls skip confirmation once the earlier call caches the password", async (t) => {
  const password = "queued-password";
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: password });
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const tool = harness.tools.get("sudo_exec");

  const first = makeTuiCtx({ confirmResult: true, password });
  const second = makeTuiCtx({ confirmResult: false, cancel: true });

  const [run1, run2] = await Promise.all([
    tool.execute("call-1", { command: ["id"], reason: "First queued call" }, undefined, undefined, first.ctx),
    tool.execute("call-2", { command: ["whoami"], reason: "Second queued call" }, undefined, undefined, second.ctx),
  ]);

  assert.equal(run1.isError, false);
  assert.equal(run1.details.confirmationSkipped, false);
  assert.equal(first.calls.confirm.length, 1);
  assert.equal(first.calls.custom, 1);

  assert.equal(run2.isError, false);
  assert.equal(run2.details.authMode, "cached-password");
  assert.equal(run2.details.confirmationSkipped, true);
  assert.equal(second.calls.confirm.length, 0);
  assert.equal(second.calls.custom, 0);
});

test("confirm and password dialogs show compact single-line previews for huge multiline commands", async (t) => {
  const password = "long-cmd-password";
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: password });
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const tool = harness.tools.get("sudo_exec");

  const hugeScript = Array.from({ length: 120 }, (_, i) => `echo "line-${i}-${"x".repeat(40)}"`).join("\n");
  const longReason = `Deploy config\n${"details ".repeat(40)}TAIL_MARKER`;
  const tui = makeTuiCtx({ confirmResult: true, password, renderWidth: 70 });

  const result = await tool.execute(
    "call-huge",
    { command: ["bash", "-lc", hugeScript], reason: longReason },
    undefined,
    undefined,
    tui.ctx,
  );
  assert.equal(result.isError, false);
  assert.equal(tui.calls.confirm.length, 1);

  const confirmMessage = tui.calls.confirm[0].message;
  const confirmLines = confirmMessage.split("\n");
  assert.equal(confirmLines.length, 2, "confirm dialog message should stay compact (command + reason)");
  assert.match(confirmLines[0], /^\$ sudo bash -lc .*… \(\d+ chars\)$/);
  assert.equal(confirmMessage.includes("line-119"), false, "must not display the full huge command");
  assert.equal(confirmMessage.includes("TAIL_MARKER"), false, "must truncate overly long reason");

  assert.equal(tui.calls.custom, 1);
  assert.equal(tui.calls.lastRenderLines.length, 6);
  for (const line of tui.calls.lastRenderLines) {
    assert.equal(line.includes("\n"), false, "each password prompt line must be single-line");
    assert.equal(line.includes("line-119"), false, "password prompt must not render full huge command");
    assert.equal(line.includes(password), false, "password prompt must never render plaintext password");
  }
});

test("renderSudoToolCall stays compact when collapsed and shows full command when expanded", () => {
  const theme = { fg: (_color, text) => text, bold: (text) => text };
  const hugeScript = Array.from({ length: 50 }, (_, i) => `step-${i}-${"y".repeat(20)}`).join("\n");
  const args = { command: ["bash", "-lc", hugeScript], reason: "Run long maintenance script" };

  const collapsed = renderSudoToolCall(args, theme, { expanded: false });
  const collapsedText = collapsed.render(120).join("\n");
  assert.match(collapsedText, /sudo_exec \$ sudo bash -lc .*… \(\d+ chars\)/);
  assert.equal(collapsedText.includes("step-49"), false);

  const expanded = renderSudoToolCall(args, theme, { expanded: true, lastComponent: collapsed });
  assert.equal(expanded, collapsed, "should reuse lastComponent when available");
  const expandedText = expanded.render(120).join("\n");
  assert.equal(expandedText.includes("step-49"), true);

  // 流式参数尚未就绪时不应抛错。
  const streaming = renderSudoToolCall({}, theme, { expanded: false });
  assert.match(streaming.render(80).join("\n"), /sudo_exec \$ sudo \.\.\./);
});

test("headless sessions use environment credentials without any UI or skipped-confirmation banners", async (t) => {
  const password = "headless-password";
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: password, SUDO_PASSWORD: password });
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const tool = harness.tools.get("sudo_exec");
  const first = await tool.execute(
    "call-1",
    { command: ["id"], reason: "Headless run 1" },
    undefined,
    undefined,
    makeHeadlessCtx(),
  );
  assert.equal(first.isError, false);
  assert.equal(first.details.status, "success");
  assert.equal(first.details.authMode, "environment");
  assert.equal(first.details.confirmationSkipped, false);

  const second = await tool.execute(
    "call-2",
    { command: ["whoami"], reason: "Headless run 2" },
    undefined,
    undefined,
    makeHeadlessCtx(),
  );
  assert.equal(second.isError, false);
  assert.equal(second.details.authMode, "cached-password");
  assert.equal(second.details.confirmationSkipped, false);
  assert.equal(second.content[0].text.startsWith("[confirmation skipped"), false);
});

test("/auto-sudo reports and clears the cache; session events clear it too", async (t) => {
  const password = "command-password";
  const fake = createFakeSudo({ FAKE_SUDO_MODE: "password", FAKE_SUDO_PASSWORD: password, SUDO_PASSWORD: password });
  t.after(fake.cleanup);
  const harness = setupPi({ env: fake.env });
  const tool = harness.tools.get("sudo_exec");
  const command = harness.commands.get("auto-sudo");

  const result = await tool.execute("call-1", { command: ["id"], reason: "Cache it" }, undefined, undefined, makeHeadlessCtx());
  assert.equal(result.isError, false);

  const statusCtx = makeCommandCtx();
  await command.handler("status", statusCtx.ctx);
  assert.match(statusCtx.notifications.at(-1).message, /password cached/);

  const forgetCtx = makeCommandCtx();
  await command.handler("forget", forgetCtx.ctx);
  assert.match(forgetCtx.notifications.at(-1).message, /cleared/);

  const emptyCtx = makeCommandCtx();
  await command.handler("", emptyCtx.ctx);
  assert.match(emptyCtx.notifications.at(-1).message, /no cached password/);

  // 重新缓存后，session_start 应清空。
  await tool.execute("call-2", { command: ["id"], reason: "Cache again" }, undefined, undefined, makeHeadlessCtx());
  harness.events.get("session_start")[0]();
  const afterStartCtx = makeCommandCtx();
  await command.handler("status", afterStartCtx.ctx);
  assert.match(afterStartCtx.notifications.at(-1).message, /no cached password/);

  const usageCtx = makeCommandCtx();
  await command.handler("bogus", usageCtx.ctx);
  assert.match(usageCtx.notifications.at(-1).message, /Usage/);
});

test("promptForSudoPassword refuses non-TUI sessions", async () => {
  const value = await promptForSudoPassword({ mode: "print", ui: { custom: () => { throw new Error("must not run"); } } }, {
    argv: ["id"],
    reason: "test",
  });
  assert.equal(value, null);
});
