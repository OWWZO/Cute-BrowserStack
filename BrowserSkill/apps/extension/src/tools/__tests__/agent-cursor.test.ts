import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_CURSOR, type AgentCursorMessage } from "@/lib/agent-cursor-bridge";
import { createAgentCursorEmitter } from "../agent-cursor";

afterEach(() => vi.restoreAllMocks());

describe("createAgentCursorEmitter", () => {
  it("sends best-effort messages with monotonic per-session sequences", async () => {
    const send = vi.fn(async (_tabId: number, _message: AgentCursorMessage) => undefined);
    const emit = createAgentCursorEmitter(send);

    expect(emit(4, "aa11", { action: "move", x: 10, y: 20 })).toBeUndefined();
    emit(4, "aa11", { action: "click", x: 30, y: 40 });
    emit(5, "aa11", { action: "wheel", x: 50, y: 60 });
    await Promise.resolve();

    expect(send.mock.calls.map(([, message]) => message)).toEqual([
      {
        type: AGENT_CURSOR,
        sessionId: "aa11",
        sequence: 1,
        action: "move",
        x: 10,
        y: 20,
      },
      {
        type: AGENT_CURSOR,
        sessionId: "aa11",
        sequence: 2,
        action: "click",
        x: 30,
        y: 40,
      },
      {
        type: AGENT_CURSOR,
        sessionId: "aa11",
        sequence: 1,
        action: "wheel",
        x: 50,
        y: 60,
      },
    ]);
  });

  it("does not surface a failed visual send", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const emit = createAgentCursorEmitter(async () => {
      throw new Error("no content script");
    });

    expect(() => emit(4, "aa11", { action: "fill", x: 1, y: 2 })).not.toThrow();
    await Promise.resolve();
    expect(debug).toHaveBeenCalledWith(
      "[bsk agent cursor] visual message failed",
      expect.objectContaining({ message: "no content script" }),
    );
  });
});
