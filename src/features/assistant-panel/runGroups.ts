import type { AgentRunSummary } from "../../types";
import type { AssistantFeedItem } from "./timeline";

/*
 * 把一次主运行的过程条目收成一张运行卡。
 *
 * 面板里真正占地方的是思考行与工具行：一次生成能刷出几十行，用户却只想知道
 * 「这次做了什么、成没成、用了多久」。因此把同一轮运行的过程条目折叠成一行摘要，
 * 提问与答复仍然始终可见。
 *
 * 纯逻辑，无 React、无 IO。
 */

/** 只有这些条目会进运行卡；消息、答复、子任务行始终单独呈现。 */
const PROCESS_KINDS = new Set(["thinking", "tool", "tool_group", "plan", "narration"]);

export type AssistantRunGroup = {
  kind: "run_group";
  id: string;
  runId: number;
  title: string;
  status: string;
  statusLabel: string;
  elapsedMs: number | null;
  toolCount: number;
  items: AssistantFeedItem[];
};

export type AssistantFeedBlock = AssistantFeedItem | AssistantRunGroup;

function statusLabel(status: string): string {
  if (status === "success") return "已完成";
  if (status === "failed") return "失败";
  if (status === "cancelled") return "已停止";
  if (["running", "streaming", "cancellation_requested"].includes(status)) return "执行中";
  return status;
}

/** 运行卡标题：优先用运行记录里的任务名，没有就退回阶段名。 */
function groupTitle(runId: number, summary?: AgentRunSummary): string {
  const taskTitle = summary?.run.task_title?.trim();
  if (taskTitle) return taskTitle;
  const stage = summary?.run.stage?.trim();
  if (stage) return stage;
  return `运行 #${runId}`;
}

/**
 * 没有运行摘要时按过程条目推断状态：还有工具在跑就是执行中，
 * 出现失败工具就是失败，其余按已完成算。
 */
function deriveStatus(items: AssistantFeedItem[]): string {
  if (items.some((item) => item.kind === "tool" && item.status === "running")) return "running";
  if (items.some((item) => item.kind === "tool" && item.status === "failed")) return "failed";
  return "success";
}

/**
 * 按运行分组过程条目。
 *
 * 只有相邻的同类条目才会并成一张卡：消息、答复与子任务行会把时间线切开，
 * 拆开的部分各自成卡，读起来仍然是「这一轮发生了什么」。
 */
export function groupRunProcessItems(
  items: AssistantFeedItem[],
  summaries: Record<number, AgentRunSummary> = {},
): AssistantFeedBlock[] {
  const blocks: AssistantFeedBlock[] = [];
  let current: AssistantRunGroup | null = null;

  const flush = () => {
    if (current) blocks.push(current);
    current = null;
  };

  for (const item of items) {
    const processable = PROCESS_KINDS.has(item.kind) && "runId" in item && typeof item.runId === "number";
    if (!processable) {
      flush();
      blocks.push(item);
      continue;
    }
    const runId = item.runId;
    if (current && current.runId === runId) {
      current.items.push(item);
      continue;
    }
    flush();
    current = {
      kind: "run_group",
      // 同一轮运行可能被消息切开而分成多段，序号保证 id 不重复。
      id: `run-group-${runId}-${blocks.length}`,
      runId,
      title: groupTitle(runId, summaries[runId]),
      status: "running",
      statusLabel: statusLabel("running"),
      elapsedMs: summaries[runId]?.run.elapsed_ms ?? null,
      toolCount: 0,
      items: [item],
    };
  }
  flush();

  for (const block of blocks) {
    if (block.kind !== "run_group") continue;
    const summary = summaries[block.runId];
    const status = summary?.run.status ?? deriveStatus(block.items);
    block.status = status;
    block.statusLabel = statusLabel(status);
    block.elapsedMs = summary?.run.elapsed_ms ?? null;
    block.title = groupTitle(block.runId, summary);
    block.toolCount = block.items.filter((entry) => entry.kind === "tool").length;
  }
  return blocks;
}
