import test from "node:test";
import assert from "node:assert/strict";
import { analyzeSudoUsage } from "../src/core/guard.js";

const BLOCKED = [
  "sudo apt update",
  "sudo -u root id",
  "sudo -S id",
  "echo pass | sudo -S id",
  "sudo -v",
  "sudo -l",
  "sudo -k id",
  "sudo -- id",
  "sudo -u root -i",
  "sudo -e /etc/hosts",
  "env sudo id",
  "env -i PATH=/bin sudo id",
  "env cmd=sudo sh -c 'sudo id'",
  "command sudo id",
  "exec sudo id",
  "nohup sudo id",
  "timeout 5 sudo id",
  "timeout -s KILL 5 sudo id",
  "nice -n 10 sudo id",
  "ionice -c2 -n0 sudo id",
  "stdbuf -oL sudo id",
  "setsid sudo id",
  "xargs -0 sudo id",
  "xargs -I {} sudo id",
  "time -p sudo id",
  "watch -n 1 sudo id",
  "strace -f -o out sudo id",
  "flock -n /tmp/lock sudo id",
  "flock /tmp/lock -c 'sudo id'",
  "bash -c 'sudo id'",
  "sh -lc 'echo hi; sudo id'",
  "bash -o pipefail -c 'sudo id'",
  "eval sudo id",
  "eval 'sudo id'",
  "echo $(sudo id)",
  "echo `sudo id`",
  "echo \"$(sudo id)\"",
  "if sudo id; then echo x; fi",
  "{ sudo id; }",
  "(sudo id)",
  "f() { sudo id; }",
  "su -c 'sudo id'",
  "/usr/bin/sudo id",
  "env -S 'sudo id'",
  "X=1 sudo id",
  "echo ok && sudo id",
  "sudo -h somehost id",
];

const ALLOWED = [
  "echo sudo",
  "grep sudo file.txt",
  "echo 'sudo is slow'",
  "echo \"sudo is slow\"",
  "command -v sudo",
  "which sudo",
  "sudo -n true",
  "sudo -n -- id",
  "sudo --non-interactive id",
  "sudo -n -u root id",
  "sudo -nE id",
  "sudo --version",
  "sudo --help",
  "sudo -V",
  "sudo -K",
  "sudo -k",
  "sudo",
  "sudo -u root -n id",
  "bash -c 'sudo -n true'",
  "echo $(which sudo)",
  "cat <<EOF\nsudo id\nEOF",
  "eval 'sudo -n true'",
  "env -S 'echo sudo'",
  "time sudo -n true",
  "if sudo -n true; then echo ok; fi",
  "sudo -n true && sudo -n id",
  "echo foo#bar && echo ok",
  "echo \"$(echo sudo)\"",
  "command sudo -n id",
  "xargs -0 -n1 sudo -n id",
  "ssh host sudo id",
  "docker exec container sudo id",
];

test("blocks interactive sudo commands", () => {
  for (const command of BLOCKED) {
    const verdict = analyzeSudoUsage(command);
    assert.equal(verdict.blocked, true, `expected blocked: ${command}`);
  }
});

test("allows non-interactive sudo and harmless mentions of sudo", () => {
  for (const command of ALLOWED) {
    const verdict = analyzeSudoUsage(command);
    assert.equal(verdict.blocked, false, `expected allowed: ${command} (${verdict.reason ?? ""})`);
  }
});

test("returns a reason when blocked", () => {
  const verdict = analyzeSudoUsage("sudo apt update");
  assert.equal(verdict.blocked, true);
  assert.match(verdict.reason ?? "", /password prompt/);
});

test("handles empty and non-sudo commands", () => {
  assert.deepEqual(analyzeSudoUsage(""), { blocked: false });
  assert.deepEqual(analyzeSudoUsage("ls -la"), { blocked: false });
});

test("unmatched quotes never throw", () => {
  // 单引号内的内容只是字面量；双引号内未闭合的命令替换会被保守拦截。
  assert.equal(analyzeSudoUsage("echo 'unterminated $(sudo id)").blocked, false);
  assert.equal(analyzeSudoUsage("echo \"unterminated $(sudo id)").blocked, true);
});
