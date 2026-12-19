// bash 命令的 sudo 交互检测：启发式解析，宁可多拦截也不让命令卡在密码提示。
// 仅用于防止 Pi 的 bash 工具里直接运行会等待密码的 sudo；它不是沙箱。

const MAX_DEPTH = 8;

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const RESERVED_PREFIX = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "!",
  "coproc",
  "{",
  "}",
  "in",
  "esac",
  "builtin",
  "noglob",
]);
const SHELL_SKIP_WORDS = new Set(["for", "case", "select", "function"]);
const WRAPPERS = new Set([
  "env",
  "command",
  "exec",
  "nohup",
  "timeout",
  "nice",
  "ionice",
  "stdbuf",
  "setsid",
  "xargs",
  "time",
  "watch",
  "strace",
  "ltrace",
  "flock",
]);

// sudo 短选项里需要参数的字母；-h 表示 host（单独出现时通常只是用法提示）。
const SUDO_SHORT_TAKES_ARG = new Set(["u", "g", "h", "p", "C", "T", "R", "D", "r", "t", "U"]);
// sudo 长选项里需要单独参数的名字（使用 --opt=value 时不消耗下一个词）。
const SUDO_LONG_TAKES_ARG = new Set([
  "user",
  "group",
  "host",
  "prompt",
  "close-from",
  "chdir",
  "chroot",
  "role",
  "type",
  "other-user",
  "command-timeout",
]);

function isSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\r";
}

function isWordDelimiter(ch) {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === "(" ||
    ch === ")" ||
    ch === "<" ||
    ch === ">"
  );
}

function matchRedirect(input, i) {
  const c = input[i];
  const next = input[i + 1];
  const third = input[i + 2];
  if (c === "&" && next === ">") {
    if (third === ">") return { op: "&>>", length: 3 };
    return { op: "&>", length: 2 };
  }
  if (c === "<") {
    if (next === "<" && third === "<") return { op: "<<<", length: 3 };
    if (next === "<" && third === "-") return { op: "<<-", length: 3 };
    if (next === "<") return { op: "<<", length: 2 };
    if (next === ">" || next === "&") return { op: c + next, length: 2 };
    return { op: "<", length: 1 };
  }
  if (c === ">") {
    if (next === ">") return { op: ">>", length: 2 };
    if (next === "&" || next === "|") return { op: c + next, length: 2 };
    return { op: ">", length: 1 };
  }
  return null;
}

function matchOperator(input, i) {
  const c = input[i];
  const next = input[i + 1];
  const third = input[i + 2];
  if (c === ";") {
    if (next === ";" && third === "&") return { op: ";;&", length: 3 };
    if (next === ";" || next === "&") return { op: c + next, length: 2 };
    return { op: ";", length: 1 };
  }
  if (c === "&") {
    if (next === "&") return { op: "&&", length: 2 };
    return { op: "&", length: 1 };
  }
  if (c === "|") {
    if (next === "|" || next === "&") return { op: c + next, length: 2 };
    return { op: "|", length: 1 };
  }
  if (c === "(" || c === ")") return { op: c, length: 1 };
  return null;
}

function readBacktick(input, start) {
  let i = start;
  while (i < input.length) {
    const c = input[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return { inner: input.slice(start, i), end: i + 1 };
    i++;
  }
  return { inner: input.slice(start), end: input.length };
}

function skipDoubleQuoted(input, start) {
  let i = start + 1;
  const n = input.length;
  while (i < n) {
    const c = input[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"') return i + 1;
    if (c === "$" && input[i + 1] === "(") {
      const sub = readDollarParen(input, i + 2);
      i = sub.end;
      continue;
    }
    if (c === "`") {
      const bt = readBacktick(input, i + 1);
      i = bt.end;
      continue;
    }
    i++;
  }
  return n;
}

// 提取 $( ... ) 的内容；start 指向 "$(" 之后。
function readDollarParen(input, start) {
  let i = start;
  let depth = 1;
  const n = input.length;
  while (i < n) {
    const c = input[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = input.indexOf("'", i + 1);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (c === '"') {
      i = skipDoubleQuoted(input, i);
      continue;
    }
    if (c === "`") {
      const bt = readBacktick(input, i + 1);
      i = bt.end;
      continue;
    }
    if (c === "$" && input[i + 1] === "(") {
      depth++;
      i += 2;
      continue;
    }
    if (c === "(") {
      depth++;
      i++;
      continue;
    }
    if (c === ")") {
      depth--;
      if (depth === 0) return { inner: input.slice(start, i), end: i + 1 };
      i++;
      continue;
    }
    i++;
  }
  return { inner: input.slice(start), end: n };
}

function readDoubleQuoted(input, start, substitutions) {
  let i = start;
  const n = input.length;
  let value = "";
  while (i < n) {
    const c = input[i];
    if (c === '"') return { value, end: i + 1 };
    if (c === "\\") {
      const next = input[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if (next === "\n") {
        i += 2;
        continue;
      }
      value += next;
      i += 2;
      continue;
    }
    if (c === "$" && input[i + 1] === "(") {
      const sub = readDollarParen(input, i + 2);
      substitutions.push(sub.inner);
      value += "$(" + sub.inner + ")";
      i = sub.end;
      continue;
    }
    if (c === "`") {
      const bt = readBacktick(input, i + 1);
      substitutions.push(bt.inner);
      value += "`" + bt.inner + "`";
      i = bt.end;
      continue;
    }
    value += c;
    i++;
  }
  return { value, end: n };
}

function readWord(input, start, substitutions) {
  let i = start;
  const n = input.length;
  let value = "";
  while (i < n) {
    const c = input[i];
    if (isWordDelimiter(c)) break;

    if (c === "\\") {
      const next = input[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next !== undefined) value += next;
      i += 2;
      continue;
    }

    if (c === "'") {
      const end = input.indexOf("'", i + 1);
      if (end === -1) {
        value += input.slice(i + 1);
        i = n;
      } else {
        value += input.slice(i + 1, end);
        i = end + 1;
      }
      continue;
    }

    if (c === '"') {
      const quoted = readDoubleQuoted(input, i + 1, substitutions);
      value += quoted.value;
      i = quoted.end;
      continue;
    }

    if (c === "$" && input[i + 1] === "'") {
      // ANSI-C 引用：读取到未转义的单引号，反转义常见字符。
      i += 2;
      while (i < n) {
        const d = input[i];
        if (d === "\\") {
          const next = input[i + 1];
          if (next === "n") value += "\n";
          else if (next === "t") value += "\t";
          else if (next === "r") value += "\r";
          else if (next !== undefined) value += next;
          i += 2;
          continue;
        }
        if (d === "'") {
          i++;
          break;
        }
        value += d;
        i++;
      }
      continue;
    }

    if (c === "$" && input[i + 1] === '"') {
      const quoted = readDoubleQuoted(input, i + 2, substitutions);
      value += quoted.value;
      i = quoted.end;
      continue;
    }

    if (c === "$" && input[i + 1] === "(") {
      const sub = readDollarParen(input, i + 2);
      substitutions.push(sub.inner);
      value += "$(" + sub.inner + ")";
      i = sub.end;
      continue;
    }

    if (c === "`") {
      const bt = readBacktick(input, i + 1);
      substitutions.push(bt.inner);
      value += "`" + bt.inner + "`";
      i = bt.end;
      continue;
    }

    value += c;
    i++;
  }
  return { value, end: i };
}

function tokenizeShell(input) {
  const tokens = [];
  const substitutions = [];
  let i = 0;
  const n = input.length;
  let awaitingHeredoc = null;
  const heredocQueue = [];

  while (i < n) {
    const ch = input[i];

    if (isSpace(ch)) {
      i++;
      continue;
    }

    if (ch === "\n") {
      tokens.push({ type: "op", value: "\n" });
      i++;
      if (heredocQueue.length > 0) {
        for (const heredoc of heredocQueue) {
          while (i < n) {
            const lineEnd = input.indexOf("\n", i);
            const end = lineEnd === -1 ? n : lineEnd;
            const line = input.slice(i, end);
            i = lineEnd === -1 ? n : lineEnd + 1;
            const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
            if (candidate === heredoc.delim) break;
          }
        }
        heredocQueue.length = 0;
      }
      continue;
    }

    // 词首的 # 开始注释。
    if (ch === "#") {
      while (i < n && input[i] !== "\n") i++;
      continue;
    }

    // 数字前缀重定向，例如 2>/dev/null。
    if (ch >= "0" && ch <= "9") {
      let j = i;
      while (j < n && input[j] >= "0" && input[j] <= "9") j++;
      if (input[j] === "<" || input[j] === ">") i = j;
    }

    const redirect = matchRedirect(input, i);
    if (redirect) {
      tokens.push({ type: "redirect", value: redirect.op });
      i += redirect.length;
      if (redirect.op === "<<" || redirect.op === "<<-") {
        awaitingHeredoc = { stripTabs: redirect.op === "<<-", delim: null };
        heredocQueue.push(awaitingHeredoc);
      }
      continue;
    }

    const operator = matchOperator(input, i);
    if (operator) {
      tokens.push({ type: "op", value: operator.op });
      i += operator.length;
      continue;
    }

    const word = readWord(input, i, substitutions);
    if (word.end === i) {
      // 防御性推进，避免任何异常输入造成死循环。
      i++;
      continue;
    }
    i = word.end;
    if (awaitingHeredoc && awaitingHeredoc.delim === null) {
      awaitingHeredoc.delim = word.value;
      awaitingHeredoc = null;
    }
    tokens.push({ type: "word", value: word.value });
  }

  return { tokens, substitutions };
}

function buildSegments(tokens) {
  const segments = [];
  let current = [];
  let skipRedirectTarget = false;

  for (const token of tokens) {
    if (token.type === "op") {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      skipRedirectTarget = false;
      continue;
    }
    if (token.type === "redirect") {
      skipRedirectTarget = true;
      continue;
    }
    if (token.type === "word") {
      if (skipRedirectTarget) {
        skipRedirectTarget = false;
        continue;
      }
      current.push(token.value);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function basename(word) {
  const slash = word.lastIndexOf("/");
  return slash === -1 ? word : word.slice(slash + 1);
}

function isAssignment(word) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function findShellCScript(args) {
  let i = 0;
  let hasC = false;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (arg.startsWith("--")) {
      if (arg === "--rcfile" || arg === "--init-file") i += 2;
      else i++;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (arg.slice(1).includes("c")) hasC = true;
      if (arg === "-o" || arg === "+o" || arg === "-O" || arg === "+O") i += 2;
      else i++;
      continue;
    }
    break;
  }
  if (!hasC) return null;
  return args[i] ?? null;
}

function findSuCScript(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--command" || arg === "-c") return args[i + 1] ?? null;
    if (arg.startsWith("--command=")) return arg.slice("--command=".length);
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      const letters = arg.slice(1);
      if (letters.includes("c")) {
        const index = letters.indexOf("c");
        const attached = letters.slice(index + 1);
        if (attached.length > 0) return attached;
        return args[i + 1] ?? null;
      }
    }
  }
  return null;
}

function inspectSudo(args) {
  let hasNonInteractive = false;
  let hasQuery = false;
  let hasValidate = false;
  let hasList = false;
  let hasStdin = false;
  let hasAskpass = false;
  let hasShell = false;
  let hasEdit = false;
  let hasCommand = false;

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      if (i + 1 < args.length) hasCommand = true;
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const equalIndex = arg.indexOf("=");
      const name = equalIndex === -1 ? arg.slice(2) : arg.slice(2, equalIndex);
      if (name === "non-interactive") hasNonInteractive = true;
      else if (name === "version" || name === "help") hasQuery = true;
      else if (name === "validate") hasValidate = true;
      else if (name === "list") hasList = true;
      else if (name === "stdin") hasStdin = true;
      else if (name === "askpass") hasAskpass = true;
      else if (name === "login" || name === "shell") hasShell = true;
      else if (name === "edit") hasEdit = true;
      const consumesNext = equalIndex === -1 && SUDO_LONG_TAKES_ARG.has(name);
      i += consumesNext ? 2 : 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      let consumesNext = false;
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "n") hasNonInteractive = true;
        else if (c === "V") hasQuery = true;
        else if (c === "v") hasValidate = true;
        else if (c === "l") hasList = true;
        else if (c === "S") hasStdin = true;
        else if (c === "A") hasAskpass = true;
        else if (c === "i" || c === "s") hasShell = true;
        else if (c === "e") hasEdit = true;
        else if (SUDO_SHORT_TAKES_ARG.has(c)) {
          if (j === arg.length - 1) consumesNext = true;
          break;
        }
      }
      i += consumesNext ? 2 : 1;
      continue;
    }
    hasCommand = true;
    break;
  }

  if (hasNonInteractive) return { blocked: false };

  if (!hasCommand) {
    if (hasQuery) return { blocked: false };
    if (hasValidate || hasList || hasStdin || hasAskpass || hasShell || hasEdit) {
      return {
        blocked: true,
        reason: "sudo may wait for a password prompt (non-interactive checks need `sudo -n`; privileged commands belong in sudo_exec)",
      };
    }
    // 裸 sudo 或 sudo -k / sudo -K：只输出用法或清除 ticket，不会等待密码。
    return { blocked: false };
  }

  return { blocked: true, reason: "sudo may wait for a password prompt" };
}

function unwrapEnv(args, depth) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "-S" || arg === "--split-string") {
      const script = args[i + 1] ?? "";
      if (script) {
        const verdict = analyzeCommand(script, depth + 1);
        if (verdict.blocked) return verdict;
      }
      return null;
    }
    if (arg.startsWith("--split-string=")) {
      const script = arg.slice("--split-string=".length);
      if (script) {
        const verdict = analyzeCommand(script, depth + 1);
        if (verdict.blocked) return verdict;
      }
      return null;
    }
    if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
      i += 2;
      continue;
    }
    if (arg.startsWith("--unset=") || arg.startsWith("--chdir=")) {
      i++;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      i++;
      continue;
    }
    if (isAssignment(arg)) {
      i++;
      continue;
    }
    break;
  }
  const words = args.slice(i);
  return words.length > 0 ? { words } : null;
}

function unwrapXargs(args) {
  const takesArg = new Set([
    "-a",
    "-d",
    "-E",
    "-e",
    "-I",
    "-i",
    "-L",
    "-l",
    "-n",
    "-P",
    "-s",
    "--arg-file",
    "--delimiter",
    "--eof",
    "--replace",
    "--max-lines",
    "--max-args",
    "--max-procs",
    "--max-chars",
  ]);
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (takesArg.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      i++;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      i++;
      continue;
    }
    break;
  }
  const words = args.slice(i);
  return words.length > 0 ? { words } : null;
}

function unwrapTracer(args) {
  const takesArg = new Set(["-o", "-p", "-s", "-e", "-u", "-E", "-I", "-b", "-P", "-S", "-O", "-X"]);
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (takesArg.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      i++;
      continue;
    }
    break;
  }
  const words = args.slice(i);
  return words.length > 0 ? { words } : null;
}

function unwrapFlock(args, depth) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "-w" || arg === "--timeout" || arg === "-E" || arg === "--conflict-exit-code") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      i++;
      continue;
    }
    break;
  }
  // flock 的第一个位置参数是锁文件。
  i++;
  const words = args.slice(i);
  if (words.length > 0 && words[0] === "-c") {
    const script = words.slice(1).join(" ");
    return script ? analyzeCommand(script, depth + 1) : null;
  }
  return words.length > 0 ? { words } : null;
}

function unwrapWrapper(cmd, args, depth) {
  switch (cmd) {
    case "env":
      return unwrapEnv(args, depth);

    case "command": {
      let i = 0;
      let query = false;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-p") {
          i++;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          if (arg.includes("v") || arg.includes("V")) query = true;
          i++;
          continue;
        }
        break;
      }
      if (query) return null;
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "exec": {
      let i = 0;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-a") {
          i += 2;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          i++;
          continue;
        }
        break;
      }
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "nohup":
    case "setsid": {
      let i = 0;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          i++;
          continue;
        }
        break;
      }
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "time": {
      let i = 0;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-p" || arg === "-v" || arg === "--portability" || arg === "--verbose") {
          i++;
          continue;
        }
        break;
      }
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "timeout": {
      let i = 0;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-s" || arg === "--signal" || arg === "-k" || arg === "--kill-after") {
          i += 2;
          continue;
        }
        if (arg.startsWith("--signal=") || arg.startsWith("--kill-after=")) {
          i++;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          i++;
          continue;
        }
        break;
      }
      i++; // 跳过 duration
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "nice": {
      let i = 0;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-n" || arg === "--adjustment") {
          i += 2;
          continue;
        }
        if (arg.startsWith("--adjustment=")) {
          i++;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          i++;
          continue;
        }
        break;
      }
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "ionice": {
      let i = 0;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-p" || arg === "--pid") return null;
        if (arg === "-c" || arg === "--class" || arg === "-n" || arg === "--classdata") {
          i += 2;
          continue;
        }
        if (arg.startsWith("--class=") || arg.startsWith("--classdata=")) {
          i++;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          i++;
          continue;
        }
        break;
      }
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "stdbuf": {
      let i = 0;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-i" || arg === "-o" || arg === "-e") {
          i += 2;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          i++;
          continue;
        }
        break;
      }
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "xargs":
      return unwrapXargs(args);

    case "watch": {
      let i = 0;
      while (i < args.length) {
        const arg = args[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-n" || arg === "--interval" || arg === "-x") {
          i += 2;
          continue;
        }
        if (arg.startsWith("--interval=")) {
          i++;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          i++;
          continue;
        }
        break;
      }
      const words = args.slice(i);
      return words.length > 0 ? { words } : null;
    }

    case "strace":
    case "ltrace":
      return unwrapTracer(args);

    case "flock":
      return unwrapFlock(args, depth);

    default:
      return null;
  }
}

function inspectWords(inputWords, depth) {
  let words = inputWords.slice();

  while (words.length > 0) {
    const first = words[0];
    if (SHELL_SKIP_WORDS.has(first)) return { blocked: false };
    if (RESERVED_PREFIX.has(first) || isAssignment(first)) {
      words.shift();
      continue;
    }
    break;
  }

  for (let guard = 0; guard < 32 && words.length > 0; guard++) {
    while (words.length > 0 && (RESERVED_PREFIX.has(words[0]) || isAssignment(words[0]))) {
      words.shift();
    }
    if (words.length === 0) return { blocked: false };
    if (SHELL_SKIP_WORDS.has(words[0])) return { blocked: false };
    const cmd = basename(words[0]);
    const args = words.slice(1);

    if (cmd === "sudo") return inspectSudo(args);

    if (SHELL_NAMES.has(cmd)) {
      const script = findShellCScript(args);
      if (script === null) return { blocked: false };
      return analyzeCommand(script, depth + 1);
    }

    if (cmd === "su") {
      const script = findSuCScript(args);
      if (script === null) return { blocked: false };
      return analyzeCommand(script, depth + 1);
    }

    if (cmd === "eval") {
      const script = args.join(" ");
      if (script.length === 0) return { blocked: false };
      return analyzeCommand(script, depth + 1);
    }

    if (WRAPPERS.has(cmd)) {
      const unwrapped = unwrapWrapper(cmd, args, depth);
      if (!unwrapped) return { blocked: false };
      if (unwrapped.blocked) return unwrapped;
      words = unwrapped.words;
      continue;
    }

    return { blocked: false };
  }

  return { blocked: false };
}

function analyzeCommand(input, depth) {
  if (typeof input !== "string" || input.length === 0) return { blocked: false };
  if (depth > MAX_DEPTH) {
    return { blocked: true, reason: "nested shell command is too deep to analyze safely" };
  }

  let tokens;
  let substitutions;
  try {
    const tokenized = tokenizeShell(input);
    tokens = tokenized.tokens;
    substitutions = tokenized.substitutions;
  } catch {
    return { blocked: true, reason: "command could not be analyzed safely" };
  }

  for (const substitution of substitutions) {
    const verdict = analyzeCommand(substitution, depth + 1);
    if (verdict.blocked) return verdict;
  }

  for (const segment of buildSegments(tokens)) {
    const verdict = inspectWords(segment, depth);
    if (verdict.blocked) return verdict;
  }

  return { blocked: false };
}

/**
 * 分析 bash 命令中是否包含可能等待密码的 sudo 调用。
 * 返回 { blocked: boolean, reason?: string }。
 */
export function analyzeSudoUsage(command) {
  if (typeof command !== "string" || command.length === 0) return { blocked: false };
  return analyzeCommand(command, 0);
}
