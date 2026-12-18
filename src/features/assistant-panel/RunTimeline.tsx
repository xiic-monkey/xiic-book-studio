import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, ChevronRight, Copy, ListChecks, Pencil, RefreshCcw } from "lucide-react";
import type { ActionProposal, AgentRunSummary, RunEvent, ToolInvocation } from "../../types";
import {
  AssistantNarrationRow,
  AssistantPlanRow,
  AssistantProposalRow,
  AssistantReasoningRow,
  AssistantSubagentRow,
  AssistantToolGroupRow,
  AssistantToolRow,
  assistantToolGlyph,
} from "../agent-runs/ConversationTimelineRows";
import { proposalTypeLabel, toolLabel } from "../agent-runs/toolLabels";
import type { AssistantFeedItem, AssistantRetryContext, AssistantToolItem } from "./timeline";
import type { AssistantFeedBlock } from "./runGroups";
import { groupRunProcessItems } from "./runGroups";
import {
  childRunState,
  childRunStatusLabel,
  compactAssistantOutput,
  findInvocation,
  planProgressLabel,
  toolGroupCountsLabel,
  toolMetaLabel,
} from "./timeline";

/*
 * 运行控制台时间线：把 RunEvent 派生的条目渲染成原生 harness 的执行流。
 * 工具载荷（参数/结果）不在事件里，展开某一行时才按 run 懒取，所以这里只依赖 summaries 缓存。
 * 子任务默认就地展开，"单独查看"仍可进入全屏子会话视图。
 */

type RunTimelineProps = {
  items: AssistantFeedItem[];
  summaries: Record<number, AgentRunSummary>;
  onRequestPayloads: (runId: number) => void;
  /** 子会话内联视图：只传该 run 自己的条目，长输出折叠、正文不再当主回答。 */
  variant?: "main" | "child";
  childItems?: Record<number, AssistantFeedItem[]>;
  childEvents?: Record<number, RunEvent[]>;
  onOpenChild?: (runId: number) => void;
  onCancelChild?: (runId: number) => void;
  cancellingChildRunIds?: number[];
  onApplyProposal?: (proposal: ActionProposal) => void;
  onRejectProposal?: (proposal: ActionProposal) => void;
  actionBusy?: boolean;
  lastOutputItemId?: string | null;
  liveOutputItemId?: string | null;
  onOpenCandidate?: () => void;
  candidateLabel?: string;
  /** 运行失败后就地重试：带上这条运行当初收到的指令。 */
  onRetryRun?: (prompt: string, context?: AssistantRetryContext) => void;
  /** 复制提问或答复。 */
  onCopyMessage?: (content: string) => void;
  /** 把提问放回输入框，改完再发。 */
  onEditMessage?: (content: string) => void;
};

function toolSections(invocation: ToolInvocation | undefined) {
  if (!invocation) return undefined;
  return [
    { label: "参数", text: JSON.stringify(invocation.arguments, null, 2) },
    {
      label: invocation.error ? "错误" : "结果",
      text: invocation.error ?? JSON.stringify(invocation.result, null, 2),
    },
  ];
}

type Props = Pick<RunTimelineProps, "summaries" | "onRequestPayloads" | "childItems" | "childEvents"
  | "onOpenChild" | "onCancelChild" | "cancellingChildRunIds" | "onApplyProposal" | "onRejectProposal" | "actionBusy">;

function ToolRow({
  tool,
  summaries,
  onRequestPayloads,
}: {
  tool: AssistantToolItem;
  summaries: RunTimelineProps["summaries"];
  onRequestPayloads: (runId: number) => void;
}) {
  const invocation = summaries[tool.runId] ? findInvocation(tool, summaries[tool.runId].tool_invocations) : undefined;
  return (
    <AssistantToolRow
      icon={assistantToolGlyph(tool.toolKey)}
      label={toolLabel(tool.toolKey)}
      status={tool.status}
      summary={tool.summary}
      meta={toolMetaLabel(tool, invocation)}
      sections={toolSections(invocation)}
      onExpand={() => onRequestPayloads(tool.runId)}
    />
  );
}

function ChildOutputBlock({ content }: { content: string }) {
  if (content.trim().length > 240 || /[\[{]/.test(content.trim())) {
    return (
      <details className="assistant-subagent-output-panel">
        <summary><span>查看输出</span><small>{content.trim().length} 字</small></summary>
        <pre>{content}</pre>
      </details>
    );
  }
  return <p className="assistant-subagent-output">{content}</p>;
}

/**
 * 静默计时器：只在存在运行中的子任务时跳动。
 *
 * 子 Agent 等模型响应期间不会产生事件，没有这个计时器，界面只能显示
 * 「执行中」，看起来就像卡死。
 */
function useNowTick(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** 运行时长：小于 1 秒显示毫秒，否则显示到 0.1 秒。 */
function formatRunDuration(elapsedMs: number): string {
  if (elapsedMs < 1000) return `${elapsedMs} ms`;
  return `${(elapsedMs / 1000).toFixed(1)} s`;
}

function TimelineRows({ items, isMainRun, ...props }: {
  items: AssistantFeedItem[];
  isMainRun: boolean;
} & Props & Pick<RunTimelineProps, "lastOutputItemId" | "liveOutputItemId" | "onOpenCandidate" | "candidateLabel"
  | "onRetryRun" | "onCopyMessage" | "onEditMessage">) {
  const [childOverrides, setChildOverrides] = useState<Record<number, boolean>>({});
  const [groupOverrides, setGroupOverrides] = useState<Record<string, boolean>>({});
  const { summaries, onRequestPayloads } = props;
  // 只要这一层里有运行中的子任务，就启动静默计时。
  const hasRunningChild = items.some(
    (item) => item.kind === "subagent"
      && childRunState(props.childEvents?.[item.runId] ?? [], summaries[item.runId]?.run.status).running,
  );
  const now = useNowTick(hasRunningChild);
  // 主会话里，同一轮运行的过程条目收成一张运行卡；子会话本身就是单次运行，不再分组。
  const blocks: AssistantFeedBlock[] = isMainRun
    ? groupRunProcessItems(items, summaries)
    : items;

  const renderItem = (item: AssistantFeedBlock): ReactNode => {
    switch (item.kind) {
      case "run_group": {
        const group = item;
        // 运行中的卡片默认展开，跑完的默认收起，用户可以随时改。
        const open = groupOverrides[group.id] ?? group.status === "running";
        return (
          <details
            key={group.id}
            className="assistant-tl-item assistant-run-group"
            open={open}
            onToggle={(event) => setGroupOverrides((current) => ({
              ...current,
              [group.id]: event.currentTarget.open,
            }))}
          >
            <summary className={`assistant-tl-row${open ? " is-open" : ""}`}>
              <span className="assistant-tl-icon"><ListChecks size={14} /></span>
              <span className="assistant-tl-label assistant-tl-label-fluid">{group.title}</span>
              <span className="assistant-tl-sep">·</span>
              <span className={`assistant-tl-status${group.status === "running" ? " is-running" : ""}`}>
                {group.statusLabel}
              </span>
              {group.elapsedMs != null && group.elapsedMs > 0 && (
                <>
                  <span className="assistant-tl-sep">·</span>
                  <span className="assistant-tl-status">{formatRunDuration(group.elapsedMs)}</span>
                </>
              )}
              {group.toolCount > 0 && (
                <>
                  <span className="assistant-tl-sep">·</span>
                  <span className="assistant-tl-status">{group.toolCount} 次工具调用</span>
                </>
              )}
              <ChevronRight size={14} className="assistant-tl-chevron" />
            </summary>
            <div className="assistant-run-group-body">
              {group.items.map((entry) => renderItem(entry))}
            </div>
          </details>
        );
      }
      case "user":
        return (
          <article className="assistant-message assistant-message-user" key={item.id}>
            <div className="assistant-message-body">
              <p>{item.content}</p>
              <div className="assistant-message-actions">
                {props.onCopyMessage && (
                  <button
                    type="button"
                    className="assistant-message-action"
                    title="复制"
                    aria-label="复制这条提问"
                    onClick={() => props.onCopyMessage?.(item.content)}
                  >
                    <Copy size={12} />
                  </button>
                )}
                {props.onEditMessage && (
                  <button
                    type="button"
                    className="assistant-message-action"
                    title="编辑后重发"
                    aria-label="编辑后重发这条提问"
                    onClick={() => props.onEditMessage?.(item.content)}
                  >
                    <Pencil size={12} />
                  </button>
                )}
              </div>
            </div>
          </article>
        );
      case "run_failure":
        return (
          <article className="assistant-run-failure" key={item.id}>
            <AlertTriangle size={14} />
            <div className="assistant-run-failure-body">
              <p>{item.content}</p>
              {props.onRetryRun && item.retryPrompt.trim() && (
                <button
                  type="button"
                  className="assistant-run-failure-retry"
                  onClick={() => props.onRetryRun?.(item.retryPrompt, item.retryContext)}
                >
                  <RefreshCcw size={12} /> 重试
                </button>
              )}
            </div>
          </article>
        );
      case "memory_warning":
        return (
          <article className="assistant-memory-warning" key={item.id}>
            <div>
              <strong>章节交接记忆生成失败</strong>
              <p>{item.content}</p>
              <small>写下一章时会自动重试；也可让子 Agent 重新生成。</small>
            </div>
          </article>
        );
      case "narration":
        return <AssistantNarrationRow key={item.id} content={item.content} tone={item.tone} />;
      case "plan":
        return <AssistantPlanRow key={item.id} tasks={item.tasks} progressLabel={planProgressLabel(item.tasks)} />;
      case "thinking":
        return (
          <AssistantReasoningRow
            key={item.id}
            content={item.content}
            streaming={item.active}
            startedAtMs={item.startedAtMs}
            endedAtMs={item.endedAtMs}
          />
        );
      case "tool":
        return <ToolRow key={item.id} tool={item} summaries={summaries} onRequestPayloads={onRequestPayloads} />;
      case "tool_group":
        return (
          <AssistantToolGroupRow key={item.id} countsLabel={toolGroupCountsLabel(item.counts)}>
            {item.tools.map((tool) => (
              <ToolRow key={tool.id} tool={tool} summaries={summaries} onRequestPayloads={onRequestPayloads} />
            ))}
          </AssistantToolGroupRow>
        );
      case "proposal":
        return (
          <AssistantProposalRow
            key={item.id}
            summary={item.proposal.summary}
            typeLabel={proposalTypeLabel(item.proposal.proposal_type)}
            busy={props.actionBusy ?? false}
            onApply={() => props.onApplyProposal?.(item.proposal)}
            onReject={() => props.onRejectProposal?.(item.proposal)}
          />
        );
      case "subagent": {
        const childEvents = props.childEvents?.[item.runId] ?? [];
        const runStatus = summaries[item.runId]?.run.status;
        const state = childRunState(childEvents, runStatus);
        const { statusLabel } = childRunStatusLabel(childEvents, now, runStatus);
        const children = props.childItems?.[item.runId] ?? [];
        const expanded = childOverrides[item.runId] ?? state.running;
        return (
          <AssistantSubagentRow
            key={item.id}
            title={item.title}
            statusLabel={statusLabel}
            running={state.running}
            expanded={expanded}
            onToggle={() => setChildOverrides((current) => ({ ...current, [item.runId]: !expanded }))}
            onOpen={() => props.onOpenChild?.(item.runId)}
            onCancel={state.running ? () => props.onCancelChild?.(item.runId) : undefined}
            cancelling={(props.cancellingChildRunIds ?? []).includes(item.runId)}
            busy={props.actionBusy ?? false}
          >
            {expanded && children.length > 0 && (
              <TimelineRows
                items={children}
                isMainRun={false}
                summaries={summaries}
                onRequestPayloads={onRequestPayloads}
                childItems={props.childItems}
                childEvents={props.childEvents}
                onOpenChild={props.onOpenChild}
                onCancelChild={props.onCancelChild}
                cancellingChildRunIds={props.cancellingChildRunIds}
                onApplyProposal={props.onApplyProposal}
                onRejectProposal={props.onRejectProposal}
                actionBusy={props.actionBusy}
                onRetryRun={props.onRetryRun}
                onCopyMessage={props.onCopyMessage}
                onEditMessage={props.onEditMessage}
              />
            )}
          </AssistantSubagentRow>
        );
      }
      case "output": {
        const text = compactAssistantOutput(item.content);
        if (!isMainRun) return <ChildOutputBlock key={item.id} content={text} />;
        const isLiveOutput = item.id === props.liveOutputItemId;
        return (
          <article
            className={`assistant-message assistant-message-agent${isLiveOutput ? " assistant-output-live" : ""}`}
            key={item.id}
          >
            <div className="assistant-message-body">
              {/* 对齐原生 harness：正文全文直出，不做"查看全文"折叠。 */}
              <p>{text}</p>
              <div className="assistant-message-actions">
                {!isLiveOutput && props.onCopyMessage && (
                  <button
                    type="button"
                    className="assistant-message-action"
                    title="复制"
                    aria-label="复制这条回复"
                    onClick={() => props.onCopyMessage?.(text)}
                  >
                    <Copy size={12} />
                  </button>
                )}
                {!isLiveOutput && item.id === props.lastOutputItemId && props.onOpenCandidate && (
                  <button type="button" className="assistant-output-link" onClick={props.onOpenCandidate}>
                    {props.candidateLabel ?? "打开候选稿"}
                    <ChevronRight size={12} />
                  </button>
                )}
              </div>
            </div>
          </article>
        );
      }
      default:
        return null;
    }
  };

  return <>{blocks.map(renderItem)}</>;
}

export function RunTimeline({ items, variant = "main", ...props }: RunTimelineProps) {
  return <TimelineRows items={items} isMainRun={variant === "main"} {...props} />;
}
