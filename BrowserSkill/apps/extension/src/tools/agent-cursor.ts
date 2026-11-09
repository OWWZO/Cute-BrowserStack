import {
  AGENT_CURSOR,
  type AgentCursorAction,
  type AgentCursorMessage,
  type AgentCursorPoint,
  isAgentCursorMessage,
} from "@/lib/agent-cursor-bridge";

export interface AgentCursorPayload extends AgentCursorPoint {
  action: AgentCursorAction;
  durationMs?: number;
  path?: AgentCursorPoint[];
}

export type AgentCursorEmitter = (
  tabId: number,
  sessionId: string,
  payload: AgentCursorPayload,
) => void;

export type AgentCursorSendToTab = (tabId: number, message: AgentCursorMessage) => Promise<unknown>;

const defaultSendToTab: AgentCursorSendToTab = (tabId, message) =>
  chrome.tabs.sendMessage(tabId, message);

/**
 * Visual feedback is deliberately best-effort and never awaited by a browser
 * tool. A missing content script must not change the tool result or latency.
 */
export function createAgentCursorEmitter(
  sendToTab: AgentCursorSendToTab = defaultSendToTab,
): AgentCursorEmitter {
  const sequences = new Map<string, number>();
  return (tabId, sessionId, payload) => {
    const key = `${sessionId}:${tabId}`;
    const message: AgentCursorMessage = {
      type: AGENT_CURSOR,
      sessionId,
      sequence: (sequences.get(key) ?? 0) + 1,
      ...payload,
    };
    sequences.set(key, message.sequence);
    if (!isAgentCursorMessage(message)) return;
    void sendToTab(tabId, message).catch((error) => {
      console.debug("[bsk agent cursor] visual message failed", error);
    });
  };
}
