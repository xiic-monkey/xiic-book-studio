import { describe, expect, it } from "vitest";
import type { Conversation } from "../../types";
import {
  isCurrentConversationProject,
  removeConversationFromOpenTabs,
  selectInitialConversationId,
} from "./conversationSelection";

function conversation(id: number, updated_at: string): Conversation {
  return {
    id,
    project_id: 7,
    title: `会话 ${id}`,
    created_at: "2026-12-01T00:00:00Z",
    updated_at,
    archived_at: null,
    title_generation_attempted: true,
  };
}

describe("selectInitialConversationId", () => {
  it("prefers a stored ID that is still an open tab", () => {
    const open = [
      conversation(2, "2026-12-12T00:00:00Z"),
      conversation(9, "2026-12-10T00:00:00Z"),
    ];

    expect(selectInitialConversationId(open, 9)).toBe(9);
  });

  it("falls back to the most recently active open conversation", () => {
    const open = [
      conversation(2, "2026-12-11T00:00:00Z"),
      conversation(4, "2026-12-13T00:00:00Z"),
      conversation(8, "2026-12-12T00:00:00Z"),
    ];

    expect(selectInitialConversationId(open, 99)).toBe(4);
  });

  it("breaks equal activity timestamps by descending ID", () => {
    const open = [
      conversation(5, "2026-12-13T00:00:00Z"),
      conversation(12, "2026-12-13T00:00:00Z"),
    ];

    expect(selectInitialConversationId(open, null)).toBe(12);
  });

  it("returns null when the project has no open conversations", () => {
    expect(selectInitialConversationId([], null)).toBeNull();
  });
});

describe("isCurrentConversationProject", () => {
  it("rejects a conversation response for a project that is no longer active", () => {
    expect(isCurrentConversationProject(8, 9)).toBe(false);
    expect(isCurrentConversationProject(9, 9)).toBe(true);
    expect(isCurrentConversationProject(null, null)).toBe(true);
  });
});

describe("removeConversationFromOpenTabs", () => {
  it("selects the tab beside an archived current session", () => {
    const open = [
      conversation(3, "2026-12-11T00:00:00Z"),
      conversation(5, "2026-12-12T00:00:00Z"),
      conversation(8, "2026-12-13T00:00:00Z"),
    ];

    expect(removeConversationFromOpenTabs(open, 5, 5)).toEqual({
      openConversations: [open[0], open[2]],
      activeConversationId: 8,
    });
  });

  it("returns an empty selection when the final tab is removed", () => {
    const only = conversation(3, "2026-12-11T00:00:00Z");

    expect(removeConversationFromOpenTabs([only], 3, 3)).toEqual({
      openConversations: [],
      activeConversationId: null,
    });
  });

  it("keeps the current tab when a different tab is removed", () => {
    const open = [conversation(3, "2026-12-11T00:00:00Z"), conversation(5, "2026-12-12T00:00:00Z")];

    expect(removeConversationFromOpenTabs(open, 3, 5).activeConversationId).toBe(5);
  });
});
