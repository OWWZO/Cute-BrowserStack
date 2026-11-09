import { describe, expect, it } from "vitest";
import {
  AGENT_TASK_STATE,
  type AgentTaskStateMessage,
  isAgentTaskStateMessage,
} from "../agent-task-state-bridge";

const valid: AgentTaskStateMessage = {
  type: AGENT_TASK_STATE,
  sessionId: "aa11",
  sequence: 1,
  state: "Clicking element",
};

describe("isAgentTaskStateMessage", () => {
  it("accepts a bounded task state without cursor coordinates", () => {
    expect(isAgentTaskStateMessage(valid)).toBe(true);
  });

  it.each([
    { ...valid, type: "other" },
    { ...valid, sessionId: "" },
    { ...valid, sequence: 0 },
    { ...valid, state: "" },
    { ...valid, state: "   " },
    { ...valid, state: "x".repeat(501) },
    { ...valid, x: 10, y: 20 },
  ])("rejects malformed task state %#", (message) => {
    expect(isAgentTaskStateMessage(message)).toBe(false);
  });
});
