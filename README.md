# pi-auto-sudo

让 Pi 以及其他支持 MCP 的 agent 在需要 root 权限时安全地执行命令，避免 `sudo` 卡在密码提示上。

agent 在非交互 shell 中运行 `sudo` 时，命令可能一直等待一个无法输入的密码。pi-auto-sudo 提供两种用法，共用同一套执行规则：

- **Pi 扩展**：提供 `sudo_exec` 工具，并拦截 bash 工具中的交互式 `sudo`。执行前由用户确认；需要密码时在 Pi 的遮罩输入框中输入，密码只保留在内存中。
- **MCP 服务**：为其他支持 MCP 的 harness 提供 `sudo_exec` 与 `sudo_status` 工具。没有可用凭据时立即返回错误，不会等待终端输入。

## 环境要求

- Node.js 22.19 或更高版本
- Linux 或 macOS，已安装并可使用 `sudo`（Windows 请在 WSL 中使用）
- Pi 扩展需要支持扩展与包功能的 Pi 版本
- MCP 桌面密码弹窗：Linux 需要 `zenity` 或 `kdialog`，macOS 使用系统自带的 `osascript`；也可以自行提供 `SUDO_ASKPASS`

## 安装

### 在 Pi 中安装

通过 npm：

```bash
pi install npm:pi-auto-sudo
```

通过 GitHub：

```bash
pi install git:github.com/onprs/Pi-Auto-Sudo
```

安装后重载或重启 Pi。如果其他已安装扩展也提供名为 `sudo_exec` 的工具，请只保留其中一个。

### 在 MCP 客户端中安装

在客户端的 `mcpServers` 配置中加入（Pi 内置 MCP、Claude Desktop、Cursor、Codex 等支持 stdio MCP 的客户端均可使用）：

```json
{
  "mcpServers": {
    "pi-auto-sudo": {
      "command": "npx",
      "args": ["-y", "pi-auto-sudo", "mcp"]
    }
  }
}
```

也可以全局安装后直接启动：

```bash
npm install -g pi-auto-sudo
```

```json
{
  "mcpServers": {
    "pi-auto-sudo": {
      "command": "pi-auto-sudo",
      "args": ["mcp"]
    }
  }
}
```

直接从 GitHub 运行：

```json
{
  "mcpServers": {
    "pi-auto-sudo": {
      "command": "npx",
      "args": ["-y", "github:onprs/Pi-Auto-Sudo", "mcp"]
    }
  }
}
```

### 为 MCP 服务提供 sudo 密码

MCP 服务不会在终端中等待密码，也不会把密码作为工具参数。可以用以下任一方式提供凭据：

1. **密码文件（推荐用于无图形界面的环境）**

   先由用户创建权限为 600 的文件，文件中只放 sudo 密码：

   ```bash
   mkdir -p ~/.config/pi-auto-sudo
   install -m 600 /dev/null ~/.config/pi-auto-sudo/password
   ${EDITOR:-vi} ~/.config/pi-auto-sudo/password
   ```

   然后在 MCP 配置中指定绝对路径：

   ```json
   "env": {
     "SUDO_PASSWORD_FILE": "/home/you/.config/pi-auto-sudo/password"
   }
   ```

   将 `/home/you` 替换为实际家目录。文件对同组用户或其他用户可读时会被拒绝使用；末尾换行会被忽略。

2. **环境变量 `SUDO_PASSWORD`**

   可通过 MCP 配置的 `env` 传入。密码会出现在进程环境和客户端配置中，优先使用密码文件或桌面弹窗。

3. **桌面密码弹窗**

   Linux 安装 `zenity` 或 `kdialog`，macOS 使用内置的 `osascript`。存在图形显示时，MCP 服务会在需要密码时弹出遮罩对话框；输入一次后会在当前进程内存中按 `ttlMs`（默认 15 分钟）缓存，后续调用无需重复输入。设置 `PI_AUTO_SUDO_AUTO_ASKPASS=0` 可关闭自动弹窗；设置 `SUDO_ASKPASS` 可使用自己的 askpass 程序。

4. **sudoers 中的 NOPASSWD 规则**

   已经允许免密执行的命令会直接运行。pi-auto-sudo 不会修改 sudoers。

## 使用

Pi 中由 agent 调用 `sudo_exec`：

```json
{
  "command": ["apt-get", "install", "-y", "ripgrep"],
  "reason": "安装 ripgrep 供后续搜索代码使用"
}
```

- Pi 首次执行前要求确认；在密码缓存有效期内默认跳过后续确认，可将 `confirmWhenCached` 设为 `true` 改为每次都确认。
- 确认弹窗与密码输入框仅显示单行命令摘要与原因摘要，避免超长或多行命令遮挡选项。
- 只有 `sudo -n` 确认当前命令需要密码后，Pi 才会弹出遮罩密码框。
- 密码仅保存在当前进程内存中，默认 15 分钟后过期；`/auto-sudo forget` 可立即清除。
- 命令以 argv 数组直接执行，不经过 shell。需要管道、重定向等 shell 语法时，使用 `["bash", "-lc", "..."]`。
- MCP 客户端提供同名工具 `sudo_exec`，参数一致；`sudo_status` 用于查看 sudo 是否可用以及配置了哪些凭据来源，不返回密码。

## 配置

Pi 的配置位于 `~/.pi/agent/settings.json` 的 `autoSudo` 字段：

```json
{
  "autoSudo": {
    "ttlMs": 900000,
    "timeoutMs": 120000,
    "maxOutputBytes": 65536,
    "confirmWhenCached": false,
    "interceptBash": true,
    "autoAskpass": true
  }
}
```

| 设置 | 默认值 | 环境变量 | 说明 |
| --- | --- | --- | --- |
| `ttlMs` | `900000` | `PI_AUTO_SUDO_TTL_MS` | 内存中缓存密码的有效期（毫秒）；`0` 表示不缓存 |
| `timeoutMs` | `120000` | `PI_AUTO_SUDO_TIMEOUT_MS` | 单次命令超时（毫秒），超时后终止整个 sudo 进程组 |
| `maxOutputBytes` | `65536` | `PI_AUTO_SUDO_MAX_OUTPUT_BYTES` | stdout 与 stderr 各自保留的最大字节数 |
| `confirmWhenCached` | `false` | `PI_AUTO_SUDO_CONFIRM_WHEN_CACHED` | `false` 表示缓存有效期间跳过确认；`true` 表示每次都确认 |
| `interceptBash` | `true` | `PI_AUTO_SUDO_INTERCEPT_BASH` | 拦截 Pi 的 bash 工具中会等待密码的 `sudo` |
| `autoAskpass` | `true` | `PI_AUTO_SUDO_AUTO_ASKPASS` | MCP 模式下没有密码来源时使用桌面 askpass 弹窗 |

环境变量会覆盖配置文件中的同名设置。

Pi 命令：

- `/auto-sudo` 或 `/auto-sudo status`：查看密码缓存状态
- `/auto-sudo forget`：立即清除已缓存的密码

命令行诊断（已全局安装时可省略前缀 `npx -y`；只通过 GitHub 安装时使用 `npx -y github:onprs/Pi-Auto-Sudo`）：

```bash
npx -y pi-auto-sudo doctor
npx -y pi-auto-sudo check -- 'sudo apt update'
```

`doctor` 检查 sudo 路径、是否需要密码以及可用凭据来源，不执行提权命令，也不输出密码。`check` 显示 bash 拦截规则对一条命令的判断结果。

## 安全与限制

- pi-auto-sudo 不修改 sudoers，也不绕过系统权限；命令能否执行由现有的 sudo 策略决定。
- bash 拦截覆盖常见命令调用、包装器、嵌套 shell 与命令替换。脚本文件、动态拼接的命令、经 heredoc 传给 shell 的内容等场景可能无法识别，因此不能替代沙箱。
- 密码缓存只存在于内存中，会在过期、认证失败、`/auto-sudo forget` 以及 Pi 会话开始或结束时清除。
- 已经知道密码时，命令输出中的密码字面量会被替换为 `[redacted]`。
- MCP 模式下，工具调用的确认由 MCP 客户端自身控制；服务负责保证不会因等待密码而卡住。
- 密码不应写入工具参数、命令、`reason` 或 MCP 配置中的命令行参数，这些内容会进入会话记录或进程参数列表。
- 桌面 askpass 依赖图形环境；无图形界面时请使用密码文件或 NOPASSWD。
- 原生 Windows 没有 sudo，请在 WSL 中使用。

## 许可证

MIT
