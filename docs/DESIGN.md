# 设计说明

本文记录 pi-auto-sudo 的架构、安全模型与已知取舍，面向维护与二次开发。用户安装与使用说明见 `README.md`。

## 目标

- 当 agent 需要 root 权限时，命令不再卡在无法应答的 sudo 密码提示上。
- 同时提供 Pi 扩展与标准 stdio MCP server，共用执行核心。
- 支持 `pi install npm:pi-auto-sudo`、`pi install git:github.com/onprs/Pi-Auto-Sudo`、`npx pi-auto-sudo mcp` 以及 GitHub 来源运行。
- 密码不进入模型上下文、工具参数、进程 argv 或输出。

## 非目标

- 不修改 sudoers，不尝试绕过系统权限策略。
- 不是命令沙箱；bash 拦截只用于避免常见误用造成的挂起。
- 不提供 HTTP MCP 传输（当前仅 stdio）。
- 不在原生 Windows 上支持 sudo；WSL 按 Linux 处理。

## 总体结构

仓库为纯 ESM JavaScript，无构建步骤，Node.js >= 22.19。

```text
src/
  core/
    config.js        配置归一化（Pi settings + 环境变量）
    credentials.js   内存密码缓存与静态密码来源
    askpass.js       SUDO_ASKPASS 解析与桌面弹窗 helper
    process.js       子进程执行、stdin 隔离、输出上限、进程组终止
    sudo.js          核心执行器 SudoExecutor
    guard.js         bash 命令中交互式 sudo 的文本分析
    format.js        结果与状态格式化
    redact.js        已知密码字面量脱敏
  pi/
    index.js         Pi 扩展入口
    ui.js            Pi 确认框与遮罩密码输入
  mcp/
    server.js        MCP server（stdio）
  cli.js             CLI：mcp / doctor / check
bin/
  pi-auto-sudo-askpass   桌面 askpass helper 可执行入口
```

npm 包通过 `package.json` 的 `pi.extensions` 指向 `src/pi/index.js`；两个 bin 分别是 `pi-auto-sudo` 和 `pi-auto-sudo-askpass`。`@earendil-works/pi-tui` 与 `typebox` 作为 Pi 宿主提供的 peer dependency；MCP SDK 与 zod 为运行时依赖。

## 执行流程

`SudoExecutor.run()` 串行执行每次请求（内部队列），避免多个请求同时触发密码弹窗或竞争缓存。

1. **校验输入**：`command` 必须是非空 argv 字符串数组，禁止以 `sudo` 开头；`reason` 必填且不超过 1000 字符；`cwd` 必须是已存在目录；超时限制在 1 秒到 30 分钟。
2. **确认**：Pi 扩展在确认策略要求时先展示单行截断后的命令摘要与 `reason` 摘要，避免超长或多行命令占满终端遮挡选项。用户拒绝则直接结束，不启动任何 sudo 进程。MCP 模式没有服务端确认框，依赖 MCP 客户端自身的工具审批。
3. **非交互探测并执行**：运行 `sudo -n -- <argv...>`，stdin 设为 `ignore`。这一步永不会提示密码：
   - 如果目标命令允许 NOPASSWD 或存在可用的 sudo ticket，命令在此直接执行，最多执行一次。
   - 如果命令本身失败（非认证原因），直接返回退出码，不再重试，避免重复副作用。
   - 只有退出码非 0 且 stderr 符合认证提示时才进入下一步。
4. **选择认证方式**（仅在明确需要密码后）：
   1. 内存中未过期的缓存密码；
   2. `SUDO_PASSWORD_FILE`（优先）或 `SUDO_PASSWORD`；
   3. 显式 `SUDO_ASKPASS`（Pi TUI 模式关闭此步）；
   4. 交互式密码提供器（Pi TUI 的遮罩输入框）；
   5. 自动桌面密码弹窗（仅 `auto` 模式且检测到图形环境与 zenity/kdialog/osascript）；
   6. 都没有：立即返回不可用错误与配置提示。
5. **认证执行**：
   - 密码方式（含缓存密码、静态密码、Pi 遮罩输入以及内置自动桌面弹窗）：`sudo -S -p '' -- <argv...>`，通过 stdin 写入单行密码并立即关闭。由于上一步 `sudo -n` 已确认该命令需要认证，sudo 会读取这行密码，密码不会残留在命令的 stdin 中。认证成功后按 `ttlMs` 缓存在当前进程内存中。
   - 显式 `SUDO_ASKPASS` 方式：`sudo -A -- <argv...>`，stdin 为 `ignore`，密码由外部 helper 收集，不经过本进程，也不在本进程缓存。
6. **结果处理**：认证失败时清除缓存并返回 `auth-failed`；认证成功但命令失败时保留缓存并返回命令退出码。超时或取消时终止整个进程组（POSIX 下负 PID 的 SIGTERM，宽限期后 SIGKILL）。

### 为什么先尝试 `sudo -n`

- 不需要密码的场景（NOPASSWD、仍有效的 ticket）无需获取或使用密码。
- 避免对 sudoers 中单独允许 NOPASSWD 的目标命令误判“需要密码”。
- 保证 `-S` 模式只在确实需要密码时使用，降低密码被未读 stdin 的命令继承的风险。
- 失败时能区分认证提示与命令自身错误，避免重复执行有副作用的命令。

认证提示同时覆盖经典 sudo 与 sudo-rs：

- 经典 sudo：`sudo: a password is required`、`sudo: a terminal is required to read the password`、`no tty present and no askpass program specified`、`Sorry, try again.`、`sudo: N incorrect password attempt(s)` 等。
- sudo-rs：`sudo: interactive authentication is required`、`sudo: Authentication required but not attempted`、`sudo: Authentication failed, try again.`、`sudo: A terminal is required to authenticate`、`sudo: maximum N incorrect authentication attempts` 等。

sudo 子进程运行在 `LC_MESSAGES=C` 下，避免本地化文案影响判断；不继承或使用 `LC_ALL`。

## 凭据与缓存

- `CredentialCache` 仅保存在当前进程内存，记录密码与过期时间。TTL 为固定窗口，缓存命中不延长过期时间。`ttlMs = 0` 禁用缓存。
- 认证失败、Pi 会话开始/结束、`/auto-sudo forget` 都会清空缓存。
- `SUDO_PASSWORD_FILE` 在 POSIX 上要求文件对 group/others 无任何权限（`mode & 0o077 === 0`），只去掉末尾换行，保留其他空白字符。
- 读取顺序为文件优先于环境变量；静态密码来源都可用时不会自动降级到另一个来源，避免掩盖配置错误。
- 子进程环境会删除 `SUDO_PASSWORD`、`SUDO_PASSWORD_FILE`、`SUDO_ASKPASS`、`PI_AUTO_SUDO_SUDO_BIN`、`LC_ALL`；askpass 模式只额外注入解析后的绝对路径 `SUDO_ASKPASS`。
- 每次请求维护已知密码集合（环境密码、文件/缓存/UI 密码），对 stdout、stderr 与错误消息做字面量替换。该脱敏不覆盖编码、分段或变换后的密码。

## Pi 扩展

- 注册工具 `sudo_exec`（`executionMode: "sequential"`），参数为 `command: string[]`、`reason: string`、`timeoutMs?: number`。
- 注册 `tool_call` 处理器拦截内置 `bash` 工具中的交互式 sudo。命中后返回 `{ block: true, reason }`，引导模型改用 `sudo_exec`；可通过 `interceptBash: false` 关闭。Pi 的 codemode 通过嵌套工具调用执行内置 bash 时同样经过 `tool_call` 管线（带 `parentToolCallId`），因此也在拦截范围内。
- 仅当 `ctx.mode === "tui"` 时使用 Pi 的 `ctx.ui.confirm` 与 `ctx.ui.custom` 遮罩输入。headless（print/json/RPC/子 agent）不会弹 UI，只能使用环境变量、密码文件或显式 askpass；没有凭据时立即返回错误。
- `confirmWhenCached` 默认 `false`，即首次确认并缓存密码后，在缓存有效期内跳过后续确认，并在结果文本首行标记 `[confirmation skipped: ...]`。设为 `true` 时每次执行都确认。
- `sudo_exec` 提供 `renderCall`，默认折叠态仅显示单行命令摘要，展开时显示完整命令。
- 每次执行从 `pi.getSettings().autoSudo` 读取配置，因此修改设置无需重启；缓存仍保留在扩展实例中。
- 注册 `/auto-sudo [status|forget]` 命令。
- 默认导出 `registerAutoSudo`（命名导出用于测试）与 Pi 加载器需要的 default 函数。

### bash 拦截算法（`src/core/guard.js`）

1. 词法扫描：处理单引号、双引号、ANSI-C 引用、反斜杠转义、注释、重定向、操作符、heredoc 跳过；提取 `$(...)` 与反引号中的命令替换，递归分析。
2. 按操作符切分为简单命令段，丢弃重定向及其目标词。
3. 去掉命令位置的前缀保留字与环境变量赋值；跳过 `for`/`case`/`select`/`function` 头部。
4. 识别命令名为 `sudo` 的段并解析其选项：
   - 含 `-n` / `--non-interactive`：放行。
   - 仅版本/帮助查询（`-V`、`--version`、`--help`）或无提示标志的 `-k`/`-K`/裸 `sudo`：放行。
   - 其他带命令的调用，或 `-v`、`-l`、`-S`、`-A`、`-i`、`-s`、`-e` 等可能触发认证/交互的用法：拦截。
   - 正确解析带参数的短选项（如 `-u`、`-p`、`-h`、`-C`、`-D`）和长选项，避免把选项参数误认为 `-n`。
5. 识别包装器并继续检查其后的真实命令：`env`、`command`、`exec`、`nohup`、`timeout`、`nice`、`ionice`、`stdbuf`、`setsid`、`xargs`、`time`、`watch`、`strace`、`ltrace`、`flock`。
6. 识别会再次解析命令的结构：`bash -c` 等 shell 的 `-c`、`su -c`、`eval`、`env -S`、`flock -c`，并递归分析脚本字符串（最大深度 8）。

已知局限（启发式，非沙箱）：

- 不读取脚本文件内容：`bash script.sh`、`./script` 中的 sudo 无法被拦截。
- 经 heredoc 传给 shell 的内容被跳过，以允许写入引用 sudo 的文档；这也可能漏掉 `bash <<EOF` 中的 sudo。
- 动态拼接的命令（变量、`$(...)` 作为命令名、别名/函数）无法静态识别。
- 某些不常见的包装器、解释器（如 `python -c '...sudo...'`、`make`、`npm run`）内部的 sudo 无法识别。
- 远程或容器内命令（`ssh`、`docker exec`）不属于本地拦截范围。

这些局限只影响“防挂起”的覆盖率，不构成权限边界；真正的权限边界始终是 sudoers 与系统认证。

## MCP Server

- 使用 `McpServer` + `StdioServerTransport`。stdout 仅用于 JSON-RPC，诊断信息写 stderr。
- 工具：
  - `sudo_exec`：输入 `command: string[]`、`reason: string`、`timeoutMs?: number`，返回格式化结果文本与 `isError`。工具注解标记为 destructive / open-world。
  - `sudo_status`：只读诊断，返回 sudo 路径、`sudo -n true` 探测结果、缓存状态、凭据来源类型；不返回密码。
- 服务器 instructions 明确要求模型：需要 root 权限时使用 `sudo_exec`，不要在 shell 中运行交互式 sudo，不要重试未知凭据，向用户说明如何配置。
- MCP 模式下 `askpassMode: "auto"`：优先显式 `SUDO_ASKPASS`，否则在存在图形环境与 zenity/kdialog/osascript 时弹出内置桌面密码框，收回密码经 `sudo -S` 认证并在内存中按 `ttlMs` 缓存，与 Pi 保持一致。
- 每次 `sudo_exec` 的最大等待时间为配置的 `timeoutMs`（默认 120 秒），超时终止进程组；桌面弹窗也受此超时约束。
- 并发工具调用由执行器内部队列串行化。

### 内置 askpass helper

`bin/pi-auto-sudo-askpass` 是 `SUDO_ASKPASS` 可执行入口：

- macOS：调用 `/usr/bin/osascript` 显示隐藏输入的对话框，仅把密码写到 stdout。
- Linux：优先 `zenity --password`，其次 `kdialog --password`；zenity 使用 120 秒超时。
- 取消或失败时退出非零且不输出密码；stderr 仅包含错误信息。

## 配置

优先级：默认值 < Pi `autoSudo` 设置 < 环境变量。

| 字段 | 环境变量 | 默认值 | 范围/说明 |
| --- | --- | --- | --- |
| `ttlMs` | `PI_AUTO_SUDO_TTL_MS` | 900000 | 0 到 24 小时 |
| `timeoutMs` | `PI_AUTO_SUDO_TIMEOUT_MS` | 120000 | 1 秒到 30 分钟 |
| `maxOutputBytes` | `PI_AUTO_SUDO_MAX_OUTPUT_BYTES` | 65536 | 1 KiB 到 4 MiB，按 stdout/stderr 各自计算 |
| `confirmWhenCached` | `PI_AUTO_SUDO_CONFIRM_WHEN_CACHED` | false | 仅 Pi |
| `interceptBash` | `PI_AUTO_SUDO_INTERCEPT_BASH` | true | 仅 Pi |
| `autoAskpass` | `PI_AUTO_SUDO_AUTO_ASKPASS` | true | MCP 自动 askpass |

其他环境变量：

- `SUDO_PASSWORD_FILE`、`SUDO_PASSWORD`、`SUDO_ASKPASS`：凭据来源。
- `PI_AUTO_SUDO_SUDO_BIN`：显式指定 sudo 可执行文件路径（测试或非标准安装位置）。

## 输出与进程处理

- `runProcess` 默认 `stdio[0] = "ignore"`，只有密码模式通过管道传入单行密码。
- 输出采集使用有界缓冲：保留前 35% 与后 65%，超出部分以 `…[N bytes omitted]…` 标记。
- 超时或 `AbortSignal` 触发时，POSIX 下对 `-pid` 发送 SIGTERM，宽限期（默认 1500ms）后 SIGKILL；直接终止覆盖不到的子进程不在此范围。
- 子进程以 `detached: true` 启动，形成独立进程组。

## 测试与验证

- `npm test` 使用 Node 内置测试运行器，测试位于 `test/`。
- 使用临时 fake sudo 脚本模拟 NOPASSWD、密码校验、sudo-rs 文案、认证失败、askpass、超时与进程组清理；测试不调用真实 sudo。
- MCP 集成测试通过真实 stdio transport 启动 `src/cli.js mcp`，使用 MCP SDK Client 验证工具列表、调用与错误路径。
- Pi 扩展测试使用 fake Pi API 与 fake TUI context，验证注册、拦截、确认、遮罩输入（不渲染明文）、缓存、`/auto-sudo` 与生命周期清理。
- 发布前建议执行 `npm pack --dry-run` 检查 tarball 内容，并用真实 Pi 加载扩展、用 tarball 安装后的 CLI 运行 `doctor` 与 MCP 冒烟测试。

## 已知取舍

- 不采用 MCP elicitation：Pi 不支持 elicitation，各客户端对敏感输入的处理不一致；MCP 版本通过环境、密码文件或桌面 askpass 获取密码。
- 不自动修改 sudoers 或设置 NOPASSWD。
- 仅对显式配置的外部 `SUDO_ASKPASS` 保持 `sudo -A`（不经过本进程也不缓存）；内置自动桌面弹窗与 Pi TUI 一致，经 `sudo -S` 认证并按 `ttlMs` 缓存在内存中。
- 缓存按进程共享，不跨会话隔离；Pi 通过 session_start/session_shutdown 清空同一扩展实例的缓存。
- 原生 Windows 仅能提供状态与明确的不可用错误。
