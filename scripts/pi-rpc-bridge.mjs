import { StringDecoder } from "node:string_decoder";

const RUN_COMMANDS = new Set(["prompt", "steer", "follow_up"]);
const EVENT_SUMMARY_KEYS = [
  "id",
  "command",
  "success",
  "accepted",
  "willRetry",
  "will_retry",
  "attempt",
  "maxAttempts",
  "delayMs",
  "reason",
  "category",
];
const ERROR_KEYS = ["errorMessage", "error_message", "finalError", "message"];

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function safeText(value, limit = 320) {
  if (typeof value !== "string") return undefined;
  const compact = value.replace(/[\r\n]+/g, " ").trim();
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact;
}

function errorText(value) {
  if (typeof value === "string") return safeText(value);
  const object = record(value);
  if (!object) return undefined;
  for (const key of ["message", "error", "detail"]) {
    const text = safeText(object[key]);
    if (text) return text;
  }
  return undefined;
}

function summarizeScope(value) {
  const scope = record(value);
  if (!scope) return undefined;
  const result = {};
  for (const key of ["kind", "executionId", "turnId", "sessionInstanceId", "sequence"]) {
    if (scope[key] !== undefined) result[key] = scope[key];
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Return safe metadata for an RPC record. Prompt text, tool arguments, message
 * content, and provider payloads are deliberately excluded.
 */
export function summarizeRpcRecord(value) {
  const message = record(value);
  if (!message) return { type: "non_object" };

  const result = { type: typeof message.type === "string" ? message.type : "unknown" };
  for (const key of EVENT_SUMMARY_KEYS) {
    if (message[key] !== undefined && (typeof message[key] !== "object" || message[key] === null)) {
      result[key] = message[key];
    }
  }

  const scope = summarizeScope(message.scope);
  if (scope) result.scope = scope;

  const nestedMessage = record(message.message);
  if (nestedMessage) {
    if (typeof nestedMessage.role === "string") result.role = nestedMessage.role;
    for (const key of ["stopReason", "stop_reason"]) {
      if (typeof nestedMessage[key] === "string") result.stopReason = nestedMessage[key];
    }
  }

  for (const key of ERROR_KEYS) {
    const text = key === "message" && nestedMessage ? undefined : errorText(message[key]);
    if (text) {
      result[key] = text;
      break;
    }
  }
  if (message.error !== undefined && result.error === undefined) {
    const text = errorText(message.error);
    if (text) result.error = text;
  }
  return result;
}

/**
 * Return safe metadata for a parent command. This intentionally omits prompt,
 * bash command, image data, and other user-provided fields.
 */
export function summarizeParentCommand(value) {
  const command = record(value);
  if (!command) return { type: "unknown" };
  const result = { type: typeof command.type === "string" ? command.type : "unknown" };
  for (const key of ["id", "provider", "modelId", "level", "mode", "streamingBehavior", "enabled"]) {
    if (command[key] !== undefined && (typeof command[key] !== "object" || command[key] === null)) {
      result[key] = command[key];
    }
  }
  return result;
}

function isRetrying(value) {
  const message = record(value);
  return message?.willRetry === true || message?.will_retry === true;
}

function isFinalAssistantMessage(value) {
  const message = record(value);
  if (!message || message.role !== "assistant") return false;
  const stopReason = message.stopReason ?? message.stop_reason;
  return typeof stopReason === "string" && !["error", "toolUse", "tool_use"].includes(stopReason);
}

function syntheticAgentEnd() {
  return `${JSON.stringify({ type: "agent_end", messages: [], willRetry: false })}\n`;
}

/**
 * JSONL compatibility bridge for Claudian's Pi adapter.
 *
 * Claudian 2.1.x treats every `agent_end` as the final provider event, while
 * Pi documents it as the end of one low-level run. The bridge suppresses those
 * intermediate events and converts the session-level `agent_settled` event to
 * one final, compatible `agent_end`. This keeps retry/continuation events
 * visible while preventing premature UI finalization.
 */
export class RpcEventBridge {
  constructor({ forward, sendToChild, log = () => {}, terminalTimeoutMs = 30_000 } = {}) {
    if (typeof forward !== "function") throw new TypeError("forward must be a function");
    if (typeof sendToChild !== "function") throw new TypeError("sendToChild must be a function");
    this.forward = forward;
    this.sendToChild = sendToChild;
    this.log = log;
    this.terminalTimeoutMs = Number.isFinite(terminalTimeoutMs) && terminalTimeoutMs > 0
      ? terminalTimeoutMs
      : 30_000;
    this.decoder = new StringDecoder("utf8");
    this.buffer = "";
    this.activeRun = false;
    this.awaitingSettled = false;
    this.syntheticAgentEndSent = false;
    this.watchdog = null;
    this.disposed = false;
  }

  handleParentCommand(command) {
    if (this.disposed) return;
    this.log("parent_command", JSON.stringify(summarizeParentCommand(command)));
    const type = record(command)?.type;
    if (!RUN_COMMANDS.has(type)) return;
    if (!this.activeRun) {
      this.activeRun = true;
      this.syntheticAgentEndSent = false;
    }
  }

  handleStdoutChunk(chunk) {
    if (this.disposed) return;
    this.buffer += this.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    this.consumeCompleteLines();
  }

  flush() {
    if (this.disposed) return;
    this.buffer += this.decoder.end();
    this.consumeCompleteLines();
    if (this.buffer) {
      const remainder = this.buffer;
      this.buffer = "";
      this.handleLine(remainder);
    }
  }

  dispose() {
    this.disposed = true;
    this.clearWatchdog();
    this.buffer = "";
  }

  consumeCompleteLines() {
    let newline;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline + 1);
      this.buffer = this.buffer.slice(newline + 1);
      this.handleLine(line);
    }
  }

  handleLine(line) {
    const text = line.endsWith("\n") ? line.slice(0, -1) : line;
    if (!text.trim()) {
      this.forward(line);
      return;
    }

    let message;
    try {
      message = JSON.parse(text);
    } catch {
      this.forward(line);
      return;
    }
    if (!record(message)) {
      this.forward(line);
      return;
    }

    this.log("rpc_event", JSON.stringify(summarizeRpcRecord(message)));
    switch (message.type) {
      case "agent_start":
        this.activeRun = true;
        this.awaitingSettled = false;
        this.syntheticAgentEndSent = false;
        this.clearWatchdog();
        this.forward(line);
        return;

      case "agent_end":
        this.activeRun = true;
        this.awaitingSettled = true;
        this.scheduleWatchdog();
        this.log("rpc_event_suppressed", JSON.stringify({
          type: "agent_end",
          willRetry: isRetrying(message),
          reason: "wait_for_agent_settled",
        }));
        return;

      case "auto_retry_start":
        this.awaitingSettled = false;
        this.clearWatchdog();
        this.forward(line);
        return;

      case "auto_retry_end":
        if (message.success === true) {
          this.activeRun = true;
          this.awaitingSettled = true;
          this.scheduleWatchdog();
        }
        this.forward(line);
        return;

      case "message_end":
        if (isFinalAssistantMessage(message.message)) {
          this.activeRun = true;
          this.awaitingSettled = true;
          this.scheduleWatchdog();
        }
        this.forward(line);
        return;

      case "turn_end":
        this.activeRun = true;
        this.awaitingSettled = true;
        this.scheduleWatchdog();
        this.forward(line);
        return;

      case "response":
        if (RUN_COMMANDS.has(message.command) && message.success === false) {
          this.activeRun = false;
          this.awaitingSettled = false;
          this.clearWatchdog();
        }
        this.forward(line);
        return;

      case "agent_settled":
        this.clearWatchdog();
        this.forward(line);
        if (this.activeRun && !this.syntheticAgentEndSent) {
          this.forward(syntheticAgentEnd());
          this.syntheticAgentEndSent = true;
          this.log("rpc_event_synthetic", JSON.stringify({
            type: "agent_end",
            source: "agent_settled",
          }));
        }
        this.awaitingSettled = false;
        this.activeRun = false;
        return;

      default:
        this.forward(line);
    }
  }

  handleChildExit() {
    this.clearWatchdog();
  }

  scheduleWatchdog() {
    this.clearWatchdog();
    if (!this.awaitingSettled || this.terminalTimeoutMs <= 0) return;
    this.watchdog = setTimeout(() => this.fireWatchdog(), this.terminalTimeoutMs);
    this.watchdog.unref?.();
  }

  clearWatchdog() {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  fireWatchdog() {
    this.watchdog = null;
    if (this.disposed || !this.activeRun || !this.awaitingSettled || this.syntheticAgentEndSent) return;

    const message = `Pi adapter watchdog: agent_settled was not received within ${this.terminalTimeoutMs}ms after agent_end.`;
    this.log("terminal_watchdog_timeout", JSON.stringify({
      type: "error",
      message,
      action: "abort_child_and_emit_error",
    }));
    try {
      this.sendToChild(`${JSON.stringify({ type: "abort" })}\n`);
      this.log("terminal_watchdog_abort_sent");
    } catch (error) {
      this.log("terminal_watchdog_abort_error", JSON.stringify({
        message: safeText(error instanceof Error ? error.message : String(error)),
      }));
    }
    this.forward(`${JSON.stringify({ type: "error", error: message })}\n`);
    this.syntheticAgentEndSent = true;
    this.activeRun = false;
    this.awaitingSettled = false;
  }
}
