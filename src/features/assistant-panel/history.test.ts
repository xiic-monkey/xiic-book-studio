import { describe, expect, it } from "vitest";
import {
  HISTORY_MESSAGE_LIMIT,
  HISTORY_MESSAGE_STEP,
  HISTORY_RUN_LIMIT,
  HISTORY_RUN_STEP,
  hasEarlierItems,
  nextHistoryWindow,
} from "./history";

describe("会话历史的窗口控制", () => {
  it("每次按步长加宽窗口", () => {
    expect(nextHistoryWindow(12, HISTORY_MESSAGE_STEP, HISTORY_MESSAGE_LIMIT)).toBe(24);
    expect(nextHistoryWindow(12, HISTORY_RUN_STEP, HISTORY_RUN_LIMIT)).toBe(16);
  });

  it("窗口不超过上限", () => {
    expect(nextHistoryWindow(HISTORY_MESSAGE_LIMIT, HISTORY_MESSAGE_STEP, HISTORY_MESSAGE_LIMIT))
      .toBe(HISTORY_MESSAGE_LIMIT);
    expect(nextHistoryWindow(HISTORY_RUN_LIMIT, HISTORY_RUN_STEP, HISTORY_RUN_LIMIT))
      .toBe(HISTORY_RUN_LIMIT);
  });

  it("异常窗口值回退到步长", () => {
    expect(nextHistoryWindow(0, HISTORY_MESSAGE_STEP, HISTORY_MESSAGE_LIMIT)).toBe(HISTORY_MESSAGE_STEP);
    expect(nextHistoryWindow(Number.NaN, HISTORY_MESSAGE_STEP, HISTORY_MESSAGE_LIMIT)).toBe(HISTORY_MESSAGE_STEP);
  });

  it("已取到的条数多于窗口时说明还有更早的内容", () => {
    expect(hasEarlierItems(30, 12)).toBe(true);
    expect(hasEarlierItems(12, 12)).toBe(false);
  });
});
