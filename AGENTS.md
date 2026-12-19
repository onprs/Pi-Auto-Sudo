# pi-auto-sudo 安装指南（面向 Agent）

当用户要求安装、配置或排查 pi-auto-sudo 时，按本指南操作。pi-auto-sudo 为 Pi 和任意支持 stdio MCP 的 harness 提供不会卡在密码提示上的 sudo 执行工具。

## 必须遵守的规则

- 先确认目标 harness 是 Pi 还是其他 MCP 客户端。不确定时询问用户。
- 不要要求用户在聊天中粘贴 sudo 密码，也不要把密码写入命令参数、工具参数、代码、提交、日志或仓库文件。
- 需要密码文件时，给出让用户自行创建和填写文件的命令。密码内容由用户处理。
- 不要在安装或验证阶段运行提权命令，也不要编辑 sudoers 或自行添加 NOPASSWD 规则。
- 不要删除、禁用或修改用户已有的其他扩展、包或配置。发现冲突时先询问用户。
- 不要执行 `npm publish`、`git push` 等发布操作，除非用户明确要求且已提供对应凭据。

## 判断目标 harness

- 用户提到 Pi、`pi install`、Pi 扩展、`/auto-sudo`，或当前会话运行在 Pi 中：使用“Pi 安装步骤”。
- 用户使用 Claude Desktop、Cursor、Codex、OpenCode 或其他 MCP 客户端，或提到 `mcpServers`：使用“MCP 安装步骤”。
- 用户希望两者都安装：分别执行对应步骤，并注意不要在同一 Pi 会话中同时启用两个提供 `sudo_exec` 的扩展。

## Pi 安装步骤

1. 检查前置条件：

   ```bash
   node --version
   pi --version
   ```

   Node.js 需要 22.19 或更高版本。Pi 未安装或版本过旧时，停止操作并告诉用户需要先安装或更新 Pi。

2. 选择安装来源：

   - 默认使用 npm：

     ```bash
     pi install npm:pi-auto-sudo
     ```

   - 用户明确要求从 GitHub 安装，或 npm 安装失败时使用 GitHub：

     ```bash
     pi install git:github.com/onprs/Pi-Auto-Sudo
     ```

3. 检查工具冲突：

   ```bash
   pi list
   ```

   如果已安装其他提供 `sudo_exec` 工具的包（例如 `@pi-archimedes/sudo`），告诉用户两个扩展都会注册 `sudo_exec`，询问保留哪一个。只在用户确认后再移除另一个包。

4. 让用户重载或重启 Pi，然后验证：

   - `pi list` 的输出包含 `pi-auto-sudo`。
   - 在 Pi 中运行 `/auto-sudo status`，应报告当前缓存状态。
   - 可选：检查 `sudo_exec` 是否在 Pi 的可用工具列表中。

   不要为了验证而执行真实的提权命令。

5. 仅在用户要求时修改配置。在 Pi 的 `~/.pi/agent/settings.json` 中添加 `autoSudo` 配置，字段说明见项目 `README.md`。修改前先读取现有文件并保留其他字段。

6. 如果用户是在无交互界面的环境中使用 Pi（例如子 agent 或 RPC），说明这时不会弹出 Pi 的遮罩密码框，需要在启动 Pi 的环境中配置 `SUDO_PASSWORD_FILE`、`SUDO_PASSWORD` 或 `SUDO_ASKPASS`。

## MCP 安装步骤

1. 确认客户端如何添加 stdio MCP 服务。优先使用客户端自带的配置命令或设置界面；无法确定时，询问用户或让用户把下面的配置块加入其 MCP 配置文件。

2. 添加服务配置（npm）：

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

   GitHub 方式：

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

   如果用户已经全局安装，也可以使用 `"command": "pi-auto-sudo", "args": ["mcp"]`。默认优先建议 `npx`，除非用户要求全局安装。

3. 确定凭据方式，按以下顺序与用户确认：

   a. 如果系统的 sudo 已经对这些命令免密（sudoers 中有 NOPASSWD），不需要额外凭据，直接进入验证。

   b. 在带图形界面的 Linux 或 macOS 上，可以保持 `env` 为空。服务在需要密码时会通过 `zenity`、`kdialog` 或 `osascript` 弹出遮罩对话框。提醒用户需要安装相应工具并能访问图形显示。

   c. 无图形界面时，建议使用密码文件。把下面的命令交给用户自行执行，并让用户自行填写密码：

      ```bash
      mkdir -p ~/.config/pi-auto-sudo
      install -m 600 /dev/null ~/.config/pi-auto-sudo/password
      ${EDITOR:-vi} ~/.config/pi-auto-sudo/password
      ```

      然后让用户在 MCP 服务配置的 `env` 中加入绝对路径：

      ```json
      "env": {
        "SUDO_PASSWORD_FILE": "/absolute/path/to/password"
      }
      ```

      不要替用户读取、回显或写入密码文件内容，也不要在聊天中要求用户发送密码。提醒用户：文件权限为 600 时服务才会使用它。

   d. 只有在用户明确接受明文环境变量的风险时，才说明可以在 `env` 中设置 `SUDO_PASSWORD`，并让用户自行填写。不要把该值写进聊天回复或提交到仓库。

   e. 如果用户已有自己的 askpass 程序，可以在 `env` 中设置 `SUDO_ASKPASS` 为其可执行文件路径。

4. 重启或重载 MCP 客户端中的服务，然后验证：

   - 客户端显示 `pi-auto-sudo` 已连接。
   - 工具列表包含 `sudo_exec` 和 `sudo_status`。
   - 调用 `sudo_status`，应返回 sudo 路径、是否需要密码以及已配置的凭据来源，且不包含任何密码。

   不要调用 `sudo_exec` 执行真实的提权命令来“测试”安装。

## 排查

- **MCP 的 `sudo_exec` 返回没有可用凭据**：说明服务不会等待密码，让用户按上面的凭据步骤配置 `SUDO_PASSWORD_FILE`、桌面 askpass、`SUDO_PASSWORD` 或 NOPASSWD。不要改用 bash 直接运行 `sudo`。
- **出现两个 `sudo_exec` 工具**：同一会话启用了多个提供该工具的扩展。询问用户保留哪一个。
- **`SUDO_PASSWORD_FILE` 被拒绝**：让用户执行 `chmod 600 <文件路径>`，并确认文件只包含密码。
- **桌面弹窗没有出现**：确认有图形显示（`DISPLAY` 或 `WAYLAND_DISPLAY`）并安装了 `zenity` 或 `kdialog`；否则改用密码文件。
- **npm 安装失败或找不到包**：检查网络和 npm 配置；如果包尚不可用，改用 GitHub 安装或 `npx -y github:onprs/Pi-Auto-Sudo mcp`。
- **GitHub 安装失败**：确认系统有 `git`。也可以改用 npm 来源。
- **Pi 中找不到 `/auto-sudo`**：让用户重启或重载 Pi，并确认 `pi list` 包含 `pi-auto-sudo`。
- **Windows**：说明原生 Windows 没有 sudo，需要 WSL 或 Linux/macOS 环境。
- **需要查看诊断信息**：运行 `npx -y pi-auto-sudo doctor`（npm 不可用时运行 `npx -y github:onprs/Pi-Auto-Sudo doctor`）。该命令不会执行提权操作，也不会输出密码。
