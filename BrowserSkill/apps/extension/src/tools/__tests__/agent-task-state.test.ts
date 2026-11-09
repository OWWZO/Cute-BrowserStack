import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_TASK_STATE, type AgentTaskStateMessage } from "@/lib/agent-task-state-bridge";
import { createAgentTaskStateEmitter } from "../agent-task-state";

afterEach(() => vi.restoreAllMocks());

describe("createAgentTaskStateEmitter", () => {
  it("sends monotonic task-state messages independently for each tab and session", async () => {
    const send = vi.fn(async (_tabId: number, _message: AgentTaskStateMessage) => undefined);
    const emit = createAgentTaskStateEmitter(send);

    emit(4, "aa11", { state: "Clicking element" });
    emit(4, "aa11", { state: "Waiting for checkout page" });
    emit(5, "aa11", { state: "Clicking element" });
    await Promise.resolve();

    expect(send.mock.calls.map(([, message]) => message)).toEqual([
      {
        type: AGENT_TASK_STATE,
        sessionId: "aa11",
        sequence: 1,
        state: "Clicking element",
      },
      {
        type: AGENT_TASK_STATE,
        sessionId: "aa11",
        sequence: 2,
        state: "Waiting for checkout page",
      },
      {
        type: AGENT_TASK_STATE,
        sessionId: "aa11",
        sequence: 1,
        state: "Clicking element",
      },
    ]);
  });

  it("does not surface a failed visual send", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const emit = createAgentTaskStateEmitter(async () => {
      throw new Error("no content script");
    });

    expect(() => emit(4, "aa11", { state: "Clicking element" })).not.toThrow();
    await Promise.resolve();
    expect(debug).toHaveBeenCalledWith(
      "[bsk agent task state] visual message failed",
      expect.objectContaining({ message: "no content script" }),
    );
  });
});
