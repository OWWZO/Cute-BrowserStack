import {
  AGENT_TASK_STATE,
  type AgentTaskStateMessage,
  isAgentTaskStateMessage,
} from "@/lib/agent-task-state-bridge";

export interface AgentTaskStatePayload {
  state: string;
}

export type AgentTaskStateEmitter = (
  tabId: number,
  sessionId: string,
  payload: AgentTaskStatePayload,
) => void;

export type AgentTaskStateSendToTab = (
  tabId: number,
  message: AgentTaskStateMessage,
) => Promise<unknown>;

const defaultSendToTab: AgentTaskStateSendToTab = (tabId, message) =>
  chrome.tabs.sendMessage(tabId, message);

/**
 * Task text is independent from cursor movement. Like the cursor channel it is
 * best-effort and must never affect a browser action's result or latency.
 */
export function createAgentTaskStateEmitter(
  sendToTab: AgentTaskStateSendToTab = defaultSendToTab,
): AgentTaskStateEmitter {
  const sequences = new Map<string, number>();
  return (tabId, sessionId, payload) => {
    const key = `${sessionId}:${tabId}`;
    const message: AgentTaskStateMessage = {
      type: AGENT_TASK_STATE,
      sessionId,
      sequence: (sequences.get(key) ?? 0) + 1,
      ...payload,
    };
    sequences.set(key, message.sequence);
    if (!isAgentTaskStateMessage(message)) return;
    void sendToTab(tabId, message).catch((error) => {
      console.debug("[bsk agent task state] visual message failed", error);
    });
  };
}
