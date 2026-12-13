import type { Conversation } from "../../types";

export function nextConversationTabScrollLeft({
  currentScrollLeft,
  viewportLeft,
  viewportWidth,
  tabLeft,
  tabRight,
}: {
  currentScrollLeft: number;
  viewportLeft: number;
  viewportWidth: number;
  tabLeft: number;
  tabRight: number;
}): number {
  const viewportRight = viewportLeft + viewportWidth;
  if (tabLeft < viewportLeft) {
    return Math.max(0, currentScrollLeft + tabLeft - viewportLeft);
  }
  if (tabRight > viewportRight) {
    return currentScrollLeft + tabRight - viewportRight;
  }
  return currentScrollLeft;
}

export function sortArchivedConversations(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort((left, right) => {
    const leftUpdated = Date.parse(left.updated_at);
    const rightUpdated = Date.parse(right.updated_at);
    return rightUpdated - leftUpdated || right.id - left.id;
  });
}

export function formatConversationActivity(updatedAt: string, now = Date.now()): string {
  const timestamp = Date.parse(updatedAt);
  if (!Number.isFinite(timestamp)) return "時間未知";
  const elapsedMinutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (elapsedMinutes < 1) return "刚刚";
  if (elapsedMinutes < 60) return `${elapsedMinutes} 分钟前`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours} 小时前`;
  const elapsedDays = Math.floor(elapsedHours / 24);
  if (elapsedDays < 30) return `${elapsedDays} 天前`;
  return new Date(timestamp).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}
