// MCP stdio server：为任意 MCP 客户端提供 sudo_exec 与 sudo_status。

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { z } from "zod";
import { SudoExecutor } from "../core/sudo.js";
import { normalizeConfig } from "../core/config.js";
import { formatExecutionResult, formatStatus } from "../core/format.js";

const require = createRequire(import.meta.url);
const pkg = require("../../package.json");

export const MCP_UNAVAILABLE_HINT =
  "No non-interactive sudo credential is available, so the command was not run. Configure SUDO_PASSWORD_FILE (recommended) or SUDO_PASSWORD in the MCP server environment, install zenity or kdialog (or configure SUDO_ASKPASS) for a desktop password prompt, or allow the command with NOPASSWD in sudoers. Do not retry with interactive sudo.";

const SERVER_INSTRUCTIONS = [
  "pi-auto-sudo gives MCP clients a non-interactive sudo runner.",
  "Use sudo_exec whenever a command needs root privileges. Pass command as an argv array without a leading sudo, and a short reason.",
  "Never run interactive sudo in a shell, never pipe a password into sudo, and never pass passwords in sudo_exec arguments.",
  "sudo_exec never waits for a terminal password prompt. If it reports that no credential is available, stop and tell the user how to configure one instead of retrying.",
].join(" ");

export function createMcpServer(options = {}) {
  const env = options.env ?? process.env;
  const config = normalizeConfig({ settings: options.config ?? {}, env });
  const executor =
    options.executor ??
    new SudoExecutor({
      env,
      config,
      askpassMode: "auto",
      allowEnvPassword: true,
      allowPasswordFile: true,
      unavailableHint: MCP_UNAVAILABLE_HINT,
      interactivePrompt: false,
    });

  const server = new McpServer(
    { name: "pi-auto-sudo", version: pkg.version, title: "pi-auto-sudo" },
    { instructions: SERVER_INSTRUCTIONS },
  );

  server.registerTool(
    "sudo_exec",
    {
      title: "Run privileged command (sudo)",
      description:
        "Run a command with sudo privileges without waiting for a password prompt. command is an argv array without a leading sudo. Uses an existing sudo ticket or NOPASSWD, a cached credential, configured password sources, or a desktop password prompt; if none is available it fails immediately. Never include passwords in command or reason.",
      inputSchema: {
        command: z.array(z.string()).min(1).describe("Command and arguments as an argv array, without a leading sudo."),
        reason: z
          .string()
          .min(1)
          .max(1000)
          .describe("Short reason shown to the user for running this privileged command."),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(1800000)
          .optional()
          .describe("Optional timeout in milliseconds; defaults to the server configuration."),
      },
      annotations: {
        title: "Run privileged command (sudo)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        const result = await executor.run({
          argv: args.command,
          reason: args.reason,
          timeoutMs: args.timeoutMs,
          cwd: options.cwd ?? process.cwd(),
          signal: extra?.signal,
        });
        return {
          content: [{ type: "text", text: formatExecutionResult(result) }],
          isError: result.status !== "success",
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `pi-auto-sudo: ${message}` }], isError: true };
      }
    },
  );

  server.registerTool(
    "sudo_status",
    {
      title: "Inspect sudo availability",
      description:
        "Report whether sudo is available, whether it currently requires a password, and which non-interactive credential sources are configured. Never returns secrets and never prompts.",
      inputSchema: {},
      annotations: {
        title: "Inspect sudo availability",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const status = await executor.status();
        status.version = pkg.version;
        return { content: [{ type: "text", text: formatStatus(status) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `pi-auto-sudo: ${message}` }], isError: true };
      }
    },
  );

  return { server, executor };
}

export async function startMcpServer(options = {}) {
  const { server } = createMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return { server, transport };
}
