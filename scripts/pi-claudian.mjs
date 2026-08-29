#!/usr/bin/env node

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcEventBridge } from "./pi-rpc-bridge.mjs";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_CLI = process.env.PI_CLAUDIAN_PI_CLI
  ? resolve(process.env.PI_CLAUDIAN_PI_CLI)
  : resolve(
      PROJECT_ROOT,
      "private-data/obsidian-vault/.claudian/runtime/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    );
const NODE_BIN = process.env.PI_CLAUDIAN_NODE_BIN || process.execPath;
const FIXED_PROVIDER = process.env.PI_CLAUDIAN_PROVIDER || "my-relay";
const FIXED_MODEL = process.env.PI_CLAUDIAN_MODEL || "deepseek-v4-flash-0731";
const LOG_FILE = resolve(
  process.env.PI_CLAUDIAN_LOG_FILE || resolve(process.cwd(), ".claudian/logs/pi-adapter.log"),
);

function log(event, detail = "") {
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${event}${detail ? ` ${detail}` : ""}\n`);
  } catch {
    // Diagnostics must never interrupt the RPC bridge.
  }
}
const args = [...process.argv.slice(2)];
if (!args.includes("--approve") && !args.includes("-a") && !args.includes("--no-approve") && !args.includes("-na")) {
  args.push("--approve");
}
const systemPromptIndex = args.indexOf("--system-prompt");
if (systemPromptIndex >= 0) {
  args.splice(systemPromptIndex, 2);
  args.push(
    "--system-prompt",
    "You are a read-only Obsidian knowledge assistant. Answer from vault files, cite relative file paths, and never invent missing facts.",
  );
}
if (!args.includes("--provider")) args.push("--provider", FIXED_PROVIDER);
if (!args.includes("--model")) args.push("--model", FIXED_MODEL);

const passthroughEnv = [
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "LC_ALL",
  "LC_CTYPE", "TZ", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
];
const childEnvironment = Object.fromEntries(
  passthroughEnv.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]]),
);
for (const [name, value] of Object.entries(process.env)) {
  if (name.startsWith("PI_") && value !== undefined) childEnvironment[name] = value;
}

const child = spawn("/bin/zsh", ["-lc", 'exec "$0" "$@"', NODE_BIN, PI_CLI, ...args], {
  cwd: process.cwd(),
  env: childEnvironment,
  stdio: ["pipe", "pipe", "pipe"],
});
log("adapter_start", `pid=${process.pid} child=${child.pid ?? "pending"}`);

const rpcBridge = new RpcEventBridge({
  forward: (line) => process.stdout.write(line),
  sendToChild: (line) => child.stdin.write(line),
  terminalTimeoutMs: Number(process.env.PI_ADAPTER_TERMINAL_TIMEOUT_MS ?? 30_000),
  log,
});

child.stdout.on("data", (chunk) => {
  log("child_stdout", `bytes=${chunk.length}`);
  rpcBridge.handleStdoutChunk(chunk);
});
child.stdout.on("end", () => rpcBridge.flush());
child.stderr.on("data", (chunk) => {
  log("child_stderr", `bytes=${chunk.length}`);
  process.stderr.write(chunk);
});

function writeLocalResponse(response) {
  log("parent_response", JSON.stringify({ id: response.id, command: response.command, success: response.success }));
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function handleParentLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    child.stdin.write(`${line}\n`);
    return;
  }
  rpcBridge.handleParentCommand(message);

  if (message?.type === "set_model" && message.provider === FIXED_PROVIDER && message.modelId === FIXED_MODEL) {
    writeLocalResponse({
      id: message.id,
      type: "response",
      command: "set_model",
      success: true,
      data: { provider: FIXED_PROVIDER, id: FIXED_MODEL },
    });
    return;
  }
  if (message?.type === "set_thinking_level") {
    writeLocalResponse({ id: message.id, type: "response", command: "set_thinking_level", success: true });
    return;
  }
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

let inputBuffer = "";
process.stdin.on("data", (chunk) => {
  inputBuffer += chunk.toString("utf8");
  let newline;
  while ((newline = inputBuffer.indexOf("\n")) >= 0) {
    const line = inputBuffer.slice(0, newline).replace(/\r$/, "");
    inputBuffer = inputBuffer.slice(newline + 1);
    handleParentLine(line);
  }
});
process.stdin.on("end", () => {
  if (inputBuffer) handleParentLine(inputBuffer.replace(/\r$/, ""));
  inputBuffer = "";
  child.stdin.end();
});
child.on("error", (error) => {
  log("child_error", error.message);
  process.stderr.write(`Failed to start Pi: ${error.message}\n`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  rpcBridge.handleChildExit();
  log("child_exit", `code=${String(code)} signal=${String(signal)}`);
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exitCode = code ?? 1;
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
