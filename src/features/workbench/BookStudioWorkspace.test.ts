import { describe, expect, it, vi } from "vitest";
import {
  buildChapterAgentPrompt,
  compactAssistantModelName,
  currentPlanPrimaryAction,
  currentPlanStatus,
  chapterProgressLabel,
  formatReviewInstructions,
  foundationStageReadiness,
  isFeedScrolledToBottom,
  isOrchestratorRunActive,
  isTopLevelStreamingRun,
  parseReviewIssues,
  resolveEventConversationId,
  isConversationForeground,
  watchdogCancellationAccepted,
  shouldIgnoreAssistantEnter,
  shouldApplyAgentArtifactToWorkspace,
  parseReviewSummary,
  partialConfirmationNotice,
  scrollFeedToBottom,
  splitThinkingContent,
} from "./BookStudioWorkspace";
import * as workspaceModule from "./BookStudioWorkspace";
import { isCurrentConversationProject, selectInitialConversationId } from "./conversationSelection";

describe("工作区会话项目切换", () => {
  it("忽略已切换项目之前发出的会话列表响应", () => {
    expect(isCurrentConversationProject(7, 8)).toBe(false);
    expect(isCurrentConversationProject(8, 8)).toBe(true);
  });

  it("没有打开的会话时保持空选择，等待用户显式新建", () => {
    expect(selectInitialConversationId([], null)).toBeNull();
  });
});

describe("删除运行中的会话", () => {
  it("先停止该会话所有运行，确认收尾后才删除", async () => {
    const steps: string[] = [];
    let checks = 0;
    const stopAndDelete = workspaceModule.stopAndDeleteConversation;

    expect(typeof stopAndDelete).toBe("function");
    if (typeof stopAndDelete !== "function") return;

    await stopAndDelete(
      async () => {
        checks += 1;
        return checks < 3 ? [41, 42] : [];
      },
      async (runId) => { steps.push(`cancel:${runId}`); },
      async () => { steps.push("delete"); },
      async () => { steps.push("wait"); },
      4,
    );

    expect(steps).toEqual(["cancel:41", "cancel:42", "wait", "delete"]);
  });

  it("任务没有收尾时保留会话，不执行删除", async () => {
    const deleteConversation = vi.fn(async () => {});
    const stopAndDelete = workspaceModule.stopAndDeleteConversation;

    expect(typeof stopAndDelete).toBe("function");
    if (typeof stopAndDelete !== "function") return;

    await expect(stopAndDelete(
      async () => [41],
      async () => {},
      deleteConversation,
      async () => {},
      2,
    )).rejects.toThrow("任务仍在收尾");
    expect(deleteConversation).not.toHaveBeenCalled();
  });
});

describe("Agent 工作区交互边界", () => {
  it("轮询恢复只在任务所属会话显示全局错误", () => {
    expect(isConversationForeground(7, 7)).toBe(true);
    expect(isConversationForeground(8, 7)).toBe(false);
    expect(isConversationForeground(null, 7)).toBe(false);
    expect(isConversationForeground(7, null)).toBe(false);
  });

  it("只有后端确认停止请求后看门狗才释放会话运行锁", () => {
    expect(watchdogCancellationAccepted("cancellation_requested")).toBe(true);
    expect(watchdogCancellationAccepted("cancelled")).toBe(true);
    expect(watchdogCancellationAccepted("running")).toBe(false);
    expect(watchdogCancellationAccepted(null)).toBe(false);
  });

  it("输入法组字期间不发送 Enter", () => {
    expect(shouldIgnoreAssistantEnter({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(shouldIgnoreAssistantEnter({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(shouldIgnoreAssistantEnter({ isComposing: false, keyCode: 13 })).toBe(false);
  });

  it("后台结果只作用于当前会话和当前章节", () => {
    expect(shouldApplyAgentArtifactToWorkspace(1, 1, 11, 11, "workbench")).toBe(true);
    expect(shouldApplyAgentArtifactToWorkspace(1, 2, 11, 11, "workbench")).toBe(false);
    expect(shouldApplyAgentArtifactToWorkspace(1, 1, 12, 11, "workbench")).toBe(false);
    expect(shouldApplyAgentArtifactToWorkspace(1, 1, null, 11, "workbench")).toBe(false);
    expect(shouldApplyAgentArtifactToWorkspace(1, 1, 11, 11, "official")).toBe(false);
  });
});

function workspace(overrides: Record<string, unknown> = {}) {
  return {
    story_bible: null,
    story_bible_review: null,
    canonical_fingerprint: "current",
    canon_entries: [],
    ...overrides,
  } as Parameters<typeof currentPlanStatus>[0];
}

describe("isFeedScrolledToBottom", () => {
  it("treats a feed within the threshold as following the bottom", () => {
    expect(isFeedScrolledToBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 })).toBe(true);
    expect(isFeedScrolledToBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 598 })).toBe(true);
  });

  it("stops following once the reader scrolls away from the bottom", () => {
    expect(isFeedScrolledToBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 100 })).toBe(false);
  });

  it("treats content that does not overflow as at the bottom", () => {
    expect(isFeedScrolledToBottom({ scrollHeight: 400, clientHeight: 400, scrollTop: 0 })).toBe(true);
  });
});

describe("scrollFeedToBottom", () => {
  it("scrolls the feed to its full height with a smooth animation", () => {
    const scrollTo = vi.fn();
    scrollFeedToBottom({ scrollHeight: 1800, scrollTo });
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 1800, behavior: "smooth" });
  });

  it("targets the current height rather than a captured one", () => {
    const scrollTo = vi.fn();
    const feed = { scrollHeight: 500, scrollTo };
    scrollFeedToBottom(feed);
    feed.scrollHeight = 1200;
    scrollFeedToBottom(feed);
    expect(scrollTo).toHaveBeenNthCalledWith(1, { top: 500, behavior: "smooth" });
    expect(scrollTo).toHaveBeenNthCalledWith(2, { top: 1200, behavior: "smooth" });
  });
});

describe("currentPlanStatus", () => {
  it("maps an empty plan to the drafting state", () => {
    expect(currentPlanStatus(workspace())).toEqual({ label: "待完善计划", tone: "draft" });
  });

  it("counts only book-level foundation cards as pending plan material", () => {
    expect(currentPlanStatus(workspace({
      canon_entries: [
        { category: "world", status: "pending_human_approval", source_chapter_id: null },
        { category: "character", status: "pending_human_approval", source_chapter_id: 7 },
      ],
    }))).toEqual({ label: "待确认资料", tone: "draft" });
    expect(currentPlanStatus(workspace({
      canon_entries: [
        { category: "character", status: "pending_human_approval", source_chapter_id: 7 },
      ],
    }))).toEqual({ label: "待完善计划", tone: "draft" });
  });

  it("stops asking for confirmation once every card is adopted", () => {
    expect(currentPlanStatus(workspace({
      canon_entries: [
        { category: "world", status: "approved", source_chapter_id: null },
      ],
    }))).toEqual({ label: "待完善计划", tone: "draft" });
  });

  it("distinguishes review, blocking, and confirmed states", () => {
    const review = {
      canon_fingerprint: "current",
      status: "pending_human_confirmation",
      issues: [],
    };
    expect(currentPlanStatus(workspace({ story_bible: { status: "needs_review" }, story_bible_review: review }))).toEqual({
      label: "待确认审校",
      tone: "awaiting",
    });
    expect(currentPlanStatus(workspace({
      story_bible: { status: "needs_review" },
      story_bible_review: { ...review, issues: [{ severity: "major" }] },
    }))).toEqual({ label: "存在阻断问题", tone: "blocked" });
    expect(currentPlanStatus(workspace({
      story_bible: { status: "confirmed" },
      story_bible_review: { ...review, status: "confirmed" },
    }))).toEqual({ label: "已采用", tone: "confirmed" });
  });
});

describe("foundationStageReadiness", () => {
  it("marks a stage as ready once it has book-level material", () => {
    const stages = foundationStageReadiness({
      canon_entries: [
        { category: "world", status: "pending_human_approval", source_chapter_id: null, content: "火脉残缺者只能做杂役。" },
      ],
      chapter_plans: [],
    });

    expect(stages.map((stage) => [stage.stage, stage.ready, stage.pendingCount])).toEqual([
      ["setting", true, 1],
      ["outline", false, 0],
      ["characters", false, 0],
    ]);
  });

  it("treats chapter plans and outline cards as outline material", () => {
    const stages = foundationStageReadiness({
      canon_entries: [
        { category: "outline", status: "approved", source_chapter_id: null, content: "第一阶段目标。" },
      ],
      chapter_plans: [{ status: "pending_human_approval", content: "第一章计划。" }],
    });

    expect(stages.find((stage) => stage.stage === "outline")?.ready).toBe(true);
    expect(stages.find((stage) => stage.stage === "outline")?.pendingCount).toBe(1);
  });

  it("ignores chapter-derived cards and archived material", () => {
    const stages = foundationStageReadiness({
      canon_entries: [
        { category: "character", status: "approved", source_chapter_id: 7, content: "正文抽出的角色。" },
        { category: "world", status: "archived", source_chapter_id: null, content: "已归档。" },
      ],
      chapter_plans: [{ status: "archived", content: "已归档计划。" }],
    });

    expect(stages.every((stage) => !stage.ready)).toBe(true);
  });
});

describe("currentPlanPrimaryAction", () => {
  it("routes a blocking review to repair instead of attempting confirmation", () => {
    expect(currentPlanPrimaryAction(workspace({
      story_bible: { status: "needs_review" },
      story_bible_review: {
        canon_fingerprint: "current",
        status: "pending_human_confirmation",
        issues: [{ severity: "major" }],
      },
    }))).toEqual({ kind: "repair", label: "在 Agent 中准备修复" });
  });

  it("labels a pending review as the action it performs", () => {
    expect(currentPlanPrimaryAction(workspace({
      story_bible: { status: "needs_review" },
      story_bible_review: {
        canon_fingerprint: "current",
        status: "pending_human_confirmation",
        issues: [],
      },
    }))).toEqual({ kind: "confirm_review", label: "确认审校并采用基准" });
  });

  it("routes incomplete foundations to the first missing stage", () => {
    expect(currentPlanPrimaryAction(workspace())).toEqual({
      kind: "fill_stage",
      stage: "setting",
      label: "补充世界观资料",
    });
  });

  it("routes an existing but stale baseline to consistency review", () => {
    expect(currentPlanPrimaryAction(workspace({
      story_bible: { status: "needs_review" },
      canon_entries: [
        { category: "world", status: "approved", source_chapter_id: null, content: "世界规则" },
        { category: "outline", status: "approved", source_chapter_id: null, content: "故事大纲" },
        { category: "character", status: "approved", source_chapter_id: null, content: "主角" },
      ],
    }))).toEqual({ kind: "run_review", label: "运行一致性审校" });
  });

  it("adopts approved foundation artifacts as stage coverage", () => {
    const stages = foundationStageReadiness({
      canon_entries: [],
      artifacts: [{ id: 14, stage: "characters", chapter_id: null }],
      approvals: [{ artifact_id: 14 }],
    });
    expect(stages.find((stage) => stage.stage === "characters")?.ready).toBe(true);
  });

  it("does not offer another confirmation once the current baseline is adopted", () => {
    expect(currentPlanPrimaryAction(workspace({
      story_bible: { status: "confirmed" },
      story_bible_review: {
        canon_fingerprint: "current",
        status: "confirmed",
        issues: [],
      },
    }))).toEqual({ kind: "none", label: "创作基准已确认" });
  });
});

describe("chapterProgressLabel", () => {
  it("distinguishes a saved candidate from a chapter with no draft", () => {
    expect(chapterProgressLabel({ id: 3, current_artifact_id: null }, [])).toBe("待创作");
    expect(chapterProgressLabel({ id: 3, current_artifact_id: null }, [
      { chapter_id: 3, stage: "draft" },
    ])).toBe("有候选稿");
  });

  it("shows the adopted body before any remaining candidates", () => {
    expect(chapterProgressLabel({ id: 3, current_artifact_id: 19 }, [
      { chapter_id: 3, stage: "revision" },
    ])).toBe("已采用");
  });
});

describe("isOrchestratorRunActive", () => {
  it("reports a run as active while it has no terminal event", () => {
    expect(isOrchestratorRunActive(12, [{ run_id: 12, kind: "started" }], "running")).toBe(true);
  });

  it("reports a run as finished once the timeline carries a terminal event", () => {
    expect(isOrchestratorRunActive(12, [
      { run_id: 12, kind: "started" },
      { run_id: 12, kind: "completed" },
    ], null)).toBe(false);
  });

  it("trusts the run summary when the timeline missed the terminal event", () => {
    // SSE 断连或会话路由丢事件时，时间线可能缺少 completed；
    // 运行摘要的 status 才是权威结果，否则「停止」按钮会一直卡在原地。
    expect(isOrchestratorRunActive(12, [{ run_id: 12, kind: "started" }], "success")).toBe(false);
  });

  it("treats a cancelled or failed run as finished", () => {
    expect(isOrchestratorRunActive(12, [], "cancelled")).toBe(false);
    expect(isOrchestratorRunActive(12, [], "failed")).toBe(false);
  });

  it("is idle without a parent run", () => {
    expect(isOrchestratorRunActive(null, [], null)).toBe(false);
  });
});

describe("partialConfirmationNotice", () => {
  it("reports the adopted cards and the stages that are still missing", () => {
    const notice = partialConfirmationNotice({
      status: "partially_confirmed",
      approved_card_count: 12,
      approved_plan_count: 0,
      story_bible: null,
      review: null,
      blockers: ["缺少大纲基础资料", "缺少角色基础资料"],
      missing_stages: ["outline", "characters"],
    });

    expect(notice).toContain("已采纳 12 张资料卡");
    expect(notice).toContain("大纲");
    expect(notice).toContain("角色");
    expect(notice).not.toContain("世界观");
  });

  it("says the available material is already adopted when nothing new was pending", () => {
    const notice = partialConfirmationNotice({
      status: "partially_confirmed",
      approved_card_count: 0,
      approved_plan_count: 0,
      story_bible: null,
      review: null,
      blockers: ["缺少大纲基础资料", "缺少角色基础资料"],
      missing_stages: ["outline", "characters"],
    });

    expect(notice).toContain("现有阶段资料已全部采纳");
    expect(notice).toContain("大纲、角色");
  });
});

describe("parseReviewIssues", () => {
  it("reads the new summary+issues artifact shape", () => {
    const issues = parseReviewIssues(JSON.stringify({
      summary: "这一章的问题集中在事实越界。",
      issues: [{ issue_type: "事实越界", severity: "major" }],
    }));

    expect(issues).toHaveLength(1);
    expect(issues[0].issue_type).toBe("事实越界");
  });

  it("still reads legacy artifacts that are a bare array", () => {
    const issues = parseReviewIssues(JSON.stringify([
      { issue_type: "节奏拖沓", severity: "minor" },
    ]));

    expect(issues).toHaveLength(1);
    expect(issues[0].issue_type).toBe("节奏拖沓");
  });

  it("returns no issues for content that is not review output", () => {
    expect(parseReviewIssues("随便一段正文")).toEqual([]);
  });
});

describe("parseReviewSummary", () => {
  it("returns the human-readable verdict when present", () => {
    expect(parseReviewSummary(JSON.stringify({
      summary: "先改事实越界。",
      issues: [],
    }))).toBe("先改事实越界。");
  });

  it("returns an empty string for legacy array artifacts", () => {
    expect(parseReviewSummary(JSON.stringify([]))).toBe("");
  });
});

describe("formatReviewInstructions", () => {
  it("turns trial-reading issues into an agent revision prompt", () => {
    const prompt = formatReviewInstructions([{
      issue_type: "节奏拖沓",
      severity: "major",
      location: "第 2 段",
      reason: "冲突推进停滞",
      suggestion: "压缩解释并提前落下动作",
      evidence_quote: "他想了很久",
    }]);

    expect(prompt).toContain("请根据当前候选稿的试读建议进行修订");
    expect(prompt).toContain("[major] 节奏拖沓");
    expect(prompt).toContain("修订建议：压缩解释并提前落下动作");
    expect(prompt).toContain("依据：他想了很久");
  });
});

describe("buildChapterAgentPrompt", () => {
  it("routes a new chapter version through the main Agent conversation", () => {
    expect(buildChapterAgentPrompt("潮痕档案", "第 1 章《雨夜入城》", "draft")).toBe(
      "请由主 Agent 处理《潮痕档案》的第 1 章《雨夜入城》：生成一版新的章节候选版本。请先确认任务类型，再委托对应的专业 Agent 执行。结果必须作为候选版本放入工作区供我确认采用，不要直接替换正文。",
    );
  });

  it("keeps manual instructions in the same main-Agent request", () => {
    expect(buildChapterAgentPrompt("潮痕档案", "第 1 章", "draft", "把结尾停在门打开之前")).toContain(
      "补充要求：把结尾停在门打开之前",
    );
  });
});

describe("splitThinkingContent", () => {
  it("splits the first sentence into the title and the rest into the body", () => {
    const { title, rest } = splitThinkingContent("正在核对角色卡。发现两处时间线问题需要修正。", false);

    expect(title).toBe("正在核对角色卡");
    expect(rest).toBe("发现两处时间线问题需要修正。");
  });

  it("keeps a single-sentence thought as title only", () => {
    const { title, rest } = splitThinkingContent("正在结合工具结果继续分析……", true);

    expect(title).toBe("正在结合工具结果继续分析……");
    expect(rest).toBe("");
  });

  it("falls back to a placeholder title for empty content", () => {
    expect(splitThinkingContent("  ", false).title).toBe("思考摘要");
    expect(splitThinkingContent("  ", true).title).toBe("思考中");
  });
});

describe("compactAssistantModelName", () => {
  it("removes a redundant provider prefix from the composer label", () => {
    expect(compactAssistantModelName("deepseek-v4-pro")).toBe("v4 pro");
  });

  it("keeps custom model names and handles an empty value", () => {
    expect(compactAssistantModelName("local-model_alpha")).toBe("local model alpha");
    expect(compactAssistantModelName("   ")).toBe("");
  });
});

describe("isTopLevelStreamingRun", () => {
  const run = {
    id: 1,
    project_id: 1,
    chapter_id: 2,
    stage: "draft",
    output: "",
    status: "running",
    error: null,
    elapsed_ms: 0,
    created_at: "2026-09-23T00:00:00Z",
    parent_run_id: null,
    run_kind: "legacy",
    task_title: null,
    conversation_id: null,
  };

  it("keeps only root non-orchestrator runs in the central artifact stream", () => {
    expect(isTopLevelStreamingRun(run)).toBe(true);
    expect(isTopLevelStreamingRun({ ...run, parent_run_id: 99, run_kind: "subagent" })).toBe(false);
    expect(isTopLevelStreamingRun({ ...run, run_kind: "orchestrator" })).toBe(false);
  });
});

describe("resolveEventConversationId", () => {
  it("routes a top-level event to the conversation that started the run", () => {
    expect(resolveEventConversationId(
      { run_id: 10, parent_run_id: null },
      { 10: 7 },
      3,
    )).toBe(7);
  });

  it("routes a delegated child event to its parent conversation", () => {
    expect(resolveEventConversationId(
      { run_id: 11, parent_run_id: 10 },
      { 10: 7 },
      3,
    )).toBe(7);
  });

  it("falls back to the active conversation when the run is unknown", () => {
    expect(resolveEventConversationId(
      { run_id: 99, parent_run_id: null },
      {},
      3,
    )).toBe(3);
  });

  it("keeps parallel conversations apart", () => {
    const map = { 10: 7, 20: 8 };
    expect(resolveEventConversationId({ run_id: 10, parent_run_id: null }, map, null)).toBe(7);
    expect(resolveEventConversationId({ run_id: 20, parent_run_id: null }, map, null)).toBe(8);
  });
});
