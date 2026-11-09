import { describe, expect, it } from "vitest";
import {
  AGENT_CURSOR,
  type AgentCursorMessage,
  isAgentCursorMessage,
} from "../agent-cursor-bridge";

const valid: AgentCursorMessage = {
  type: AGENT_CURSOR,
  sessionId: "aa11",
  sequence: 1,
  action: "click",
  x: 10,
  y: 20,
};

describe("isAgentCursorMessage", () => {
  it("accepts a bounded visual message", () => {
    expect(isAgentCursorMessage(valid)).toBe(true);
    expect(
      isAgentCursorMessage({
        ...valid,
        action: "drag",
        durationMs: 500,
        path: [
          { x: 10, y: 20 },
          { x: 80, y: 90 },
        ],
      }),
    ).toBe(true);
  });

  it.each([
    { ...valid, type: "other" },
    { ...valid, sessionId: "" },
    { ...valid, sequence: 0 },
    { ...valid, action: "scroll" },
    { ...valid, x: Number.NaN },
    { ...valid, y: Number.POSITIVE_INFINITY },
    { ...valid, durationMs: -1 },
    { ...valid, durationMs: 5_001 },
    { ...valid, path: [] },
    { ...valid, path: [{ x: 1, y: Number.NaN }] },
    { ...valid, path: Array.from({ length: 129 }, (_, x) => ({ x, y: 0 })) },
  ])("rejects malformed visual message %#", (message) => {
    expect(isAgentCursorMessage(message)).toBe(false);
  });
});
