import { describe, expect, it } from "vitest";
import type { AgentRunSummary } from "../../types";
import type { AssistantFeedItem } from "./timeline";
import { groupRunProcessItems } from "./runGroups";

const tool = (runId: number, sequence: number, status: "running" | "success" | "failed" = "success"): AssistantFeedItem => ({
  kind: "tool",
  id: `tool-${sequence}`,
  runId,
  toolKey: "replace_text",
  status,
  ordinal: sequence,
  sequence,
  order: sequence,
});

const user = (id: string, order: number): AssistantFeedItem => ({
  kind: "user",
  id,
  content: id,
  order,
});

const summary = (runId: number, overrides: Partial<AgentRunSummary["run"]> = {}): AgentRunSummary => ({
  run: {
    id: runId,
    project_id: 1,
    chapter_id: 1,
    stage: "orchestrator",
    input: "",
    output: "",
    status: "success",
    error: null,
    elapsed_ms: 4200,
    created_at: "2026-12-19T00:00:00.000Z",
    parent_run_id: null,
    agent_key: "orchestrator",
    run_kind: "orchestrator",
    task_title: "修订第三章结尾",
    conversation_id: 1,
    ...overrides,
  } as AgentRunSummary["run"],
  artifact: null,
  prepared_context_id: null,
  tool_invocations: [],
  proposals: [],
});

describe("运行卡分组", () => {
  it("同一轮的过程条目并成一张卡", () => {
    const blocks = groupRunProcessItems([tool(7, 1), tool(7, 2), tool(7, 3)]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe("run_group");
    const group = blocks[0] as { toolCount: number; items: AssistantFeedItem[] };
    expect(group.toolCount).toBe(3);
    expect(group.items).toHaveLength(3);
  });

  it("消息与答复不并入运行卡", () => {
    const blocks = groupRunProcessItems([tool(7, 1), user("u1", 2), tool(7, 3)]);
    expect(blocks.map((block) => block.kind)).toEqual(["run_group", "user", "run_group"]);
    expect(blocks.map((block) => block.id)).toEqual(["run-group-7-0", "u1", "run-group-7-2"]);
  });

  it("子任务行单独呈现", () => {
    const blocks = groupRunProcessItems([
      tool(7, 1),
      { kind: "subagent", id: "sub-8", runId: 8, title: "写第三章", status: "running", sequence: 2, order: 2 },
    ]);
    expect(blocks.map((block) => block.kind)).toEqual(["run_group", "subagent"]);
  });

  it("有运行摘要时用摘要的标题、状态与耗时", () => {
    const blocks = groupRunProcessItems([tool(7, 1)], { 7: summary(7) });
    const group = blocks[0] as { title: string; status: string; statusLabel: string; elapsedMs: number | null };
    expect(group.title).toBe("修订第三章结尾");
    expect(group.status).toBe("success");
    expect(group.statusLabel).toBe("已完成");
    expect(group.elapsedMs).toBe(4200);
  });

  it("没有摘要时按过程条目推断状态", () => {
    const running = groupRunProcessItems([tool(7, 1, "running")])[0] as { status: string };
    expect(running.status).toBe("running");
    const failed = groupRunProcessItems([tool(7, 1, "failed")])[0] as { status: string };
    expect(failed.status).toBe("failed");
    const done = groupRunProcessItems([tool(7, 1)])[0] as { status: string };
    expect(done.status).toBe("success");
  });
});
