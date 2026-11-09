export const AGENT_CURSOR = "bsk/agent-cursor";

export type AgentCursorAction = "move" | "click" | "fill" | "drag" | "wheel";

export interface AgentCursorPoint {
  x: number;
  y: number;
}

export interface AgentCursorMessage {
  type: typeof AGENT_CURSOR;
  sessionId: string;
  sequence: number;
  action: AgentCursorAction;
  x: number;
  y: number;
  durationMs?: number;
  path?: AgentCursorPoint[];
}

const ACTIONS = new Set<AgentCursorAction>(["move", "click", "fill", "drag", "wheel"]);
const MAX_PATH_POINTS = 128;
const MAX_DURATION_MS = 5_000;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isAgentCursorMessage(message: unknown): message is AgentCursorMessage {
  if (typeof message !== "object" || message === null) return false;
  const value = message as Record<string, unknown>;
  if (
    value.type !== AGENT_CURSOR ||
    typeof value.sessionId !== "string" ||
    value.sessionId.length === 0 ||
    !Number.isSafeInteger(value.sequence) ||
    (value.sequence as number) <= 0 ||
    typeof value.action !== "string" ||
    !ACTIONS.has(value.action as AgentCursorAction) ||
    !isFiniteNumber(value.x) ||
    !isFiniteNumber(value.y)
  ) {
    return false;
  }
  if (
    value.durationMs !== undefined &&
    (!isFiniteNumber(value.durationMs) ||
      value.durationMs < 0 ||
      value.durationMs > MAX_DURATION_MS)
  ) {
    return false;
  }
  if (value.path !== undefined) {
    if (
      !Array.isArray(value.path) ||
      value.path.length === 0 ||
      value.path.length > MAX_PATH_POINTS
    ) {
      return false;
    }
    if (
      value.path.some(
        (point) =>
          typeof point !== "object" ||
          point === null ||
          !isFiniteNumber((point as Record<string, unknown>).x) ||
          !isFiniteNumber((point as Record<string, unknown>).y),
      )
    ) {
      return false;
    }
  }
  return true;
}
