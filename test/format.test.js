import test from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatCommandPreview, formatTextPreview } from "../src/core/format.js";

test("formatCommandPreview keeps short commands intact on a single line", () => {
  assert.equal(formatCommandPreview(["apt-get", "update"]), "apt-get update");
  assert.equal(formatCommandPreview(["systemctl", "restart", "nginx"]), "systemctl restart nginx");
  assert.equal(formatCommandPreview([]), "");
});

test("formatCommandPreview collapses multiline commands and strips ANSI escapes", () => {
  const preview = formatCommandPreview(["bash", "-lc", "\x1b[31mecho hi\x1b[0m\necho bye\tnow"]);
  assert.equal(preview.includes("\n"), false);
  assert.equal(preview.includes("\x1b"), false);
  assert.equal(preview, "bash -lc 'echo hi echo bye now'");
});

test("formatCommandPreview truncates huge commands within maxWidth and reports total length", () => {
  const huge = Array.from({ length: 100 }, (_, i) => `cmd_${i} --flag value_${i}`).join("\n");
  const preview = formatCommandPreview(["bash", "-lc", huge], { maxWidth: 80 });
  assert.equal(preview.includes("\n"), false);
  assert.match(preview, /… \(\d+ chars\)$/);
  assert.ok(visibleWidth(preview) <= 80, `expected width <= 80, got ${visibleWidth(preview)}: ${preview}`);
  assert.equal(preview.includes("cmd_99"), false);
});

test("formatCommandPreview respects wide CJK characters and narrow widths", () => {
  const preview = formatCommandPreview(["echo", "安装配置文件并重启服务".repeat(20)], { maxWidth: 60 });
  assert.ok(visibleWidth(preview) <= 60, `expected width <= 60, got ${visibleWidth(preview)}`);
  assert.match(preview, /… \(\d+ chars\)$/);

  const narrow = formatCommandPreview(["bash", "-lc", "a".repeat(200)], { maxWidth: 16 });
  assert.ok(visibleWidth(narrow) <= 16, `expected width <= 16, got ${visibleWidth(narrow)}`);
  assert.equal(narrow.endsWith("…"), true);
});

test("formatTextPreview collapses whitespace and truncates within maxWidth", () => {
  assert.equal(formatTextPreview("line1\n\n\tline2  \x1b[32mok\x1b[0m"), "line1 line2 ok");
  const longReason = "更新系统服务配置并重新加载守护进程".repeat(10);
  const preview = formatTextPreview(longReason, { maxWidth: 40 });
  assert.equal(preview.includes("\n"), false);
  assert.equal(preview.endsWith("…"), true);
  assert.ok(visibleWidth(preview) <= 40, `expected width <= 40, got ${visibleWidth(preview)}`);
});
