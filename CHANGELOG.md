# Changelog

## [0.1.1] - 2026-12-19

- 将 GitHub 仓库地址统一为 `Pi-Auto-Sudo`，与本地目录大小写一致。

## [0.1.0] - 2026-12-19

- 新增 Pi 扩展：`sudo_exec` 工具、遮罩密码输入、内存密码缓存、bash 交互式 sudo 拦截与 `/auto-sudo` 命令。
- 新增 stdio MCP server：`sudo_exec` 与 `sudo_status` 工具，支持密码文件、环境变量、显式 askpass 与自动桌面 askpass。
- 支持经典 sudo 与 sudo-rs 的认证提示识别。
- 支持在无凭据时立即失败，不等待密码提示。
- 支持超时/取消时终止 sudo 进程组，并对输出中的已知密码进行脱敏。
- 支持 npm 与 GitHub 安装来源。
