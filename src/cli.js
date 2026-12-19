#!/usr/bin/env node
import { createRequire } from "node:module";
import { analyzeSudoUsage } from "./core/guard.js";
import { normalizeConfig } from "./core/config.js";
import { SudoExecutor } from "./core/sudo.js";
import { formatStatus } from "./core/format.js";
import { startMcpServer } from "./mcp/server.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");

const HELP = `pi-auto-sudo ${pkg.version}

Usage:
  pi-auto-sudo mcp                     Start the stdio MCP server
  pi-auto-sudo doctor                  Check sudo availability and credential sources
  pi-auto-sudo check -- <command>      Check whether the bash sudo guard would block a command
  pi-auto-sudo --version               Print the version

Pi extension:
  pi install npm:${pkg.name}
  pi install git:github.com/onprs/Pi-Auto-Sudo
`;

function collectCheckCommand(args) {
  let rest = args.slice();
  if (rest[0] === "--") rest = rest.slice(1);
  return rest.join(" ").trim();
}

async function main(argv) {
  const [command, ...rest] = argv;

  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (command === "mcp") {
    await startMcpServer();
    return null;
  }
  if (command === "doctor" || command === "status") {
    const env = process.env;
    const config = normalizeConfig({ env });
    const executor = new SudoExecutor({ env, config, askpassMode: "auto", interactivePrompt: false });
    const status = await executor.status();
    status.version = pkg.version;
    process.stdout.write(`${formatStatus(status)}\n`);
    return 0;
  }
  if (command === "check" || command === "guard") {
    const text = collectCheckCommand(rest);
    if (!text) {
      process.stderr.write("Usage: pi-auto-sudo check -- <command>\n");
      return 2;
    }
    const verdict = analyzeSudoUsage(text);
    if (verdict.blocked) {
      process.stdout.write(`blocked: ${verdict.reason ?? "sudo may wait for a password prompt"}\n`);
      return 2;
    }
    process.stdout.write("allowed\n");
    return 0;
  }

  process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (typeof code === "number") process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`pi-auto-sudo: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  },
);
