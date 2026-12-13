import { describe, expect, it } from "vitest";
import type { Conversation } from "../../types";
import {
  formatConversationActivity,
  nextConversationTabScrollLeft,
  sortArchivedConversations,
} from "./conversationNavigationHelpers";

function conversation(id: number, updated_at: string): Conversation {
  return {
    id,
    project_id: 4,
    title: `历史 ${id}`,
    created_at: "2026-12-01T00:00:00Z",
    updated_at,
    archived_at: "2026-12-13T00:00:00Z",
    title_generation_attempted: true,
  };
}

describe("sortArchivedConversations", () => {
  it("orders by last interaction descending and then ID descending", () => {
    const oldest = conversation(12, "2026-12-10T00:00:00Z");
    const tieFirst = conversation(8, "2026-12-12T00:00:00Z");
    const newest = conversation(3, "2026-12-13T00:00:00Z");
    const tieSecond = conversation(15, "2026-12-12T00:00:00Z");
    const input = [oldest, tieFirst, newest, tieSecond];

    expect(sortArchivedConversations(input)).toEqual([newest, tieSecond, tieFirst, oldest]);
  });

  it("returns a sorted copy without changing the input array", () => {
    const input = [conversation(2, "2026-12-10T00:00:00Z"), conversation(1, "2026-12-13T00:00:00Z")];
    const before = [...input];

    const sorted = sortArchivedConversations(input);

    expect(sorted).toEqual([input[1], input[0]]);
    expect(sorted).not.toBe(input);
    expect(input).toEqual(before);
  });
});

describe("formatConversationActivity", () => {
  it("shows a compact relative time for recent activity", () => {
    expect(formatConversationActivity("2026-12-13T11:55:00Z", Date.parse("2026-12-13T12:00:00Z"))).toBe("5 分钟前");
    expect(formatConversationActivity("2026-12-13T11:59:40Z", Date.parse("2026-12-13T12:00:00Z"))).toBe("刚刚");
  });
});

describe("nextConversationTabScrollLeft", () => {
  it("uses the scrollport's visible client width when revealing a tab", () => {
    expect(nextConversationTabScrollLeft({
      currentScrollLeft: 0,
      viewportLeft: 991,
      viewportWidth: 213,
      tabLeft: 1267,
      tabRight: 1355,
    })).toBe(151);
  });

  it("brings the selected tab's right edge into view", () => {
    expect(nextConversationTabScrollLeft({
      currentScrollLeft: 0,
      viewportLeft: 991,
      viewportWidth: 213,
      tabLeft: 1267,
      tabRight: 1355,
    })).toBe(151);
  });

  it("does not move a visible tab and can scroll back to an earlier tab", () => {
    expect(nextConversationTabScrollLeft({
      currentScrollLeft: 151,
      viewportLeft: 991,
      viewportWidth: 213,
      tabLeft: 1116,
      tabRight: 1204,
    })).toBe(151);
    expect(nextConversationTabScrollLeft({
      currentScrollLeft: 151,
      viewportLeft: 991,
      viewportWidth: 213,
      tabLeft: 840,
      tabRight: 928,
    })).toBe(0);
  });
});
