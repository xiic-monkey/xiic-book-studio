/*
 * 会话历史的窗口控制。
 *
 * 面板默认只展示最近一小段消息与最近几轮主运行，更早的内容由「加载更早」按需取回。
 * 纯逻辑，无 React、无 IO：和 timeline.ts 一样，可以脱离渲染直接测试。
 */

/** 每次「加载更早」多展示的消息条数。 */
export const HISTORY_MESSAGE_STEP = 12;
/** 消息窗口上限：超出后需要后端分页命令兜底。 */
export const HISTORY_MESSAGE_LIMIT = 120;
/** 每次「加载更早」多重建的主运行轮数。 */
export const HISTORY_RUN_STEP = 4;
/** 主运行窗口上限。 */
export const HISTORY_RUN_LIMIT = 40;

/** 窗口按步长加宽，不越过上限。 */
export function nextHistoryWindow(current: number, step: number, limit: number): number {
  if (!Number.isFinite(current) || current <= 0) return Math.min(limit, step);
  if (step <= 0) return current;
  return Math.min(limit, current + step);
}

/**
 * 还有更早的内容可取吗？
 *
 * `available` 是当前会话已取到的条数，`shown` 是当前窗口展示的条数。
 * 只有池子里确实还有没展示的内容时才算「有更早的」——否则「加载更早」会变成点不动的空按钮。
 */
export function hasEarlierItems(available: number, shown: number): boolean {
  return available > shown;
}
