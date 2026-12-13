import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ContinuityLibraryPanel } from "./ContinuityLibraryPanel";
import type { ComponentProps } from "react";
import type { Chapter, ProjectWorkspace, StoryEvent, StoryFact } from "../types";

function renderLibrary(detail: ProjectWorkspace | null, focus: ComponentProps<typeof ContinuityLibraryPanel>["focus"] = "events", overrides: Partial<ComponentProps<typeof ContinuityLibraryPanel>> = {}) {
  return renderToStaticMarkup(createElement(ContinuityLibraryPanel, {
    focus,
    detail,
    busy: false,
    status: { approved: 0, succeeded: 0, pending: 0, running: 0, failed: [] },
    participantsByEvent: new Map(),
    entities: [],
    selectedEntity: null,
    currentFacts: [],
    timeline: [],
    onRebuild: vi.fn(),
    onSelectFocus: vi.fn(),
    onSelectEntity: vi.fn(),
    onOpenEntity: vi.fn(),
    onOpenChapter: vi.fn(),
    ...overrides,
  }));
}

describe("章节记忆", () => {
  it("为空库保留四个分类和当前分类的空状态", () => {
    const markup = renderLibrary(null);
    expect(markup).toContain("章节记忆");
    expect(markup).toMatch(/aria-pressed="false"[^>]*>章节交接记忆/);
    expect(markup).toMatch(/aria-pressed="true"[^>]*>事件时间线/);
    expect(markup).toMatch(/aria-pressed="false"[^>]*>角色时间线/);
    expect(markup).toMatch(/aria-pressed="false"[^>]*>物品状态/);
    expect(markup).toContain("暂无事件");
  });

  it("按章序而非数据库 ID 展示事件，并保留原文与出处", () => {
    const first = { id: 20, chapter_no: 1, current_artifact_id: 101 } as Chapter;
    const second = { id: 12, chapter_no: 2, current_artifact_id: 102 } as Chapter;
    const events = [
      { id: 1, title: "发现登记簿", narrative_chapter_id: second.id, source_quote: "第二章引文" },
      { id: 2, title: "广播中断", narrative_chapter_id: first.id, source_quote: "第一章引文" },
    ] as StoryEvent[];
    const markup = renderLibrary({ chapters: [first, second], story_events: events } as ProjectWorkspace);
    expect(markup.indexOf("广播中断")).toBeLessThan(markup.indexOf("发现登记簿"));
    expect(markup).toContain("第一章引文");
    expect(markup.match(/查看正文/g)).toHaveLength(2);
  });

  it("世界观视图把倒叙排在前面，并保留时间未定的事件", () => {
    const chapters = [
      { id: 20, chapter_no: 1, current_artifact_id: 101 },
      { id: 12, chapter_no: 10, current_artifact_id: 102 },
    ] as Chapter[];
    const story_events = [
      { id: 1, title: "入城", narrative_chapter_id: 20, source_quote: "入城原文" },
      { id: 2, title: "拜师", narrative_chapter_id: 12, source_quote: "拜师原文" },
      { id: 3, title: "见旧友", narrative_chapter_id: 20 },
    ] as StoryEvent[];
    const detail = { chapters, story_events } as ProjectWorkspace;
    const markup = renderLibrary(detail, "events", {
      timelineView: "story",
      chronology: {
        status: "ready", approved_chapters: 2, indexed_chapters: 2, error: null,
        sections: [{ ordered: true, order_is_partial: false, entries: [
          { record_key: "event:2", label: "三日前", before: ["event:1"], evidence: null },
          { record_key: "event:1", label: null, before: [], evidence: null },
        ] }],
      },
    });
    expect(markup).toMatch(/aria-pressed="true"[^>]*>世界观时间/);
    expect(markup.indexOf("拜师")).toBeLessThan(markup.indexOf("入城"));
    expect(markup.indexOf("时间未定")).toBeLessThan(markup.indexOf("见旧友"));
    expect(markup).toContain("三日前");
    expect(markup).toContain("第 10 章");
    expect(markup).toContain("拜师原文");
    expect(markup.match(/查看正文/g)).toHaveLength(3);
  });

  it("角色世界观视图保留角色选择和变化，不显示按章序计算的当前状态", () => {
    const entity = { id: 12, kind: "character", name: "陆烬" } as NonNullable<ComponentProps<typeof ContinuityLibraryPanel>["selectedEntity"]>;
    const fact = { id: 20, dimension: "injury", value: "手臂受伤", source_quote: "受伤原文" } as StoryFact;
    const markup = renderLibrary(null, "character-timeline", {
      entities: [entity], selectedEntity: entity, currentFacts: [fact],
      timeline: [{ type: "fact", id: fact.id, chapterId: null, fact }], timelineView: "story",
    });
    expect(markup).toContain("陆烬");
    expect(markup).toContain("受伤原文");
    expect(markup).toContain("时间未定");
    expect(markup).not.toContain('aria-label="当前状态"');
  });

  it("明确标记无法确定完整先后的时间段", () => {
    const story_events = [
      { id: 1, title: "拜师" }, { id: 2, title: "入城" },
    ] as StoryEvent[];
    const markup = renderLibrary({ chapters: [], story_events } as unknown as ProjectWorkspace, "events", {
      timelineView: "story",
      chronology: {
        status: "ready", approved_chapters: 2, indexed_chapters: 2, error: null,
        sections: [{ ordered: true, order_is_partial: true, entries: [
          { record_key: "event:1", label: "景元二年", before: [], evidence: null },
          { record_key: "event:2", label: "景元二年六月", before: [], evidence: null },
        ] }],
      },
    });
    expect(markup).toContain("部分记录先后未定");
    expect(markup).toContain("景元二年六月");
  });

  it("不把互不相关的有序组编号成全局故事顺序", () => {
    const story_events = [
      { id: 1, title: "景元年间入城" }, { id: 2, title: "永安年间离乡" },
    ] as StoryEvent[];
    const markup = renderLibrary({ chapters: [], story_events } as unknown as ProjectWorkspace, "events", {
      timelineView: "story",
      chronology: {
        status: "ready", approved_chapters: 2, indexed_chapters: 2, error: null,
        sections: [
          { ordered: true, order_is_partial: false, entries: [
            { record_key: "event:1", label: "景元二年", before: [], evidence: null },
          ] },
          { ordered: true, order_is_partial: false, entries: [
            { record_key: "event:2", label: "永安三年", before: [], evidence: null },
          ] },
        ],
      },
    });
    expect(markup).toContain("组内表示已确认的先后");
    expect(markup).toContain("不同组之间不代表先后");
    expect(markup).not.toContain("时间段 1");
    expect(markup).not.toContain("时间段 2");
  });

  it("展示章节交接记忆的分项内容与原文出处", () => {
    const chapter = { id: 14, chapter_no: 4, title: "夜雾入谷", current_artifact_id: 62 } as Chapter;
    const markup = renderLibrary({
      chapters: [chapter],
      chapter_memories: [
        {
          chapter_id: 14,
          chapter_no: 4,
          chapter_title: "夜雾入谷",
          source_artifact_id: 62,
          updated_at: "2026-07-17T16:45:15Z",
          summary: { text: "陆烬走进夜雾", evidence_quote: "他走进雾里。" },
          final_scene: null,
          last_action: null,
          state_changes: [{ text: "陆烬把铜炉装进布袋", evidence_quote: "塞进布袋。" }],
          knowledge_changes: [],
          commitments: [],
          open_loops: [{ text: "赵执事下令封炉", evidence_quote: "都闷死在里面。" }],
          immediate_next_intent: null,
          plan_reconciliation: [],
        },
      ],
    } as unknown as ProjectWorkspace, "chapter-memory");

    expect(markup).toContain("章节交接记忆");
    expect(markup).toContain("第 4 章 · 夜雾入谷");    expect(markup).toContain("陆烬走进夜雾");
    expect(markup).toContain("他走进雾里。");
    expect(markup).toContain("未闭合线索");
    expect(markup).toContain("赵执事下令封炉");
    expect(markup).toContain("1 章记忆");
  });
});
