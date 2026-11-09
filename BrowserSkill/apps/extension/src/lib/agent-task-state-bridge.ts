export const AGENT_TASK_STATE = "bsk/agent-task-state";

export interface AgentTaskStateMessage {
  type: typeof AGENT_TASK_STATE;
  sessionId: string;
  sequence: number;
  state: string;
}

const MAX_TASK_STATE_LENGTH = 500;

export function isAgentTaskStateMessage(message: unknown): message is AgentTaskStateMessage {
  if (typeof message !== "object" || message === null) return false;
  const value = message as Record<string, unknown>;
  return (
    value.type === AGENT_TASK_STATE &&
    typeof value.sessionId === "string" &&
    value.sessionId.length > 0 &&
    Number.isSafeInteger(value.sequence) &&
    (value.sequence as number) > 0 &&
    typeof value.state === "string" &&
    value.state.trim().length > 0 &&
    value.state.length <= MAX_TASK_STATE_LENGTH &&
    value.x === undefined &&
    value.y === undefined
  );
}
