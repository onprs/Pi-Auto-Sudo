// 进程执行：永不继承 stdin，限制输出体积，超时/取消时终止整个进程组。

import { spawn } from "node:child_process";

class BoundedCapture {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.headLimit = Math.max(1, Math.floor(this.limit * 0.35));
    this.tailLimit = Math.max(0, this.limit - this.headLimit);
    this.head = Buffer.alloc(0);
    this.tail = Buffer.alloc(0);
    this.totalBytes = 0;
    this.droppedBytes = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.totalBytes += chunk.length;
    let offset = 0;
    if (this.head.length < this.headLimit) {
      const take = Math.min(this.headLimit - this.head.length, chunk.length);
      this.head = Buffer.concat([this.head, chunk.subarray(0, take)]);
      offset = take;
    }
    if (offset < chunk.length) {
      const rest = chunk.subarray(offset);
      let combined = this.tail.length > 0 ? Buffer.concat([this.tail, rest]) : rest;
      if (combined.length > this.tailLimit) {
        const drop = combined.length - this.tailLimit;
        combined = combined.subarray(drop);
        this.droppedBytes += drop;
      }
      this.tail = combined;
    }
  }

  finish() {
    const truncated = this.droppedBytes > 0;
    const parts = [this.head];
    if (truncated) {
      parts.push(Buffer.from(`\n…[${this.droppedBytes} bytes omitted]…\n`));
    }
    parts.push(this.tail);
    return {
      text: Buffer.concat(parts).toString("utf8"),
      truncated,
      droppedBytes: this.droppedBytes,
      totalBytes: this.totalBytes,
    };
  }
}

function killProcessTree(child, signal) {
  if (!child || !child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // 进程组已不存在时退回直接终止子进程。
    }
  }
  try {
    child.kill(signal);
  } catch {
    // 进程可能已经退出。
  }
}

/**
 * 执行一个进程。
 * stdinData 为 null/undefined 时使用 "ignore"：子进程不会继承父进程 stdin，也不会读取到密码。
 */
export function runProcess({
  file,
  args,
  cwd,
  env,
  stdinData = null,
  timeoutMs,
  signal,
  maxOutputBytes,
  killGraceMs = 1500,
}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const stdoutCapture = new BoundedCapture(maxOutputBytes);
    const stderrCapture = new BoundedCapture(maxOutputBytes);

    if (signal?.aborted) {
      resolve({
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        outputTruncated: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
        durationMs: 0,
      });
      return;
    }

    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env,
        stdio: [stdinData == null ? "ignore" : "pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    let exited = false;
    let timedOut = false;
    let aborted = false;
    let timeoutTimer = null;
    let graceTimer = null;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      timeoutTimer = null;
      graceTimer = null;
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const terminate = () => {
      if (exited) return;
      killProcessTree(child, "SIGTERM");
      graceTimer = setTimeout(() => {
        if (!exited) killProcessTree(child, "SIGKILL");
      }, killGraceMs);
      graceTimer.unref?.();
    };

    const onAbort = () => {
      if (exited) return;
      aborted = true;
      terminate();
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (exited) return;
        timedOut = true;
        terminate();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    if (stdinData != null && child.stdin) {
      child.stdin.on("error", () => {
        // sudo 提前退出时写入管道可能触发 EPIPE，这里忽略即可。
      });
      child.stdin.end(stdinData);
    }

    child.stdout?.on("data", (chunk) => stdoutCapture.push(chunk));
    child.stderr?.on("data", (chunk) => stderrCapture.push(chunk));

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      exited = true;
      cleanup();
      reject(error);
    });

    child.once("close", (code, closeSignal) => {
      if (settled) return;
      settled = true;
      exited = true;
      cleanup();
      const stdout = stdoutCapture.finish();
      const stderr = stderrCapture.finish();
      resolve({
        stdout: stdout.text,
        stderr: stderr.text,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        outputTruncated: stdout.truncated || stderr.truncated,
        exitCode: code,
        signal: closeSignal,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}
