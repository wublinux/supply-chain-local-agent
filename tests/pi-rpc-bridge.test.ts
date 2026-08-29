import { describe, expect, it, vi } from "vitest";
// @ts-expect-error The bridge is a runtime-only ESM helper used by the local adapter.
import { RpcEventBridge, summarizeRpcRecord } from "../scripts/pi-rpc-bridge.mjs";

function createBridge(timeout = 30_000) {
  const output: string[] = [];
  const childInput: string[] = [];
  const logs: Array<{ event: string; detail?: string }> = [];
  const bridge = new RpcEventBridge({
    forward: (line: string) => output.push(line),
    sendToChild: (line: string) => childInput.push(line),
    log: (event: string, detail?: string) => logs.push({ event, detail }),
    terminalTimeoutMs: timeout,
  });
  return { bridge, output, childInput, logs };
}

function records(output: string[]) {
  return output
    .join("")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("Pi RPC bridge", () => {
  it("summarizes event metadata without leaking message content", () => {
    const summary = summarizeRpcRecord({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "secret user data" }],
      },
      errorMessage: "503 service busy",
    });

    expect(summary).toMatchObject({ type: "message_end", role: "assistant", stopReason: "stop", errorMessage: "503 service busy" });
    expect(JSON.stringify(summary)).not.toContain("secret user data");
  });

  it("waits for session settlement and emits one compatible terminal event", () => {
    const { bridge, output, logs } = createBridge();
    bridge.handleParentCommand({ type: "prompt", message: "private prompt" });
    const input = [
      { type: "agent_start" },
      { type: "agent_end", willRetry: true, messages: [{ content: "private response" }] },
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100 },
      { type: "auto_retry_end", success: true, attempt: 2 },
      { type: "agent_settled" },
    ].map((event) => `${JSON.stringify(event)}\n`).join("");

    bridge.handleStdoutChunk(Buffer.from(input.slice(0, 17)));
    bridge.handleStdoutChunk(Buffer.from(input.slice(17)));

    expect(records(output).map((event) => event.type)).toEqual([
      "agent_start",
      "auto_retry_start",
      "auto_retry_end",
      "agent_settled",
      "agent_end",
    ]);
    expect(records(output).at(-1)).toMatchObject({ type: "agent_end", willRetry: false, messages: [] });
    expect(logs.some((entry) => entry.event === "rpc_event_suppressed")).toBe(true);
    expect(JSON.stringify(output)).not.toContain("private response");
    expect(JSON.stringify(logs)).not.toContain("private prompt");
  });

  it("resets the stuck turn through a visible error when settlement is missing", () => {
    vi.useFakeTimers();
    try {
      const { bridge, output, childInput, logs } = createBridge(1000);
      bridge.handleParentCommand({ type: "prompt", message: "private prompt" });
      bridge.handleStdoutChunk(`${JSON.stringify({ type: "agent_start" })}\n${JSON.stringify({ type: "agent_end", willRetry: false })}\n`);

      vi.advanceTimersByTime(1000);

      expect(records(output).at(-1)).toMatchObject({ type: "error" });
      expect(JSON.parse(childInput[0])).toEqual({ type: "abort" });
      expect(logs.some((entry) => entry.event === "terminal_watchdog_timeout")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the watchdog from a final assistant message even without agent_end", () => {
    vi.useFakeTimers();
    try {
      const { bridge, output, childInput } = createBridge(1000);
      bridge.handleParentCommand({ type: "prompt", message: "private prompt" });
      bridge.handleStdoutChunk(`${JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] },
      })}\n`);

      vi.advanceTimersByTime(1000);

      expect(records(output).at(-1)).toMatchObject({ type: "error" });
      expect(JSON.parse(childInput[0])).toEqual({ type: "abort" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves non-JSON lines and handles a split UTF-8 JSONL record", () => {
    const { bridge, output } = createBridge();
    const line = `${JSON.stringify({ type: "notice", content: "已连接" })}\n`;
    const bytes = Buffer.from(line);
    bridge.handleStdoutChunk(bytes.subarray(0, bytes.length - 2));
    bridge.handleStdoutChunk(bytes.subarray(bytes.length - 2));
    bridge.handleStdoutChunk("not-json\n");

    expect(records(output.filter((value) => value.trim().startsWith("{"))).map((event) => event.type)).toEqual(["notice"]);
    expect(output.at(-1)).toBe("not-json\n");
  });
});
