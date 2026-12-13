import type { Conversation } from "../../types";

export function selectInitialConversationId(
  openConversations: Conversation[],
  storedId: number | null,
): number | null {
  if (storedId != null && openConversations.some((conversation) => conversation.id === storedId)) {
    return storedId;
  }
  return [...openConversations]
    .sort((left, right) => {
      const leftUpdated = Date.parse(left.updated_at);
      const rightUpdated = Date.parse(right.updated_at);
      const leftTime = Number.isFinite(leftUpdated) ? leftUpdated : 0;
      const rightTime = Number.isFinite(rightUpdated) ? rightUpdated : 0;
      return rightTime - leftTime || right.id - left.id;
    })[0]?.id ?? null;
}

export function isCurrentConversationProject(
  requestProjectId: number | null,
  currentProjectId: number | null,
): boolean {
  return requestProjectId === currentProjectId;
}

export function removeConversationFromOpenTabs(
  openConversations: Conversation[],
  removedId: number,
  currentId: number | null,
): { openConversations: Conversation[]; activeConversationId: number | null } {
  const removedIndex = openConversations.findIndex((conversation) => conversation.id === removedId);
  const remaining = openConversations.filter((conversation) => conversation.id !== removedId);
  if (currentId !== removedId) {
    return {
      openConversations: remaining,
      activeConversationId: remaining.some((conversation) => conversation.id === currentId) ? currentId : null,
    };
  }
  const adjacentIndex = Math.min(Math.max(removedIndex, 0), remaining.length - 1);
  return {
    openConversations: remaining,
    activeConversationId: remaining[adjacentIndex]?.id ?? null,
  };
}
