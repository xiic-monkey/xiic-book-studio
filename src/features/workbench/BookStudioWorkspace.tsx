import {
  AlertCircle,
  AlertTriangle,
  Archive,
  BarChart3,
  BookOpen,
  Check,
  Copy,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Download,
  Eye,
  History,
  Library,
  Loader2,
  Rows3,
  MessageSquare,
  Send,
  SlidersHorizontal,
  Play,
  Plus,
  RefreshCcw,
  Save,
  Search,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import type { ChangeEvent, KeyboardEvent, PointerEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../api";
import { ArtifactDiffPanel } from "../../components/ArtifactDiffPanel";
import { ContinuityLibraryPanel } from "../../components/ContinuityLibraryPanel";
import type { ContinuityLibraryFocus, EntityTimelineEntry, StoryIndexStatus, TimelineView } from "../../components/ContinuityLibraryPanel";
import { KnowledgeSectionCard } from "../../components/KnowledgeSectionCard";
import { Select } from "../../components/Select";
import {
  AssistantChatLoading,
  AssistantNarrationRow,
} from "../agent-runs/ConversationTimelineRows";
import { RunTimeline } from "../assistant-panel/RunTimeline";
import { ConversationNavigation } from "../assistant-panel/ConversationNavigation";
import {
  isCurrentConversationProject,
  removeConversationFromOpenTabs,
  selectInitialConversationId,
} from "./conversationSelection";
import type { AssistantChatItem, AssistantFeedItem, AssistantTimelineItem } from "../assistant-panel/timeline";
import {
  attachPendingProposals,
  backfillTimelineFromSummary,
  buildAssistantTimeline,
  buildChildTimeline,
  groupReadToolItems,
  mergeRunEvents,
  runStatusLabel,
} from "../assistant-panel/timeline";
import type {
  ActionProposal,
  Conversation,
  ActiveAgentRun,
  AiProvider,
  AiSettings,
  Agent,
  AgentMode,
  AgentToolDefinition,
  Artifact,
  CanonIssue,
  ChapterGateReport,
  ChapterSplitPlan,
  Chapter,
  ChapterPlan,
  Foreshadowing,
  CanonEntry,
  LedgerContinuityReport,
  NewProject,
  Project,
  ProjectUpdate,
  ContinuityReport,
  CurrentPlanConfirmationResult,
  ProjectWorkspace,
  QualityReport,
  ReferenceMaterial,
  ReferenceSelection,
  ReferenceTag,
  ReviewIssue,
  RunEvent,
  SaveWritingSkill,
  SaveAiProvider,
  SaveForeshadowingInput,
  SaveCanonEntryInput,
  Stage,
  StoryContextSnippet,
  StoryContextRerankResult,
  StoryArchitectMode,
  StoryEntity,
  StoryEvent,
  StoryEventParticipant,
  StoryFact,
  StoryIndexSource,
  StorySearchStatus,
  WritingSkill,
  PreparedContext,
  AgentRunSummary,
} from "../../types";
import { asStage } from "../../types";
import { NewProjectModal } from "../../components/NewProjectModal";
import { ProjectEditorModal } from "../../components/ProjectEditorModal";
import { SettingsView } from "../../components/SettingsView";
import { DropdownMenu } from "../../components/DropdownMenu";
import { confirmAction } from "../../components/ConfirmDialog";
import { AgentRunInspector } from "../agent-runs/AgentRunInspector";
import { useActionProposals } from "../proposals/useActionProposals";
import { useArtifact } from "./useArtifact";
import { projectWorkspaceQueryKey, useProjectWorkspace } from "./useProjectWorkspace";

const foundationStages: Array<{ id: Stage; label: string; scope: "book" }> = [
  { id: "setting", label: "世界观", scope: "book" },
  { id: "outline", label: "大纲", scope: "book" },
  { id: "characters", label: "角色", scope: "book" },
];

const productionStages: Array<{ id: Stage; label: string; scope: "chapter" }> = [
  { id: "draft", label: "写作", scope: "chapter" },
  { id: "review", label: "试读", scope: "chapter" },
  { id: "revision", label: "修订", scope: "chapter" },
];

const stages = [...foundationStages, ...productionStages];

const bodyStages: string[] = ["revision", "draft"];
const adoptionActionLabel = "确认采用";
const adoptedStatusLabel = "已采用";

type ChapterFlowState = "empty" | "awaiting_review" | "needs_revision" | "ready_to_adopt" | "historical" | "adopted";

type ChapterFlow = {
  state: ChapterFlowState;
  label: string;
  actionLabel: string;
  bodyArtifact: Pick<Artifact, "id" | "project_id" | "chapter_id" | "stage" | "title" | "version" | "status" | "parent_artifact_id" | "created_at"> | null;
  reviewArtifact: Artifact | null;
  reviewIssueCount: number;
};

export function parseReviewIssues(content: string): ReviewIssue[] {
  try {
    const parsed: unknown = JSON.parse(content);
    if (Array.isArray(parsed)) return parsed as ReviewIssue[];
    // 新契约：产物是 { summary, issues }；旧产物是裸数组，两者都要能读。
    if (parsed && typeof parsed === "object") {
      const issues = (parsed as { issues?: unknown }).issues;
      if (Array.isArray(issues)) return issues as ReviewIssue[];
    }
    return [];
  } catch {
    return [];
  }
}

/** 试读产物里的人话总结（新契约才有；旧产物没有总结）。 */
export function parseReviewSummary(content: string): string {
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const summary = (parsed as { summary?: unknown }).summary;
      if (typeof summary === "string") return summary.trim();
    }
  } catch {
    // 旧产物是裸数组，取不到总结。
  }
  return "";
}

function parseReviewLedger(content: string): { ledger_report?: LedgerContinuityReport | null; ledger_status?: string } {
  try {
    const report = JSON.parse(content);
    return report && typeof report === "object" && !Array.isArray(report) ? report : {};
  } catch {
    return {};
  }
}

export function formatReviewInstructions(issues: ReviewIssue[]): string {
  if (issues.length === 0) return "";
  const details = issues.map((issue, index) => {
    const lines = [
      `${index + 1}. [${issue.severity}] ${issue.issue_type}`,
      `位置：${issue.location}`,
      `原因：${issue.reason}`,
      `修订建议：${issue.suggestion}`,
    ];
    if (issue.evidence_quote) lines.push(`依据：${issue.evidence_quote}`);
    if (issue.action_evidence_quote) lines.push(`动作依据：${issue.action_evidence_quote}`);
    return lines.join("\n");
  });
  return [
    "请根据当前候选稿的试读建议进行修订。",
    "优先处理以下问题，其他内容尽量保持不变。请生成新的候选稿，不要直接替换正文。",
    "",
    details.join("\n\n"),
  ].join("\n");
}

export function buildChapterAgentPrompt(
  projectTitle: string,
  chapterLabel: string,
  stage: Extract<Stage, "draft" | "review" | "revision">,
  extraInstruction = "",
  mode: AgentMode = "squad",
) {
  const action = stage === "review"
    ? "提交一轮试读检查"
    : stage === "revision"
      ? "生成一版章节修订候选稿"
      : "生成一版新的章节候选版本";
  // 小队模式由主 Agent 转派专业子 Agent；单智能体模式由它自己完成。
  const lead = mode === "solo"
    ? "请由单智能体处理"
    : "请由主 Agent 处理";
  const handoff = mode === "solo"
    ? "请确认任务类型后自己完成这一步。"
    : "请先确认任务类型，再委托对应的专业 Agent 执行。";
  const prompt = `${lead}《${projectTitle}》的${chapterLabel}：${action}。${handoff}结果必须作为候选版本放入工作区供我确认采用，不要直接替换正文。`;
  const hint = extraInstruction.trim();
  return hint ? `${prompt}\n\n补充要求：${hint}` : prompt;
}

function artifactStageOr(value: string | null | undefined, fallback: Stage): Stage {
  return asStage(value) ?? fallback;
}

const architectModeByStage: Record<"setting" | "outline" | "characters", StoryArchitectMode> = {
  setting: "refine_canon",
  outline: "plan_current_arc",
  characters: "design_characters",
};

const architectModeLabel: Record<StoryArchitectMode, string> = {
  initialize: "初始化创作基准",
  refine_canon: "补充设定",
  plan_current_arc: "细化当前阶段",
  extend_next_arc: "扩展下一阶段",
  design_characters: "补充角色",
};

function artifactStageForArchitectMode(mode: StoryArchitectMode): LibrarySection {
  if (mode === "initialize" || mode === "refine_canon") return "setting";
  if (mode === "plan_current_arc" || mode === "extend_next_arc") return "outline";
  return "characters";
}

function resolveArchitectMode(value: string): StoryArchitectMode {
  return ["initialize", "refine_canon", "plan_current_arc", "extend_next_arc", "design_characters"].includes(value)
    ? value as StoryArchitectMode
    : "refine_canon";
}

const foundationKnowledgeCategories = [
  "world",
  "cultivation",
  "map",
  "faction",
  "taboo",
  "item",
  "rule",
  "outline",
  "chapter_plan",
  "character",
];

function isFoundationCanonEntry(card: Pick<CanonEntry, "category" | "source_chapter_id">) {
  return card.source_chapter_id == null && foundationKnowledgeCategories.includes(card.category);
}

export type FoundationStageKey = "setting" | "outline" | "characters";

const foundationStageLabels: Record<FoundationStageKey, string> = {
  setting: "世界观",
  outline: "大纲",
  characters: "角色",
};

const foundationStageCategories: Record<FoundationStageKey, string[]> = {
  setting: ["world", "cultivation", "map", "faction", "taboo", "item", "rule"],
  outline: ["outline", "chapter_plan"],
  characters: ["character"],
};

export interface FoundationStageReadiness {
  stage: FoundationStageKey;
  label: string;
  ready: boolean;
  pendingCount: number;
}

export type CurrentPlanPrimaryAction =
  | { kind: "repair"; label: string }
  | { kind: "confirm_review"; label: string }
  | { kind: "run_review"; label: string }
  | { kind: "adopt_material"; label: string }
  | { kind: "fill_stage"; stage: FoundationStageKey; label: string }
  | { kind: "establish_baseline"; label: string }
  | { kind: "none"; label: string };

/** 三个基础阶段是否已有可用资料：资料卡按类别归属，章节计划归入大纲。 */
export function foundationStageReadiness(
  workspace: {
    canon_entries: Array<Pick<CanonEntry, "category" | "status" | "source_chapter_id" | "content">>;
    chapter_plans?: Array<Pick<ChapterPlan, "status" | "content">>;
    artifacts?: Array<Pick<Artifact, "id" | "stage" | "chapter_id">>;
    approvals?: Array<Pick<ProjectWorkspace["approvals"][number], "artifact_id">>;
  } | null,
): FoundationStageReadiness[] {
  const usableCards = (workspace?.canon_entries ?? []).filter((card) =>
    card.source_chapter_id == null
    && (card.status === "pending_human_approval" || card.status === "approved")
    && card.content.trim() !== "",
  );
  const usablePlans = (workspace?.chapter_plans ?? []).filter((plan) =>
    (plan.status === "pending_human_approval" || plan.status === "approved")
    && plan.content.trim() !== "",
  );
  return (Object.keys(foundationStageLabels) as FoundationStageKey[]).map((stage) => {
    const stageCards = usableCards.filter((card) => foundationStageCategories[stage].includes(card.category));
    const hasApprovedArtifact = workspace?.artifacts?.some((artifact) =>
      artifact.stage === stage && artifact.chapter_id == null
      && workspace.approvals?.some((approval) => approval.artifact_id === artifact.id),
    );
    return {
      stage,
      label: foundationStageLabels[stage],
      ready: Boolean(hasApprovedArtifact) || stageCards.length > 0 || (stage === "outline" && usablePlans.length > 0),
      pendingCount: stageCards.filter((card) => card.status === "pending_human_approval").length
        + (stage === "outline"
          ? usablePlans.filter((plan) => plan.status === "pending_human_approval").length
          : 0),
    };
  });
}

type CurrentPlanWorkspace = Pick<ProjectWorkspace,
  "story_bible" | "story_bible_review" | "canonical_fingerprint" | "canon_entries"
> & Partial<Pick<ProjectWorkspace, "chapter_plans" | "artifacts" | "approvals" | "story_arcs">>;

export function currentPlanPrimaryAction(
  workspace: CurrentPlanWorkspace | null,
  readiness = foundationStageReadiness(workspace),
): CurrentPlanPrimaryAction {
  const status = currentPlanStatus(workspace);
  if (!workspace) return { kind: "none", label: "" };
  if (status.tone === "blocked") return { kind: "repair", label: "在 Agent 中准备修复" };
  const missingStage = readiness.find((stage) => !stage.ready);
  if (readiness.some((stage) => stage.pendingCount > 0)) {
    return {
      kind: "adopt_material",
      label: missingStage ? "采纳已有待确认资料" : "采纳资料并审校",
    };
  }
  if (status.tone === "awaiting") {
    return { kind: "confirm_review", label: "确认审校并采用基准" };
  }
  if (status.tone === "confirmed") return { kind: "none", label: "创作基准已确认" };
  if (missingStage) {
    return {
      kind: "fill_stage",
      stage: missingStage.stage,
      label: `补充${missingStage.label}资料`,
    };
  }
  if (status.tone === "review") {
    return { kind: "run_review", label: "运行一致性审校" };
  }
  return { kind: "establish_baseline", label: "建立创作基准并审校" };
}

export function foundationStageLabel(stage: string): string {
  return foundationStageLabels[stage as FoundationStageKey] ?? stage;
}

/** 会话流只在读者仍贴底时跟随新内容；上翻后由滚动事件把跟随关掉。 */
export function isFeedScrolledToBottom(
  node: Pick<HTMLElement, "scrollHeight" | "clientHeight" | "scrollTop">,
): boolean {
  return node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
}

/** 贴底跟随：新内容到达时把会话流平滑滚到底部。 */
export function scrollFeedToBottom(
  node: Pick<HTMLElement, "scrollHeight"> & {
    scrollTo(options: ScrollToOptions): void;
  },
): void {
  node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
}

/** 部分采纳是成功而不是错误：已落地的资料要讲清楚，还缺什么也要讲清楚。 */
export function partialConfirmationNotice(result: CurrentPlanConfirmationResult): string {
  const adopted = [
    result.approved_card_count > 0 ? `已采纳 ${result.approved_card_count} 张资料卡` : "",
    result.approved_plan_count > 0 ? `已采纳 ${result.approved_plan_count} 个章节计划` : "",
  ].filter(Boolean).join("，");
  const missing = result.missing_stages.map(foundationStageLabel);
  return `${adopted || "现有阶段资料已全部采纳"}；创作基准仍需补齐：${missing.join("、")}`;
}

export function currentPlanStatus(
  workspace: (Pick<ProjectWorkspace, "story_bible" | "story_bible_review" | "canonical_fingerprint" | "canon_entries"> &
    Partial<Pick<ProjectWorkspace, "chapter_plans">>) | null,
) {
  if (!workspace) return { label: "待打开项目", tone: "idle" };
  const review = workspace.story_bible_review;
  const reviewIsCurrent = Boolean(review && review.canon_fingerprint === workspace.canonical_fingerprint);
  if (reviewIsCurrent && review?.issues.some((issue) => issue.severity === "major")) {
    return { label: "存在阻断问题", tone: "blocked" };
  }
  if (
    reviewIsCurrent
    && review?.status === "confirmed"
    && workspace.story_bible?.status === "confirmed"
  ) {
    return { label: adoptedStatusLabel, tone: "confirmed" };
  }
  if (reviewIsCurrent && review?.status === "pending_human_confirmation") {
    return { label: "待确认审校", tone: "awaiting" };
  }
  if (workspace.story_bible?.status === "confirmed" || workspace.story_bible?.status === "needs_review" || review) {
    return { label: "待审校", tone: "review" };
  }
  const hasFoundationCards = workspace.canon_entries.some((card) =>
    card.status === "pending_human_approval"
    && isFoundationCanonEntry(card),
  );
  const hasChapterPlans = (workspace.chapter_plans ?? []).some((plan) => plan.status === "pending_human_approval");
  return { label: hasFoundationCards || hasChapterPlans ? "待确认资料" : "待完善计划", tone: "draft" };
}

const defaultProject: NewProject = {
  title: "未命名小说",
  genre: "都市异能",
  target_words: 300000,
  premise: "一个被低估的人在危机中获得改变命运的机会。",
};

const defaultSettings: AiSettings = {
  base_url: "https://api.deepseek.com",
  model: "deepseek-v4-pro",
  temperature: 0.75,
  thinking_enabled: false,
  thinking_level: "off",
  has_api_key: false,
};

type ViewMode = "main" | "settings";
type ContentSurface = "official" | "workbench";
type MainSurface = ContentSurface | "plan" | "library";
type LibrarySection = "setting" | "outline" | "characters";
type PlanFocus = LibrarySection | "foreshadowing";

const planFocusMeta: Record<PlanFocus, { group: string; title: string; description: string }> = {
  setting: {
    group: "创作计划",
    title: "世界观",
    description: "维护故事发生所依赖的世界规则、地点与重要设定。",
  },
  outline: {
    group: "创作计划",
    title: "大纲",
    description: "安排故事阶段与章节任务，确认下一步要写什么。",
  },
  characters: {
    group: "创作计划",
    title: "角色",
    description: "维护角色目标、关系与创作阶段需要遵守的基准。",
  },
  foreshadowing: {
    group: "主动维护",
    title: "伏笔账本",
    description: "登记、跟进并回收创作者主动维护的线索与承诺。",
  },
};
type SettingsCategory = "ai" | "agents" | "skills" | "editor" | "data" | "appearance";
type AssistantMessageOptions = {
  sourceArtifactId?: number | null;
  stage?: Stage;
  lockedChapterId?: number;
  storyArchitectMode?: StoryArchitectMode | null;
  referenceSelection?: ReferenceSelection | null;
};
type AssistantChatMessage = { id: string; role: "user" | "assistant"; content: string; order: number };

/**
 * 一个会话的运行时状态。
 *
 * 多会话并行：每个会话各自持有消息历史、输入草稿、主 Agent 运行与子任务选择，
 * 切换会话不丢状态，不同会话可以同时在跑。
 */
type ConversationRuntime = {
  draft: string;
  revisionTarget: { chapterId: number; reportId: number } | null;
  messages: AssistantChatMessage[];
  historyCutoff: number | null;
  timelineEvents: RunEvent[];
  parentRunId: number | null;
  cancellationRequested: boolean;
  streamingRun: ActiveAgentRun | null;
  lastAgentRun: AgentRunSummary | null;
  selectedSubagentRunId: number | null;
  advancedOpen: boolean;
};

function emptyConversationRuntime(): ConversationRuntime {
  return {
    draft: "",
    revisionTarget: null,
    messages: [],
    historyCutoff: null,
    timelineEvents: [],
    parentRunId: null,
    cancellationRequested: false,
    streamingRun: null,
    lastAgentRun: null,
    selectedSubagentRunId: null,
    advancedOpen: false,
  };
}

const ASSISTANT_PANEL_WIDTH_STORAGE_KEY = "book-studio.agent-panel-width";
const ASSISTANT_PANEL_DEFAULT_WIDTH = 360;
const ASSISTANT_PANEL_MIN_WIDTH = 300;
const ASSISTANT_PANEL_MAX_WIDTH = 520;
const AGENT_MODE_STORAGE_KEY = "book-studio.agent-mode";
const MAX_REFERENCE_FILE_BYTES = 20 * 1024 * 1024;

/** 记住上次选的运行模式；认不出来的值一律按小队模式处理。 */
function readAgentMode(): AgentMode {
  try {
    return window.localStorage.getItem(AGENT_MODE_STORAGE_KEY) === "solo" ? "solo" : "squad";
  } catch {
    return "squad";
  }
}

function decodeReferenceText(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const utf8 = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gb18030").decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return utf8;
  }
}

function referenceTagLabel(tag: ReferenceTag) {
  return tag === "style" ? "文风" : "结构/内容";
}

function clampAssistantPanelWidth(width: number) {
  return Math.min(ASSISTANT_PANEL_MAX_WIDTH, Math.max(ASSISTANT_PANEL_MIN_WIDTH, width));
}

// 工具中文名统一维护在 agent-runs/toolLabels.ts（与 src-tauri/src/agent_tools.rs 的 definitions 对齐，
// 含历史运行遗留的 tool_key，如 create_knowledge_card）。

export function isTopLevelStreamingRun(run: ActiveAgentRun | null | undefined) {
  return Boolean(run && run.parent_run_id == null && run.run_kind !== "orchestrator");
}

/**
 * 事件归属的会话（多会话并行）。
 *
 * 子任务事件继承父运行所在的会话；顶层事件属于它自己的运行。
 * 运行归属未知时回落到当前会话，保证事件不会凭空消失。
 */
export function resolveEventConversationId(
  event: { run_id: number; parent_run_id: number | null; conversation_id?: number | null },
  runConversations: Record<number, number>,
  fallbackConversationId: number | null,
): number | null {
  return event.conversation_id ?? runConversations[event.parent_run_id ?? event.run_id] ?? fallbackConversationId;
}

export function shouldIgnoreAssistantEnter(event: { isComposing?: boolean; keyCode?: number }) {
  return Boolean(event.isComposing || event.keyCode === 229);
}

export function isConversationForeground(activeConversationId: number | null, conversationId: number | null) {
  return conversationId != null && activeConversationId === conversationId;
}

export function watchdogCancellationAccepted(status: string | null | undefined) {
  return status === "cancellation_requested" || status === "cancelled";
}

export async function stopAndDeleteConversation(
  listActiveRunIds: () => Promise<number[]>,
  cancelRun: (runId: number) => Promise<unknown>,
  deleteConversation: () => Promise<void>,
  wait: (milliseconds: number) => Promise<unknown> = (milliseconds) =>
    new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds)),
  maxChecks = 180,
) {
  const activeRunIds = await listActiveRunIds();
  if (activeRunIds.length === 0) return deleteConversation();

  await Promise.all(activeRunIds.map(cancelRun));
  for (let check = 0; check < maxChecks; check += 1) {
    if ((await listActiveRunIds()).length === 0) return deleteConversation();
    if (check + 1 < maxChecks) await wait(500);
  }
  throw new Error("会话中的 Agent 任务仍在收尾，请稍后重试删除");
}

/** 往时间线追加一条运行事件；同一条事件重复到达时只算一次。 */
export function appendRunEvent(current: RunEvent[], event: RunEvent) {
  if (current.some((item) => item.run_id === event.run_id && item.sequence === event.sequence)) {
    return current;
  }
  return [...current, event];
}

export function shouldApplyAgentArtifactToWorkspace(
  activeConversationId: number | null,
  eventConversationId: number | null,
  selectedChapterId: number | null,
  eventChapterId: number | null,
  surface: MainSurface,
) {
  return surface === "workbench"
    && activeConversationId != null
    && activeConversationId === eventConversationId
    && selectedChapterId != null
    && eventChapterId != null
    && selectedChapterId === eventChapterId;
}

export function splitThinkingContent(content: string, active: boolean) {
  const trimmed = content.trim();
  const first = trimmed.split(/\n|。|！|？/)[0]?.trim() ?? "";
  const title = first.length > 52 ? `${first.slice(0, 52)}…` : first;
  const rest = first && trimmed.length > first.length
    ? trimmed.slice(first.length).replace(/^[。！？\n]+/, "")
    : "";
  return { title: title || (active ? "思考中" : "思考摘要"), rest };
}

export function compactAssistantModelName(model: string) {
  const trimmed = model.trim();
  const withoutProvider = trimmed.replace(/^(?:deepseek|qwen|openai|anthropic|google|mistral)[-_\/]+/i, "");
  return withoutProvider.replace(/[-_\/]+/g, " ") || trimmed;
}

function assistantMessageKey(role: string, content: string) {
  return `${role}:${content.trim()}`;
}

function outlineTextSummary(content: string, fallback: string) {
  const line = content
    .split("\n")
    .map((value) => value.replace(/^#{1,6}\s*/, "").replace(/^[-*]\s*/, "").trim())
    .find((value) => value.length >= 18 && !/^【[^】]+】$/.test(value));
  if (!line) return fallback;
  return line.length > 150 ? `${line.slice(0, 150)}…` : line;
}

function resolveChapterBody(detail: ProjectWorkspace | null, chapter: Chapter | null) {
  if (!detail || !chapter) return null;
  const currentBody = detail.artifacts.find((artifact) => artifact.id === chapter.current_artifact_id);
  if (currentBody) return currentBody;

  const chapterBodies = detail.artifacts
    .filter((artifact) => artifact.chapter_id === chapter.id)
    .filter((artifact) => bodyStages.includes(artifact.stage))
    .sort((a, b) => {
      const approvalDelta = Number(b.status === "approved") - Number(a.status === "approved");
      if (approvalDelta !== 0) return approvalDelta;
      const stageDelta = bodyStages.indexOf(a.stage) - bodyStages.indexOf(b.stage);
      if (stageDelta !== 0) return stageDelta;
      return b.version - a.version;
    });

  return chapterBodies[0] ?? null;
}

export function chapterProgressLabel(
  chapter: Pick<Chapter, "id" | "current_artifact_id">,
  artifacts: Array<Pick<Artifact, "chapter_id" | "stage">>,
) {
  if (chapter.current_artifact_id != null) return adoptedStatusLabel;
  return artifacts.some((artifact) => artifact.chapter_id === chapter.id && bodyStages.includes(artifact.stage))
    ? "有候选稿"
    : "待创作";
}

/**
 * 主 Agent 是否仍在运行 —— 决定右下角显示「停止」还是「发送」。
 *
 * 判定不能只看时间线：时间线事件可能因为 SSE 断连或会话路由丢事件而缺失，
 * 但运行摘要里的 status 才是权威结果。因此两个来源都认终态才判定为已结束。
 */
export function isOrchestratorRunActive(
  parentRunId: number | null,
  timelineEvents: Array<Pick<RunEvent, "run_id" | "kind">>,
  runStatus: string | null | undefined,
) {
  if (parentRunId == null) return false;
  if (runStatus && ["success", "failed", "cancelled"].includes(runStatus)) return false;
  return !timelineEvents.some(
    (event) => event.run_id === parentRunId && ["completed", "failed", "cancelled"].includes(event.kind),
  );
}

export function BookStudioWorkspace() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(null);
  const queryClient = useQueryClient();
  const projectWorkspaceQuery = useProjectWorkspace(selectedProjectId);
  const detail = projectWorkspaceQuery.data ?? null;
  const planStages = foundationStageReadiness(detail);
  const planAction = currentPlanPrimaryAction(detail, planStages);
  const planStatus = currentPlanStatus(detail);
  const planReview = detail?.story_bible_review;
  const reviewIsStale = Boolean(planReview && planReview.canon_fingerprint !== detail?.canonical_fingerprint);
  const planBlockers = planStatus.tone === "blocked"
    ? planReview?.issues.filter((issue) => issue.severity === "major") ?? []
    : [];
  const planStatusLabel = {
    repair: "需修复后才能写作",
    confirm_review: "待确认审校",
    run_review: "待审校",
    adopt_material: "资料待采纳",
    fill_stage: "资料待补齐",
    establish_baseline: "待建立基准",
    none: "可开始写作",
  }[planAction.kind];
  const planStatusTone = planAction.kind === "adopt_material" ? "awaiting" : planStatus.tone;
  const [selectedChapterId, setSelectedChapterId] = useState<number | null>(null);
  const [selectedStage, setSelectedStage] = useState<Stage>("setting");
  const [selectedArtifactId, setSelectedArtifactId] = useState<number | null>(null);
  const [explicitArchitectSourceId, setExplicitArchitectSourceId] = useState<number | null>(null);
  const [newProject, setNewProject] = useState<NewProject>(defaultProject);
  const [projectDraft, setProjectDraft] = useState<ProjectUpdate | null>(null);
  const [settings, setSettings] = useState<AiSettings>(defaultSettings);
  const [providers, setProviders] = useState<AiProvider[]>([]);
  const [agentCatalog, setAgentCatalog] = useState<Agent[]>([]);
  const [agentTools, setAgentTools] = useState<AgentToolDefinition[]>([]);
  const [storySearchStatus, setStorySearchStatus] = useState<StorySearchStatus | null>(null);
  const [writingSkills, setWritingSkills] = useState<WritingSkill[]>([]);
  const [apiKey, setApiKey] = useState("");
  // ---------- 多会话并行 ----------
  // 一本书可以有多个会话标签，每个会话有独立的消息历史、输入草稿和主 Agent 运行，
  // 不同会话可以同时跑，互不阻塞。
  const [activeConversations, setActiveConversations] = useState<Conversation[]>([]);
  const [archivedConversations, setArchivedConversations] = useState<Conversation[]>([]);
  const [deletingConversationIds, setDeletingConversationIds] = useState<number[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<number | null>(null);
  const [assistantPanelView, setAssistantPanelView] = useState<"chat" | "history">("chat");
  const [conversationRuntimes, setConversationRuntimes] = useState<Record<number, ConversationRuntime>>({});
  const [cancellingChildRunIds, setCancellingChildRunIds] = useState<number[]>([]);
  const [delegatedRunEvents, setDelegatedRunEvents] = useState<Record<number, RunEvent[]>>({});
  const [runSummariesById, setRunSummariesById] = useState<Record<number, AgentRunSummary>>({});
  const [versionDrawerOpen, setVersionDrawerOpen] = useState(false);
  const [qualityReport, setQualityReport] = useState<QualityReport | null>(null);
  const [continuityReport, setContinuityReport] = useState<ContinuityReport | null>(null);
  const [chapterGateReport, setChapterGateReport] = useState<ChapterGateReport | null>(null);
  const [chapterSplitPlan, setChapterSplitPlan] = useState<ChapterSplitPlan | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 提示分级：info=普通回执，warn=卡点提示（用户动作被拦下），error=执行失败。
  // 卡点必须用红色，否则用户会把「上一条还在跑」当成正常回执继续干等。
  const [noticeLevel, setNoticeLevel] = useState<"info" | "warn">("info");
  const [error, setError] = useState<string | null>(null);
  const [bookMenuOpen, setBookMenuOpen] = useState(false);
  const [contextQuery, setContextQuery] = useState("");
  const [contextSnippets, setContextSnippets] = useState<StoryContextSnippet[]>([]);
  const [contextRerank, setContextRerank] = useState<StoryContextRerankResult | null>(null);
  const [contextPreview, setContextPreview] = useState<PreparedContext | null>(null);
  const [referenceMaterials, setReferenceMaterials] = useState<ReferenceMaterial[]>([]);
  const [referenceSelections, setReferenceSelections] = useState<Record<string, ReferenceSelection>>({});
  const {
    proposals: actionProposals,
    error: actionProposalError,
    merge: mergeActionProposals,
    invalidate: invalidateActionProposals,
  } = useActionProposals(selectedProjectId);

  const [viewMode, setViewMode] = useState<ViewMode>("main");
  const [mainSurface, setMainSurface] = useState<MainSurface>("official");
  const [libraryOriginSurface, setLibraryOriginSurface] = useState<ContentSurface>("official");
  const [librarySection, setLibrarySection] = useState<LibrarySection>("setting");
  const [libraryFocus, setLibraryFocus] = useState<PlanFocus>("setting");
  const [libraryMode, setLibraryMode] = useState<ContentSurface>("workbench");
  const [memoryFocus, setMemoryFocus] = useState<ContinuityLibraryFocus>("events");
  const [timelineViews, setTimelineViews] = useState<Record<"events" | "character-timeline", TimelineView>>({ events: "chapter", "character-timeline": "chapter" });
  const [selectedLibraryEntityId, setSelectedLibraryEntityId] = useState<number | null>(null);
  const [showKnowledgeComposer, setShowKnowledgeComposer] = useState(false);
  const [knowledgeTitle, setKnowledgeTitle] = useState("");
  const [knowledgeContent, setKnowledgeContent] = useState("");
  const [knowledgeCategory, setKnowledgeCategory] = useState("world");
  const [editingCanonEntryId, setEditingCanonEntryId] = useState<number | null>(null);
  const [showChapterPlanComposer, setShowChapterPlanComposer] = useState(false);
  const [editingChapterPlanId, setEditingChapterPlanId] = useState<number | null>(null);
  const [chapterPlanNo, setChapterPlanNo] = useState(1);
  const [chapterPlanTitle, setChapterPlanTitle] = useState("");
  const [chapterPlanContent, setChapterPlanContent] = useState("");
  const [showForeshadowingComposer, setShowForeshadowingComposer] = useState(false);
  const [foreshadowingTitle, setForeshadowingTitle] = useState("");
  const [foreshadowingContent, setForeshadowingContent] = useState("");
  const [foreshadowingPayoffNote, setForeshadowingPayoffNote] = useState("");
  const [foreshadowingPayoffChapterId, setForeshadowingPayoffChapterId] = useState<number | null>(null);
  const [editingForeshadowingId, setEditingForeshadowingId] = useState<number | null>(null);
  const [showNewProjectModal, setShowNewProjectModal] = useState(false);
  const [showProjectEditor, setShowProjectEditor] = useState(false);
  const [projectPendingDeletion, setProjectPendingDeletion] = useState<Project | null>(null);
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategory>("ai");
  const [, startViewTransition] = useTransition();
  const [chapterDraft, setChapterDraft] = useState("");
  const [compareArtifactId, setCompareArtifactId] = useState<number | null>(null);
  const [assistantPanelWidth, setAssistantPanelWidth] = useState(() => {
    if (typeof window === "undefined") return ASSISTANT_PANEL_DEFAULT_WIDTH;
    const raw = window.localStorage.getItem(ASSISTANT_PANEL_WIDTH_STORAGE_KEY);
    const parsed = Number(raw);
    return Number.isFinite(parsed)
      ? clampAssistantPanelWidth(parsed)
      : ASSISTANT_PANEL_DEFAULT_WIDTH;
  });
  const [assistantPanelResizing, setAssistantPanelResizing] = useState(false);
  // 小队模式 / 单智能体模式：全局一个模式，所有书和会话统一。
  const [agentMode, setAgentMode] = useState<AgentMode>(readAgentMode);
  const activeProjectRequestRef = useRef<number | null>(null);
  const activeAgentRunIdRef = useRef<number | null>(null);
  // 运行 → 会话。事件流里没有会话字段，靠这张表把事件路由回发起它的会话。
  const runConversationRef = useRef<Record<number, number>>({});
  // 当前会话的 ref：事件回调不随会话切换重建，用 ref 才能拿到最新值。
  const activeConversationIdRef = useRef<number | null>(null);
  const assistantPanelViewRef = useRef<"chat" | "history">("chat");
  const selectedChapterIdRef = useRef<number | null>(null);
  const mainSurfaceRef = useRef<MainSurface>(mainSurface);
  const viewModeRef = useRef<ViewMode>(viewMode);
  const creatingConversationRef = useRef(false);
  const deletingConversationIdsRef = useRef(new Set<number>());
  const referenceFileInputRef = useRef<HTMLInputElement | null>(null);
  const assistantInputRef = useRef<HTMLTextAreaElement | null>(null);
  const assistantFeedRef = useRef<HTMLDivElement | null>(null);
  const assistantStickToBottomRef = useRef(true);
  const mainFeedScrollTopRef = useRef<number | null>(null);
  const assistantPanelRef = useRef<HTMLElement | null>(null);
  const bookMenuRef = useRef<HTMLDivElement | null>(null);
  const chapterArtifactSelectionsRef = useRef(new Map<string, number>());

  useEffect(() => {
    if (mainSurface !== "workbench" || selectedProjectId == null || selectedChapterId == null || selectedArtifactId == null) return;
    const artifact = detail?.artifacts.find((item) => item.id === selectedArtifactId);
    if (artifact?.chapter_id === selectedChapterId) {
      chapterArtifactSelectionsRef.current.set(`${selectedProjectId}:${selectedChapterId}`, selectedArtifactId);
    }
  }, [detail, mainSurface, selectedProjectId, selectedChapterId, selectedArtifactId]);

  useEffect(() => {
    selectedChapterIdRef.current = selectedChapterId;
    mainSurfaceRef.current = mainSurface;
    viewModeRef.current = viewMode;
  }, [selectedChapterId, mainSurface, viewMode]);

  const activeSurface = mainSurface === "plan" ? libraryMode : mainSurface;

  // ---------- 会话运行时（多会话并行） ----------

  const runtime = useMemo(
    () => (activeConversationId == null
      ? emptyConversationRuntime()
      : conversationRuntimes[activeConversationId] ?? emptyConversationRuntime()),
    [conversationRuntimes, activeConversationId],
  );

  function updateConversationRuntime(
    conversationId: number | null | undefined,
    patch: Partial<ConversationRuntime> | ((current: ConversationRuntime) => Partial<ConversationRuntime>),
  ) {
    if (conversationId == null) return;
    setConversationRuntimes((current) => {
      const previous = current[conversationId] ?? emptyConversationRuntime();
      const next = typeof patch === "function" ? patch(previous) : patch;
      return { ...current, [conversationId]: { ...previous, ...next } };
    });
  }

  function rememberRunConversation(runId: number, conversationId: number | null | undefined) {
    if (conversationId != null) runConversationRef.current[runId] = conversationId;
  }

  // 以下 setter 全部绑定到具体会话：多会话并行时，写入必须落到发起它的那条会话，
  // 而不是「当前正在看的」那条，否则后台会话的输出会串到别处。
  function setRuntimeMessages(
    conversationId: number | null,
    updater: AssistantChatMessage[] | ((messages: AssistantChatMessage[]) => AssistantChatMessage[]),
  ) {
    updateConversationRuntime(conversationId, (current) => ({
      messages: typeof updater === "function" ? updater(current.messages) : updater,
    }));
  }

  function setRuntimeTimelineEvents(
    conversationId: number | null,
    updater: RunEvent[] | ((events: RunEvent[]) => RunEvent[]),
  ) {
    updateConversationRuntime(conversationId, (current) => ({
      timelineEvents: typeof updater === "function" ? updater(current.timelineEvents) : updater,
    }));
  }

  function setRuntimeHistoryCutoff(conversationId: number | null, value: number | null) {
    updateConversationRuntime(conversationId, { historyCutoff: value });
  }

  function setRuntimeSelectedSubagentRunId(conversationId: number | null, value: number | null) {
    updateConversationRuntime(conversationId, { selectedSubagentRunId: value });
  }

  function setRuntimeAdvancedOpen(
    conversationId: number | null,
    value: boolean | ((current: boolean) => boolean),
  ) {
    updateConversationRuntime(conversationId, (current) => ({
      advancedOpen: typeof value === "function" ? value(current.advancedOpen) : value,
    }));
  }

  function setRuntimeParentRunId(conversationId: number | null, value: number | null) {
    updateConversationRuntime(conversationId, { parentRunId: value });
  }

  function setRuntimeCancellationRequested(conversationId: number | null, value: boolean) {
    updateConversationRuntime(conversationId, { cancellationRequested: value });
  }

  function setRuntimeStreamingRun(
    conversationId: number | null,
    value: ActiveAgentRun | null | ((current: ActiveAgentRun | null) => ActiveAgentRun | null),
  ) {
    updateConversationRuntime(conversationId, (current) => ({
      streamingRun: typeof value === "function" ? value(current.streamingRun) : value,
    }));
  }

  function setRuntimeLastAgentRun(
    conversationId: number | null,
    value: AgentRunSummary | null | ((current: AgentRunSummary | null) => AgentRunSummary | null),
  ) {
    updateConversationRuntime(conversationId, (current) => ({
      lastAgentRun: typeof value === "function" ? value(current.lastAgentRun) : value,
    }));
  }

  function setRuntimeDraft(
    conversationId: number | null,
    draft: string,
  ) {
    updateConversationRuntime(conversationId, (current) => ({
      draft,
      revisionTarget: draft.trim() ? current.revisionTarget : null,
    }));
  }

  function conversationIdForRun(runId: number | null | undefined): number | null {
    if (runId == null) return null;
    return runConversationRef.current[runId] ?? null;
  }

  /** 事件归属的会话：子任务继承父运行，顶层事件属于它自己的运行。 */
  function resolveEventConversation(event: RunEvent): number | null {
    return resolveEventConversationId(
      event,
      runConversationRef.current,
      activeConversationIdRef.current,
    );
  }

  /**
   * 把「当前活跃运行」恢复到它所属的会话。
   *
   * 多会话并行下 get_active_agent_run 只会返回项目里任意一条活跃运行，
   * 直接写进当前会话会串台：别的会话（或历史遗留、永远不会有终态的旧运行）
   * 会让这个会话一直显示「执行中」。因此没有会话归属的运行不碰任何会话。
   */
  function restoreActiveRunToConversation(activeRun: ActiveAgentRun | null) {
    if (!activeRun) return;
    const conversationId = activeRun.conversation_id ?? null;
    if (conversationId == null) {
      // 无归属的旧运行：只可能影响中间产物区，不写进任何会话的处理状态。
      setRuntimeStreamingRun(
        activeConversationIdRef.current,
        isTopLevelStreamingRun(activeRun) ? activeRun : null,
      );
      return;
    }
    rememberRunConversation(activeRun.id, conversationId);
    setRuntimeStreamingRun(conversationId, isTopLevelStreamingRun(activeRun) ? activeRun : null);
    activeAgentRunIdRef.current = activeRun.parent_run_id ?? activeRun.id ?? null;
    if (activeRun.run_kind === "orchestrator") {
      setRuntimeParentRunId(conversationId, activeRun.id);
    } else if (activeRun.parent_run_id != null) {
      setRuntimeParentRunId(conversationId, activeRun.parent_run_id);
    }
  }

  function switchContentSurface(surface: ContentSurface) {
    mainSurfaceRef.current = surface;
    setLibraryOriginSurface(surface);
    setMainSurface(surface);
    setLibraryMode(surface);
  }

  function rememberedChapterArtifact(chapterId: number | null) {
    if (!detail || chapterId == null) return null;
    const rememberedId = chapterArtifactSelectionsRef.current.get(`${detail.project.id}:${chapterId}`);
    return detail.artifacts.find((artifact) =>
      artifact.id === rememberedId
      && artifact.chapter_id === chapterId
      && (bodyStages.includes(artifact.stage) || artifact.stage === "review"),
    ) ?? null;
  }

  function enterWorkbench() {
    // 资料页的“创作工作台”应进入对应的资料工具，而不是跳到章节编辑器。
    // 章节正文页才进入 draft/review/revision 流水线。
    if (mainSurface === "plan") {
      setLibraryOriginSurface("workbench");
      setLibraryMode("workbench");
      setSelectedChapterId(null);
      setSelectedArtifactId(null);
      if (libraryFocus !== "foreshadowing") {
        setSelectedStage(librarySection);
        if (libraryFocus !== "setting") openKnowledgeEditor();
      }
      return;
    }
    // 从正文进入时，不沿用上次打开的资料页。
    // 上一次的 setting/outline/characters 选择，否则会把旧的 Markdown
    // 基础资料误当成当前工作区内容。
    const chapterBody = rememberedChapterArtifact(selectedChapterId) ?? resolveChapterBody(detail, selectedChapter);
    setSelectedStage(artifactStageOr(chapterBody?.stage, "draft"));
    setSelectedArtifactId(chapterBody?.id ?? null);
    setLibraryMode("workbench");
    setMainSurface("workbench");
  }

  function openPlanSection(focus: PlanFocus, mode: ContentSurface) {
    setLibraryOriginSurface(mode);
    setLibraryMode(mode);
    setLibraryFocus(focus);
    if (focus !== "foreshadowing") {
      setLibrarySection(focus);
      setSelectedStage(focus);
      setSelectedArtifactId(null);
      setSelectedChapterId(null);
    }
    resetKnowledgeComposer();
    resetChapterPlanComposer();
    resetForeshadowingComposer();
    setMainSurface("plan");
  }

  function resetChapterPlanComposer() {
    setShowChapterPlanComposer(false);
    setEditingChapterPlanId(null);
    setChapterPlanNo((detail?.chapter_plans?.length ?? 0) + 1);
    setChapterPlanTitle("");
    setChapterPlanContent("");
  }

  function editChapterPlan(plan: ChapterPlan) {
    setEditingChapterPlanId(plan.id);
    setChapterPlanNo(plan.chapter_no);
    setChapterPlanTitle(plan.title);
    setChapterPlanContent(plan.content);
    setShowChapterPlanComposer(true);
  }

  function openChapterPlanEditor(chapterNo?: number) {
    setEditingChapterPlanId(null);
    setChapterPlanNo(chapterNo ?? ((detail?.chapter_plans?.length ?? 0) + 1));
    setChapterPlanTitle(chapterNo ? `第 ${chapterNo} 章` : "");
    setChapterPlanContent("");
    setShowChapterPlanComposer(true);
  }

  useEffect(() => {
    void refreshProjects();
    void refreshProviders();
    void refreshAgents();
    void refreshAgentTools();
    void refreshWritingSkills();
  }, []);

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    assistantPanelViewRef.current = assistantPanelView;
  }, [assistantPanelView]);

  // 多会话并行：加载这本书的会话列表。切换书籍时会话整体换掉。
  useEffect(() => {
    if (!selectedProjectId) {
      setActiveConversations([]);
      setArchivedConversations([]);
      setActiveConversationId(null);
      return;
    }
    let disposed = false;
    let storedId: number | null = null;
    try {
      const rawStoredId = Number(window.localStorage.getItem(`book-studio.active-conversation:${selectedProjectId}`));
      if (Number.isSafeInteger(rawStoredId) && rawStoredId > 0) storedId = rawStoredId;
    } catch {
      // The session still opens normally when browser storage is unavailable.
    }
    void api.listConversations(selectedProjectId)
      .then((list) => {
        if (disposed || !isCurrentConversationProject(selectedProjectId, activeProjectRequestRef.current)) return;
        setActiveConversations(list);
        const selectedId = selectInitialConversationId(list, storedId);
        activeConversationIdRef.current = selectedId;
        setActiveConversationId(selectedId);
      })
      .catch((err) => {
        if (!disposed && isCurrentConversationProject(selectedProjectId, activeProjectRequestRef.current)) setError(String(err));
      });
    return () => {
      disposed = true;
    };
  }, [selectedProjectId]);

  useEffect(() => {
    if (selectedProjectId == null || activeConversationId == null) return;
    try {
      window.localStorage.setItem(
        `book-studio.active-conversation:${selectedProjectId}`,
        String(activeConversationId),
      );
    } catch {
      // The selected session remains usable without browser storage.
    }
  }, [selectedProjectId, activeConversationId]);

  useEffect(() => {
    if (!selectedProjectId) return;
    activeProjectRequestRef.current = selectedProjectId;
    void api.getActiveAgentRun(selectedProjectId)
      .then((run) => {
        if (activeProjectRequestRef.current !== selectedProjectId) return;
        // 恢复时把运行绑定回它所属的会话，多会话并行下才不会串台。
        restoreActiveRunToConversation(run);
        if (!run) return;
        void api.listRunEvents(run.id)
          .then((events) => {
            if (activeProjectRequestRef.current !== selectedProjectId) return;
            const conversationId = run.conversation_id ?? activeConversationIdRef.current;
            setRuntimeTimelineEvents(conversationId, (current) => mergeRunEvents(current, events.filter((event) => !event.parent_run_id)));
          })
          .catch(() => {
            // The live event stream remains authoritative when historical loading is unavailable.
          });
      })
      .catch((err) => {
        if (activeProjectRequestRef.current === selectedProjectId) setError(String(err));
      });
    void refreshReferenceMaterials(selectedProjectId);
  }, [selectedProjectId]);

  useEffect(() => {
    if (projectWorkspaceQuery.error) setError(String(projectWorkspaceQuery.error));
  }, [projectWorkspaceQuery.error]);

  useEffect(() => {
    if (detail) setSettings(detail.settings);
  }, [detail]);

  useEffect(() => {
    if (actionProposalError) setError(String(actionProposalError));
  }, [actionProposalError]);

  useEffect(() => {
    if (!selectedProjectId) return;
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    void api.subscribeRunEvents(selectedProjectId, (event) => {
      if (activeProjectRequestRef.current !== event.project_id) return;
      // 多会话并行：事件必须回到发起它的那条会话。
      // 子任务事件继承父运行的会话；顶层事件属于它自己的运行。
      const conversationId = resolveEventConversation(event);

      if (event.parent_run_id) {
        // 子 Agent 事件：按 run_id 归档，界面按会话读取。
        setDelegatedRunEvents((current) => ({
          ...current,
          [event.run_id]: [...(current[event.run_id] ?? []), event],
        }));
        // 单智能体的每一步都是它自己：整段过程直接进主时间线，不画成子任务行。
        const isSoloStep = event.agent_key === "solo";
        if (isSoloStep || event.kind === "started") {
          setRuntimeTimelineEvents(conversationId, (current) => appendRunEvent(current, event));
        }
        if (event.kind === "started") {
          void refreshDetailBestEffort(event.project_id, "子任务状态");
        }
        if (["completed", "failed", "cancelled"].includes(event.kind)) {
          void hydrateFinishedAgentRun(event, conversationId);
        }
        return;
      }

      // 顶层事件：主 Agent 轮次或旧版直接运行。
      setRuntimeTimelineEvents(conversationId, (current) => [...current, event]);
      if (event.stage === "orchestrator" && event.kind === "cancellation_requested") {
        setRuntimeCancellationRequested(conversationId, true);
      }
      if (event.stage === "orchestrator" && ["completed", "failed", "cancelled"].includes(event.kind)) {
        setRuntimeCancellationRequested(conversationId, false);
      }
      if (event.parent_run_id == null
        && ["completed", "failed", "cancelled"].includes(event.kind)
        && assistantPanelViewRef.current === "history") {
        void refreshArchivedConversations(event.project_id);
      }
      if (event.kind === "tool_started" || event.kind === "tool_completed") {
        if (activeAgentRunIdRef.current == null) activeAgentRunIdRef.current = event.run_id;
        return;
      }
      if (["thinking_start", "thinking_delta", "thinking_end"].includes(event.kind)) return;
      if (event.kind === "started" || event.kind === "output_delta" || event.kind === "output_reset" || event.kind === "cancellation_requested") {
        activeAgentRunIdRef.current = event.run_id;
      }
      if (["completed", "failed", "cancelled"].includes(event.kind)) {
        setRuntimeStreamingRun(conversationId, (current) => current?.id === event.run_id ? null : current);
        void hydrateFinishedAgentRun(event, conversationId);
        return;
      }
      setRuntimeStreamingRun(conversationId, (current) => {
        if (event.kind === "output_reset") {
          return current?.id === event.run_id && current
            ? { ...current, output: "", status: event.status, error: event.error }
            : current;
        }
        if (event.kind === "started" || event.kind === "output_delta" || event.kind === "cancellation_requested") {
          const sameRun = current?.id === event.run_id;
          return {
            id: event.run_id,
            project_id: event.project_id,
            chapter_id: event.chapter_id,
            stage: event.stage || current?.stage || "draft",
            output: `${sameRun ? current.output : ""}${event.delta}`,
            status: event.status,
            error: event.error,
            elapsed_ms: sameRun ? current.elapsed_ms : 0,
            created_at: sameRun ? current.created_at : event.created_at,
            parent_run_id: event.parent_run_id,
            run_kind: event.parent_run_id == null ? "legacy" : "subagent",
            task_title: event.task_title,
            conversation_id: conversationIdForRun(event.run_id),
          };
        }
        return current;
      });
    }).then((stop) => {
      if (disposed) stop();
      else unsubscribe = stop;
    }).catch(() => {
      // The command result remains authoritative if the live event transport is unavailable.
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [selectedProjectId]);

  useEffect(() => {
    if (!detail || !selectedProjectId) return;
    let disposed = false;
    const parentRuns = detail.workflow_runs
      .filter((run) => run.run_kind === "orchestrator")
      .slice(0, 8);
    const parentIds = new Set(parentRuns.map((run) => run.id));
    const childRuns = detail.workflow_runs.filter(
      (run) => run.parent_run_id != null && parentIds.has(run.parent_run_id),
    );
    // 历史运行也要记住归属会话，否则重开应用后事件无法路由。
    for (const run of [...parentRuns, ...childRuns]) {
      rememberRunConversation(run.id, run.conversation_id ?? null);
    }
    const runIds = [...parentRuns, ...childRuns].map((run) => run.id)
    if (runIds.length === 0) return;

    void Promise.all(runIds.map((runId) => api.listRunEvents(runId)))
      .then((eventLists) => {
        if (disposed) return;
        mergeAssistantRunEvents(eventLists.flat());
      })
      .catch(() => {
        // Persisted messages remain available when historical event loading fails.
      });
    const activeParent = parentRuns.find((run) => ["running", "streaming", "cancellation_requested"].includes(run.status));
    if (activeParent) {
      setRuntimeParentRunId(activeParent.conversation_id ?? activeConversationId, activeParent.id);
    }
    // 多会话并行：每个会话各自记下自己还在跑的主 Agent 运行，
    // 不能只恢复其中一条（其它会话会显示成空闲）。
    for (const run of parentRuns) {
      if (!["running", "streaming", "cancellation_requested"].includes(run.status)) continue;
      const conversationId = run.conversation_id ?? activeConversationId;
      if (conversationId == null) continue;
      updateConversationRuntime(conversationId, (current) => ({
        parentRunId: current.parentRunId ?? run.id,
      }));
    }
    return () => {
      disposed = true;
    };
  }, [detail, selectedProjectId]);

  useEffect(() => {
    setContextPreview(null);
  }, [selectedProjectId, selectedChapterId, selectedStage, selectedArtifactId]);

  // 统一提示入口。卡点提示（warn）必须与成功回执（info）视觉区分：
  // 「主 Agent 仍在处理上一条消息」这类阻断信息用红字，用户才会立刻知道
  // 自己这一步没有发出去，而不是以为已经提交。
  function showNotice(message: string | null, level: "info" | "warn" = "info") {
    setNoticeLevel(level);
    setNotice(message);
  }

  // 状态条是右上角浮层，不是常驻横幅：成功提示 3 秒后自动收起，
  // 错误与卡点提示停留久一点（8 秒）但同样会自己消失，否则像「请先确认采用创作基准」
  // 这种一次性校验会一直压在 Agent 工作区上。失败信息同时写进会话时间线，
  // 自动收起不会丢内容。
  useEffect(() => {
    if (busy || (!notice && !error)) return;
    const timer = window.setTimeout(() => {
      showNotice(null);
      setError(null);
    }, error || noticeLevel === "warn" ? 8000 : 3000);
    return () => window.clearTimeout(timer);
  }, [notice, error, busy, noticeLevel]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(ASSISTANT_PANEL_WIDTH_STORAGE_KEY, String(assistantPanelWidth));
  }, [assistantPanelWidth]);

  /** 切换运行模式：立即生效并记住，重开应用还是同一个模式。 */
  function updateAgentMode(mode: AgentMode) {
    setAgentMode(mode);
    try {
      window.localStorage.setItem(AGENT_MODE_STORAGE_KEY, mode);
    } catch {
      // 存不进去也不影响这一轮运行。
    }
  }

  useEffect(() => {
    if (!detail) return;
    // 资料工具页不应自动选中第一章；章节选择只属于正文工作台。
    if (mainSurface === "plan" || mainSurface === "library") return;
    const selectedExists = detail.chapters.some((chapter) => chapter.id === selectedChapterId);
    if (selectedExists) return;
    const firstChapter = detail.chapters[0];
    if (!firstChapter) return;

    const hasApprovedFoundation = detail.artifacts.some(
      (artifact) =>
        artifact.stage === "setting" &&
        (artifact.status === "approved" || detail.approvals.some((approval) => approval.artifact_id === artifact.id))
    );
    if (!hasApprovedFoundation) {
      // 资料阶段（世界观/大纲/角色）不属于任何章节：不拖带章节选择，
      // 否则世界观视图会出现"第 1 章"+ 章节流水线的不一致状态。
      setSelectedStage("setting");
      setSelectedArtifactId(null);
      return;
    }
    selectChapter(firstChapter, "draft");
  }, [detail, mainSurface, selectedChapterId]);

  const selectedChapter = useMemo(
    () => detail?.chapters.find((chapter) => chapter.id === selectedChapterId) ?? null,
    [detail, selectedChapterId]
  );

  const referenceScopeKey = `${selectedProjectId ?? 0}:${selectedChapterId ?? 0}`;
  const activeReferenceSelection = useMemo<ReferenceSelection>(
    () => referenceSelections[referenceScopeKey] ?? {
      enabled: true,
      source_ids: null,
      tags: ["style", "structure"],
    },
    [referenceScopeKey, referenceSelections]
  );

  useEffect(() => {
    setContextPreview(null);
  }, [runtime.draft, activeReferenceSelection]);

  const enabledReferenceMaterials = useMemo(
    () => referenceMaterials.filter((material) => material.enabled),
    [referenceMaterials]
  );

  const selectedReferenceIds = useMemo(
    () => new Set(
      (activeReferenceSelection.source_ids ?? enabledReferenceMaterials.map((material) => material.id))
        .filter((id) => enabledReferenceMaterials.some((material) => material.id === id))
    ),
    [activeReferenceSelection.source_ids, enabledReferenceMaterials]
  );

  const visibleArtifacts = useMemo(() => {
    if (!detail) return [];
    const stageMeta = stages.find((stage) => stage.id === selectedStage);
    // 章节体（草稿/修订）同属"正文演进"，合并展示以便跨阶段对比 diff
    const stagesToShow =
      stageMeta?.scope === "chapter" && bodyStages.includes(selectedStage)
        ? bodyStages
        : [selectedStage];
    return detail.artifacts
      .filter((artifact) => stagesToShow.includes(artifact.stage))
      .filter((artifact) =>
        stageMeta?.scope === "chapter" ? artifact.chapter_id === selectedChapterId : artifact.chapter_id == null
      )
      .sort((a, b) => b.version - a.version);
  }, [detail, selectedStage, selectedChapterId]);

  const selectedArtifactSummary = useMemo(() => {
    return visibleArtifacts.find((artifact) => artifact.id === selectedArtifactId) ?? visibleArtifacts[0] ?? null;
  }, [visibleArtifacts, selectedArtifactId]);

  const selectedArtifactQuery = useArtifact(selectedProjectId, selectedArtifactSummary?.id);
  const selectedArtifact = selectedArtifactQuery.data ?? null;

  // 试读产物指向被审的源产物（草稿），用于在试读页并排展示原文
  const reviewSourceSummary = useMemo(() => {
    if (!selectedArtifact || selectedArtifact.stage !== "review" || selectedArtifact.parent_artifact_id == null) return null;
    return detail?.artifacts.find((artifact) => artifact.id === selectedArtifact.parent_artifact_id) ?? null;
  }, [detail, selectedArtifact]);
  const reviewSourceQuery = useArtifact(selectedProjectId, reviewSourceSummary?.id);
  const reviewSourceArtifact = reviewSourceQuery.data ?? null;

  const libraryArtifactSummary = useMemo(() => {
    if (!detail) return null;
    const sectionArtifacts = detail.artifacts.filter(
      (artifact) => artifact.stage === librarySection && artifact.chapter_id == null,
    );
    if (libraryMode === "official") {
      const approved = sectionArtifacts.filter((artifact) => artifact.status === "approved");
      return approved.sort((a, b) => b.version - a.version)[0] ?? null;
    }
    return sectionArtifacts.sort((a, b) => b.version - a.version)[0] ?? null;
  }, [detail, librarySection, libraryMode]);

  const libraryArtifactQuery = useArtifact(selectedProjectId, libraryArtifactSummary?.id);
  const libraryArtifact = libraryArtifactQuery.data ?? null;

  const libraryArtifactApproved = useMemo(() => {
    if (!detail || !libraryArtifactSummary) return false;
    return (
      libraryArtifactSummary.status === "approved" ||
      detail.approvals.some((approval) => approval.artifact_id === libraryArtifactSummary.id)
    );
  }, [detail, libraryArtifactSummary]);

  const libraryArtifactLabel = useMemo(() => {
    if (!libraryArtifactSummary) {
      return libraryMode === "official"
        ? "暂无正式资料"
        : "暂无资料";
    }
    return libraryArtifactApproved
      ? `基准 v${libraryArtifactSummary.version} · 已确认`
      : `候选 v${libraryArtifactSummary.version} · 待确认`;
  }, [libraryArtifactSummary, libraryArtifactApproved, libraryMode]);

  const currentChapterBodySummary = useMemo(() => {
    if (!detail || !selectedChapter?.current_artifact_id) return null;
    return detail.artifacts.find((artifact) => artifact.id === selectedChapter.current_artifact_id) ?? null;
  }, [detail, selectedChapter]);

  const currentChapterBodyQuery = useArtifact(selectedProjectId, currentChapterBodySummary?.id);
  const currentChapterBody = currentChapterBodyQuery.data ?? null;

  const libraryCards = useMemo(() => {
    if (!detail) return [];
    const categoryMatch = (card: CanonEntry) => {
      if (librarySection === "characters") return card.category === "character";
      if (librarySection === "outline") return card.category === "outline";
      return ["world", "cultivation", "map", "faction", "taboo", "item", "rule"].includes(card.category);
    };
    const modeMatch = (card: CanonEntry) =>
      libraryMode === "official" ? card.status === "approved" : card.status !== "archived";
    return (detail.canon_entries ?? []).filter((card) => categoryMatch(card) && modeMatch(card));
  }, [detail, librarySection, libraryMode]);

  const outlineCards = useMemo(() => {
    const unique = new Map<string, CanonEntry>();
    for (const card of libraryCards) {
      const key = card.title.replace(/[\s:：，。]+/g, "").toLowerCase();
      const current = unique.get(key);
      if (!current || (card.status === "approved" && current.status !== "approved") || card.id > current.id) {
        unique.set(key, card);
      }
    }
    return [...unique.values()].sort((left, right) => right.id - left.id);
  }, [libraryCards]);

  const outlinePlans = useMemo(() => {
    const plans = detail?.chapter_plans ?? [];
    return [...plans]
      .filter((plan) => libraryMode === "official" ? plan.status === "approved" : plan.status !== "archived")
      .sort((left, right) => left.chapter_no - right.chapter_no || left.id - right.id);
  }, [detail, libraryMode]);

  const visibleForeshadowings = useMemo(
    () => detail?.foreshadowings?.filter((item) =>
      libraryMode === "official"
        ? ["active", "ready_for_payoff", "resolved"].includes(item.status)
        : item.status !== "archived"
    ) ?? [],
    [detail, libraryMode]
  );

  const visibleTimelineEntities = useMemo(() => {
    const entities = detail?.story_entities ?? [];
    if (memoryFocus === "character-timeline") return entities.filter((entity) => entity.kind === "character");
    if (memoryFocus === "items") return entities.filter((entity) => entity.kind === "item" || entity.kind === "resource");
    return [];
  }, [detail?.story_entities, memoryFocus]);

  const selectedLibraryEntity = useMemo(
    () => visibleTimelineEntities.find((entity) => entity.id === selectedLibraryEntityId) ?? visibleTimelineEntities[0] ?? null,
    [visibleTimelineEntities, selectedLibraryEntityId]
  );

  const chapterNumbers = useMemo(
    () => new Map((detail?.chapters ?? []).map((chapter) => [chapter.id, chapter.chapter_no])),
    [detail]
  );

  const participantsByEvent = useMemo(() => {
    const map = new Map<number, StoryEventParticipant[]>();
    for (const participant of detail?.story_event_participants ?? []) {
      const current = map.get(participant.event_id) ?? [];
      current.push(participant);
      map.set(participant.event_id, current);
    }
    return map;
  }, [detail]);

  const selectedEntityFacts = useMemo(() => {
    if (!selectedLibraryEntity) return [];
    return (detail?.story_facts ?? [])
      .filter((fact) => fact.entity_id === selectedLibraryEntity.id)
      .sort((left, right) => (chapterNumbers.get(left.narrative_chapter_id ?? 0) ?? 0) - (chapterNumbers.get(right.narrative_chapter_id ?? 0) ?? 0) || left.id - right.id);
  }, [chapterNumbers, detail, selectedLibraryEntity]);

  const selectedEntityEvents = useMemo(() => {
    if (!selectedLibraryEntity) return [];
    const factEventIds = new Set(selectedEntityFacts.map((fact) => fact.event_id).filter((id): id is number => id != null));
    return (detail?.story_events ?? [])
      .filter((event) => factEventIds.has(event.id) || (participantsByEvent.get(event.id) ?? []).some((participant) => participant.entity_id === selectedLibraryEntity.id))
      .sort((left, right) => (chapterNumbers.get(left.narrative_chapter_id ?? 0) ?? 0) - (chapterNumbers.get(right.narrative_chapter_id ?? 0) ?? 0) || left.id - right.id);
  }, [chapterNumbers, detail, participantsByEvent, selectedEntityFacts, selectedLibraryEntity]);

  const selectedEntityCurrentFacts = useMemo(() => {
    const latest = new Map<string, StoryFact>();
    for (const fact of selectedEntityFacts) latest.set(fact.dimension, fact);
    return [...latest.values()].sort((left, right) => left.dimension.localeCompare(right.dimension));
  }, [selectedEntityFacts]);

  const selectedEntityTimeline = useMemo(() => {
    const events = selectedEntityEvents.map((event) => ({
      type: "event" as const,
      id: event.id,
      chapterId: event.narrative_chapter_id ?? null,
      event,
    }));
    const facts = selectedEntityFacts.map((fact) => ({
      type: "fact" as const,
      id: fact.id,
      chapterId: fact.narrative_chapter_id ?? null,
      fact,
    }));
    return [...events, ...facts].sort((left, right) => {
      const chapterDelta = (chapterNumbers.get(left.chapterId ?? 0) ?? 0) - (chapterNumbers.get(right.chapterId ?? 0) ?? 0);
      if (chapterDelta !== 0) return chapterDelta;
      if (left.type !== right.type) return left.type === "event" ? -1 : 1;
      return left.id - right.id;
    });
  }, [chapterNumbers, selectedEntityEvents, selectedEntityFacts]);

  const storyIndexStatus = useMemo(() => {
    const approvedChapters = (detail?.chapters ?? []).filter((chapter) => chapter.current_artifact_id != null);
    const sourceByChapter = new Map<number, StoryIndexSource>();
    for (const source of detail?.story_index_sources ?? []) {
      sourceByChapter.set(source.chapter_id, source);
    }
    const currentSources = approvedChapters
      .map((chapter) => ({ chapter, source: sourceByChapter.get(chapter.id) }))
      .filter(({ chapter, source }) => source?.source_artifact_id === chapter.current_artifact_id);
    const succeeded = currentSources.filter(({ source }) => source?.status === "success").length;
    const failed = currentSources.filter(({ source }) => source?.status === "failed");
    const running = (detail?.index_jobs ?? []).filter(
      (job) => job.job_type === "story_chapter" && job.status === "running",
    ).length;
    return {
      approved: approvedChapters.length,
      succeeded,
      // pending 表示「还没开始更新」的章节，必须剔除正在跑的章节，
      // 否则界面会同时显示「N 章待更新」和「N 章更新中」，看起来像两批任务。
      pending: Math.max(0, approvedChapters.length - succeeded - failed.length - running),
      running,
      failed,
    };
  }, [detail]);

  const hasActiveIndexJobs = useMemo(
    () => (detail?.index_jobs ?? []).some((job) => job.status === "pending" || job.status === "running"),
    [detail],
  );

  useEffect(() => {
    if (!selectedProjectId || !hasActiveIndexJobs) return;
    let active = true;
    let polling = false;
    const queryKey = projectWorkspaceQueryKey(selectedProjectId);
    const interval = window.setInterval(async () => {
      if (!active || polling) return;
      polling = true;
      try {
        const jobs = await api.listIndexJobs(selectedProjectId);
        if (!active || activeProjectRequestRef.current !== selectedProjectId) return;
        const previousJobs = queryClient.getQueryData<ProjectWorkspace>(queryKey)?.index_jobs ?? [];
        const jobsById = new Map(jobs.map((job) => [job.id, job]));
        const storyIndexFinished = previousJobs.some((job) => {
          if ((job.job_type !== "story_chapter" && job.job_type !== "story_chronology") || (job.status !== "pending" && job.status !== "running")) return false;
          const nextStatus = jobsById.get(job.id)?.status;
          return nextStatus !== "pending" && nextStatus !== "running";
        });
        queryClient.setQueryData<ProjectWorkspace>(queryKey, (current) => current ? { ...current, index_jobs: jobs } : current);
        if (storyIndexFinished) await queryClient.invalidateQueries({ queryKey, exact: true });
      } catch {
        // The next lightweight poll can recover from a transient status failure.
      } finally {
        polling = false;
      }
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [hasActiveIndexJobs, queryClient, selectedProjectId]);

  const activeStoryArc = useMemo(
    () => detail?.story_arcs?.find((arc) => arc.status === "active") ?? null,
    [detail]
  );

  useEffect(() => {
    if (!detail || !selectedChapter) return;

    const selectedStillExists =
      selectedArtifactId == null || detail.artifacts.some((artifact) => artifact.id === selectedArtifactId);
    if (selectedArtifactSummary && selectedStillExists) return;
    if (!bodyStages.includes(selectedStage) && selectedArtifactId == null) return;

    const body = resolveChapterBody(detail, selectedChapter);
    if (!body) return;
    const bodyStage = asStage(body.stage);
    if (bodyStage && bodyStage !== selectedStage) setSelectedStage(bodyStage);
    if (body.id !== selectedArtifactId) setSelectedArtifactId(body.id);
  }, [detail, selectedChapter, selectedArtifactId, selectedArtifactSummary, selectedStage]);

  const compareArtifactSummary = useMemo(() => {
    if (!compareArtifactId) return null;
    return visibleArtifacts.find((artifact) => artifact.id === compareArtifactId) ?? null;
  }, [visibleArtifacts, compareArtifactId]);

  const compareArtifactQuery = useArtifact(selectedProjectId, compareArtifactSummary?.id);
  const compareArtifact = compareArtifactQuery.data ?? null;

  useEffect(() => {
    const loadError = selectedArtifactQuery.error
      ?? libraryArtifactQuery.error
      ?? currentChapterBodyQuery.error
      ?? compareArtifactQuery.error;
    if (loadError) setError(`产物正文加载失败：${String(loadError)}`);
  }, [
    compareArtifactQuery.error,
    currentChapterBodyQuery.error,
    libraryArtifactQuery.error,
    selectedArtifactQuery.error,
  ]);

  const selectedReviewIssues = useMemo(() => {
    if (!selectedArtifact || selectedArtifact.stage !== "review") return [];
    return parseReviewIssues(selectedArtifact.content);
  }, [selectedArtifact]);

  const selectedReviewSummary = useMemo(() => {
    if (!selectedArtifact || selectedArtifact.stage !== "review") return "";
    return parseReviewSummary(selectedArtifact.content);
  }, [selectedArtifact]);
  const reviewLedger = useMemo(() => selectedArtifact?.stage === "review"
    ? parseReviewLedger(selectedArtifact.content) : {}, [selectedArtifact]);
  const ledgerContinuityReport = reviewLedger.ledger_report?.artifact_id === selectedArtifact?.parent_artifact_id
    ? reviewLedger.ledger_report : null;

  const selectedArtifactIsCurrentBody =
    Boolean(selectedChapter?.current_artifact_id && selectedArtifact) &&
    selectedChapter?.current_artifact_id === selectedArtifact?.id;

  const selectedArtifactDeleteBlockReason = useMemo(() => {
    if (!selectedArtifact) return "未选择版本";
    if (selectedArtifact.chapter_id != null) {
      return selectedArtifactIsCurrentBody ? "当前正文不能删除" : null;
    }
    return null;
  }, [selectedArtifact, selectedArtifactIsCurrentBody]);

  const gateArtifact = useMemo(() => {
    if (!detail || !chapterGateReport) return null;
    return detail.artifacts.find((artifact) => artifact.id === chapterGateReport.artifact_id) ?? null;
  }, [detail, chapterGateReport]);

  const qualityArtifact = useMemo(() => {
    if (!detail || !qualityReport) return null;
    return detail.artifacts.find((artifact) => artifact.id === qualityReport.artifact_id) ?? null;
  }, [detail, qualityReport]);

  const selectedBookArtifactCanIterate = Boolean(
    selectedArtifact &&
      explicitArchitectSourceId === selectedArtifact.id &&
      (selectedStage === "setting" || selectedStage === "outline" || selectedStage === "characters") &&
      selectedArtifact.stage === selectedStage &&
      selectedArtifact.chapter_id == null
  );

  const chapterBodyCandidates = useMemo(() => {
    if (!detail || !selectedChapter) return [];
    return detail.artifacts
      .filter((artifact) => artifact.chapter_id === selectedChapter.id)
      .filter((artifact) => bodyStages.includes(artifact.stage))
      .sort((a, b) => {
        const currentDelta =
          Number(b.id === selectedChapter.current_artifact_id) -
          Number(a.id === selectedChapter.current_artifact_id);
        if (currentDelta !== 0) return currentDelta;
        const approvalDelta = Number(b.status === "approved") - Number(a.status === "approved");
        if (approvalDelta !== 0) return approvalDelta;
        return b.id - a.id;
      });
  }, [detail, selectedChapter]);

  const visibleMessages = useMemo(() => {
    if (!detail) return [];
    return detail.messages
      // 多会话并行：每条会话只看自己那条线程的消息。
      .filter((message) => message.conversation_id == null || message.conversation_id === activeConversationId)
      .slice(0, 12);
  }, [detail, activeConversationId]);

  const orchestratorRunIsActive = useMemo(
    () => isOrchestratorRunActive(
      runtime.parentRunId,
      runtime.timelineEvents,
      runtime.lastAgentRun?.run.id === runtime.parentRunId ? runtime.lastAgentRun.run.status : null,
    ),
    [runtime.timelineEvents, runtime.parentRunId, runtime.lastAgentRun],
  );

  // Esc 停止当前 Agent 运行：和 ZCode 一致，运行时按 Esc 等同于点右下角的停止按钮。
  // 弹窗/下拉打开时不拦截，避免和它们自己的 Esc 关闭行为抢键盘。
  const stopAgentRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!orchestratorRunIsActive) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(".modal-overlay, [role='menu'], [role='listbox']")) return;
      event.preventDefault();
      stopAgentRef.current?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [orchestratorRunIsActive]);

  // 停止请求不保证立刻生效：子任务可能卡在上游调用里。
  // 超过 90 秒还没终态就放开按钮，允许用户再点一次停止，而不是永久转圈。
  useEffect(() => {
    if (activeConversationId == null || !runtime.cancellationRequested) return;
    const timer = window.setTimeout(() => {
      setRuntimeCancellationRequested(activeConversationId, false);
      showNotice("停止请求还没有生效，可以再点一次停止", "warn");
    }, 90_000);
    return () => window.clearTimeout(timer);
  }, [activeConversationId, runtime.cancellationRequested]);

  const assistantFeedItems = useMemo(() => {
    const timeline = attachPendingProposals(
      groupReadToolItems(buildAssistantTimeline(runtime.timelineEvents)),
      actionProposals,
    );
    const timelineOutputs = new Set(
      timeline
        .filter((item): item is Extract<AssistantTimelineItem, { kind: "output" }> => item.kind === "output")
        .map((item) => item.content.trim())
        .filter(Boolean),
    );
    const persistedMessages = visibleMessages
      .filter((message) => message.role === "user" || message.role === "assistant")
      .filter((message) => runtime.historyCutoff == null || Date.parse(message.created_at) >= runtime.historyCutoff - 2000);
    const persistedItems: AssistantChatItem[] = [];
    for (const message of persistedMessages) {
      if (message.role === "assistant" && timelineOutputs.has(message.content.trim())) continue;
      const base = {
        id: `message-${message.id}`,
        content: message.content,
        order: (Date.parse(message.created_at) || 0) * 1000 + message.id,
      };
      persistedItems.push(message.role === "user"
        ? { kind: "user", ...base }
        : { kind: "output", ...base });
    }
    const persistedKeys = new Set(persistedMessages.map((message) => assistantMessageKey(message.role, message.content)));
    const localItems: AssistantChatItem[] = [];
    for (const message of runtime.messages) {
      if (persistedKeys.has(assistantMessageKey(message.role, message.content))) continue;
      const base = { id: message.id, content: message.content, order: message.order };
      localItems.push(message.role === "user"
        ? { kind: "user", ...base }
        : { kind: "output", ...base });
    }
    // 交接记忆重建失败必须可见：否则下一章会在无前情记忆的情况下静默续写。
    const memoryWarningItems: AssistantChatItem[] = detail
      ? detail.workflow_runs
          .filter((run) => run.stage === "chapter_memory" && run.status === "failed")
          .filter((run) => run.chapter_id == null || run.chapter_id === selectedChapterId)
          .filter((run) => runtime.historyCutoff == null || Date.parse(run.created_at) >= runtime.historyCutoff - 2000)
          .slice(-3)
          .map((run) => ({
            kind: "memory_warning" as const,
            id: `memory-run-${run.id}`,
            content: run.error?.trim() || "未知错误",
            order: (Date.parse(run.created_at) || 0) * 1000 + run.id,
          }))
      : [];
    return [...persistedItems, ...localItems, ...memoryWarningItems, ...timeline].sort((a, b) => a.order - b.order);
  }, [
    actionProposals,
    runtime.historyCutoff,
    runtime.messages,
    detail,
    selectedChapterId,
    runtime.timelineEvents,
    visibleMessages,
  ]);

  const pendingActionProposalCount = actionProposals.filter((proposal) => proposal.status === "pending").length;
  const orchestratorAgent = agentCatalog.find((agent) => agent.stage === "orchestrator");
  const soloAgent = agentCatalog.find((agent) => agent.stage === "solo");
  // 面板显示的是当前模式真正在用的那个 Agent：模式换了，名字和模型跟着换。
  const activeAgent = agentMode === "solo"
    ? (soloAgent ?? orchestratorAgent)
    : orchestratorAgent;
  const orchestratorModel = (activeAgent?.uses_global_runtime_settings
    ? settings.model
    : activeAgent?.model || settings.model) || "默认模型";
  const selectedSubagentEvents = useMemo(
    () => (runtime.selectedSubagentRunId != null ? delegatedRunEvents[runtime.selectedSubagentRunId] ?? [] : []),
    [delegatedRunEvents, runtime.selectedSubagentRunId]
  );
  const selectedSubagentTimeline = useMemo(
    () => (runtime.selectedSubagentRunId != null ? buildChildTimeline(selectedSubagentEvents, runtime.selectedSubagentRunId) : []),
    [selectedSubagentEvents, runtime.selectedSubagentRunId]
  );
  const selectedSubagentSummary = runtime.selectedSubagentRunId != null ? runSummariesById[runtime.selectedSubagentRunId] : undefined;
  const selectedSubagentTerminal = selectedSubagentSummary
    ? ["success", "failed", "cancelled"].includes(selectedSubagentSummary.run.status)
    : false;
  const selectedSubagentToolCount = selectedSubagentEvents.filter((event) => event.kind === "tool_completed").length;

  // 过程 = 事件时间线 ∪ 运行摘要里的工具调用。历史运行的事件流可能缺失工具/思考
  // 事件，摘要中的 tool_invocations 是权威数据，缺失的按发生时间补进过程。
  const selectedSubagentProcess = useMemo(() => {
    const items = backfillTimelineFromSummary(selectedSubagentTimeline, selectedSubagentSummary);
    return groupReadToolItems(items);
  }, [selectedSubagentTimeline, selectedSubagentSummary]);

  // 子会话的真实工具载荷在运行摘要里：选中时拉取；未结束的运行随工具完成而刷新。
  useEffect(() => {
    if (runtime.selectedSubagentRunId == null || selectedSubagentTerminal) return;
    let disposed = false;
    const subagentRunId = runtime.selectedSubagentRunId;
    api.getAgentRun(subagentRunId)
      .then((summary) => {
        if (!disposed) {
          setRunSummariesById((current) => ({ ...current, [subagentRunId]: summary }));
        }
      })
      .catch(() => {
        // 事件时间线仍然可见，只是没有可展开的载荷。
      });
    return () => {
      disposed = true;
    };
  }, [runtime.selectedSubagentRunId, selectedSubagentTerminal, selectedSubagentToolCount]);

  // 子任务内联视图：每个委托 run 的过程条目（事件流 ∪ 摘要补齐）。
  const childFeedItems = useMemo(() => {
    const result: Record<number, AssistantFeedItem[]> = {};
    for (const [runKey, events] of Object.entries(delegatedRunEvents)) {
      const runId = Number(runKey);
      const items = backfillTimelineFromSummary(buildChildTimeline(events, runId), runSummariesById[runId]);
      result[runId] = groupReadToolItems(items);
    }
    return result;
  }, [delegatedRunEvents, runSummariesById]);

  const payloadRequestRef = useRef<Record<number, boolean>>({});

  // 工具载荷只在展开时按 run 拉取：广播事件里没有参数与结果，避免把大载荷塞进时间线。
  const ensureRunPayloads = useCallback((runId: number) => {
    if (runSummariesById[runId] || payloadRequestRef.current[runId]) return;
    payloadRequestRef.current[runId] = true;
    api.getAgentRun(runId)
      .then((summary) => {
        setRunSummariesById((current) => ({ ...current, [runId]: summary }));
      })
      .catch(() => {
        // 拉取失败时事件流仍可用：展开区提示载荷不可用，允许再次展开重试。
      })
      .finally(() => {
        delete payloadRequestRef.current[runId];
      });
  }, [runSummariesById]);

  const completedArtifactRunIds = useMemo(() => new Set(
    (detail?.workflow_runs ?? []).filter((run) =>
      run.status === "success" && run.conversation_id === activeConversationId
      && ["draft", "revision", "review"].includes(run.stage),
    ).map((run) => run.id),
  ), [detail, activeConversationId]);
  useEffect(() => {
    for (const item of assistantFeedItems) {
      const runId = "runId" in item && typeof item.runId === "number" ? item.runId : null;
      if (runId != null && completedArtifactRunIds.has(runId)) ensureRunPayloads(runId);
    }
  }, [assistantFeedItems, completedArtifactRunIds, ensureRunPayloads]);

  // 只在用户本来就读底部时跟随滚动；上翻阅读历史时不拽回。
  // 从子会话返回时不跳最新输出，恢复进入前主会话的阅读位置。
  useEffect(() => {
    const feed = assistantFeedRef.current;
    if (!feed || runtime.selectedSubagentRunId != null) return;
    if (mainFeedScrollTopRef.current != null) {
      feed.scrollTop = mainFeedScrollTopRef.current;
      mainFeedScrollTopRef.current = null;
      return;
    }
    if (!assistantStickToBottomRef.current) return;
    scrollFeedToBottom(feed);
  }, [assistantFeedItems, runtime.selectedSubagentRunId]);

  // 子运行的事件流不进主时间线：子会话视图要单独跟随，否则展开后停在进入时的位置，
  // 看不到最新执行——主会话跟随得再好也救不了这个视图。
  useEffect(() => {
    const feed = assistantFeedRef.current;
    if (!feed || runtime.selectedSubagentRunId == null) return;
    if (!assistantStickToBottomRef.current) return;
    scrollFeedToBottom(feed);
  }, [selectedSubagentProcess, runtime.selectedSubagentRunId]);

  function handleAssistantFeedScroll() {
    const feed = assistantFeedRef.current;
    if (!feed) return;
    assistantStickToBottomRef.current = isFeedScrolledToBottom(feed);
  }

  // 输入框随内容自增高，上限 180px 后内部滚动。
  useEffect(() => {
    const input = assistantInputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  }, [runtime.draft]);

  const isChapterWorkbench = Boolean(
    selectedChapter && (
      bodyStages.includes(selectedStage) ||
      selectedStage === "review"
    ),
  );

  const chapterFlow = useMemo<ChapterFlow | null>(() => {
    if (!selectedChapter) return null;

    const reviewSelected = selectedArtifact?.stage === "review";
    const bodyArtifact = reviewSelected
      ? reviewSourceArtifact
      : selectedArtifact && bodyStages.includes(selectedArtifact.stage)
        ? selectedArtifact
        : currentChapterBodySummary;

    if (reviewSelected) {
      const reviewIssueCount = selectedArtifact ? parseReviewIssues(selectedArtifact.content).length : 0;
      return {
        state: reviewIssueCount > 0 ? "needs_revision" : "ready_to_adopt",
        label: reviewIssueCount > 0 ? `试读发现 ${reviewIssueCount} 个问题` : "试读完成，可采用",
        actionLabel: reviewIssueCount > 0 ? "填入修订建议" : adoptionActionLabel,
        bodyArtifact,
        reviewArtifact: selectedArtifact,
        reviewIssueCount,
      };
    }

    if (!bodyArtifact) {
      return {
        state: "empty",
        label: "尚无候选稿",
        actionLabel: "生成正文",
        bodyArtifact: null,
        reviewArtifact: null,
        reviewIssueCount: 0,
      };
    }

    const adopted = bodyArtifact.status === "approved" ||
      detail?.approvals.some((approval) => approval.artifact_id === bodyArtifact.id);
    if (adopted && selectedChapter.current_artifact_id !== bodyArtifact.id) {
      return {
        state: "historical",
        label: "曾采用的版本",
        actionLabel: "设为当前正文",
        bodyArtifact,
        reviewArtifact: null,
        reviewIssueCount: 0,
      };
    }

    return {
      state: adopted ? "adopted" : "awaiting_review",
      label: adopted ? adoptedStatusLabel : "待试读",
      actionLabel: adopted ? "生成新版本" : "提交试读",
      bodyArtifact,
      reviewArtifact: null,
      reviewIssueCount: 0,
    };
  }, [
    currentChapterBodySummary,
    detail,
    reviewSourceArtifact,
    selectedArtifact,
    selectedChapter,
  ]);

  async function refreshProjects() {
    await runTask("加载项目", async () => {
      const list = await api.listProjects();
      setProjects(list);
      // A late initial response must not overwrite a project selected by the user.
      if (!activeProjectRequestRef.current) openProject(list[0]?.id ?? null);
    });
  }

  function openProject(projectId: number | null) {
    activeProjectRequestRef.current = projectId;
    setBookMenuOpen(false);
    const projectChanged = projectId !== selectedProjectId;
    if (projectChanged) {
      // 会话运行时按 conversation_id 保留；切换项目只切换选择，不清空旧项目状态。
      activeConversationIdRef.current = null;
      setActiveConversationId(null);
      setActiveConversations([]);
      setArchivedConversations([]);
      setAssistantPanelView("chat");
      setDelegatedRunEvents({});
    }
    showNotice(null);
    setError(null);
    setSelectedProjectId(projectId);
    setSelectedChapterId(null);
    setSelectedStage("setting");
    setSelectedArtifactId(null);
    setCompareArtifactId(null);
    setExplicitArchitectSourceId(null);
    activeAgentRunIdRef.current = null;
    setStorySearchStatus(null);
    setQualityReport(null);
    setContinuityReport(null);
    setChapterGateReport(null);
    setChapterSplitPlan(null);
    setChapterDraft("");
    setContextQuery("");
    setContextSnippets([]);
    setContextRerank(null);
    setContextPreview(null);
    setReferenceMaterials([]);
    setReferenceSelections({});
    setProjectDraft(null);
    setSelectedLibraryEntityId(null);
    setApiKey("");
    resetKnowledgeComposer();
    resetForeshadowingComposer();
    if (!projectId) {
      setSettings(defaultSettings);
      void api.getSettings()
        .then((saved) => {
          if (activeProjectRequestRef.current === null) setSettings(saved);
        })
        .catch((err) => {
          if (activeProjectRequestRef.current === null) setError(String(err));
        });
    }
  }

  function toggleBookMenu() {
    const willOpen = !bookMenuOpen;
    setBookMenuOpen(willOpen);
    if (willOpen) {
      window.setTimeout(() => {
        const currentBookOption = bookMenuRef.current?.querySelector<HTMLElement>(
          '[role="menuitemradio"][aria-checked="true"]',
        );
        currentBookOption?.focus();
      }, 0);
    }
  }

  function handleBookMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && bookMenuOpen) {
      event.preventDefault();
      setBookMenuOpen(false);
      bookMenuRef.current?.querySelector<HTMLButtonElement>(".book-switch-trigger")?.focus();
      return;
    }
    if (!bookMenuOpen || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = [...(bookMenuRef.current?.querySelectorAll<HTMLElement>(".book-switch-menu [role^='menuitem']") ?? [])];
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    let nextIndex = currentIndex;
    if (event.key === "ArrowDown") nextIndex = (currentIndex + 1) % items.length;
    if (event.key === "ArrowUp") nextIndex = (currentIndex - 1 + items.length) % items.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = items.length - 1;
    event.preventDefault();
    items[nextIndex].focus();
  }

  function assistantPanelWidthFromPointer(clientX: number) {
    const contentGrid = assistantPanelRef.current?.parentElement;
    const contentRight = contentGrid?.getBoundingClientRect().right ?? window.innerWidth;
    return clampAssistantPanelWidth(contentRight - clientX - 5);
  }

  function finishAssistantPanelResize() {
    setAssistantPanelResizing(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }

  function beginAssistantPanelResize(event: PointerEvent<HTMLDivElement>) {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setAssistantPanelWidth(assistantPanelWidthFromPointer(event.clientX));
    setAssistantPanelResizing(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }

  function resizeAssistantPanel(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    setAssistantPanelWidth(assistantPanelWidthFromPointer(event.clientX));
  }

  function endAssistantPanelResize(event: PointerEvent<HTMLDivElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    finishAssistantPanelResize();
  }

  function resizeAssistantPanelWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Home") {
      event.preventDefault();
      setAssistantPanelWidth(ASSISTANT_PANEL_MIN_WIDTH);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setAssistantPanelWidth(ASSISTANT_PANEL_MAX_WIDTH);
      return;
    }
    const delta = event.key === "ArrowLeft" ? 16 : event.key === "ArrowRight" ? -16 : 0;
    if (!delta) return;
    event.preventDefault();
    setAssistantPanelWidth((width) => clampAssistantPanelWidth(width + delta));
  }

  async function refreshDetail(projectId = selectedProjectId) {
    if (!projectId) return;
    const queryKey = projectWorkspaceQueryKey(projectId);
    await queryClient.invalidateQueries({ queryKey, refetchType: "none" });
    const [, activeRun] = await Promise.all([
      queryClient.fetchQuery({
        queryKey,
        queryFn: () => api.getProject(projectId),
        staleTime: 0,
      }),
      api.getActiveAgentRun(projectId),
    ]);
    if (activeProjectRequestRef.current === projectId) {
      // An orchestrator run is rendered in the assistant timeline only; the
      // central surface is reserved for specialist artifact generation.
      restoreActiveRunToConversation(activeRun);
    }
  }

  function mergeAssistantRunEvents(events: RunEvent[]) {
    // 单智能体的步骤事件也进主时间线：它就是同一个人在做事，不是另一支队伍。
    const timelineEvents = events.filter(
      (event) => !event.parent_run_id || event.kind === "started" || event.agent_key === "solo",
    );
    if (timelineEvents.length > 0) {
      // 多会话并行：时间线事件按会话分组落到各自的会话里。
      const grouped = new Map<number, RunEvent[]>();
      for (const event of timelineEvents) {
        const conversationId = resolveEventConversation(event);
        if (conversationId == null) continue;
        const list = grouped.get(conversationId);
        if (list) list.push(event);
        else grouped.set(conversationId, [event]);
      }
      for (const [conversationId, list] of grouped) {
        setRuntimeTimelineEvents(conversationId, (current) => mergeRunEvents(current, list));
      }
    }
    const childEvents = events.filter((event) => event.parent_run_id != null);
    if (childEvents.length > 0) {
      // 先按 run 分组再合并：逐条 mergeRunEvents 是 O(n²)，万级 token 流会卡死主线程。
      const grouped = new Map<number, RunEvent[]>();
      for (const event of childEvents) {
        const list = grouped.get(event.run_id);
        if (list) list.push(event);
        else grouped.set(event.run_id, [event]);
      }
      setDelegatedRunEvents((current) => {
        const next = { ...current };
        for (const [runId, list] of grouped) {
          next[runId] = mergeRunEvents(next[runId] ?? [], list);
        }
        return next;
      });
    }
  }

  async function syncOrchestratorRun(runId: number) {
    const [summary, events] = await Promise.all([
      api.getAgentRun(runId),
      api.listRunEvents(runId),
    ]);
    if (activeProjectRequestRef.current !== summary.run.project_id) return true;
    const conversationId = summary.run.conversation_id ?? conversationIdForRun(runId);
    if (conversationId != null) rememberRunConversation(runId, conversationId);
    mergeAssistantRunEvents(events);
    const terminal = ["success", "failed", "cancelled"].includes(summary.run.status);
    if (!terminal) return false;

    if (summary.run.status === "failed") {
      const message = summary.run.error || "Agent 运行失败，请检查配置后重试。";
      if (isConversationForeground(activeConversationIdRef.current, conversationId)) setError(message);
      appendAssistantMessage(`run-${runId}-failed`, `这次任务没有完成：${message}`, conversationId);
    } else if (summary.run.status === "cancelled") {
      appendAssistantMessage(`run-${runId}-cancelled`, "已停止任务，当前内容没有自动应用。", conversationId);
    } else if (summary.run.output.trim() && !events.some((event) => event.kind === "output_delta" && event.delta.trim())) {
      const started = events.find((event) => event.kind === "started") ?? events[0];
      if (started) {
        setRuntimeTimelineEvents(conversationId, (current) => mergeRunEvents(current, [{
          ...started,
          kind: "output_delta",
          delta: summary.run.output,
          status: "success",
          sequence: Math.max(...events.map((event) => event.sequence), 0) + 1,
          tool_key: null,
          tool_invocation_id: null,
          elapsed_ms: summary.run.elapsed_ms,
        }]));
      }
    }
    await refreshDetailBestEffort(summary.run.project_id, "主 Agent 回复", () =>
      isConversationForeground(activeConversationIdRef.current, conversationId));
    return true;
  }

  function watchOrchestratorRun(runId: number) {
    void (async () => {
      // 20 分钟是兜底上限：模型长时间无响应或事件流断掉时，不能让「执行中」
      // 永远挂在界面上，否则输入框和发送按钮会一直不可用，看起来就是卡死。
      const deadline = Date.now() + 20 * 60 * 1000;
      while (Date.now() < deadline) {
        try {
          if (await syncOrchestratorRun(runId)) return;
        } catch {
          // The event subscription remains the fast path; polling retries transient failures.
        }
        await new Promise((resolve) => window.setTimeout(resolve, 500));
      }
      try {
        if (await syncOrchestratorRun(runId)) return;
      } catch {
        // 最后一次同步也失败：走到下面的看门狗收口。
      }
      const conversationId = conversationIdForRun(runId);
      let cancellationSummary: AgentRunSummary | null = null;
      try {
        cancellationSummary = await api.cancelAgentRun(runId);
        setRuntimeLastAgentRun(conversationId, cancellationSummary);
      } catch {
        // 没拿到后端确认时不能假装运行已停止，也不能解除会话运行锁。
      }
      if (cancellationSummary && ["success", "failed", "cancelled"].includes(cancellationSummary.run.status)) {
        await syncOrchestratorRun(runId).catch(() => false);
        return;
      }
      if (!watchdogCancellationAccepted(cancellationSummary?.run.status)) {
        const message = "Agent 运行超过 20 分钟没有返回，后端未确认停止；任务仍在运行，请点击“停止 Agent”后再重试。";
        appendAssistantMessage(`run-${runId}-watchdog-stop-failed`, message, conversationId);
        if (isConversationForeground(activeConversationIdRef.current, conversationId)) setError(message);
        return;
      }
      const message = "Agent 运行超过 20 分钟未返回，已发送停止请求，可以重新发送指令。";
      // 合成一条终态事件而不是只清 parentRunId：时间线里的思考/工具行需要它来封口，
      // 否则计时器还会继续涨。
      setRuntimeTimelineEvents(conversationId, (current) => mergeRunEvents(current, [{
        run_id: runId,
        project_id: activeProjectRequestRef.current ?? 0,
        chapter_id: null,
        stage: "orchestrator",
        sequence: Number.MAX_SAFE_INTEGER,
        kind: "cancelled",
        delta: "",
        status: "cancelled",
        error: message,
        tool_key: null,
        tool_invocation_id: null,
        elapsed_ms: null,
        created_at: new Date().toISOString(),
        parent_run_id: null,
        agent_key: null,
        agent_role: null,
        task_title: null,
      }]));
      setRuntimeParentRunId(conversationId, null);
      setRuntimeCancellationRequested(conversationId, false);
      appendAssistantMessage(`run-${runId}-cancelled`, message, conversationId);
      if (isConversationForeground(activeConversationIdRef.current, conversationId)) showNotice(message, "warn");
    })();
  }

  function appendAssistantMessage(id: string, content: string, conversationId: number | null) {
    setRuntimeMessages(conversationId, (current) => {
      if (current.some((message) => message.id === id)) return current;
      return [...current, { id, role: "assistant", content, order: Date.now() * 1000 }];
    });
  }

  async function hydrateFinishedAgentRun(event: RunEvent, fallbackConversationId: number | null) {
    if (activeProjectRequestRef.current !== event.project_id) return;
    try {
      const summary = await api.getAgentRun(event.run_id);
      if (activeProjectRequestRef.current !== event.project_id) return;
      const conversationId = event.conversation_id
        ?? conversationIdForRun(event.parent_run_id)
        ?? summary.run.conversation_id
        ?? fallbackConversationId;
      const isForeground = () => isConversationForeground(activeConversationIdRef.current, conversationId);
      rememberRunConversation(event.run_id, conversationId);
      setRuntimeLastAgentRun(conversationId, summary);
      // 工具载荷（参数/结果）只在运行摘要里：缓存起来供时间线展开时懒取，避免把大载荷塞进广播事件。
      setRunSummariesById((current) => ({ ...current, [event.run_id]: summary }));
      mergeActionProposals(summary.proposals);

      if (event.kind === "failed") {
        const message = event.error ?? summary.run.error ?? "Agent 运行失败，请检查配置后重试。";
        if (isForeground()) setError(message);
        appendAssistantMessage(`run-${event.run_id}-failed`, `这次${stageLabel(summary.run.stage)}任务没有完成：${message}`, conversationId);
      } else if (event.kind === "cancelled") {
        if (isForeground()) showNotice("Agent 运行已取消");
        appendAssistantMessage(`run-${event.run_id}-cancelled`, `已停止${stageLabel(summary.run.stage)}任务。`, conversationId);
      }

      // A completed orchestrator run without delegated work is an ordinary
      // conversation answer, not an artifact-producing task.
      if (event.kind === "completed" && summary.run.run_kind === "orchestrator") {
        // The event timeline is the canonical live rendering. Only add a fallback
        // message when the output event was missed by the live transport.
        const hasTimelineOutput = (conversationRuntimes[conversationId ?? -1]?.timelineEvents ?? []).some(
          (item) => item.run_id === event.run_id && item.kind === "output_delta" && item.delta.trim(),
        );
        if (!hasTimelineOutput) {
          const fallback = summary.run.output || "我已理解你的问题；目前不需要启动执行任务。";
          setRuntimeTimelineEvents(conversationId, (current) => current.some(
            (item) => item.run_id === event.run_id && item.kind === "output_delta",
          ) ? current : [...current, {
            ...event,
            kind: "output_delta",
            delta: fallback,
            status: "success",
            parent_run_id: null,
            tool_key: null,
            tool_invocation_id: null,
            elapsed_ms: null,
          }]);
        }
        return;
      }

      if (event.kind !== "completed") return;
      const isFoundationRun = ["setting", "outline", "characters"].includes(summary.run.stage);
      // Foundation runs now persist canon_entries directly. If an older backend
      // returns a Markdown artifact, never surface it as the current result: that
      // would make the UI look as if the card-first flow had silently regressed.
      if (summary.artifact && isFoundationRun) {
        appendAssistantMessage(`run-${event.run_id}-legacy-foundation`, "此任务生成了旧版 Markdown 候选，请用当前版本重新运行。", conversationId);
      } else if (summary.artifact) {
        const artifact = summary.artifact;
        const title = `${stageLabel(artifact.stage)} v${artifact.version}`;
        const proposalCount = summary.proposals.filter((proposal) => proposal.status === "pending").length;
        const proposalHint = proposalCount > 0 ? `另有 ${proposalCount} 条待确认提案。` : "";
        appendAssistantMessage(`run-${event.run_id}-completed`, `已生成${title}。${proposalHint}`, conversationId);
        await refreshDetailBestEffort(event.project_id, "Agent 运行", isForeground);
        if (activeProjectRequestRef.current === event.project_id && viewModeRef.current === "main"
          && shouldApplyAgentArtifactToWorkspace(activeConversationIdRef.current, conversationId,
            selectedChapterIdRef.current, artifact.chapter_id ?? null, mainSurfaceRef.current)) {
          const stage = asStage(artifact.stage);
          if (stage) setSelectedStage(stage);
          setSelectedArtifactId(artifact.id);
          showNotice(`已生成${title}`);
        }
        return;
      } else if (isFoundationRun) {
        const message = summary.run.output || "故事架构 Agent 已直接更新结构化资料卡。";
        appendAssistantMessage(`run-${event.run_id}-completed`, message, conversationId);
        if (isForeground()) showNotice(message);
      } else {
        appendAssistantMessage(`run-${event.run_id}-completed`, `已完成${stageLabel(summary.run.stage)}任务。`, conversationId);
      }
      await refreshDetailBestEffort(event.project_id, "Agent 运行", isForeground);
    } catch (error) {
      if (activeProjectRequestRef.current === event.project_id) {
        if (isConversationForeground(activeConversationIdRef.current, fallbackConversationId)) {
          setError(`运行已结束，但详情读取失败：${String(error)}`);
        }
        appendAssistantMessage(`run-${event.run_id}-error`, `运行结果已返回，但详情读取失败：${String(error)}`, fallbackConversationId);
      }
    }
  }

  async function refreshDetailBestEffort(projectId: number, operation: string, showError = () => true) {
    try {
      await refreshDetail(projectId);
    } catch (err) {
      if (activeProjectRequestRef.current === projectId && showError()) {
        setError(`${operation}已完成，但详情刷新失败：${String(err)}`);
      }
    }
  }

  async function refreshStorySearchStatusBestEffort(projectId: number, operation: string) {
    try {
      await refreshStorySearchStatus(projectId);
    } catch (err) {
      setError(`${operation}已完成，但检索状态刷新失败：${String(err)}`);
    }
  }

  async function refreshStorySearchStatus(projectId = selectedProjectId) {
    if (!projectId) {
      setStorySearchStatus(null);
      return null;
    }
    const status = await api.getStorySearchStatus(projectId);
    if (activeProjectRequestRef.current === projectId) {
      setStorySearchStatus(status);
    }
    return status;
  }

  async function refreshReferenceMaterials(projectId = selectedProjectId) {
    if (!projectId) {
      setReferenceMaterials([]);
      return;
    }
    try {
      const materials = await api.listReferenceMaterials(projectId);
      if (activeProjectRequestRef.current === projectId) {
        setReferenceMaterials(materials);
      }
    } catch (err) {
      if (activeProjectRequestRef.current === projectId) setError(String(err));
    }
  }

  function updateActiveReferenceSelection(patch: Partial<ReferenceSelection>) {
    setReferenceSelections((current) => ({
      ...current,
      [referenceScopeKey]: {
        ...activeReferenceSelection,
        ...patch,
      },
    }));
  }

  function toggleReferenceSource(referenceId: number) {
    const enabledIds = enabledReferenceMaterials.map((material) => material.id);
    const next = new Set(selectedReferenceIds);
    if (next.has(referenceId)) next.delete(referenceId);
    else next.add(referenceId);
    const nextIds = enabledIds.filter((id) => next.has(id));
    updateActiveReferenceSelection({
      source_ids: nextIds.length === enabledIds.length ? null : nextIds,
    });
  }

  async function importReferenceFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !detail) return;
    if (!file.name.toLowerCase().endsWith(".txt")) {
      setError("只支持导入 .txt 文本文件");
      return;
    }
    if (file.size > MAX_REFERENCE_FILE_BYTES) {
      setError("单个 TXT 文件不能超过 20 MiB");
      return;
    }
    try {
      const content = decodeReferenceText(await file.arrayBuffer());
      await runTask("导入仿写参考", async () => {
        const material = await api.importReferenceText({
          project_id: detail.project.id,
          file_name: file.name,
          content,
          tags: ["style", "structure"],
        });
        setReferenceMaterials((current) => [...current, material]);
        showNotice(`已导入临时参考《${material.file_name}》`);
      });
    } catch (err) {
      setError(String(err));
    }
  }

  async function updateReferenceMaterial(material: ReferenceMaterial, patch: {
    enabled?: boolean;
    tags?: ReferenceTag[];
  }) {
    if (!detail) return;
    await runTask("更新仿写参考", async () => {
      const updated = await api.updateReferenceMaterial({
        project_id: detail.project.id,
        reference_id: material.id,
        ...patch,
      });
      setReferenceMaterials((current) => current.map((item) => item.id === updated.id ? updated : item));
    });
  }

  async function removeReferenceMaterial(material: ReferenceMaterial) {
    if (!detail) return;
    const confirmed = await confirmAction({
      title: "移除临时参考",
      message: `移除《${material.file_name}》？`,
      detail: "原文件不会被删除。",
      confirmLabel: "移除",
    });
    if (!confirmed) return;
    await runTask("移除仿写参考", async () => {
      await api.removeReferenceMaterial(detail.project.id, material.id);
      setReferenceMaterials((current) => current.filter((item) => item.id !== material.id));
      setReferenceSelections((current) => {
        const next = { ...current };
        for (const [key, selection] of Object.entries(next)) {
          if (!selection.source_ids) continue;
          next[key] = {
            ...selection,
            source_ids: selection.source_ids.filter((id) => id !== material.id),
          };
        }
        return next;
      });
      showNotice(`已移除临时参考《${material.file_name}》`);
    });
  }

  async function refreshWritingSkills() {
    try {
      const list = await api.listWritingSkills();
      setWritingSkills(list);
    } catch (err) {
      setError(String(err));
    }
  }

  async function refreshProviders() {
    try {
      const list = await api.listAiProviders();
      setProviders(list);
      return list;
    } catch (err) {
      setError(String(err));
      return [];
    }
  }

  async function refreshAgents() {
    try {
      const list = await api.listAgents();
      setAgentCatalog(list);
      return list;
    } catch (err) {
      setError(String(err));
      return [];
    }
  }

  async function refreshAgentTools() {
    try {
      const list = await api.listAgentTools();
      setAgentTools(list);
      return list;
    } catch (err) {
      setError(String(err));
      return [];
    }
  }

  async function runTask<T>(label: string, task: () => Promise<T>): Promise<T | null> {
    setBusy(label);
    setError(null);
    showNotice(null);
    try {
      return await task();
    } catch (err) {
      setError(String(err));
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function createProject() {
    const project = await runTask("新建项目", () => api.createProject(newProject));
    if (!project) return;
    setProjects((current) => [project, ...current]);
    openProject(project.id);
    showNotice("项目已创建");
    setShowNewProjectModal(false);
    setNewProject(defaultProject);
  }

  async function updateProject() {
    if (!projectDraft || !detail) return;
    const updated = await runTask("保存项目", async () => {
      const updated = await api.updateProject(projectDraft);
      setProjects((current) =>
        [...current.map((project) => (project.id === updated.id ? updated : project))].sort(
          (left, right) => right.updated_at.localeCompare(left.updated_at) || right.id - left.id,
        )
      );
      setProjectDraft({
        id: updated.id,
        title: updated.title,
        genre: updated.genre,
        target_words: updated.target_words,
        premise: updated.premise,
        status: updated.status,
      });
      await refreshDetailBestEffort(updated.id, "项目信息保存");
      return updated;
    });
    if (!updated) return;
    setShowProjectEditor(false);
    showNotice("项目信息已更新");
  }

  async function deleteProject(project: Project) {
    await runTask("删除书籍", async () => {
      const nextProjects = projects.filter((item) => item.id !== project.id);
      const fallbackProjectId = nextProjects[0]?.id ?? null;

      await api.deleteProject(project.id);
      setProjects(nextProjects);
      setProjectPendingDeletion(null);

      if (selectedProjectId === project.id) {
        openProject(fallbackProjectId);
        if (fallbackProjectId == null) {
          setProjectDraft(null);
        }
      }

      showNotice(`已删除《${project.title}》`);
    });
  }

  async function handleSaveSettings(savedSettings: AiSettings, key: string): Promise<boolean> {
    const saved = await runTask("保存设置", () => api.saveAiSettings({
      ...savedSettings,
      api_key: key.trim() || null,
    }));
    if (!saved) return false;
    setSettings(saved);
    setApiKey("");
    showNotice("AI 设置已保存");
    return true;
  }

  async function handleSaveProvider(input: SaveAiProvider): Promise<AiProvider | null> {
    const saved = await runTask("保存供应商", () => api.saveAiProvider(input));
    if (!saved) return null;
    setProviders((current) => {
      const exists = current.some((provider) => provider.id === saved.id);
      return exists
        ? current.map((provider) => (provider.id === saved.id ? saved : provider))
        : [...current, saved];
    });
    showNotice("供应商配置已保存");
    return saved;
  }

  async function handleDeleteProvider(providerId: number): Promise<boolean> {
    const deleted = await runTask("删除供应商", async () => {
      await api.deleteAiProvider(providerId);
      setProviders((current) => current.filter((provider) => provider.id !== providerId));
      const refreshedSettings = await api.getSettings();
      setSettings(refreshedSettings);
      return true;
    });
    if (deleted) showNotice("供应商配置已删除");
    return Boolean(deleted);
  }

  async function handleSaveAgentSettings(input: {
    agent_id: number;
    provider_base_url: string;
    model: string;
    name?: string | null;
    role?: string | null;
    system_prompt?: string | null;
    temperature?: number | null;
    thinking_enabled: boolean;
    thinking_level?: string | null;
    uses_global_runtime_settings?: boolean | null;
    enabled_tool_keys?: string[] | null;
    allowed_skill_keys?: string[] | null;
  }): Promise<Agent | null> {
    return runTask("保存 Agent 配置", async () => {
      const saved = await api.saveAgentSettings(input);
      setAgentCatalog((current) =>
        current.map((agent) => (agent.id === saved.id ? saved : agent))
      );
      if (detail) {
        await refreshDetailBestEffort(detail.project.id, "Agent 配置保存");
      }
      showNotice("Agent 配置已保存");
      return saved;
    });
  }

  async function handleResetAgentPrompt(agentId: number): Promise<Agent | null> {
    return runTask("恢复 Agent Prompt", async () => {
      const saved = await api.resetAgentPrompt(agentId);
      setAgentCatalog((current) =>
        current.map((agent) => (agent.id === saved.id ? saved : agent))
      );
      if (detail) {
        await refreshDetailBestEffort(detail.project.id, "Agent Prompt 恢复");
      }
      showNotice("已恢复 V2 默认 Prompt");
      return saved;
    });
  }

  async function handleTestConnection(_currentSettings: AiSettings, _key: string) {
    await runTask("测试连接", async () => {
      const result = await api.testAiConnection({
        base_url: _currentSettings.base_url,
        model: _currentSettings.model,
        temperature: _currentSettings.temperature,
        thinking_enabled: _currentSettings.thinking_enabled,
        thinking_level: _currentSettings.thinking_level,
        api_key: _key.trim() || null,
      });
      showNotice(`连接成功：${result.slice(0, 80)}`);
    });
  }

  async function handleRefreshModels(input?: { base_url?: string | null; api_key?: string | null }) {
    return api.listModels(input);
  }

  async function copyCurrentChapterBody() {
    if (!currentChapterBody) return;
    try {
      await navigator.clipboard.writeText(currentChapterBody.content);
      showNotice("已复制本章正文");
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = currentChapterBody.content;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand("copy");
      document.body.removeChild(textarea);
      if (copied) showNotice("已复制本章正文");
      else setError("复制失败，请检查系统剪贴板权限");
    }
  }

  function selectChapter(chapter: Chapter, stage?: Stage) {
    if (mainSurface === "plan") {
      switchContentSurface(libraryOriginSurface);
    }
    const currentBody = (activeSurface === "workbench" ? rememberedChapterArtifact(chapter.id) : null)
      ?? resolveChapterBody(detail, chapter);
    setSelectedChapterId(chapter.id);
    selectedChapterIdRef.current = chapter.id;
    setSelectedStage(stage ?? artifactStageOr(currentBody?.stage, "draft"));
    setSelectedArtifactId(stage ? null : currentBody?.id ?? null);
  }

  function openTimelineChapter(chapterId: number) {
    const chapter = detail?.chapters.find((item) => item.id === chapterId);
    if (chapter?.current_artifact_id == null) return;
    const body = resolveChapterBody(detail, chapter);
    setSelectedChapterId(chapter.id);
    setSelectedStage(artifactStageOr(body?.stage, "draft"));
    setSelectedArtifactId(body?.id ?? null);
    switchContentSurface("official");
  }

  async function generateStoryChronology() {
    if (!detail) return;
    await runTask("生成故事时间线", async () => {
      await api.generateStoryChronology(detail.project.id);
      await refreshDetailBestEffort(detail.project.id, "故事时间线更新");
    });
  }

  async function rebuildLibraryIndex() {
    if (!detail) return;
    await runTask("更新资料索引", async () => {
      const jobs = await api.retryIndexJobs({ project_id: detail.project.id });
      await refreshDetailBestEffort(detail.project.id, "资料索引更新");
      const queued = jobs.filter((job) => job.status === "pending").length;
      showNotice(queued > 0 ? `索引任务已排队：${queued}` : "索引已是最新");
    });
  }

  async function rebuildStorySearchIndex() {
    if (!detail) return;
    await runTask("重建本地检索", async () => {
      const status = await api.rebuildStorySearchIndex({ project_id: detail.project.id });
      setStorySearchStatus(status);
      await refreshDetailBestEffort(detail.project.id, "本地检索重建");
      showNotice(
        status.embedding_count > 0
          ? `本地混合检索已重建：${status.document_count} 个片段`
          : `全文检索已重建：${status.document_count} 个片段`
      );
    });
  }

  async function handleSaveWritingSkill(input: SaveWritingSkill) {
    await runTask("保存技能", async () => {
      const saved = await api.saveWritingSkill(input);
      setWritingSkills((current) => {
        const exists = current.some((skill) => skill.skill_key === saved.skill_key);
        if (exists) {
          return current.map((skill) => (skill.skill_key === saved.skill_key ? saved : skill));
        }
        return [...current, saved];
      });
      showNotice("技能库已保存，下一次 Agent 运行会使用新版规则");
    });
  }

  function resetKnowledgeComposer() {
    setKnowledgeTitle("");
    setKnowledgeContent("");
    setKnowledgeCategory(librarySection === "characters" ? "character" : librarySection === "outline" ? "outline" : "world");
    setEditingCanonEntryId(null);
    setShowKnowledgeComposer(false);
  }

  function editCanonEntry(card: CanonEntry) {
    setKnowledgeTitle(card.title);
    setKnowledgeContent(card.content);
    setKnowledgeCategory(card.category);
    setEditingCanonEntryId(card.id);
    setShowKnowledgeComposer(true);
  }

  function openKnowledgeEditor() {
    const firstCard = libraryCards[0];
    if (firstCard) {
      editCanonEntry(firstCard);
      return;
    }
    resetKnowledgeComposer();
    setShowKnowledgeComposer(true);
  }

  async function saveChapterPlan(status: "pending_human_approval" | "approved") {
    if (!detail || !chapterPlanTitle.trim() || !chapterPlanContent.trim() || chapterPlanNo < 1) return;
    const existing = detail.chapter_plans?.find((plan) => plan.id === editingChapterPlanId);
    await runTask(
      status === "approved"
        ? adoptionActionLabel
        : editingChapterPlanId ? "更新章节计划" : "保存章节计划",
      async () => {
        await api.saveChapterPlan({
          id: editingChapterPlanId,
          project_id: detail.project.id,
          chapter_no: chapterPlanNo,
          title: chapterPlanTitle.trim(),
          content: chapterPlanContent.trim(),
          status,
          story_arc_id: existing?.story_arc_id ?? activeStoryArc?.id ?? null,
          chapter_id: existing?.chapter_id ?? null,
          source_artifact_id: existing?.source_artifact_id ?? null,
        });
        resetChapterPlanComposer();
        await refreshDetailBestEffort(detail.project.id, "章节计划保存");
        showNotice(status === "approved" ? `章节计划已${adoptionActionLabel}` : "章节计划已保存，等待人工确认");
      },
    );
  }

  async function updateChapterPlanStatus(plan: ChapterPlan, status: "approved" | "archived") {
    if (!detail) return;
    await runTask(status === "approved" ? adoptionActionLabel : "归档章节计划", async () => {
      await api.saveChapterPlan({ ...plan, status });
      await refreshDetailBestEffort(detail.project.id, "章节计划更新");
      showNotice(status === "approved" ? `第 ${plan.chapter_no} 章计划已${adoptionActionLabel}` : `第 ${plan.chapter_no} 章计划已归档`);
    });
  }

  async function deleteChapterPlan(plan: ChapterPlan) {
    if (!detail) return;
    const confirmed = await confirmAction({
      title: "删除章节计划",
      message: `确定删除第 ${plan.chapter_no} 章计划“${plan.title}”吗？`,
      confirmLabel: "删除",
      danger: true,
    });
    if (!confirmed) return;
    await runTask("删除章节计划", async () => {
      await api.deleteChapterPlan(detail.project.id, plan.id);
      if (editingChapterPlanId === plan.id) resetChapterPlanComposer();
      await refreshDetailBestEffort(detail.project.id, "章节计划删除");
      showNotice(`已删除第 ${plan.chapter_no} 章计划`);
    });
  }

  async function createChapterFromPlan(plan: ChapterPlan) {
    if (!detail) return;
    await runTask("创建正文", async () => {
      const chapter = await api.createChapterFromPlan(detail.project.id, plan.id);
      await refreshDetailBestEffort(detail.project.id, "正文创建");
      selectChapter(chapter, "draft");
      switchContentSurface("workbench");
      showNotice(`已进入第 ${chapter.chapter_no} 章正文`);
    });
  }

  function resetForeshadowingComposer() {
    setForeshadowingTitle("");
    setForeshadowingContent("");
    setForeshadowingPayoffNote("");
    setForeshadowingPayoffChapterId(null);
    setEditingForeshadowingId(null);
    setShowForeshadowingComposer(false);
  }

  function editForeshadowing(item: Foreshadowing) {
    setForeshadowingTitle(item.title);
    setForeshadowingContent(item.content);
    setForeshadowingPayoffNote(item.planned_payoff_note);
    setForeshadowingPayoffChapterId(item.planned_payoff_chapter_id ?? null);
    setEditingForeshadowingId(item.id);
    setShowForeshadowingComposer(true);
  }

  async function saveCanonEntry(status: "pending_human_approval" | "approved") {
    if (!detail || !knowledgeTitle.trim() || !knowledgeContent.trim()) return;
    await runTask(status === "approved" ? adoptionActionLabel : "保存资料卡", async () => {
      const input: SaveCanonEntryInput = {
        id: editingCanonEntryId,
        project_id: detail.project.id,
        category: librarySection === "characters" ? "character" : librarySection === "outline" ? "outline" : knowledgeCategory,
        title: knowledgeTitle.trim(),
        content: knowledgeContent.trim(),
        status,
        source_artifact_id: null,
        source_chapter_id: null,
      };
      await api.saveCanonEntry(input);
      resetKnowledgeComposer();
      await refreshDetailBestEffort(detail.project.id, "资料卡保存");
      showNotice(status === "approved" ? `资料卡已${adoptionActionLabel}并加入写作依据` : "资料卡已保存，等待人工确认");
    });
  }

  async function saveForeshadowing(status: "pending_human_approval" | "active") {
    if (!detail || !foreshadowingTitle.trim() || !foreshadowingContent.trim()) return;
    await runTask(status === "active" ? adoptionActionLabel : "保存伏笔", async () => {
      const input: SaveForeshadowingInput = {
        id: editingForeshadowingId,
        project_id: detail.project.id,
        title: foreshadowingTitle.trim(),
        content: foreshadowingContent.trim(),
        status,
        planted_chapter_id: selectedChapterId,
        planned_payoff_chapter_id: foreshadowingPayoffChapterId,
        planned_payoff_note: foreshadowingPayoffNote.trim(),
        source_artifact_id: selectedArtifact?.id ?? null,
      };
      await api.saveForeshadowing(input);
      resetForeshadowingComposer();
      await refreshDetailBestEffort(detail.project.id, "伏笔保存");
      showNotice(status === "active" ? `伏笔已${adoptionActionLabel}并加入追踪` : "伏笔已保存，等待人工确认");
    });
  }

  async function updateCanonEntryStatus(card: CanonEntry, status: "approved" | "archived") {
    if (!detail) return;
    await runTask(status === "approved" ? adoptionActionLabel : "归档资料卡", async () => {
      await api.saveCanonEntry({ ...card, status });
      await refreshDetailBestEffort(detail.project.id, "资料卡更新");
      showNotice(status === "approved" ? `资料卡已${adoptionActionLabel}并加入写作依据` : "资料卡已归档，不再作为写作依据");
    });
  }

  async function deleteCanonEntry(card: CanonEntry) {
    if (!detail) return;
    const confirmed = await confirmAction({
      title: "删除资料卡",
      message: `确定删除资料卡“${card.title}”吗？`,
      detail: "该资料卡会从项目资料中彻底移除，且不可恢复。",
      confirmLabel: "删除",
      danger: true,
    });
    if (!confirmed) return;
    await runTask("删除资料卡", async () => {
      await api.deleteCanonEntry({ project_id: detail.project.id, card_id: card.id });
      if (editingCanonEntryId === card.id) resetKnowledgeComposer();
      await refreshDetailBestEffort(detail.project.id, "资料卡删除");
      showNotice(`已删除资料卡 ${card.title}`);
    });
  }

  async function updateForeshadowingStatus(
    item: Foreshadowing,
    status: "active" | "ready_for_payoff" | "resolved" | "archived"
  ) {
    if (!detail) return;
    await runTask(status === "active" ? adoptionActionLabel : "更新伏笔", async () => {
      await api.saveForeshadowing({ ...item, status });
      await refreshDetailBestEffort(detail.project.id, "伏笔更新");
      showNotice(
        status === "active"
          ? `伏笔已${adoptionActionLabel}并加入追踪`
          : status === "ready_for_payoff"
            ? "伏笔已标记为可回收"
            : status === "resolved"
              ? "伏笔已标记为完成回收"
              : "伏笔已归档"
      );
    });
  }

  async function createChapter() {
    if (!detail) return;
    await runTask("新建章节", async () => {
      const chapter = await api.createChapter({
        project_id: detail.project.id,
        title: chapterDraft.trim() || null,
      });
      setChapterDraft("");
      await refreshDetailBestEffort(detail.project.id, "章节创建");
      selectChapter(chapter);
      showNotice(`已创建 ${chapter.title}`);
    });
  }

  async function deleteCurrentChapter() {
    if (!detail || !selectedChapter) return;
    const chapterTitle = selectedChapter.title;
    const confirmed = await confirmAction({
      title: "删除章节",
      message: `确定删除“${chapterTitle}”吗？`,
      detail: "该章节的正文、试读、修订稿和运行记录都会一起删除。若有 Agent 正在处理此章，请先停止或等待任务结束。",
      confirmLabel: "删除",
      danger: true,
    });
    if (!confirmed) return;

    await runTask("删除章节", async () => {
      await api.deleteChapter(detail.project.id, selectedChapter.id);
      setSelectedChapterId(null);
      setSelectedArtifactId(null);
      setCompareArtifactId(null);
      setChapterDraft("");
      await refreshDetailBestEffort(detail.project.id, "章节删除");
      showNotice(`已删除 ${chapterTitle}`);
    });
  }

  async function renameCurrentChapter() {
    if (!detail || !selectedChapter) return;
    const title = chapterDraft.trim();
    if (!title) return;
    await runTask("重命名章节", async () => {
      const updated = await api.updateChapter({
        project_id: detail.project.id,
        id: selectedChapter.id,
        title,
        status: selectedChapter.status,
      });
      setSelectedChapterId(updated.id);
      setSelectedArtifactId(null);
      setChapterDraft("");
      await refreshDetailBestEffort(detail.project.id, "章节重命名");
      showNotice(`章节已重命名为 ${updated.title}`);
    });
  }

  async function continueNextChapter() {
    if (!detail) return;
    await runTask("继续下一章", async () => {
      const nextTitle = `第 ${detail.chapters.length + 1} 章`;
      const chapter = await api.createChapter({
        project_id: detail.project.id,
        title: nextTitle,
      });
      await refreshDetailBestEffort(detail.project.id, "下一章创建");
      selectChapter(chapter);
      showNotice(`已进入 ${chapter.title}`);
    });
  }

  async function handleSaveCategory(category: string) {
    await runTask(`保存设置`, async () => {
      await new Promise((r) => setTimeout(r, 300));
      showNotice("设置已保存");
    });
  }

  function redirectToStoryBibleIfDraftBlocked(stage: Stage) {
    if (stage !== "draft" || !detail) return false;

    let message: string | null = null;
    if (!detail.story_bible || detail.story_bible.status !== "confirmed") {
      message = "请先确认采用创作基准。";
    } else if (!activeStoryArc) {
      message = "请先确认采用故事阶段。";
    } else if (!detail.story_bible_review) {
      message = "请先完成一致性审校。";
    } else if (detail.story_bible_review.canon_fingerprint !== detail.canonical_fingerprint) {
      message = "创作基准已变化，请重新审校。";
    } else if (detail.story_bible_review.issues.some((issue) => issue.severity === "major")) {
      message = "一致性审校有未解决问题。";
    } else if (detail.story_bible_review.status !== "confirmed") {
      message = "请确认采用最新审校结论。";
    }

    if (!message) return false;
    setLibraryOriginSurface("workbench");
    setLibraryMode("workbench");
    setLibrarySection("setting");
    setLibraryFocus("setting");
    setMainSurface("plan");
    showNotice(null);
    setError(message);
    return true;
  }

  async function submitAssistantMessage(
    message: string,
    options: AssistantMessageOptions = {},
  ): Promise<boolean> {
    const prompt = message.trim();
    if (!prompt) return false;
    if (!detail) {
      showNotice("请先打开一本书", "warn");
      return false;
    }
    if (busy) {
      showNotice("当前操作正在执行", "warn");
      return false;
    }
    if (orchestratorRunIsActive) {
      showNotice("Agent 仍在处理上一条消息", "warn");
      return false;
    }
    if (runtime.streamingRun) {
      showNotice("Agent 运行中", "warn");
      return false;
    }

    // 这次消息属于「当前正在看的」会话；别的会话在跑不影响这里发送。
    const conversationId = activeConversationId;
    if (conversationId == null) {
      showNotice("会话还没有初始化完成，请稍后再试", "warn");
      return false;
    }

    assistantStickToBottomRef.current = true;
    const createdAt = Date.now();
    setRuntimeMessages(conversationId, (current) => [
      ...current,
      { id: `user-${createdAt}`, role: "user", content: prompt, order: createdAt * 1000 },
    ]);

    const result = await runTask("主 Agent", async () => {
      const response = await api.startOrchestratorTurn({
        project_id: detail.project.id,
        chapter_id: options.lockedChapterId ?? selectedChapterId,
        chapter_id_locked: options.lockedChapterId != null,
        message: prompt,
        stage: options.stage ?? selectedStage,
        source_artifact_id: options.sourceArtifactId ?? null,
        story_architect_mode: options.storyArchitectMode ?? null,
        reference_selection: options.referenceSelection ?? activeReferenceSelection,
        conversation_id: conversationId,
        mode: agentMode,
      });
      if (response.parent_run) {
        activeAgentRunIdRef.current = response.parent_run.id;
        rememberRunConversation(response.parent_run.id, conversationId);
        setRuntimeParentRunId(conversationId, response.parent_run.id);
        // The orchestrator is a conversation run. It must never occupy the
        // central artifact/output surface reserved for specialist child runs.
        setRuntimeStreamingRun(conversationId, null);
        setRuntimeLastAgentRun(conversationId, null);
        watchOrchestratorRun(response.parent_run.id);
      }
      if (!activeConversations.find((item) => item.id === conversationId)?.title_generation_attempted) {
        void generateConversationTitle(conversationId, agentMode);
      }
      updateConversationRuntime(conversationId, (current) =>
        current.draft === runtime.draft && current.revisionTarget === runtime.revisionTarget
          ? { draft: "", revisionTarget: null }
          : {},
      );
      return response;
    });
    return result != null;
  }

  /** 首次提交后由当前模式对应的 Agent 命名；失败不影响已经启动的会话轮次。 */
  async function generateConversationTitle(conversationId: number, mode: AgentMode) {
    if (!selectedProjectId) return;
    const conversation = activeConversations.find((item) => item.id === conversationId);
    if (!conversation || conversation.title_generation_attempted) return;
    try {
      const named = await api.generateConversationTitle(selectedProjectId, conversationId, mode);
      setActiveConversations((current) => current.map((item) => (item.id === conversationId ? named : item)));
      setArchivedConversations((current) => current.map((item) => (item.id === conversationId ? named : item)));
    } catch {
      // 标题失败保留占位标题，不影响刚刚提交的 Agent 轮次。
      const markAttempted = (current: Conversation[]) => current.map((item) =>
        item.id === conversationId ? { ...item, title_generation_attempted: true } : item,
      );
      setActiveConversations(markAttempted);
      setArchivedConversations(markAttempted);
    }
  }

  function submitAssistantPrompt() {
    const target = runtime.revisionTarget;
    void submitAssistantMessage(runtime.draft, target
      ? { sourceArtifactId: target.reportId, lockedChapterId: target.chapterId, stage: "revision" }
      : {});
  }

  function openRunArtifact(artifact: Artifact) {
    if (activeProjectRequestRef.current !== artifact.project_id || artifact.chapter_id == null) return;
    const stage = asStage(artifact.stage);
    if (!stage) return;
    selectedChapterIdRef.current = artifact.chapter_id;
    setSelectedChapterId(artifact.chapter_id);
    setSelectedStage(stage);
    setSelectedArtifactId(artifact.id);
    switchContentSurface("workbench");
  }

  function insertReviewInstructions() {
    if (!selectedArtifact || selectedArtifact.chapter_id == null || !selectedReviewIssues.length) return;
    const instructions = formatReviewInstructions(selectedReviewIssues);
    const target = { chapterId: selectedArtifact.chapter_id, reportId: selectedArtifact.id };
    updateConversationRuntime(activeConversationId, (current) => {
      if (current.revisionTarget?.reportId === target.reportId) return {};
      const draft = current.draft.trim() ? `${current.draft}\n\n${instructions}` : instructions;
      return { draft, revisionTarget: target };
    });
    assistantInputRef.current?.focus();
  }

  async function runAgent(
    stage: Stage = selectedStage,
    sourceArtifactIdOverride?: number | null,
  ) {
    if (!detail) return;
    if (stage === "setting" || stage === "outline" || stage === "characters") {
      return runStoryArchitect(architectModeByStage[stage]);
    }
    if (!selectedChapter) return;
    switchContentSurface("workbench");
    const chapterTitle = selectedChapter
      ? `第 ${selectedChapter.chapter_no} 章《${selectedChapter.title}》`
      : "当前章节";
    const prompt = buildChapterAgentPrompt(detail.project.title, chapterTitle, stage, runtime.draft, agentMode);
    const sourceArtifactId = sourceArtifactIdOverride !== undefined
      ? sourceArtifactIdOverride
      : stage === "review"
        ? agentSourceArtifactId(stage)
        : stage === "revision" && selectedArtifact && selectedArtifact.chapter_id === selectedChapterId
          && ["draft", "revision", "review"].includes(selectedArtifact.stage)
          ? selectedArtifact.id
          : null;
    return submitAssistantMessage(prompt, { sourceArtifactId, stage, lockedChapterId: selectedChapter.id });
  }

  function appendManualInstruction(prompt: string, extraInstruction = runtime.draft) {
    const hint = extraInstruction.trim();
    return hint ? `${prompt}\n\n补充要求：${hint}` : prompt;
  }

  function preparePlanMessage(prompt: string) {
    updateConversationRuntime(activeConversationId, { draft: prompt, revisionTarget: null });
    setRuntimeSelectedSubagentRunId(activeConversationId, null);
    assistantInputRef.current?.focus();
    showNotice("消息已填入主 Agent 输入框，可编辑后发送");
  }

  // ---------- 会话操作 ----------

  async function refreshArchivedConversations(projectId = selectedProjectId) {
    if (projectId == null) return;
    try {
      const archived = await api.listArchivedConversations(projectId);
      if (!isCurrentConversationProject(projectId, activeProjectRequestRef.current)) return;
      setArchivedConversations(archived);
    } catch (err) {
      if (isCurrentConversationProject(projectId, activeProjectRequestRef.current)) setError(String(err));
    }
  }

  function toggleConversationHistory() {
    if (assistantPanelView === "history") {
      setAssistantPanelView("chat");
      return;
    }
    setAssistantPanelView("history");
    void refreshArchivedConversations();
  }

  async function createNewConversation() {
    if (!selectedProjectId || creatingConversationRef.current) return;
    creatingConversationRef.current = true;
    try {
      const projectId = selectedProjectId;
      const created = await api.createConversation(projectId);
      if (!isCurrentConversationProject(projectId, activeProjectRequestRef.current)) return;
      setActiveConversations((current) => [...current, created].sort((left, right) => left.id - right.id));
      activeConversationIdRef.current = created.id;
      setActiveConversationId(created.id);
      setAssistantPanelView("chat");
      showNotice("已新建会话");
    } catch (err) {
      setError(String(err));
    } finally {
      creatingConversationRef.current = false;
    }
  }

  async function removeConversation(conversationId: number) {
    if (!selectedProjectId || deletingConversationIdsRef.current.has(conversationId)) return;
    const projectId = selectedProjectId;
    const target = activeConversations.find((item) => item.id === conversationId)
      ?? archivedConversations.find((item) => item.id === conversationId);
    if (!target) return;
    const confirmed = await confirmAction({
      title: "删除会话",
      message: `确定删除会话「${target.title}」吗？`,
      detail: "该会话的消息与运行记录会一并删除，且无法恢复。",
      confirmLabel: "删除会话",
      danger: true,
    });
    if (!confirmed) return;
    if (deletingConversationIdsRef.current.has(conversationId)) return;
    deletingConversationIdsRef.current.add(conversationId);
    setDeletingConversationIds((current) => current.includes(conversationId) ? current : [...current, conversationId]);
    try {
      await stopAndDeleteConversation(
        () => api.listActiveConversationRunIds(projectId, conversationId),
        (runId) => api.cancelAgentRun(runId),
        () => api.deleteConversation(projectId, conversationId),
      );
      if (!isCurrentConversationProject(projectId, activeProjectRequestRef.current)) return;
      setActiveConversations((current) => current.filter((item) => item.id !== conversationId));
      setArchivedConversations((current) => current.filter((item) => item.id !== conversationId));
      const deletedRunIds = new Set(
        Object.entries(runConversationRef.current)
          .filter(([, scopedConversationId]) => scopedConversationId === conversationId)
          .map(([runId]) => Number(runId)),
      );
      for (const runId of deletedRunIds) delete runConversationRef.current[runId];
      setDelegatedRunEvents((current) => Object.fromEntries(
        Object.entries(current).filter(([runId]) => !deletedRunIds.has(Number(runId))),
      ));
      setRunSummariesById((current) => Object.fromEntries(
        Object.entries(current).filter(([runId]) => !deletedRunIds.has(Number(runId))),
      ));
      setConversationRuntimes((current) => {
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      if (activeConversationIdRef.current === conversationId) {
        const selection = removeConversationFromOpenTabs(
          activeConversations,
          conversationId,
          activeConversationIdRef.current,
        );
        activeConversationIdRef.current = selection.activeConversationId;
        setActiveConversationId(selection.activeConversationId);
      }
      showNotice(`已删除会话「${target.title}」`);
    } catch (err) {
      if (activeProjectRequestRef.current === projectId) setError(String(err));
    } finally {
      deletingConversationIdsRef.current.delete(conversationId);
      setDeletingConversationIds((current) => current.filter((id) => id !== conversationId));
    }
  }

  async function archiveConversation(conversationId: number) {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const conversation = activeConversations.find((item) => item.id === conversationId);
    if (!conversation) return;
    try {
      const archived = await api.archiveConversation(projectId, conversationId);
      if (!isCurrentConversationProject(projectId, activeProjectRequestRef.current)) return;
      setActiveConversations((current) => current.filter((item) => item.id !== conversationId));
      setArchivedConversations((current) => [
        archived,
        ...current.filter((item) => item.id !== conversationId),
      ]);
      if (activeConversationIdRef.current === conversationId) {
        const selection = removeConversationFromOpenTabs(
          activeConversations,
          conversationId,
          activeConversationIdRef.current,
        );
        activeConversationIdRef.current = selection.activeConversationId;
        setActiveConversationId(selection.activeConversationId);
      }
      showNotice(`已归档会话「${conversation.title}」`);
    } catch (err) {
      if (isCurrentConversationProject(projectId, activeProjectRequestRef.current)) setError(String(err));
    }
  }

  async function restoreArchivedConversation(conversationId: number) {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    try {
      const restored = await api.restoreConversation(projectId, conversationId);
      if (!isCurrentConversationProject(projectId, activeProjectRequestRef.current)) return;
      setArchivedConversations((current) => current.filter((item) => item.id !== conversationId));
      setActiveConversations((current) => [...current.filter((item) => item.id !== conversationId), restored]
        .sort((left, right) => left.id - right.id));
      activeConversationIdRef.current = restored.id;
      setActiveConversationId(restored.id);
      setAssistantPanelView("chat");
    } catch (err) {
      if (isCurrentConversationProject(projectId, activeProjectRequestRef.current)) setError(String(err));
    }
  }

  function switchConversation(conversationId: number) {
    if (conversationId === activeConversationId) return;
    activeConversationIdRef.current = conversationId;
    setActiveConversationId(conversationId);
    setAssistantPanelView("chat");
    assistantStickToBottomRef.current = true;
    mainFeedScrollTopRef.current = null;
  }

  /** 某个会话的主 Agent 是否还在跑（用于标签上的转圈提示）。 */
  function conversationIsBusy(conversationId: number): boolean {
    const state = conversationRuntimes[conversationId];
    if (!state || state.parentRunId == null) return false;
    // 和主面板用同一套判定：run 表已到终态但终态事件丢失时，
    // 标签不能一直转圈，否则会和「已可发送」的主面板互相矛盾。
    const runStatus = state.lastAgentRun?.run.id === state.parentRunId
      ? state.lastAgentRun.run.status
      : null;
    return isOrchestratorRunActive(state.parentRunId, state.timelineEvents, runStatus);
  }

  function focusPlanDiscussion() {
    preparePlanMessage("请和我讨论当前创作计划，看看世界观、大纲和角色还有哪些地方需要补充。");
  }

  function runPlanPrimaryAction() {
    if (planAction.kind === "none") return;
    if (planAction.kind === "repair") {
      preparePlanMessage([
        "请帮我修复下列创作基准的一致性问题，给出可供我采纳的修改建议。",
        ...planBlockers.map((issue, index) => `${index + 1}. ${issue.title}\n冲突：${issue.conflict}\n修复要求：${issue.rework_instruction}`),
      ].join("\n\n"));
      return;
    }
    if (planAction.kind === "fill_stage") {
      openPlanSection(planAction.stage, "workbench");
      if (planAction.stage === "outline") {
        openChapterPlanEditor();
      } else {
        setKnowledgeCategory(planAction.stage === "characters" ? "character" : "world");
        setShowKnowledgeComposer(true);
      }
      return;
    }
    void confirmCurrentPlan(planAction.label);
  }

  async function confirmCurrentPlan(label: string) {
    if (!detail) return;
    const projectId = detail.project.id;
    const result = await runTask(label, async () => {
      try {
        return await api.confirmCurrentPlan({ project_id: projectId, note: "" });
      } finally {
        await refreshDetailBestEffort(projectId, label);
      }
    });
    if (!result) return;

    const adopted = [
      result.approved_card_count > 0 && `${result.approved_card_count} 张资料卡`,
      result.approved_plan_count > 0 && `${result.approved_plan_count} 个章节计划`,
    ].filter(Boolean).join("、");
    const adoptedNotice = adopted ? `已采纳 ${adopted}。` : "";
    if (result.status === "confirmed") {
      showNotice(`${adoptedNotice}创作基准已确认，可以开始写作`);
      return;
    }
    if (result.status === "awaiting_review_confirmation") {
      const hasBlockers = result.review?.issues.some((issue) => issue.severity === "major");
      showNotice(`${adoptedNotice}${hasBlockers ? "审校发现需要修复的问题，请查看创作计划" : "审校完成，请查看并确认结论"}`);
      return;
    }
    if (result.status === "partially_confirmed") {
      showNotice(partialConfirmationNotice(result));
      return;
    }

    showNotice(`${adoptedNotice}请先处理创作计划中的待办事项`);
  }

  function runStoryArchitect(architectMode: StoryArchitectMode) {
    if (!detail) return;
    const stage = artifactStageForArchitectMode(architectMode);
    setLibraryMode("workbench");
    setLibraryOriginSurface("workbench");
    setLibrarySection(stage);
    setLibraryFocus(stage);
    setSelectedStage(stage);
    setSelectedArtifactId(null);
    setExplicitArchitectSourceId(null);
    setMainSurface("plan");
    const prompt = appendManualInstruction(
      architectMode === "initialize"
        ? `请为《${detail.project.title}》开始建立创作基准，生成这本书可持续创作所需的世界观。请把稳定的世界规则、势力、地点、物件和边界沉淀为待确认的结构化资料卡，不要直接写正文。`
        : architectMode === "refine_canon"
          ? `请为《${detail.project.title}》补充并整理当前世界观，只增加对后续创作有用且能长期成立的规则、势力、地点、物件或边界，并沉淀为待确认的结构化资料卡。`
          : architectMode === "plan_current_arc"
            ? `请为《${detail.project.title}》细化当前故事阶段，形成可执行的阶段目标、冲突、角色变化和近期章节任务，并沉淀为待确认的大纲资料。`
            : architectMode === "extend_next_arc"
              ? `请为《${detail.project.title}》基于当前故事进展提出下一阶段的候选方向，保留未兑现项并说明新条件，沉淀为待确认的大纲资料。`
              : `请为《${detail.project.title}》补充和整理主要角色信息，明确身份、目标、限制、已知信息、关系和长期变化条件。`,
    );
    void submitAssistantMessage(prompt, { storyArchitectMode: architectMode });
  }

  async function confirmStoryBible() {
    if (!detail) return;
    await runTask(adoptionActionLabel, async () => {
      await api.confirmStoryBible({ project_id: detail.project.id, note: "" });
      await refreshDetailBestEffort(detail.project.id, "创作基准确认");
      showNotice(`创作基准与当前故事阶段已${adoptionActionLabel}`);
    });
  }

  async function reviewStoryBible() {
    if (!detail) return;
    await runTask("审校创作基准", async () => {
      await api.reviewStoryBible({ project_id: detail.project.id });
      await refreshDetailBestEffort(detail.project.id, "创作基准审校");
      showNotice("创作基准一致性审校已生成，等待确认采用");
    });
  }

  async function confirmStoryBibleReview() {
    if (!detail?.story_bible_review) return;
    const reviewId = detail.story_bible_review.id;
    await runTask(adoptionActionLabel, async () => {
      await api.confirmStoryBibleReview({
        project_id: detail.project.id,
        review_id: reviewId,
        note: "",
      });
      await refreshDetailBestEffort(detail.project.id, "一致性审校确认采用");
      showNotice(`一致性审校已${adoptionActionLabel}`);
    });
  }

  function agentSourceArtifactId(stage: Stage) {
    const meta = stages.find((item) => item.id === stage);
    if (stage === "review") {
      if (!selectedArtifact || selectedArtifact.chapter_id !== selectedChapterId) return null;
      if (selectedArtifact.stage === "draft" || selectedArtifact.stage === "revision") {
        return selectedArtifact.id;
      }
      if (selectedArtifact.stage === "review" && selectedArtifact.parent_artifact_id != null) {
        const parent = detail?.artifacts.find(
          (artifact) => artifact.id === selectedArtifact.parent_artifact_id
        );
        if (
          parent &&
          parent.chapter_id === selectedChapterId &&
          (parent.stage === "draft" || parent.stage === "revision")
        ) {
          return parent.id;
        }
      }
      return null;
    }
    return selectedArtifact &&
      selectedArtifact.stage === stage &&
      selectedArtifact.chapter_id === (meta?.scope === "chapter" ? selectedChapterId : null) &&
      (stage === "setting" || stage === "outline" || stage === "characters")
      ? selectedArtifact.id
      : null;
  }

  async function previewAgentContext() {
    if (!detail) return;
    if (redirectToStoryBibleIfDraftBlocked(selectedStage)) return;
    const meta = stages.find((item) => item.id === selectedStage);
    await runTask("整理生成上下文", async () => {
      const preview = await api.previewAgentRun({
        project_id: detail.project.id,
        stage: selectedStage,
        chapter_id: meta?.scope === "chapter" ? selectedChapterId : null,
        user_instruction: runtime.draft.trim() || null,
        source_artifact_id: agentSourceArtifactId(selectedStage),
        reference_selection: activeReferenceSelection,
      });
      setContextPreview(preview);
    });
  }

  async function applyAgentProposal(proposal: ActionProposal) {
    if (!detail || proposal.project_id !== detail.project.id) return;
    const confirmed = await confirmAction({
      title: `${adoptionActionLabel}Agent 提案`,
      message: `${adoptionActionLabel}这条 Agent 提案？`,
      detail: proposal.summary,
      confirmLabel: adoptionActionLabel,
    });
    if (!confirmed) return;
    await runTask(adoptionActionLabel, async () => {
      await api.applyActionProposal({
        project_id: detail.project.id,
        proposal_id: proposal.id,
        note: `由用户${adoptionActionLabel}`,
      });
      await Promise.all([
        refreshDetailBestEffort(detail.project.id, "Agent 提案确认采用"),
        invalidateActionProposals(),
      ]);
      setRuntimeLastAgentRun(activeConversationId, (current) => current
        ? {
          ...current,
          proposals: current.proposals.map((item) =>
            item.id === proposal.id ? { ...item, status: "applied" } : item
          ),
        }
        : current);
      showNotice(`Agent 提案已${adoptionActionLabel}`);
    });
  }

  async function rejectAgentProposal(proposal: ActionProposal) {
    if (!detail || proposal.project_id !== detail.project.id) return;
    const confirmed = await confirmAction({
      title: "拒绝 Agent 提案",
      message: "确认拒绝这条 Agent 提案？",
      detail: proposal.summary,
      confirmLabel: "拒绝提案",
      danger: true,
    });
    if (!confirmed) return;
    await runTask("拒绝 Agent 提案", async () => {
      await api.rejectActionProposal({
        project_id: detail.project.id,
        proposal_id: proposal.id,
        note: "由用户在 Agent 运行明细中拒绝",
      });
      await invalidateActionProposals();
      setRuntimeLastAgentRun(activeConversationId, (current) => current
        ? {
          ...current,
          proposals: current.proposals.map((item) =>
            item.id === proposal.id ? { ...item, status: "rejected" } : item
          ),
        }
        : current);
      showNotice("Agent 提案已拒绝");
    });
  }

  async function approveBodyArtifact(
    artifact: Pick<Artifact, "id" | "project_id" | "chapter_id" | "stage" | "title" | "version" | "status" | "parent_artifact_id" | "created_at">,
  ) {
    if (!detail || !selectedChapter) return;
    const artifactApproved =
      artifact.status === "approved" ||
      detail.approvals.some((approval) => approval.artifact_id === artifact.id);
    if (artifactApproved && selectedChapter.current_artifact_id === artifact.id) return;
    await runTask(adoptionActionLabel, async () => {
      await api.approveStage(detail.project.id, artifact.stage, artifact.id, "");
      await refreshDetailBestEffort(detail.project.id, "正文确认采用");
      await refreshStorySearchStatusBestEffort(detail.project.id, "正文确认采用");
      setSelectedChapterId(selectedChapter.id);
      setSelectedStage(artifactStageOr(artifact.stage, "draft"));
      setSelectedArtifactId(artifact.id);
      showNotice(`已${adoptionActionLabel}${artifact.stage === "revision" ? "修订稿" : "草稿"} v${artifact.version} 作为当前正文`);
    });
  }

  async function runChapterPrimaryAction() {
    if (!chapterFlow) return;

    switch (chapterFlow.state) {
      case "empty":
        await runAgent("draft");
        return;
      case "awaiting_review":
        if (!chapterFlow.bodyArtifact) {
          showNotice("当前没有可试读的候选稿");
          return;
        }
        setSelectedArtifactId(chapterFlow.bodyArtifact.id);
        await runAgent("review", chapterFlow.bodyArtifact.id);
        return;
      case "ready_to_adopt":
      case "historical":
        if (!chapterFlow.bodyArtifact) {
          showNotice("试读原稿仍在加载，请稍后再试");
          return;
        }
        await approveBodyArtifact(chapterFlow.bodyArtifact);
        return;
      case "adopted":
        await runAgent("draft");
        return;
    }
  }

  async function cancelStreamingAgentRun() {
    const streaming = runtime.streamingRun;
    if (!streaming) return;
    await runTask("停止 Agent", async () => {
      const summary = await api.cancelAgentRun(streaming.id);
      setRuntimeLastAgentRun(activeConversationId, summary);
      setRuntimeStreamingRun(activeConversationId, (current) => current?.id === streaming.id
        ? { ...current, status: summary.run.status, error: summary.run.error }
        : current);
      showNotice("已发送停止请求，等待 Agent 收尾");
    });
  }

  async function cancelOrchestratorRun() {
    const parentRunId = runtime.parentRunId;
    if (parentRunId == null || runtime.cancellationRequested) return;
    const conversationId = activeConversationId;
    await runTask("停止 Agent", async () => {
      const summary = await api.cancelAgentRun(parentRunId);
      setRuntimeLastAgentRun(conversationId, summary);
      // 收尾竞态：运行可能在点停之前就已经结束，后端会直接回终态。
      // 这时还标「正在停止」会让按钮永远转圈且禁用，必须按真实状态收口。
      if (["success", "failed", "cancelled"].includes(summary.run.status)) {
        setRuntimeCancellationRequested(conversationId, false);
        setRuntimeParentRunId(conversationId, null);
        await syncOrchestratorRun(parentRunId);
        showNotice("Agent 运行已结束");
        return;
      }
      setRuntimeCancellationRequested(conversationId, true);
      showNotice("正在停止 Agent");
    });
  }

  // Esc 快捷键用的最新引用，避免监听器捕获旧闭包。
  useEffect(() => {
    stopAgentRef.current = () => {
      void cancelOrchestratorRun();
    };
  });

  // 子任务是父 run 下的独立 run：停止它要单独调 cancel，不影响主 Agent。
  async function cancelChildRun(runId: number) {
    if (cancellingChildRunIds.includes(runId)) return;
    setCancellingChildRunIds((current) => (current.includes(runId) ? current : [...current, runId]));
    try {
      const summary = await api.cancelAgentRun(runId);
      setRunSummariesById((current) => ({ ...current, [runId]: summary }));
      showNotice("已发送停止请求，等待子任务收尾");
    } catch {
      showNotice("停止子任务失败", "warn");
    } finally {
      setCancellingChildRunIds((current) => current.filter((id) => id !== runId));
    }
  }

  async function deleteSelectedArtifact() {
    if (!detail || !selectedArtifact) return;
    if (selectedArtifactDeleteBlockReason) {
      setError(selectedArtifactDeleteBlockReason);
      return;
    }
    const confirmed = await confirmAction({
      title: "删除版本",
      message: `确定删除 ${selectedArtifact.title} · v${selectedArtifact.version} 吗？`,
      detail: "该书或章节有 Agent 正在使用相关资料时，需等任务结束后才能删除。",
      confirmLabel: "删除",
      danger: true,
    });
    if (!confirmed) return;
    await runTask("删除版本", async () => {
      await api.deleteArtifact({
        project_id: detail.project.id,
        artifact_id: selectedArtifact.id,
      });
      const deletedVersion = selectedArtifact.version;
      await refreshDetailBestEffort(detail.project.id, "版本删除");
      showNotice(`已删除版本 v${deletedVersion}`);
    });
  }

  async function clearSelectedChapterHistory() {
    if (!detail || !selectedChapter) return;
    const confirmed = await confirmAction({
      title: "清理历史版本",
      message: `确定清理《${selectedChapter.title}》的历史版本吗？`,
      detail: "保留正文和选中的版本，删除其余草稿、试读报告和修订稿。章节 Agent 任务结束后才能清理。",
      confirmLabel: "清理",
      danger: true,
    });
    if (!confirmed) return;
    await runTask("清理历史", async () => {
      const result = await api.clearChapterHistory({
        project_id: detail.project.id,
        chapter_id: selectedChapter.id,
        keep_artifact_ids: selectedArtifact ? [selectedArtifact.id] : [],
      });
      await refreshDetailBestEffort(detail.project.id, "历史清理");
      showNotice(`已清理 ${result.deleted_artifact_ids.length} 个历史版本`);
    });
  }

  async function analyzeChapterGate() {
    if (!detail || !selectedChapter || !selectedArtifact) return;
    await analyzeChapterGateForArtifact(selectedArtifact);
  }

  async function analyzeChapterGateForArtifact(artifact: Artifact) {
    if (!detail || !selectedChapter) return;
    if (artifact.stage !== "draft" && artifact.stage !== "revision") {
      showNotice("通过前检查只检查草稿或修订稿");
      return;
    }
    if (artifact.chapter_id !== selectedChapter.id) {
      showNotice("通过前检查只能检查当前章节的草稿或修订稿");
      return;
    }
    setSelectedStage(artifactStageOr(artifact.stage, "draft"));
    setSelectedArtifactId(artifact.id);
    await runTask("通过前检查", async () => {
      const report = await api.analyzeChapterGate({
        project_id: detail.project.id,
        chapter_id: selectedChapter.id,
        artifact_id: artifact.id,
      });
      setChapterGateReport(report);
      setChapterSplitPlan(null);
      setQualityReport(report.quality);
      setContinuityReport(report.continuity);
      showNotice(
        report.passed
          ? `v${artifact.version} 通过前检查通过，等待人工确认`
          : `v${artifact.version} 通过前检查未通过：${report.blockers.length} 个阻断项`
      );
    });
  }

  async function generateSplitPlan() {
    if (!detail || !selectedChapter || !selectedArtifact) return;
    await runTask("章节重规划", async () => {
      const plan = await api.generateChapterSplitPlan({
        project_id: detail.project.id,
        chapter_id: selectedChapter.id,
        artifact_id: selectedArtifact.id,
      });
      setChapterSplitPlan(plan);
      showNotice("章节重规划方案已生成");
    });
  }

  function useSplitPlanForRevision() {
    if (!chapterSplitPlan) return;
    setRuntimeDraft(activeConversationId, chapterSplitPlan.revision_prompt_current);
    assistantInputRef.current?.focus();
    setSelectedStage("revision");
    showNotice("已把重规划方案写入修订要求");
  }

  async function applySplitCurrentTitle() {
    if (!detail || !selectedChapter || !chapterSplitPlan) return;
    const title = chapterSplitPlan.suggested_current_title.trim();
    if (!title || title === selectedChapter.title) {
      showNotice("当前章标题无需调整");
      return;
    }
    await runTask("应用标题", async () => {
      const updated = await api.updateChapter({
        project_id: detail.project.id,
        id: selectedChapter.id,
        title,
        status: selectedChapter.status,
      });
      await refreshDetailBestEffort(detail.project.id, "标题应用");
      setSelectedChapterId(updated.id);
      setChapterDraft("");
      showNotice(`已应用标题：${updated.title}`);
    });
  }

  async function createOrOpenNextChapterFromSplit() {
    if (!detail || !selectedChapter || !chapterSplitPlan) return;
    await runTask("下一章任务", async () => {
      const existing =
        detail.chapters.find((chapter) => chapter.chapter_no === selectedChapter.chapter_no + 1) ?? null;
      const chapter =
        existing ??
        (await api.createChapter({
          project_id: detail.project.id,
          title: chapterSplitPlan.suggested_next_title.trim() || null,
        }));
      await refreshDetailBestEffort(detail.project.id, "下一章任务");
      selectChapter(chapter, "draft");
      setRuntimeDraft(activeConversationId, chapterSplitPlan.next_chapter_instruction);
      showNotice(
        existing
          ? `已切到 ${chapter.title}，并填入下一章指令`
          : `已创建 ${chapter.title}，并填入下一章指令`
      );
    });
  }

  async function reviewContinuity() {
    if (!detail) return;
    await runTask("连续性审校", async () => {
      const chapterIds = selectedChapter
        ? detail.chapters
            .filter((chapter) => chapter.chapter_no <= selectedChapter.chapter_no)
            .map((chapter) => chapter.id)
        : detail.chapters.map((chapter) => chapter.id);
      const candidateArtifactId =
        selectedArtifact &&
        selectedArtifact.chapter_id === selectedChapterId &&
        (selectedArtifact.stage === "draft" || selectedArtifact.stage === "revision")
          ? selectedArtifact.id
          : null;
      const report = await api.reviewProjectContinuity({
        project_id: detail.project.id,
        chapter_ids: chapterIds,
        candidate_artifact_id: candidateArtifactId,
      });
      setContinuityReport(report);
      showNotice(
        candidateArtifactId
          ? `候选稿连续性审校完成：${qualityVerdictLabel(report.verdict)}`
          : `连续性审校完成：${qualityVerdictLabel(report.verdict)}`
      );
    });
  }

  async function searchContext() {
    if (!detail || !contextQuery.trim()) return;
    await runTask("历史检索", async () => {
      const snippets = await api.searchStoryContext({
        project_id: detail.project.id,
        chapter_id: selectedChapterId,
        query: contextQuery.trim(),
        limit: 8,
        include_immediate_previous: true,
      });
      setContextSnippets(snippets);
      setContextRerank(null);
      showNotice(snippets.length > 0 ? `找到 ${snippets.length} 条历史上下文` : "没有找到相关历史上下文");
    });
  }

  async function rerankContext() {
    if (!detail || !contextQuery.trim() || contextSnippets.length === 0) return;
    await runTask("AI 筛选历史上下文", async () => {
      const result = await api.rerankStoryContext({
        project_id: detail.project.id,
        chapter_id: selectedChapterId,
        query: contextQuery.trim(),
        include_immediate_previous: true,
        stage: selectedStage,
        task_context: runtime.draft.trim() || null,
      });
      setContextSnippets(result.candidates);
      setContextRerank(result);
      if (result.status === "fallback") {
        showNotice("AI 筛选不可用，当前显示原始候选");
      } else {
        showNotice(result.selected.length > 0 ? `AI 保留 ${result.selected.length} 条相关证据` : "AI 未保留相关证据");
      }
    });
  }

  async function exportMarkdown() {
    if (!detail) return;
    await runTask("导出", async () => {
      const markdown = await api.exportProject(detail.project.id);
      try {
        await navigator.clipboard?.writeText(markdown);
      } catch {
        // Clipboard permissions are optional; the generated text remains available below.
      }
      showNotice("Markdown 已生成，并尝试复制到剪贴板");
    });
  }

  function stageLabel(stage: string) {
    if (stage === "context_search_plan") return "上下文检索";
    return stages.find((item) => item.id === stage)?.label ?? stage;
  }

  function qualityVerdictLabel(verdict: string) {
    switch (verdict) {
      case "strong":
        return "强";
      case "usable":
        return "可用";
      case "needs_revision":
        return "需修订";
      case "weak":
        return "弱";
      default:
        return verdict;
    }
  }

  function recommendationLabel(action: string) {
    switch (action) {
      case "approve":
        return "建议通过";
      case "revise":
        return "建议修订";
      case "split":
        return "建议重规划本章";
      default:
        return action;
    }
  }

  function formatMetricValue(value: number, unit: string) {
    if (unit === "ratio") return `${Math.round(value * 100)}%`;
    if (unit === "bool") return value >= 1 ? "有" : "无";
    if (unit === "score") return `${Math.round(value)}`;
    return `${Math.round(value)}`;
  }

  useEffect(() => {
    if (!bookMenuOpen) return;
    function closeBookMenu(event: MouseEvent) {
      if (!bookMenuRef.current?.contains(event.target as Node)) setBookMenuOpen(false);
    }
    document.addEventListener("mousedown", closeBookMenu);
    return () => document.removeEventListener("mousedown", closeBookMenu);
  }, [bookMenuOpen]);

  useEffect(() => {
    if (!detail) {
      setProjectDraft(null);
      return;
    }
    setProjectDraft({
      id: detail.project.id,
      title: detail.project.title,
      genre: detail.project.genre,
      target_words: detail.project.target_words,
      premise: detail.project.premise,
      status: detail.project.status,
    });
  }, [detail]);

  useEffect(() => {
    if (!selectedArtifact) {
      setCompareArtifactId(null);
      setQualityReport(null);
      setChapterSplitPlan(null);
      return;
    }
    const fallback = visibleArtifacts.find((artifact) => artifact.id !== selectedArtifact.id) ?? null;
    setCompareArtifactId(fallback?.id ?? null);
    setQualityReport(null);
    setChapterGateReport(null);
    setChapterSplitPlan(null);
  }, [selectedArtifact, visibleArtifacts]);

  useEffect(() => {
    setContinuityReport(null);
    setChapterGateReport(null);
    setChapterSplitPlan(null);
  }, [selectedProjectId]);

  useEffect(() => {
    setChapterGateReport(null);
    setChapterSplitPlan(null);
  }, [selectedChapterId]);

  function transitionToView(nextView: ViewMode) {
    startViewTransition(() => setViewMode(nextView));
  }

  if (viewMode === "settings") {
    return (
      <SettingsView
        settings={settings}
        providers={providers}
        projectId={detail?.project.id ?? null}
        storySearchStatus={storySearchStatus}
        apiKey={apiKey}
        settingsCategory={settingsCategory}
        onSettingsCategoryChange={setSettingsCategory}
        onBack={() => transitionToView("main")}
        onSaveSettings={handleSaveSettings}
        onSaveProvider={handleSaveProvider}
        onDeleteProvider={handleDeleteProvider}
        onGetProviderCapabilities={api.getProviderCapabilities}
        onSaveAgentSettings={handleSaveAgentSettings}
        onResetAgentPrompt={handleResetAgentPrompt}
        onTestConnection={handleTestConnection}
        onRefreshModels={handleRefreshModels}
        onRefreshStorySearchStatus={refreshStorySearchStatus}
        onRebuildStorySearch={rebuildStorySearchIndex}
        agents={agentCatalog}
        agentTools={agentTools}
        projectGenreSkill={detail?.genre_skill}
        writingSkills={writingSkills}
        onSaveWritingSkill={handleSaveWritingSkill}
        onSaveCategory={handleSaveCategory}
        busy={busy}
        notice={notice}
        noticeLevel={noticeLevel}
        error={error}
      />
    );
  }

  return (
    <main className="app-shell">
      {/* ========== Workspace ========== */}
      <section className="workspace">
        <header className="topbar">
          <div className="topbar-project" ref={bookMenuRef} onKeyDown={handleBookMenuKeyDown}>
            <div className="book-switcher">
              <button
                className="book-switch-trigger"
                type="button"
                aria-haspopup="menu"
                aria-expanded={bookMenuOpen}
                aria-controls="book-switch-menu"
                onClick={toggleBookMenu}
                disabled={Boolean(busy)}
              >
                <span className="book-switch-mark" aria-hidden="true">
                  {(detail?.project.title ?? "书").slice(0, 1)}
                </span>
                <span className="book-switch-copy">
                  <strong>{detail?.project.title ?? "未选择项目"}</strong>
                  <small>
                    {detail
                      ? `${detail.project.genre || "未设置题材"} · ${detail.chapters.length} 章`
                      : "请选择一本书"}
                  </small>
                </span>
                <ChevronDown className="book-switch-chevron" size={16} aria-hidden="true" />
              </button>
              {bookMenuOpen && (
                <div className="book-switch-menu" id="book-switch-menu" role="menu" aria-label="切换书籍">
                  <div className="book-switch-menu-label">切换书籍</div>
                  <div className="book-switch-menu-list">
                    {projects.length === 0 ? (
                      <p className="book-switch-empty">暂无书籍</p>
                    ) : projects.map((project) => (
                      <div className={project.id === selectedProjectId ? "book-switch-option active" : "book-switch-option"} key={project.id}>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={project.id === selectedProjectId}
                          onClick={() => {
                            openProject(project.id);
                            setBookMenuOpen(false);
                            window.setTimeout(() => {
                              bookMenuRef.current?.querySelector<HTMLButtonElement>(".book-switch-trigger")?.focus();
                            }, 0);
                          }}
                          disabled={Boolean(busy)}
                        >
                          <span className="book-switch-option-mark" aria-hidden="true">{project.title.slice(0, 1)}</span>
                          <span className="book-switch-option-copy">
                            <strong>{project.title}</strong>
                            <small>{project.genre || "未设置题材"} · 预计 {project.target_words.toLocaleString()} 字</small>
                          </span>
                          {project.id === selectedProjectId && <Check size={14} aria-label="当前书籍" />}
                        </button>
                        <button
                          type="button"
                          className="book-switch-delete"
                          title={`删除《${project.title}》`}
                          aria-label={`删除《${project.title}》`}
                          onClick={() => {
                            setBookMenuOpen(false);
                            setProjectPendingDeletion(project);
                          }}
                          disabled={busy === "删除书籍"}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="book-switch-divider" />
                  <button
                    className="book-switch-create"
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setBookMenuOpen(false);
                      setShowNewProjectModal(true);
                    }}
                    disabled={Boolean(busy)}
                  >
                    <Plus size={15} /> 新建书籍
                  </button>
                </div>
              )}
            </div>
          </div>
          {detail && (
            <nav className="surface-switch topbar-surface-switch" aria-label="内容区域">
              <button
                type="button"
                className={activeSurface === "official" ? "active" : ""}
                aria-pressed={activeSurface === "official"}
                onClick={() => switchContentSurface("official")}
              >
                <BookOpen size={14} /> 正文
              </button>
              <button
                type="button"
                className={activeSurface === "library" ? "active" : ""}
                aria-pressed={activeSurface === "library"}
                onClick={() => setMainSurface("library")}
              >
                <Library size={14} /> 资料库
              </button>
              <button
                type="button"
                className={activeSurface === "workbench" ? "active" : ""}
                aria-pressed={activeSurface === "workbench"}
                onClick={enterWorkbench}
              >
                <Sparkles size={14} /> 创作工作台
              </button>
            </nav>
          )}
          <div className="topbar-actions">
            <button onClick={() => transitionToView("settings")} title="设置">
              <Settings size={14} /> 设置
            </button>
            <button onClick={() => void runTask("刷新项目", () => refreshDetail())} disabled={!detail || Boolean(busy)}>
              <RefreshCcw size={14} /> 刷新
            </button>
            <button onClick={() => setShowProjectEditor(true)} disabled={!detail || Boolean(busy)}>
              <Edit3 size={14} /> 编辑书籍
            </button>
            <button onClick={exportMarkdown} disabled={!detail || Boolean(busy)}>
              <Download size={14} /> 导出
            </button>
          </div>
        </header>

        {(notice || error || busy) && (
          <div className={error ? "status error" : noticeLevel === "warn" ? "status warn" : "status"}>
            {busy ? <Loader2 className="spin" size={14} />
              : error ? <AlertCircle size={14} />
                : noticeLevel === "warn" ? <AlertTriangle size={14} />
                  : <Check size={14} />}
            <span>{busy ?? error ?? notice}</span>
            {!busy && (
              <button
                className="status-close"
                onClick={() => { setError(null); showNotice(null); }}
                aria-label="关闭提示"
                title="关闭"
              >
                <X size={13} />
              </button>
            )}
          </div>
        )}

        <div className="content-grid">
          {/* Left: Chapters & Stages */}
          {activeSurface !== "library" && (
          <section className="lane">
            <div className="lane-header">
              <div className="library-shortcuts">
                <div className="section-head">
                  <h2>创作计划</h2>
                  {activeSurface === "official" && <span className="read-only-note">只读</span>}
                </div>
                <div className="library-nav-group">
                  {foundationStages.map((stage) => (
                    <button
                      key={stage.id}
                      className={mainSurface === "plan" && libraryFocus === stage.id ? "active" : ""}
                      onClick={() => openPlanSection(stage.id as LibrarySection, activeSurface)}
                    >
                      <span>{stage.label}</span>
                    </button>
                  ))}
                </div>
                <div className="library-nav-group">
                  <span className="library-nav-group-label">主动维护</span>
                  <button
                    className={mainSurface === "plan" && libraryFocus === "foreshadowing" ? "active" : ""}
                    onClick={() => openPlanSection("foreshadowing", activeSurface)}
                  >
                    <span>伏笔账本</span>
                    <small>{visibleForeshadowings.length}</small>
                  </button>
                </div>
              </div>

              <div className="section-head">
                <h2>章节</h2>
                <DropdownMenu
                  label="管理"
                  className="lane-tools"
                  triggerClassName="lane-tools-trigger"
                  menuClassName="lane-tools-menu"
                  menuWidth={168}
                >
                  {activeSurface === "workbench" && (
                    <>
                      <button onClick={createChapter} disabled={!detail || Boolean(busy)}>
                        <Plus size={14} /> 新增章节
                      </button>
                      <button onClick={continueNextChapter} disabled={!detail || Boolean(busy)}>
                        <Play size={14} /> 下一章
                      </button>
                      <button onClick={renameCurrentChapter} disabled={!selectedChapter || Boolean(busy)}>
                        <Save size={14} /> 重命名
                      </button>
                      <button onClick={clearSelectedChapterHistory} disabled={!selectedChapter || Boolean(busy)}>
                        <Trash2 size={14} /> 清历史
                      </button>
                      <input
                        value={chapterDraft}
                        onChange={(event) => setChapterDraft(event.target.value)}
                        placeholder={selectedChapter ? `当前：${selectedChapter.title}` : "新章节标题"}
                      />
                    </>
                  )}
                  <button
                    className="danger"
                    onClick={deleteCurrentChapter}
                    disabled={!selectedChapter || Boolean(busy)}
                  >
                    <Trash2 size={14} /> 删除章节
                  </button>
                </DropdownMenu>
              </div>
            </div>
            <div className="lane-scroll">
              <div className="chapter-list">
                {detail?.chapters.map((chapter) => (
                  <button
                    key={chapter.id}
                    className={mainSurface !== "plan" && chapter.id === selectedChapterId ? "chapter active" : "chapter"}
                    onClick={() => selectChapter(chapter)}
                  >
                    <span>{chapter.title}</span>
                    {activeSurface === "workbench" && <small>{chapterProgressLabel(chapter, detail?.artifacts ?? [])}</small>}
                  </button>
                ))}
                {detail && detail.chapters.length === 0 && (
                  <p className="empty-hint">暂无章节</p>
                )}
              </div>

            </div>
          </section>
          )}

          {mainSurface === "official" ? (
            <section className="editor official-editor">
              <div className="editor-toolbar">
                <div>
                  <div className="editor-title-line">
                    <h2>正文</h2>
                  <span className="workspace-mode-badge official">{adoptedStatusLabel} · 只读</span>
                  </div>
                  <p>{selectedChapter ? selectedChapter.title : "选择章节"}</p>
                </div>
                <div className="button-row">
                  {currentChapterBody && (
                    <button className="icon-btn" onClick={copyCurrentChapterBody} title="复制本章正文" aria-label="复制本章正文">
                      <Copy size={16} />
                    </button>
                  )}
                  <button onClick={enterWorkbench} disabled={!detail}>
                    <Sparkles size={14} /> 去工作台
                  </button>
                </div>
              </div>
              <article className="official-manuscript">
                {selectedChapter ? (
                  currentChapterBody ? (
                    <>
                      <pre>{currentChapterBody.content}</pre>
                    </>
                  ) : currentChapterBodySummary && currentChapterBodyQuery.isFetching ? (
                    <div className="official-empty">
                      <Loader2 size={18} className="spin" />
                      <span>正在加载正文…</span>
                    </div>
                  ) : (
                    <div className="official-empty">
                      <strong>暂无正文</strong>
                      <button onClick={enterWorkbench}>
                        <Sparkles size={14} /> 去工作台
                      </button>
                    </div>
                  )
                ) : (
                  <div className="official-empty">
                    <strong>未选择章节</strong>
                  </div>
                )}
              </article>
            </section>
          ) : mainSurface === "library" ? (
            <ContinuityLibraryPanel
              focus={memoryFocus}
              detail={detail}
              busy={Boolean(busy)}
              status={storyIndexStatus}
              participantsByEvent={participantsByEvent}
              entities={visibleTimelineEntities}
              selectedEntity={selectedLibraryEntity}
              currentFacts={selectedEntityCurrentFacts}
              timeline={selectedEntityTimeline}
              timelineView={memoryFocus === "events" || memoryFocus === "character-timeline" ? timelineViews[memoryFocus] : "chapter"}
              chronology={detail?.story_chronology}
              onSelectTimelineView={(view) => {
                if (memoryFocus === "events" || memoryFocus === "character-timeline") {
                  setTimelineViews((views) => ({ ...views, [memoryFocus]: view }));
                }
              }}
              onGenerateChronology={generateStoryChronology}
              onRebuild={rebuildLibraryIndex}
              onSelectFocus={(focus) => {
                if (focus === memoryFocus) return;
                setMemoryFocus(focus);
                setSelectedLibraryEntityId(null);
              }}
              onSelectEntity={setSelectedLibraryEntityId}
              onOpenEntity={(focus, entityId) => {
                setMemoryFocus(focus);
                setSelectedLibraryEntityId(entityId);
              }}
              onOpenChapter={openTimelineChapter}
            />
          ) : mainSurface === "plan" ? (
            <section className="library-workspace">
              <header className="library-header">
                <div className="library-header-title">
                  <div>
                    <span className="library-context-label">{planFocusMeta[libraryFocus].group}</span>
                    <h2>{planFocusMeta[libraryFocus].title}</h2>
                    <p>{planFocusMeta[libraryFocus].description}</p>
                  </div>
                </div>
                <div className="button-row library-header-actions">
                  {libraryMode === "workbench" && libraryFocus !== "setting" && (
                    <>
                      {libraryFocus === "foreshadowing" && (
                        <button onClick={() => (showForeshadowingComposer ? resetForeshadowingComposer() : setShowForeshadowingComposer(true))} disabled={!detail || Boolean(busy)}>
                          <Plus size={14} /> 登记伏笔
                        </button>
                      )}
                      {libraryFocus === "characters" && (
                        <button onClick={() => runStoryArchitect("design_characters")} disabled={!detail || Boolean(busy)}>
                          <Sparkles size={14} /> 补充角色
                        </button>
                      )}
                      {libraryFocus === "outline" ? (
                        <>
                          <button onClick={() => runStoryArchitect("plan_current_arc")} disabled={!detail || Boolean(busy)}>
                            <Sparkles size={14} /> 生成章节计划
                          </button>
                          <button onClick={() => (showChapterPlanComposer ? resetChapterPlanComposer() : openChapterPlanEditor())} disabled={!detail || Boolean(busy)}>
                            <Plus size={14} /> 手动添加
                          </button>
                        </>
                      ) : libraryFocus !== "foreshadowing" ? (
                        <button onClick={() => (showKnowledgeComposer ? resetKnowledgeComposer() : setShowKnowledgeComposer(true))} disabled={!detail || Boolean(busy)}>
                          <Plus size={14} /> 补充资料
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
              </header>
              {detail && libraryMode === "workbench" && libraryFocus === "setting" && <section className={`story-bible-overview story-bible-status-strip ${planStatusTone}`} aria-label="创作基准">
                <details className="story-bible-status-details" key={`${selectedProjectId}-${planStatusTone}`} open={planStatusTone === "blocked"}>
                  <summary>
                    <span className="story-bible-status-lead">
                      <span className="story-bible-status-symbol" aria-hidden="true">
                        {planStatusTone === "blocked" ? "!" : planStatusTone === "confirmed" ? "✓" : "…"}
                      </span>
                      <strong>{planStatusLabel}</strong>
                      <span className="story-bible-status-meta">
                        {planBlockers.length > 0
                          ? `${planBlockers.length} 项问题须处理`
                          : planAction.kind === "none" ? "当前书籍" : "影响后续写作"}
                      </span>
                    </span>
                    <span className="story-bible-status-action">
                      <span className="when-closed">查看详情</span>
                      <span className="when-open">收起详情</span>
                      <ChevronDown size={14} aria-hidden="true" />
                    </span>
                  </summary>
                  <div className="story-bible-status-body">
                    <div className="story-bible-plan">
                      <div className="story-bible-plan-copy">
                        {planBlockers.length > 0 && <p className="story-bible-plan-context">
                          {planBlockers[0].title}{planBlockers.length > 1 && ` 等 ${planBlockers.length} 项问题`}
                        </p>}
                        {planAction.kind === "confirm_review" && <p className="story-bible-plan-context">请查看审校结论，确认后即可开始写作。</p>}
                      </div>
                      <div className="story-bible-plan-actions">
                        {planAction.kind !== "none" && <button
                          type="button"
                          className="btn-primary"
                          onClick={runPlanPrimaryAction}
                          disabled={Boolean(busy)}
                        >
                          {planAction.kind === "repair" ? <AlertCircle size={14} />
                            : planAction.kind === "run_review" ? <RefreshCcw size={14} />
                              : planAction.kind === "fill_stage" ? <Plus size={14} />
                                : <Check size={14} />}
                          {planAction.label}
                        </button>}
                        {planAction.kind !== "repair" && <button
                          type="button"
                          className="secondary-action"
                          onClick={focusPlanDiscussion}
                          disabled={Boolean(busy)}
                        >
                          <MessageSquare size={14} /> 起草讨论消息
                        </button>}
                      </div>
                    </div>
                    <div className="story-bible-stage-row" aria-label="基础资料进度">
                  {planStages.map((stage) => (
                    <span key={stage.stage} className={`story-bible-stage ${stage.pendingCount > 0 ? "pending" : stage.ready ? "ready" : "missing"}`}>
                      <strong>{stage.label}</strong>
                      <span>{stage.pendingCount > 0 ? `${stage.pendingCount} 项待采纳` : stage.ready ? "已齐备" : "待补齐"}</span>
                    </span>
                  ))}
                    </div>
                  {(planReview || detail.story_bible) && (
                  <details className="story-bible-review" key={planReview?.id}>
                    <summary>
                      {!planReview ? "查看基准版本" : reviewIsStale ? "查看旧审校记录" : "查看审校结论"}
                    </summary>
                    {detail.story_bible && <p>基准版本 v{detail.story_bible.canon_version}</p>}
                    {planReview && <p>{planReview.summary}</p>}
                    {planBlockers.length > 0 && planStages.some((stage) => stage.pendingCount > 0) && (
                      <p>如果待采纳资料包含修复内容，请先在对应资料页采纳，再重新审校。</p>
                    )}
                    {planReview?.issues.map((issue, index) => (
                      <article key={`${issue.title}-${index}`} className={`canon-issue ${issue.severity}`}>
                        <strong>{issue.title}</strong><span>{issue.severity === "major" ? "须修复" : issue.severity === "moderate" ? "建议修正" : "可改进"}</span>
                        <p>{issue.conflict}</p><p>{issue.impact}</p>
                        <p>修复要求：{issue.rework_instruction}</p>
                      </article>
                    ))}
                  </details>
                )}
                  </div>
                </details>
              </section>}

              {libraryFocus === "outline" && (
                <section className="outline-board" aria-label="章节大纲">
                  <header className="outline-board-head">
                    <div>
                      <strong>章节大纲</strong>
                      <span>{outlinePlans.length > 0 ? `${outlinePlans.length} 个计划` : "暂无章节计划"}</span>
                    </div>
                    {detail?.story_arcs?.[0] && <small>当前阶段：{detail.story_arcs.find((arc) => arc.status === "active")?.title ?? detail.story_arcs[0].title}</small>}
                  </header>
                  {libraryMode === "workbench" && showChapterPlanComposer && (
                    <section className="library-composer chapter-plan-composer">
                      <div className="library-composer-head">
                        <strong>{editingChapterPlanId ? "编辑章节计划" : "新增章节计划"}</strong>
                        <button className="icon-btn" onClick={resetChapterPlanComposer} title="关闭"><ChevronLeft size={15} /></button>
                      </div>
                      <div className="chapter-plan-fields">
                        <label>
                          <span>章节序号</span>
                          <input
                            type="number"
                            min={1}
                            value={chapterPlanNo}
                            onChange={(event) => setChapterPlanNo(Math.max(1, Number(event.target.value) || 1))}
                          />
                        </label>
                        <label>
                          <span>计划标题</span>
                          <input value={chapterPlanTitle} onChange={(event) => setChapterPlanTitle(event.target.value)} placeholder="例如：雨夜入城" />
                        </label>
                      </div>
                      <textarea rows={7} value={chapterPlanContent} onChange={(event) => setChapterPlanContent(event.target.value)} placeholder="写清本章目标、阻力、关键行动和离开状态" />
                      <div className="button-row">
                        <button onClick={() => saveChapterPlan("pending_human_approval")} disabled={!chapterPlanTitle.trim() || !chapterPlanContent.trim() || Boolean(busy)}>
                          <Save size={14} /> 保存待确认
                        </button>
                        <button className="btn-primary" onClick={() => saveChapterPlan("approved")} disabled={!chapterPlanTitle.trim() || !chapterPlanContent.trim() || Boolean(busy)}>
                          <Check size={14} /> {adoptionActionLabel}
                        </button>
                      </div>
                    </section>
                  )}
                  {outlinePlans.length > 0 ? (
                    <div className="outline-chapter-list">
                      {outlinePlans.map((plan) => {
                        const chapter = detail?.chapters.find((item) => item.id === plan.chapter_id)
                          ?? detail?.chapters.find((item) => item.chapter_no === plan.chapter_no);
                        const hasBody = Boolean(chapter?.current_artifact_id);
                        return (
                          <article className="outline-chapter-row" key={plan.id}>
                            <span className="outline-chapter-number">{plan.chapter_no}</span>
                            <span className="outline-chapter-copy">
                              <strong>{plan.title || `第 ${plan.chapter_no} 章`}</strong>
                              <small>{outlineTextSummary(plan.content, "暂无章节任务")}</small>
                            </span>
                            <span className={`outline-chapter-status ${plan.status}`}>
                              {plan.status === "approved" ? (hasBody ? "已有正文" : adoptedStatusLabel) : "待确认"}
                            </span>
                            <span className="outline-plan-actions">
                              {libraryMode === "workbench" && plan.status === "pending_human_approval" && (
                                <button className="icon-btn" onClick={() => void updateChapterPlanStatus(plan, "approved")} disabled={Boolean(busy)} title={`${adoptionActionLabel}章节计划`}><Check size={14} /></button>
                              )}
                              {libraryMode === "workbench" && (
                                <button className="icon-btn" onClick={() => editChapterPlan(plan)} disabled={Boolean(busy)} title="编辑章节计划"><Edit3 size={14} /></button>
                              )}
                              {plan.status === "approved" && (
                                plan.chapter_id ? (
                                  <button className="icon-btn" onClick={() => {
                                    if (chapter) {
                                      selectChapter(chapter, "draft");
                                      switchContentSurface("workbench");
                                    }
                                  }} disabled={!chapter || Boolean(busy)} title="打开正文"><ChevronRight size={15} /></button>
                                ) : (
                                  <button className="outline-plan-create" onClick={() => void createChapterFromPlan(plan)} disabled={Boolean(busy)} title="创建正文">
                                    <Plus size={14} /> 创建正文
                                  </button>
                                )
                              )}
                              {libraryMode === "workbench" && (
                                <>
                                  {plan.status === "approved" && <button className="icon-btn" onClick={() => void updateChapterPlanStatus(plan, "archived")} disabled={Boolean(busy)} title="归档章节计划"><Archive size={14} /></button>}
                                  <button className="icon-btn danger" onClick={() => void deleteChapterPlan(plan)} disabled={Boolean(busy)} title="删除章节计划"><Trash2 size={14} /></button>
                                </>
                              )}
                            </span>
                          </article>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="empty-state">
                      <strong>暂无章节计划</strong>
                      <span>先生成一组章节计划，或手动添加第一章。</span>
                      {libraryMode === "workbench" && (
                        <div className="button-row">
                          <button onClick={() => runStoryArchitect("plan_current_arc")} disabled={!detail || Boolean(busy)}><Sparkles size={14} /> 生成章节计划</button>
                          <button className="secondary-action" onClick={() => openChapterPlanEditor(1)} disabled={!detail || Boolean(busy)}><Plus size={14} /> 手动添加</button>
                        </div>
                      )}
                    </div>
                  )}
                  {outlineCards.length > 0 && (
                    <details className="outline-source-notes">
                      <summary>兼容的大纲资料 · {outlineCards.length} 条</summary>
                      <div>
                        {outlineCards.map((card) => (
                          <article key={card.id}>
                            <strong>{card.title}</strong>
                            <p>{outlineTextSummary(card.content, "暂无摘要")}</p>
                          </article>
                        ))}
                      </div>
                    </details>
                  )}
                </section>
              )}

              <div className="library-layout">
                <section className="library-canvas">
                  {libraryMode === "workbench" && libraryFocus !== "outline" && libraryFocus !== "foreshadowing" && showKnowledgeComposer && (
                    <section className="library-composer">
                      <div className="library-composer-head">
                        <strong>{editingCanonEntryId ? "编辑资料卡" : `补充${librarySection === "setting" ? "设定" : librarySection === "outline" ? "大纲任务" : "角色"}`}</strong>
                        <button className="icon-btn" onClick={resetKnowledgeComposer} title="关闭"><ChevronLeft size={15} /></button>
                      </div>
                      {librarySection === "setting" && (
                        <Select
                          value={knowledgeCategory}
                          onChange={setKnowledgeCategory}
                          options={[
                            ["world", "世界观"], ["cultivation", "修行体系"], ["map", "地图与地点"],
                            ["faction", "势力与组织"], ["taboo", "禁忌与边界"], ["item", "重要物件"],
                          ].map(([value, label]) => ({ value, label }))}
                        />
                      )}
                      <input value={knowledgeTitle} onChange={(event) => setKnowledgeTitle(event.target.value)} placeholder="资料标题" />
                      <textarea rows={5} value={knowledgeContent} onChange={(event) => setKnowledgeContent(event.target.value)} placeholder="资料内容" />
                      <div className="button-row">
                        <button onClick={() => saveCanonEntry("pending_human_approval")} disabled={!knowledgeTitle.trim() || !knowledgeContent.trim() || Boolean(busy)}>保存待确认</button>
                        <button className="btn-primary" onClick={() => saveCanonEntry("approved")} disabled={!knowledgeTitle.trim() || !knowledgeContent.trim() || Boolean(busy)}>
                          <Check size={14} /> {adoptionActionLabel}
                        </button>
                      </div>
                    </section>
                  )}

                  {libraryFocus === "foreshadowing" && (
                    <section className="foreshadowing-ledger">
                      <div className="foreshadowing-ledger-head">
                        <div>
                          <strong>伏笔清单</strong>
                          <span>{visibleForeshadowings.length} 条 · 只记录创作者主动维护的线索</span>
                        </div>
                        {libraryMode === "official" && <span className="read-only-note">只读</span>}
                      </div>
                      {libraryMode === "workbench" && showForeshadowingComposer && (
                        <section className="library-composer foreshadowing-composer">
                          <div className="library-composer-head">
                            <strong>{editingForeshadowingId ? "编辑伏笔" : "登记伏笔"}</strong>
                            <button className="icon-btn" onClick={resetForeshadowingComposer} title="关闭"><ChevronLeft size={15} /></button>
                          </div>
                          <input value={foreshadowingTitle} onChange={(event) => setForeshadowingTitle(event.target.value)} placeholder="伏笔标题" />
                          <textarea rows={4} value={foreshadowingContent} onChange={(event) => setForeshadowingContent(event.target.value)} placeholder="伏笔内容" />
                          <Select
                            value={String(foreshadowingPayoffChapterId ?? "")}
                            onChange={(value) => setForeshadowingPayoffChapterId(Number(value) || null)}
                            options={[
                              { value: "", label: "回收章节（可选）" },
                              ...(detail?.chapters ?? []).map((chapter) => ({ value: String(chapter.id), label: chapter.title })),
                            ]}
                          />
                          <input value={foreshadowingPayoffNote} onChange={(event) => setForeshadowingPayoffNote(event.target.value)} placeholder="回收里程碑" />
                          <div className="button-row">
                            <button onClick={() => saveForeshadowing("pending_human_approval")} disabled={!foreshadowingTitle.trim() || !foreshadowingContent.trim() || Boolean(busy)}>保存待确认</button>
                            <button className="btn-primary" onClick={() => saveForeshadowing("active")} disabled={!foreshadowingTitle.trim() || !foreshadowingContent.trim() || Boolean(busy)}>
                              <Check size={14} /> {adoptionActionLabel}
                            </button>
                          </div>
                        </section>
                      )}
                      <div className="foreshadowing-list">
                        {visibleForeshadowings.map((item: Foreshadowing) => {
                          const payoffChapter = detail?.chapters.find((chapter) => chapter.id === item.planned_payoff_chapter_id);
                          const statusLabel = item.status === "active" ? "追踪中" : item.status === "ready_for_payoff" ? "可回收" : item.status === "resolved" ? "已回收" : "待确认";
                          return (
                            <article key={item.id} className="foreshadowing-item">
                              <div className="managed-card-head">
                                <span className={`library-status ${item.status}`}>{statusLabel}</span>
                                {libraryMode === "workbench" && <div className="managed-card-actions">
                                  <button className="icon-btn" onClick={() => editForeshadowing(item)} title="编辑伏笔"><Edit3 size={14} /></button>
                                  {item.status === "pending_human_approval" && <button className="icon-btn" onClick={() => updateForeshadowingStatus(item, "active")} title={`${adoptionActionLabel}伏笔`}><Check size={14} /></button>}
                                  {item.status === "active" && <button className="icon-btn" onClick={() => updateForeshadowingStatus(item, "ready_for_payoff")} title="标记可回收"><Sparkles size={14} /></button>}
                                  {item.status === "ready_for_payoff" && <button className="icon-btn" onClick={() => updateForeshadowingStatus(item, "resolved")} title="标记已回收"><Check size={14} /></button>}
                                </div>}
                              </div>
                              <strong>{item.title}</strong>
                              <p>{item.content}</p>
                              <span>{payoffChapter?.title ?? (item.planned_payoff_note || "尚未安排回收")}</span>
                            </article>
                          );
                        })}
                        {visibleForeshadowings.length === 0 && <div className="empty-state">还没有登记伏笔</div>}
                      </div>
                    </section>
                  )}

                  {libraryFocus !== "foreshadowing" && <div className="knowledge-grid">
                    {libraryFocus !== "outline" && libraryCards.map((card) => (
                      <article className="managed-knowledge-card" key={card.id}>
                        <div className="managed-card-head">
                          <span className={`library-status ${card.status}`}>{card.status === "approved" ? adoptedStatusLabel : card.status === "pending_human_approval" ? "待确认" : "已归档"}</span>
                          <strong className="managed-card-title">{card.title}</strong>
                          <div className="managed-card-actions">
                              {libraryMode === "workbench" && (
                              <button className="icon-btn" onClick={() => editCanonEntry(card)} title="编辑资料卡"><Edit3 size={14} /></button>
                              )}
                              {libraryMode === "workbench" && card.status === "pending_human_approval" && <button className="icon-btn" onClick={() => updateCanonEntryStatus(card, "approved")} title={`${adoptionActionLabel}资料卡`}><Check size={14} /></button>}
                              {libraryMode === "workbench" && card.status !== "archived" && <button className="icon-btn" onClick={() => updateCanonEntryStatus(card, "archived")} title="归档资料卡"><Trash2 size={14} /></button>}
                              <button className="icon-btn danger" onClick={() => deleteCanonEntry(card)} title="彻底删除资料卡"><Trash2 size={14} /></button>
                            </div>
                        </div>
                        <KnowledgeSectionCard section={{ title: card.title, content: card.content.split("\n") }} />
                      </article>
                    ))}
                    {libraryFocus !== "outline" && libraryCards.length === 0 && (
                      <div className="empty-state">
                        {libraryArtifactSummary
                          ? "当前没有结构化资料卡。旧版 Markdown 资料不会自动作为卡片显示，请重新运行故事架构 Agent。"
                          : "暂无资料"}
                      </div>
                    )}
                  </div>}
                </section>

              </div>
            </section>) : null}
          <>
          {/* Center: Editor */}
          {mainSurface === "workbench" && (<section className="editor">
            <div className="editor-toolbar">
              <div>
                <div className="editor-title-line">
                  <h2>{isChapterWorkbench ? "章节工作台" : stages.find((stage) => stage.id === selectedStage)?.label}</h2>
                  <span className="workspace-mode-badge draft">
                    {isChapterWorkbench ? chapterFlow?.label ?? "章节候选" : "草稿 / 候选"}
                  </span>
                </div>
                <p>{selectedChapter && !foundationStages.some((stage) => stage.id === selectedStage) ? selectedChapter.title : "整书资料"}</p>
              </div>
              <div className="button-row chapter-toolbar-actions">
                {isChapterWorkbench && chapterFlow ? (
                  <>
                    {chapterFlow.state === "needs_revision" ? (
                      <button
                        className="btn-primary chapter-primary-action"
                        onClick={insertReviewInstructions}
                        disabled={activeConversationId == null || runtime.revisionTarget != null}
                      >
                        <MessageSquare size={14} /> {chapterFlow.actionLabel}
                      </button>
                    ) : (
                      <button
                        className="btn-primary chapter-primary-action"
                        onClick={() => void runChapterPrimaryAction()}
                        disabled={!detail || Boolean(busy) || (chapterFlow.state === "ready_to_adopt" && !chapterFlow.bodyArtifact)}
                      >
                        {chapterFlow.state === "ready_to_adopt" || chapterFlow.state === "historical" ? <Check size={14} /> : chapterFlow.state === "adopted" ? <Sparkles size={14} /> : <Play size={14} />}
                        {chapterFlow.actionLabel}
                      </button>
                    )}
                    {chapterFlow.state === "needs_revision" && chapterFlow.bodyArtifact && (
                      <button
                        className="secondary-action"
                        onClick={() => void approveBodyArtifact(chapterFlow.bodyArtifact!)}
                        disabled={Boolean(busy)}
                        title="跳过本轮修订，确认采用当前候选稿"
                      >
                        <Check size={14} /> {adoptionActionLabel}
                      </button>
                    )}
                  </>
                ) : (
                  <button onClick={() => runAgent(selectedStage)} disabled={!detail || Boolean(busy)}>
                    <Play size={14} /> {selectedBookArtifactCanIterate ? "基于当前版本迭代" : selectedStage === "revision" ? "生成修订" : "生成"}
                  </button>
                )}
                <button
                  type="button"
                  className="toolbar-icon-btn"
                  onClick={() => setVersionDrawerOpen((open) => !open)}
                  aria-expanded={versionDrawerOpen}
                  title={versionDrawerOpen ? "收起历史版本" : `历史版本${visibleArtifacts.length > 0 ? ` (${visibleArtifacts.length})` : ""}`}
                >
                  <History size={15} />
                  {visibleArtifacts.length > 0 && <span className="toolbar-icon-badge">{visibleArtifacts.length}</span>}
                </button>
                <DropdownMenu
                  label="更多"
                  className="toolbar-more"
                  triggerClassName="toolbar-more-trigger"
                  menuClassName="toolbar-more-menu"
                  menuWidth={168}
                  align="end"
                >
                  <button
                    onClick={deleteSelectedArtifact}
                    disabled={!selectedArtifact || Boolean(busy) || Boolean(selectedArtifactDeleteBlockReason)}
                    title={selectedArtifactDeleteBlockReason ?? "删除当前版本"}
                  >
                    <Trash2 size={14} />
                    {selectedArtifactDeleteBlockReason ?? "删除当前版本"}
                  </button>
                </DropdownMenu>
              </div>
            </div>

            {!isChapterWorkbench && productionStages.some((stage) => stage.id === selectedStage) && <div className="workflow-strip" aria-label="章节创作流程">
              <div className="workflow-steps">
                {productionStages.map((stage, index) => (
                  <div className="workflow-step-group" key={stage.id}>
                    <button
                      type="button"
                      className={stage.id === selectedStage ? "workflow-step active" : "workflow-step"}
                      onClick={() => {
                        setSelectedStage(stage.id);
                        setSelectedArtifactId(null);
                      }}
                    >
                      <span className="workflow-step-index">{index + 1}</span>
                      <span>{stage.label}</span>
                    </button>
                    {index < productionStages.length - 1 && <ChevronRight className="workflow-step-arrow" size={14} />}
                  </div>
                ))}
              </div>
            </div>}

            {versionDrawerOpen && (
              <div className="version-drawer">
              <div className="artifact-tabs">
                {visibleArtifacts.map((artifact) => (
                  <button
                    key={artifact.id}
                    className={artifact.id === selectedArtifact?.id ? "artifact-tab active" : "artifact-tab"}
                    onClick={() => {
                      setSelectedArtifactId(artifact.id);
                      setExplicitArchitectSourceId(
                        artifact.chapter_id == null &&
                        (artifact.stage === "setting" || artifact.stage === "outline" || artifact.stage === "characters")
                          ? artifact.id
                          : null
                      );
                    }}
                  >
                    v{artifact.version} · {stageLabel(artifact.stage)} · {artifact.status}
                    {selectedChapter?.current_artifact_id === artifact.id ? " · 当前正文" : ""}
                  </button>
                ))}
              </div>

              {selectedArtifact && visibleArtifacts.length > 1 && (
                <div className="compare-toolbar">
                  <span>对比基准</span>
                  <Select
                    value={String(compareArtifactId ?? "")}
                    onChange={(value) => setCompareArtifactId(Number(value) || null)}
                    options={[
                      { value: "", label: "不对比" },
                      ...visibleArtifacts
                      .filter((artifact) => artifact.id !== selectedArtifact.id)
                      .map((artifact) => ({ value: String(artifact.id), label: `v${artifact.version} · ${artifact.status}` })),
                    ]}
                  />
                </div>
              )}
              </div>
            )}

            <article className={runtime.streamingRun ? "artifact-view streaming-artifact" : "artifact-view"}>
              {runtime.streamingRun ? (
                <>
                  <div className="artifact-meta">
                    <strong>生成中</strong>
                    <button
                      type="button"
                      className="secondary-action"
                      onClick={() => void cancelStreamingAgentRun()}
                      disabled={busy === "停止 Agent" || runtime.streamingRun.status === "cancellation_requested"}
                    >
                      {busy === "停止 Agent" ? <Loader2 size={14} className="spin" /> : <X size={14} />}
                      {runtime.streamingRun.status === "cancellation_requested" ? "正在停止…" : "停止生成"}
                    </button>
                  </div>
                  {runtime.streamingRun.output ? <pre>{runtime.streamingRun.output}</pre> : <div className="streaming-placeholder" aria-label="等待输出"><Loader2 size={18} className="spin" /></div>}
                </>
              ) : selectedArtifact ? (
                <>
                  <div className="artifact-meta">
                    <strong>
                      {selectedArtifact.title}
                      {selectedArtifactIsCurrentBody && <span className="current-body-badge">当前正文</span>}
                    </strong>
                    <span>{new Date(selectedArtifact.created_at).toLocaleString()}</span>
                  </div>
                  {selectedBookArtifactCanIterate && (
                    <div className="empty-inline">局部迭代模式</div>
                  )}
                  {selectedArtifact.stage === "review" && reviewSourceArtifact && (
                    <div className="artifact-meta-sub">
                      <span>被审原文 · v{reviewSourceArtifact.version}</span>
                    </div>
                  )}
                  {selectedArtifact.stage === "review" && reviewSourceArtifact ? (
                    <pre className="review-source-content">{reviewSourceArtifact.content}</pre>
                  ) : selectedArtifact.stage === "review" &&
                    (selectedReviewIssues.length > 0 || selectedReviewSummary) ? (
                    <div className="empty-inline">试读结论见下方</div>
                  ) : (
                    <pre>{selectedArtifact.content}</pre>
                  )}
                </>
              ) : selectedArtifactSummary && selectedArtifactQuery.isFetching ? (
                <div className="empty-state"><Loader2 size={18} className="spin" /> 正在加载产物正文…</div>
              ) : (
                <div className="empty-state">暂无产物</div>
              )}
            </article>

            {selectedArtifact && compareArtifact && selectedArtifact.id !== compareArtifact.id && (
              <ArtifactDiffPanel selectedArtifact={selectedArtifact} compareArtifact={compareArtifact} />
            )}

            {selectedArtifact?.stage === "review" && (
            <div className="review-board">
              {selectedReviewSummary && (
                <section className="review-summary">
                  <div className="review-card-head">
                    <strong>试读结论</strong>
                  </div>
                  <p>{selectedReviewSummary}</p>
                </section>
              )}
              {selectedReviewIssues.length > 0 ? selectedReviewIssues.map((issue, index) => (
                <section className="review-card" key={`${issue.location}-${index}`}>
                  <div className="review-card-head">
                    <strong>{issue.issue_type}</strong>
                    <span>{issue.severity}</span>
                    </div>
                    <p><b>位置：</b>{issue.location}</p>
                    <p><b>原因：</b>{issue.reason}</p>
                    {issue.evidence_quote && <p><b>依据：</b>{issue.evidence_quote}</p>}
                    {issue.action_evidence_quote && <p><b>动作依据：</b>{issue.action_evidence_quote}</p>}
                    <p><b>建议：</b>{issue.suggestion}</p>
                </section>
              )) : (
                <div className="empty-state compact">未列出有可核对引文的试读问题。</div>
              )}
            </div>
            )}
            {reviewLedger.ledger_status === "unavailable" && (
              <p className="empty-inline">本次状态账本核对未完成，试读意见已保留。</p>
            )}
            {selectedArtifact?.stage === "review" &&
              ledgerContinuityReport &&
              selectedArtifact.parent_artifact_id === ledgerContinuityReport.artifact_id && (
              <section className="ledger-report" aria-label="连续性核对结果">
                <div className="ledger-report-head">
                  <strong>连续性核对</strong>
                  <span>{ledgerContinuityReport.issues.length > 0 ? `${ledgerContinuityReport.issues.length} 条需核对` : "未发现直接冲突"}</span>
                </div>
                <p>{ledgerContinuityReport.summary}</p>
                {ledgerContinuityReport.issues.map((issue, index) => (
                  <article className="ledger-issue" key={`${issue.entity_label}-${issue.candidate_quote}-${index}`}>
                    <strong>{issue.entity_label}</strong>
                    <span>{issue.severity}</span>
                    <p>{issue.reason}</p>
                    <p><b>候选稿：</b>{issue.candidate_quote}</p>
                    <p><b>{issue.source_chapter}：</b>{issue.source_quote}</p>
                    <small>{issue.suggestion}</small>
                  </article>
                ))}
              </section>
            )}
          </section>)}

          {/* Right: Agent chat belongs only to the workbench, never to read-only official content. */}
          {activeSurface === "workbench" && (
          <>
          <div
            className={assistantPanelResizing ? "assistant-resize-handle dragging" : "assistant-resize-handle"}
            role="separator"
            aria-label="调整 Agent 侧栏宽度"
            aria-orientation="vertical"
            aria-valuemin={ASSISTANT_PANEL_MIN_WIDTH}
            aria-valuemax={ASSISTANT_PANEL_MAX_WIDTH}
            aria-valuenow={assistantPanelWidth}
            tabIndex={0}
            title="拖动调整 Agent 侧栏宽度"
            onPointerDown={beginAssistantPanelResize}
            onPointerMove={resizeAssistantPanel}
            onPointerUp={endAssistantPanelResize}
            onPointerCancel={endAssistantPanelResize}
            onKeyDown={resizeAssistantPanelWithKeyboard}
          />
          <aside
            ref={assistantPanelRef}
            className="assistant-panel assistant-panel-v2"
            style={{ width: assistantPanelWidth, minWidth: assistantPanelWidth }}
          >
            <header className="assistant-workspace-header">
              <div className="assistant-workspace-identity">
                <div className="assistant-workspace-avatar"><Sparkles size={15} /></div>
                <div>
                  <strong>Agent 工作区</strong>
                  <span className="assistant-agent-role">
                    {agentMode === "solo" ? "单智能体 · 全流程" : "主 Agent · 编排"}
                  </span>
                </div>
              </div>
              <div className="assistant-mode-switch" role="radiogroup" aria-label="Agent 模式">
                <button
                  type="button"
                  role="radio"
                  aria-checked={agentMode === "squad"}
                  className={agentMode === "squad" ? "is-active" : ""}
                  onClick={() => updateAgentMode("squad")}
                >
                  小队
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={agentMode === "solo"}
                  className={agentMode === "solo" ? "is-active" : ""}
                  onClick={() => updateAgentMode("solo")}
                >
                  单智能体
                </button>
              </div>
            </header>

            <ConversationNavigation
              activeConversations={activeConversations}
              archivedConversations={archivedConversations}
              activeConversationId={activeConversationId}
              view={assistantPanelView}
              deletingConversationIds={deletingConversationIds}
              isBusy={conversationIsBusy}
              onCreate={() => void createNewConversation()}
              onSelect={switchConversation}
              onArchive={(conversationId) => void archiveConversation(conversationId)}
              onToggleHistory={toggleConversationHistory}
              onOpenArchived={(conversationId) => void restoreArchivedConversation(conversationId)}
              onDeleteArchived={(conversationId) => void removeConversation(conversationId)}
            />

            {assistantPanelView === "chat" ? (
            <div className="assistant-conversation-chat">
            <div
              ref={assistantFeedRef}
              className={`assistant-chat-feed${runtime.selectedSubagentRunId != null ? " assistant-chat-feed-subagent" : ""}`}
              onScroll={handleAssistantFeedScroll}
            >
              {activeConversationId == null ? (
                <div className="assistant-conversation-empty-state">
                  <strong>尚无会话</strong>
                  <span>点击右上角加号创建会话后即可开始聊天。</span>
                  <button type="button" onClick={() => void createNewConversation()}>
                    <Plus size={14} /> 新建会话
                  </button>
                </div>
              ) : assistantFeedItems.length === 0 && runtime.selectedSubagentRunId == null && (
                <article className="assistant-message assistant-message-agent assistant-empty-state">
                  <div className="assistant-message-body">
                    <div className="assistant-message-meta"><strong>Book Agent</strong><span>准备好了</span></div>
                  </div>
                </article>
              )}

              {runtime.selectedSubagentRunId == null && (
                <RunTimeline
                  items={assistantFeedItems}
                  summaries={runSummariesById}
                  onRequestPayloads={ensureRunPayloads}
                  childItems={childFeedItems}
                  childEvents={delegatedRunEvents}
                  onOpenChild={(runId) => {
                    const feed = assistantFeedRef.current;
                    if (feed) mainFeedScrollTopRef.current = feed.scrollTop;
                    assistantStickToBottomRef.current = true;
                    setRuntimeSelectedSubagentRunId(activeConversationId, runId);
                  }}
                  onCancelChild={(runId) => void cancelChildRun(runId)}
                  cancellingChildRunIds={cancellingChildRunIds}
                  onApplyProposal={(proposal) => void applyAgentProposal(proposal)}
                  onRejectProposal={(proposal) => void rejectAgentProposal(proposal)}
                  actionBusy={busy != null}
                  streamingRunId={runtime.streamingRun?.id}
                  onOpenArtifact={openRunArtifact}
                />
              )}

              <AssistantChatLoading active={runtime.selectedSubagentRunId == null && (orchestratorRunIsActive || Boolean(runtime.streamingRun))} />

              {runtime.selectedSubagentRunId != null && (
                <>
                  <nav className="assistant-breadcrumb" aria-label="子 Agent 会话位置">
                    <button type="button" className="assistant-breadcrumb-root" onClick={() => setRuntimeSelectedSubagentRunId(activeConversationId, null)}>
                      <ChevronLeft size={13} /> 主 Agent
                    </button>
                    <span className="assistant-breadcrumb-sep">/</span>
                    <strong className="assistant-breadcrumb-title">
                      {selectedSubagentEvents[0]?.task_title || selectedSubagentSummary?.run.task_title || "子 Agent 会话"}
                    </strong>
                  </nav>
                  {selectedSubagentSummary && (
                    <p className="assistant-subagent-meta">
                      运行 #{selectedSubagentSummary.run.id} · {runStatusLabel(selectedSubagentSummary.run.status)}
                      {selectedSubagentSummary.run.elapsed_ms > 0 ? ` · ${selectedSubagentSummary.run.elapsed_ms.toLocaleString()} ms` : ""}
                      {` · ${selectedSubagentSummary.tool_invocations.length} 次工具调用`}
                    </p>
                  )}
                  {selectedSubagentSummary
                    && (selectedSubagentSummary.run.status === "failed" || selectedSubagentSummary.run.status === "cancelled") && (
                    <AssistantNarrationRow
                      tone="warning"
                      content={selectedSubagentSummary.run.error?.trim()
                        || (selectedSubagentSummary.run.status === "failed"
                          ? "子 Agent 运行失败，没有返回内容。"
                          : "子 Agent 运行已取消，没有返回内容。")}
                    />
                  )}
                  <RunTimeline
                    items={selectedSubagentProcess}
                    summaries={runSummariesById}
                    onRequestPayloads={ensureRunPayloads}
                    variant="child"
                    childItems={childFeedItems}
                    childEvents={delegatedRunEvents}
                    onOpenChild={(runId) => setRuntimeSelectedSubagentRunId(activeConversationId, runId)}
                    onCancelChild={(runId) => void cancelChildRun(runId)}
                    cancellingChildRunIds={cancellingChildRunIds}
                    onApplyProposal={(proposal) => void applyAgentProposal(proposal)}
                    onRejectProposal={(proposal) => void rejectAgentProposal(proposal)}
                    actionBusy={busy != null}
                    onOpenArtifact={openRunArtifact}
                  />
                  <AssistantChatLoading active={Boolean(runtime.streamingRun) && !selectedSubagentTerminal} />
                </>
              )}

            </div>

            <div className="assistant-composer-dock">
            <div className="assistant-composer">
              {runtime.revisionTarget && (
                <div className="chapter-agent-handoff">
                  <span>修订目标 · {detail?.chapters.find((chapter) => chapter.id === runtime.revisionTarget?.chapterId)?.title ?? "指定章节"}</span>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="解除修订目标"
                    title="解除修订目标"
                    onClick={() => updateConversationRuntime(activeConversationId, { revisionTarget: null })}
                  ><X size={13} /></button>
                </div>
              )}
              <textarea
                ref={assistantInputRef}
                className="assistant-chat-input"
                rows={3}
                value={runtime.draft}
                disabled={activeConversationId == null}
                placeholder={selectedBookArtifactCanIterate ? "告诉 Agent 只改哪里，其他内容保持不变…" : "今天帮你推进什么？"}
                onChange={(event) => setRuntimeDraft(activeConversationId, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  if (shouldIgnoreAssistantEnter({
                    isComposing: event.nativeEvent.isComposing,
                    keyCode: event.nativeEvent.keyCode,
                  })) return;
                  // Shift/Alt+Enter 交给 textarea 插入换行；Enter 与 Ctrl/Cmd+Enter 发送。
                  if (event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  submitAssistantPrompt();
                }}
              />
              <div className="assistant-composer-actions">
                <div className="assistant-composer-tools">
                  <button
                    type="button"
                    className="assistant-composer-tool-button"
                    onClick={() => setRuntimeAdvancedOpen(activeConversationId, (open) => !open)}
                    aria-expanded={runtime.advancedOpen}
                    aria-label={runtime.advancedOpen ? "收起工作区工具" : "打开工作区工具"}
                    title={runtime.advancedOpen ? "收起工作区工具" : "打开工作区工具"}
                  >
                    {runtime.advancedOpen ? <X size={17} /> : <Plus size={17} />}
                    {pendingActionProposalCount > 0 && <span className="assistant-composer-tool-badge">{pendingActionProposalCount}</span>}
                  </button>
                  <span className="assistant-composer-context-label">
                    <Sparkles size={12} />
                    <span className="assistant-ellipsis-text">{activeAgent?.name ?? (agentMode === "solo" ? "单智能体" : "主 Agent")}</span>
                  </span>
                  <span className="assistant-composer-model" title={orchestratorModel}>
                    {compactAssistantModelName(orchestratorModel)}
                  </span>
                </div>
                {/* 停止按钮就地替换发送按钮：和 ZCode 一致，运行中在右下角就能停，
                    不用把视线移到面板右上角。 */}
                {orchestratorRunIsActive ? (
                  <button
                    type="button"
                    className="assistant-send-button assistant-stop-button"
                    onClick={() => void cancelOrchestratorRun()}
                    disabled={runtime.cancellationRequested || busy === "停止 Agent"}
                    title={runtime.cancellationRequested ? "正在停止 Agent" : "停止 Agent（Esc）"}
                    aria-label={runtime.cancellationRequested ? "正在停止 Agent" : "停止 Agent"}
                  >
                    {runtime.cancellationRequested
                      ? <Loader2 size={14} className="spin" />
                      : <><Square size={13} fill="currentColor" /> <span>停止</span></>}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`assistant-send-button${busy === "主 Agent" ? " is-busy" : ""}`}
                    onClick={submitAssistantPrompt}
                    disabled={activeConversationId == null || !detail || !runtime.draft.trim() || Boolean(busy)}
                    title={busy === "主 Agent" ? "执行中" : "发送"}
                    aria-label={busy === "主 Agent" ? "执行中" : "发送"}
                  >
                    {busy === "主 Agent"
                      ? <Loader2 size={14} className="spin" />
                      : <><Send size={14} /> <span>发送</span></>}
                  </button>
                )}
              </div>
            </div>

            <details
              className="assistant-advanced-controls"
              open={runtime.advancedOpen}
              onToggle={(event) => setRuntimeAdvancedOpen(activeConversationId, event.currentTarget.open)}
            >
              <summary>
                <SlidersHorizontal size={14} />
                <strong>工作区工具</strong>
                <span>参考资料与质量检查{pendingActionProposalCount > 0 ? ` · ${pendingActionProposalCount} 条待确认` : ""}</span>
              </summary>
              <div className="assistant-advanced-content">
            <section className="panel next-action-panel">
              <input
                ref={referenceFileInputRef}
                className="visually-hidden"
                type="file"
                accept=".txt,text/plain"
                onChange={importReferenceFile}
              />
              <section className={`reference-selection-panel${referenceMaterials.length === 0 ? " empty" : ""}`}>
                <div className="reference-selection-head">
                  <div className="reference-selection-title">
                    <BookOpen size={14} />
                    <div>
                      <strong>仿写参考</strong>
                      <span>{referenceMaterials.length > 0 ? `${selectedReferenceIds.size} / ${referenceMaterials.length} 份启用` : "未导入"}</span>
                    </div>
                  </div>
                  <div className="reference-selection-actions">
                    {referenceMaterials.length > 0 && (
                      <label title="本次生成是否使用仿写参考">
                        <input
                          type="checkbox"
                          checked={activeReferenceSelection.enabled}
                          onChange={(event) => updateActiveReferenceSelection({ enabled: event.target.checked })}
                        />
                        启用
                      </label>
                    )}
                    <button
                      type="button"
                      className="icon-btn tooltip-button"
                      onClick={() => referenceFileInputRef.current?.click()}
                      disabled={!detail || Boolean(busy)}
                      title="导入 TXT"
                      aria-label="导入 TXT"
                    >
                      <Plus size={14} />
                    </button>
                  </div>
                </div>
                {referenceMaterials.length > 0 && (
                  <div className="reference-selection-list">
                    {referenceMaterials.map((material) => (
                      <article className="reference-selection-material" key={material.id}>
                        <label title={material.enabled ? material.file_name : "资料已停用"}>
                          <input
                            type="checkbox"
                            checked={material.enabled && selectedReferenceIds.has(material.id)}
                            onChange={() => toggleReferenceSource(material.id)}
                            disabled={!material.enabled || !activeReferenceSelection.enabled}
                          />
                          <span>{material.file_name}</span>
                        </label>
                        <small>{material.char_count.toLocaleString()} 字</small>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => void removeReferenceMaterial(material)}
                          title="移除参考"
                          aria-label={`移除参考 ${material.file_name}`}
                          disabled={Boolean(busy)}
                        >
                          <Trash2 size={13} />
                        </button>
                        <details className="reference-material-options">
                          <summary>设置</summary>
                          <div className="reference-tag-list">
                            {(["style", "structure"] as ReferenceTag[]).map((tag) => (
                              <label key={tag}>
                                <input
                                  type="checkbox"
                                  checked={material.tags.includes(tag)}
                                  onChange={(event) => {
                                    const tags = event.target.checked
                                      ? [...material.tags, tag]
                                      : material.tags.filter((item) => item !== tag);
                                    if (tags.length > 0) void updateReferenceMaterial(material, { tags });
                                  }}
                                  disabled={Boolean(busy) || (material.tags.length === 1 && material.tags.includes(tag))}
                                />
                                {referenceTagLabel(tag)}
                              </label>
                            ))}
                          </div>
                        </details>
                      </article>
                    ))}
                  </div>
                )}
              </section>
              <button
                className="secondary-action"
                onClick={previewAgentContext}
                disabled={!detail || Boolean(busy)}
              >
                <Eye size={14} /> 预览生成上下文
              </button>
              {contextPreview && (
                <section className="context-preview-panel">
                  <div className="context-preview-head">
                    <div>
                      <strong>{agentCatalog.find((agent) => agent.stage === contextPreview.stage)?.name ?? "当前 Agent"}将使用的上下文</strong>
                      <span>{contextPreview.total_chars.toLocaleString()} 字符 · 约 {contextPreview.estimated_tokens.toLocaleString()} tokens</span>
                    </div>
                    <button className="icon-btn" onClick={() => setContextPreview(null)} title="关闭上下文预览" aria-label="关闭上下文预览">×</button>
                  </div>
                  <p className="context-preview-note">预览 · 可能产生费用 · 只读</p>
                  <details className="context-preview-section">
                    <summary>Agent 角色规则</summary>
                    <pre>{contextPreview.system_prompt}</pre>
                  </details>
                  {contextPreview.segments.map((segment) => (
                    <details className="context-preview-section" key={`${segment.label}-${segment.chars}`}>
                      <summary>
                        <span>{segment.label}</span>
                        <small>{segment.chars.toLocaleString()} 字符{segment.truncated ? " · 已截断预览" : ""}</small>
                      </summary>
                      <pre>{segment.content}</pre>
                    </details>
                  ))}
                </section>
              )}
            </section>

            <AgentRunInspector
              run={runtime.lastAgentRun}
              proposals={actionProposals}
              busy={Boolean(busy)}
              onApplyProposal={(proposal) => void applyAgentProposal(proposal)}
              onRejectProposal={(proposal) => void rejectAgentProposal(proposal)}
            />

            {isChapterWorkbench && chapterFlow && (
              <section className="panel next-action-panel chapter-candidate-panel">
                <div className="panel-title">
                  <Sparkles size={14} />
                  候选稿
                </div>
                <div className="chapter-candidate-card">
                  <div className="chapter-candidate-card-head">
                    <strong>
                      {chapterFlow.bodyArtifact
                        ? `${chapterFlow.bodyArtifact.stage === "revision" ? "修订稿" : "正文"} v${chapterFlow.bodyArtifact.version}`
                        : "尚无候选稿"}
                    </strong>
                    <span>{chapterFlow.label}</span>
                  </div>
                  {chapterFlow.reviewArtifact && (
                    <p>
                      试读报告：{chapterFlow.reviewIssueCount > 0 ? `发现 ${chapterFlow.reviewIssueCount} 个问题` : "未发现结构化问题"}
                    </p>
                  )}
                </div>
              </section>
            )}

            <details className="tools-group">
              <summary>质量与连续性</summary>
              <div className="tools-group-content">

            <section className="panel">
              <div className="panel-title">
                <BarChart3 size={14} />
                质量检查
              </div>
              <button
                onClick={analyzeChapterGate}
                disabled={
                  !detail ||
                  !selectedChapter ||
                  !selectedArtifact ||
                  (selectedArtifact.stage !== "draft" && selectedArtifact.stage !== "revision") ||
                  Boolean(busy)
                }
              >
                <Check size={14} /> 通过前检查
              </button>
              {chapterGateReport?.recommended_action === "split" && (
                <button
                  onClick={generateSplitPlan}
                  disabled={!detail || !selectedChapter || !selectedArtifact || Boolean(busy)}
                >
                  <Rows3 size={14} /> 生成重规划方案
                </button>
              )}
              {chapterGateReport && (
                <div className="quality-report">
                  <p className="quality-subtle">
                    检查对象：
                    {gateArtifact
                      ? `${gateArtifact.stage === "revision" ? "修订稿" : "草稿"} v${gateArtifact.version} · artifact #${gateArtifact.id}`
                      : `artifact #${chapterGateReport.artifact_id}`}
                  </p>
                  <div className={`quality-score ${chapterGateReport.passed ? "strong" : "weak"}`}>
                    <strong>{chapterGateReport.blockers.length}</strong>
                    <span>{chapterGateReport.passed ? "通过" : "阻断"}</span>
                  </div>
                  <p className="quality-summary">{chapterGateReport.summary}</p>
                  <p className="quality-summary">
                    建议动作：{recommendationLabel(chapterGateReport.recommended_action)} · {chapterGateReport.action_reason}
                  </p>
                  <div className="quality-warnings">
                    {chapterGateReport.blockers.map((blocker, index) => (
                      <article className="quality-warning" key={`${blocker.kind}-${blocker.title}-${index}`}>
                        <strong>{blocker.title}</strong>
                        <p>{blocker.detail}</p>
                        <span>{blocker.kind} · {blocker.severity} · {blocker.suggestion}</span>
                      </article>
                    ))}
                    {chapterGateReport.blockers.length === 0 && (
                      <div className="empty-inline">无硬阻断</div>
                    )}
                  </div>
                </div>
              )}
              {chapterSplitPlan && (
                <div className="quality-report">
                  <div className="quality-score needs_revision">
                    <strong>重规划</strong>
                    <span>{chapterSplitPlan.suggested_current_title} {"->"} {chapterSplitPlan.suggested_next_title}</span>
                  </div>
                  <p className="quality-summary">{chapterSplitPlan.rationale}</p>
                  <div className="button-row split-plan-actions">
                    <button onClick={useSplitPlanForRevision} disabled={Boolean(busy)}>
                      <RefreshCcw size={14} /> 写入修订要求
                    </button>
                    <button onClick={createOrOpenNextChapterFromSplit} disabled={Boolean(busy)}>
                      <Plus size={14} /> 创建/打开下一章
                    </button>
                    <button onClick={applySplitCurrentTitle} disabled={!selectedChapter || Boolean(busy)}>
                      <Edit3 size={14} /> 应用当前章标题
                    </button>
                  </div>
                  <div className="quality-warnings">
                    <article className="quality-warning">
                      <strong>当前章任务</strong>
                      <p>{chapterSplitPlan.current_chapter_mission}</p>
                      <span>建议标题：{chapterSplitPlan.suggested_current_title}</span>
                    </article>
                    <article className="quality-warning">
                      <strong>下一章任务</strong>
                      <p>{chapterSplitPlan.next_chapter_mission}</p>
                      <span>建议标题：{chapterSplitPlan.suggested_next_title}</span>
                    </article>
                  </div>
                  <div className="split-plan-grid">
                    <article className="quality-warning">
                      <strong>当前章主保留</strong>
                      <ul className="split-plan-list">
                        {chapterSplitPlan.keep_in_current.map((item, index) => (
                          <li key={`keep-${index}`}>{item}</li>
                        ))}
                      </ul>
                    </article>
                    <article className="quality-warning">
                      <strong>后移到下一章</strong>
                      <ul className="split-plan-list">
                        {chapterSplitPlan.move_to_next.map((item, index) => (
                          <li key={`move-${index}`}>{item}</li>
                        ))}
                      </ul>
                    </article>
                    <article className="quality-warning">
                      <strong>当前章收尾节拍</strong>
                      <ul className="split-plan-list">
                        {chapterSplitPlan.carryover_closing_beats.map((item, index) => (
                          <li key={`close-${index}`}>{item}</li>
                        ))}
                      </ul>
                    </article>
                    <article className="quality-warning">
                      <strong>下一章开场节拍</strong>
                      <ul className="split-plan-list">
                        {chapterSplitPlan.next_chapter_opening_beats.map((item, index) => (
                          <li key={`open-${index}`}>{item}</li>
                        ))}
                      </ul>
                    </article>
                  </div>
                </div>
              )}
              {qualityReport && (
                <div className="quality-report">
                  <p className="quality-subtle">
                    检查对象：
                    {qualityArtifact
                      ? `${qualityArtifact.stage === "revision" ? "修订稿" : qualityArtifact.stage === "draft" ? "草稿" : qualityArtifact.stage} v${qualityArtifact.version} · artifact #${qualityArtifact.id}`
                      : `artifact #${qualityReport.artifact_id}`}
                  </p>
                  <div className={`quality-score ${qualityReport.verdict}`}>
                    <strong>{qualityReport.score}</strong>
                    <span>{qualityVerdictLabel(qualityReport.verdict)}</span>
                  </div>
                  <p className="quality-summary">{qualityReport.summary}</p>
                  <div className="quality-metrics">
                    {qualityReport.metrics.slice(0, 8).map((metric) => (
                      <div className="quality-metric" key={metric.label}>
                        <span>{metric.label}</span>
                        <strong>{formatMetricValue(metric.value, metric.unit)}</strong>
                      </div>
                    ))}
                  </div>
                  <div className="quality-warnings">
                    {qualityReport.warnings.slice(0, 4).map((warning) => (
                      <article className="quality-warning" key={warning.title}>
                        <strong>{warning.title}</strong>
                        <p>{warning.detail}</p>
                        <span>{warning.suggestion}</span>
                      </article>
                    ))}
                  </div>
                </div>
              )}
            </section>

            <section className="panel">
              <div className="panel-title">
                <Rows3 size={14} />
                连续性审校
              </div>
              <button
                onClick={reviewContinuity}
                disabled={!detail || detail.chapters.length < 2 || Boolean(busy)}
              >
                <Rows3 size={14} /> 审校多章衔接
              </button>
              {continuityReport && (
                <div className="quality-report">
                  <div className={`quality-score ${continuityReport.verdict}`}>
                    <strong>{continuityReport.chapter_titles.length}</strong>
                    <span>{qualityVerdictLabel(continuityReport.verdict)}</span>
                  </div>
                  <p className="quality-summary">{continuityReport.summary}</p>
                  <div className="quality-warnings">
                    {continuityReport.issues.map((issue, index) => (
                      <article className="quality-warning" key={`${issue.issue_type}-${index}`}>
                        <strong>{issue.issue_type}</strong>
                        <p>{issue.reason}</p>
                        <span>{issue.chapters.join(" / ")} · {issue.suggestion}</span>
                      </article>
                    ))}
                  </div>
                </div>
              )}
            </section>

            </div>
            </details>

            <details className="tools-group">
              <summary>资料检索</summary>
              <div className="tools-group-content">
            <section className="panel">
              <div className="panel-title">
                <Search size={14} />
                历史检索
              </div>
              <textarea
                rows={3}
                value={contextQuery}
                placeholder="搜索旧人物、物件、线索或事件"
                onChange={(event) => {
                  setContextQuery(event.target.value);
                  setContextRerank(null);
                }}
              />
              <div className="context-search-actions">
                <button onClick={searchContext} disabled={!detail || !contextQuery.trim() || Boolean(busy)}>
                  <Search size={14} /> 检索全书资料
                </button>
                <button
                  className="secondary-action"
                  onClick={rerankContext}
                  disabled={!detail || contextSnippets.length === 0 || Boolean(busy)}
                >
                  <Sparkles size={14} /> AI 筛选
                </button>
              </div>
              {contextSnippets.length > 0 && (
                <div className="context-result-group">
                  <div className="context-result-group-head">
                    <strong>原始召回结果</strong>
                    <span>{contextSnippets.length} 条</span>
                  </div>
                  <div className="context-results">
                  {contextSnippets.map((snippet, index) => (
                    <article className="context-snippet" key={`${snippet.source_label}-${snippet.matched_term}-${index}`}>
                      <div className="context-snippet-head">
                        <strong>{snippet.source_label}</strong>
                        <span>{snippet.matched_term}</span>
                      </div>
                      <p>{snippet.content}</p>
                    </article>
                  ))}
                  </div>
                </div>
              )}
              {contextRerank && (
                <div className="context-result-group context-rerank-group">
                  <div className="context-result-group-head">
                    <strong>AI 筛选结果</strong>
                    <span>{contextRerank.status === "fallback" ? "原始候选回退" : `${contextRerank.selected.length} 条`}</span>
                  </div>
                  {contextRerank.error && <p className="context-rerank-error">{contextRerank.error}</p>}
                  {contextRerank.selected.length > 0 ? (
                    <div className="context-results">
                      {contextRerank.selected.map((snippet) => (
                        <article className="context-snippet" key={`reranked-${snippet.candidate_id}`}>
                          <div className="context-snippet-head">
                            <strong>{snippet.source_label}</strong>
                            <span>{snippet.category} · {snippet.matched_term}</span>
                          </div>
                          <p>{snippet.content}</p>
                          <small>{snippet.reason}</small>
                        </article>
                      ))}
                    </div>
                  ) : <p className="context-rerank-empty">暂无相关候选</p>}
                </div>
              )}
            </section>


            </div>
            </details>

              </div>
            </details>
            </div>
            </div>
            ) : null}
          </aside>
          </>
          )}
          </>
        </div>
      </section>

      <NewProjectModal
        isOpen={showNewProjectModal}
        onClose={() => {
          setShowNewProjectModal(false);
          setNewProject(defaultProject);
        }}
        onSubmit={createProject}
        formData={newProject}
        onFormChange={setNewProject}
        busy={Boolean(busy)}
      />

      {projectDraft && (
        <ProjectEditorModal
          isOpen={showProjectEditor}
          onClose={() => setShowProjectEditor(false)}
          onSubmit={updateProject}
          formData={projectDraft}
          onFormChange={setProjectDraft}
          busy={Boolean(busy)}
        />
      )}

      {projectPendingDeletion && (
        <div
          className="modal-overlay"
          role="presentation"
          onClick={() => {
            if (!busy) setProjectPendingDeletion(null);
          }}
        >
          <section
            className="modal project-delete-confirmation"
            role="dialog"
            aria-modal="true"
            aria-labelledby="project-delete-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="modal-header">
              <h2 id="project-delete-title">删除书籍</h2>
            </header>
            <div className="modal-body">
              <p>确定删除《{projectPendingDeletion.title}》吗？</p>
              <p className="project-delete-warning">该书籍的章节、产物和记录都会一并删除，且无法恢复。若有 Agent 任务正在运行，请先停止或等待任务结束。</p>
            </div>
            <footer className="modal-footer">
              <button onClick={() => setProjectPendingDeletion(null)} disabled={Boolean(busy)}>取消</button>
              <button className="btn-danger" onClick={() => void deleteProject(projectPendingDeletion)} disabled={Boolean(busy)}>
                {busy === "删除书籍" ? "正在删除..." : "删除书籍"}
              </button>
            </footer>
          </section>
        </div>
      )}

    </main>
  );
}
