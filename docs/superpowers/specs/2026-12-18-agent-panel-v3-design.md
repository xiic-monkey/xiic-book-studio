# Agent 工作区 v3：从聊天栏到 Agent 操作台

日期：2026-12-18
基线：`main`（含 2026-10-31 Run Console 重设计后的实现）
范围：`src/features/assistant-panel/`、`src/features/agent-runs/`、`src/features/workbench/BookStudioWorkspace.tsx`、`src/styles.css`、`src-tauri/src/{v2_storage,agent_run_service,tool_runtime,ai}.rs`、`src/generated/v2-contracts.ts`（生成）
目标读者：实现者。本文定义目标形态、交互契约、数据契约、模块边界与分期，不含逐步实施步骤。
前序文档：[2026-10-31-agent-panel-run-console-design.md](./2026-10-31-agent-panel-run-console-design.md)（Run Console，方案 2 已落地 P0/P1）、[fix-plan-2026-09-25-agent-panel-ui.md](../../fix-plan-2026-09-25-agent-panel-ui.md)（右侧栏走查修复计划）

---

## 1. 结论先行

右侧栏现在是一个**合格的聊天面板**，但不是**Agent 操作台**。差距不在细节，在三个结构性错位：

| 错位 | 表现 | 证据 |
| --- | --- | --- |
| **职责错位** | 右栏同时是「对话栏」「运行控制台」「工作区工具箱」。质量检查、章节门禁、连续性审校、历史检索、上下文预览、仿写参考、候选稿卡全在右栏，且全埋在折叠层里 | `BookStudioWorkspace.tsx:5091-5529` |
| **实体错位** | 用户的心智单位是「一件事」，系统的心智单位是「一次运行」，面板把两者混在一条流里；没有会话级产出归集，也没有运行级一行摘要 | `RunTimeline.tsx:117-250` |
| **可见性错位** | 上下文信息（当前章节、当前候选稿版本、这次改了什么）不在面板；过程信息（工具调用、耗时、载荷）全在面板 | `BookStudioWorkspace.tsx:4878-4886` 头部无任何上下文与按钮 |

目标形态一句话：

> **右侧栏 = 本书的 Agent 操作台**：提需求 → 看它做什么 → 拍板 → 收产物；产物与中心工作区之间的回链是它的核心价值。

---

## 1.5 硬约束（本方案不可违反）

以下约束来自既有文档与运行时事实，方案中的任何形态都必须在它们之内。

| 约束 | 出处 | 对本方案的影响 |
| --- | --- | --- |
| 界面只说当下要做的事；不写流程说明与教程；限制用「状态 + 动作」表达 | `AGENT.md:5-11` | 运行卡折叠态写 `完成 · 42s · 产出 3`，不写解释性长句 |
| Canon 事实边界：候选产物经人工确认才是事实，模型推测不自动转正 | `src-tauri/src/stage_agent.rs:11-15`、`docs/PROJECT_FUNCTIONS.md:11-14` | 产出卡上的"采用"动作必须走既有 `approveBodyArtifact` 通道，不能由面板直接改写状态 |
| 主 Agent 只读，写入一律委托子 Agent | `src-tauri/prompts/v2/orchestrator.md:1`、`docs/优化项v1.md:104-119` | 本方案不改运行时编排协议，只改可见性与交互 |
| 面板不得自行 import api；纯函数层无 React / 无 IO | 2026-10-31 稿 `:79-83` | 新模块沿用 `timeline.ts` 的纯函数 + props 模式 |
| 编排事件按 kind 白名单消费，终态文本只走消息通道 | 2026-10-31 稿 `:89-100` | 运行卡展开态复用现有白名单，不新增第二处渲染路径 |
| 未知 kind / 未知 tool_key 必须兜底渲染，绝不抛错、绝不使时间线为空 | 2026-10-31 稿 `:159` | `generation_started` 等新增 kind 一律走兜底分支 |
| 章节过滤避免跨章串台 | 2026-10-31 稿 `:161` | §4.4 的"全书"是**显式用户选择**下的放宽，默认仍是当前章节；不改变默认行为 |
| 输出契约只写在 `prompts/v2/*.md`，Rust 侧不得复制 | `docs/agent-design.md:25-29` | 本方案不改 prompt 契约 |
| 生成契约不得手改 | 2026-10-31 稿 `:117` | 新增 kind / 命令必须走 `npm run contracts:generate` + `contracts:check` |
| 提交前检查 | `AGENT.md:19`、2026-10-31 稿 `:183-185` | 每个批次须过 `cargo test --lib`、`npm run test`、`npx tsc --noEmit`、`npm run contracts:check`、静态文案扫描 |

---

## 2. 目标模型：会话 / 运行 / 产出 三层实体

```
会话 Session   用户意图单位（一个话题，可并行多条）
   │ 1..N
   ▼
运行 Run       一次主 Agent 执行（orchestrator run）及其派生子 run
   │ 0..N
   ▼
产出 Output    真正被改变的东西：候选稿 v3 / 资料卡 ×14 / 章节计划 / 修订要求 / 连续性账本
```

不变量：

1. **每个产出必须可反查来源**：产出 → 产生它的 run → 会话 → 工具调用。当前这条链只通了一半（见 §6.1）。
2. **一次运行必须有可读摘要**：状态、耗时、工具数、产出数。摘要是面板一行的全部信息量，不展开也能判断"成没成"。
3. **会话是持久的一等实体**：标题可改、可归档、可搜索；重启后必须能重建（当前不能，见 §6.2）。
4. **章节是显式可见的筛选条件**。运行可以跨章（资料卡、故事架构），默认仍按当前章节过滤以免跨章串台，但这个过滤必须在面板上写明，且提供显式的"全书"放宽入口——现状是过滤不可见，用户切章后只看到"对话凭空变了"（见 §4.4）。

---

## 3. 职责边界：右栏做什么、中心区做什么

| 能力 | 现状 | 目标归属 | 理由 |
| --- | --- | --- | --- |
| 提问 / 答复 / 思考 / 工具过程 | 右栏 | **右栏** | 对话与过程的耦合是正确的 |
| 计划卡 / 子 Agent 展开 | 右栏 | **右栏** | 同上 |
| 待确认提议 | 右栏（散落在流里 + 折叠深处的 Inspector） | **右栏（顶部待确认条 + 就地卡片）** | 拍板是会话级动作，必须可见 |
| 会话管理（新建/切换/重命名/删除/归档） | 右栏标签条 | **右栏** | 同上 |
| 质量检查 / 章节门禁 / 连续性审校 / 重规划 | 右栏折叠层 | **中心工作台** | 对象是产物不是对话；现在被埋到几乎发现不了 |
| 历史检索 / AI 筛选 | 右栏折叠层 | **中心工作台** | 同上；且检索结果应能一键成为对话上下文 |
| 上下文预览（这次会带什么） | 右栏折叠层 | **中心工作台**（会话头保留一行入口） | 是"这次生成"的说明，属工作台 |
| 仿写参考 | 右栏折叠层 | **设置 / 中心工作台** | 是全局资料，不是会话资料 |
| 候选稿卡片（版本 + 试读结论） | 右栏折叠层 | **中心工作台** | 与 `PROJECT_FUNCTIONS.md` §3.4「章节工作区以当前候选稿为中心」一致；当前中心区只有"下一步按钮" |
| 运行详情 / 工具载荷 / 提议 JSON | 右栏折叠深处的 `AgentRunInspector` | **右栏（运行卡展开态）** | 调试视图属于运行，不属于工具箱 |

**迁出清单**（右栏 → 中心工作台）：质量检查、章节门禁、重规划、连续性审校、历史检索、上下文预览、候选稿卡。该折叠区当前占右栏约 440 行（`:5091-5529`），迁出后面板只剩会话头、标签、运行流、输入区四块，相关的报告状态一并离开工作区组件。

---

## 4. 信息架构

### 4.1 面板蓝图

```
┌ 会话头 ─────────────────────────────────────────────┐
│ 第3章《暗巷》· 主 Agent            [待确认 2] [⟳] [⇥] │  章节作用域 / 模型 / 待确认 / 收起
├ 会话标签 ─────────────────────────────────────────────┤
│ 会话1  会话2 ●  会话3  [+]                            │  ● = 运行中 / 有结果
├ 运行流（唯一滚动区）───────────────────────────────────┤
│  ▸ 修订第三章结尾        完成 · 42s · 产出 3           │  运行卡（折叠态 = 一行摘要）
│      └ 展开：计划卡 / 工具行 / 子 Agent / 提议        │
│  ▸ 补充伏笔账本          失败 · 8s · [重试]            │
│  ┌ 产出卡 ───────────────────────────────────────┐    │
│  │ 修订稿 v3 · 第3章 · 由运行 #128 产生          │    │
│  │ [打开正文] [对比 v2] [送入输入框]             │    │
│  └───────────────────────────────────────────────┘    │
├ 待确认条（有 pending 时才出现）───────────────────────┤
│ ⚠ 2 条待确认 · 资料卡 / 章节计划        [定位]        │
├ 输入区 ─────────────────────────────────────────────┤
│ [📎引用] [◈第3章·候选稿v2]  输入…            [发送]   │
└────────────────────────────────────────────────────────┘
```

### 4.2 三个分区的职责

| 分区 | 内容 | 关键约束 |
| --- | --- | --- |
| 会话头 | 章节作用域、当前 Agent/模型、待确认数、收起面板 | 只放"当前状态"，不放操作教程 |
| 运行流 | 运行卡 + 产出卡 + （展开后的）过程细节 | 折叠态必须能判断成败；默认全部折叠 |
| 输入区 | 引用条、输入框、发送/停止 | 运行中保留草稿；待确认时优先显示待确认条 |

### 4.3 运行卡（新增的一等公民）

折叠态一行：`标题 · 状态 · 耗时 · 工具数 · 产出数`。

- 标题取 `workflow_runs.task_title`（已存在，`v2_storage.rs:280-292`），无标题时回退 Agent 名。
- 状态、耗时、工具数、产出数来自 `get_agent_run`（已存在的命令，一次返回 run + artifact + proposals + tool_invocations）。
- 默认折叠。当前 feed 是完全展开的长流，用户看不出"哪次是哪次"——这是"缺点什么"最主要的来源。
- 展开后按现有 `RunTimeline` 渲染计划、工具、子 Agent、提议（`variant="child"` 的行原语可直接复用）。

### 4.4 章节作用域：从"隐式过滤"改为"显式筛选"

当前：feed 与消息按 `selectedChapterId` 过滤（`BookStudioWorkspace.tsx:1622`、`:1630`），切章后对话内容凭空变化，面板上没有任何提示。

目标：

- 会话头常驻显示作用域：`第3章《暗巷》` + 一个筛选切换（`当前章节` / `全书`）。
- 默认跟随中心工作台选中的章节（保持现有手感），但切换工作台章节**不再清空面板**。
- 选 `全书` 时显示该会话全部轮次（含跨章的运行），并给每张运行卡打章节标签。

### 4.5 产出卡（新增）

产出的展示位。数据来源分两期：

- P0：用已有可得数据近似——章节正文产物（`agent_run_artifacts` 1:1 已通）、待确认提议（`action_proposals.source_run_id` 已通）。
- P1：接入通用产出索引后，可展示资料卡、章节计划、连续性账本等。

产出卡的动作：`打开正文`（中心工作台定位 + 选中产物）、`对比 v2`（复用 `ArtifactDiffPanel`）、`送入输入框`（把产出作为上下文引用）。

---

## 5. 交互契约

### 5.1 状态机

| 状态 | 进入条件 | 面板行为 |
| --- | --- | --- |
| 空闲 | 无活跃 run | 输入框可用；会话头显示作用域与模型 |
| 运行中 | 本会话存在活跃 run | 会话头显示运行态（阶段 + 已用时）；运行卡实时更新；子 run 可单独停止；输入框保留草稿但发送按钮禁用并提示"本次运行完成后可继续发送"（排队见 P2） |
| 待确认 | 存在 pending proposal | 会话头出现待确认数；顶部浮出待确认条；提议同时就地显示在产生它的运行卡下方 |
| 失败 | run 终态 failed/cancelled | 运行卡显示失败摘要 + `[重试]`；**不得静默**（当前终态 failed 不产时间线行，见 §6.3） |
| 有产出 | run 产出已落库 | 运行卡下方追加产出卡 |
| 折叠 | 用户收起面板 | 面板折叠为 40px 竖条，保留"待确认 N"与运行态红点 |

### 5.2 必须补齐的动作

| 动作 | 位置 | 说明 |
| --- | --- | --- |
| 复制答复 / 复制提问 | 消息行悬停 | 最基础，成本最低 |
| 编辑并重发 | 用户消息行 | 改写后作为新消息发送 |
| 重试运行 | 运行卡失败态 | 复用现有 `startOrchestratorTurn` 链路，带原输入 |
| 重命名会话 | 会话标签右键/双击 | `rename_conversation` 后端命令（`commands.rs:545`）与前端封装（`api.ts:252`）都已就绪，只差 UI |
| 加载更早的消息 | 运行流顶部 | 见 §6.2 |
| 回到底部 | 运行流右下角悬浮 | 复用已有 `assistantStickToBottomRef` 逻辑 |
| 引用上下文 | 输入区 | `@章节` / `@候选稿` / `@资料卡` / `@检索结果` |
| 收起面板 | 会话头 | 写作时需要正文空间 |

### 5.3 文案约束

沿用 `AGENT.md`：界面只说当下要做的事；状态用「状态 + 动作」表达；不写工作流说明与教程。运行卡折叠态是典型样例——`完成 · 42s · 产出 3` 是状态，`[重试]` 是动作，不写"该运行已成功结束并生成 3 项产物"。

---

## 6. 数据契约

### 6.1 产出追溯链断裂（最高优先级）

| 环节 | 现状 | 缺口 |
| --- | --- | --- |
| run → 章节正文 artifact | 表已建（`v2_storage.rs:598-606`，run_id PK），但**只有 workflow 那条路径写入**（`workflow.rs:1192`）；orchestrator 与故事架构路径不写，且只有 `artifact_id_for_run` 正查、没有"按 run 反查列表"的命令 | 通了一半：主 Agent 路径完全没有产出关联 |
| run → 提议 | `action_proposals.source_run_id` 已通（`ON DELETE SET NULL`） | 提议落地后不回写实体来源 |
| run → 资料卡 | **无**。`canon_entries` 只有 `source_artifact_id` / `source_chapter_id`（`db.rs:413-427`），工具直写路径 `tool_runtime.rs:1131/1168` 不写 run | 资料卡改了什么无法追溯 |
| run → 章节计划 | **无**。`chapter_plans` 无 run 字段（`db.rs:741-757`） | 同上 |

方案（二选一，成本相近）：

- **A 通用产出表**（推荐）：`run_outputs(run_id, kind, entity_kind, entity_id, created_at)`，由工具执行层统一登记，不侵入既有表。
- **B 逐表加列**：`canon_entries`、`chapter_plans` 各加 `source_run_id`。

无论哪种，都需要：迁移 v15 + 工具写入点带上 `context.run_id` + 一个 `list_run_outputs(run_id)` 命令。

迁移落点：`v2_storage.rs` 已有独立迁移链（`V2_SCHEMA_VERSION = 14`，`v2_schema_migrations` 表），新表走 `migrate_v15` 即可。**注意**：`db.rs` 主库仍是 `CREATE TABLE IF NOT EXISTS`、无 `user_version` 迁移 runner（design-review-2026-09-10 已登记未闭环），因此方案 B 的"给既有表加列"会踩到主库无迁移机制的问题——这是选方案 A（新建表于 v2 迁移链）而非方案 B 的现实理由。

### 6.2 历史无法完整重建

| 限制 | 证据 | 影响 |
| --- | --- | --- |
| 消息只取 12 条 | `BookStudioWorkspace.tsx:1623` `.slice(0, 12)` | 长会话看不到更早内容，且无「加载更早」入口 |
| `historyCutoff` 只在切书时置 null，从不设真值 | `:481`、`:495`、`:813`、`:1685`、`:1712` | 「回溯更早历史」的机制建好了但从未接线 |
| 后端消息查询无 command | `db.rs:3029` 有实现，但 `commands.rs` 未暴露 `list_messages` | 只能吃 `get_project_workspace` 的 `LIMIT 200` 全项目结果 |
| 编排轮次只重建前 8 条 | `BookStudioWorkspace.tsx:1151` `.slice(0, 8)` | 一个会话跑过 9 轮后，最早的运行永久消失 |
| run 列表是项目级 LIMIT 100 | `v2_storage.rs:716-729` | 无法按会话/章节正确分页 |
| 面板态全在内存 | `ConversationRuntime`（`:478-504`）draft/messages/timelineEvents/parentRunId 等 | 重启丢分页位置与草稿 |

必补命令：

- `list_messages(project_id, conversation_id, {limit, before_id})`
- `list_runs(project_id, {conversation_id?, chapter_id?, limit?, before_id?})`
- `list_run_outputs(run_id)`

后端事件流本身是完整的（未终态 run 重启会被补写终态事件，`db/lifecycle.rs:526-616`），问题纯粹在前端窗口策略与缺命令。

### 6.3 事件契约补丁

| 问题 | 证据 | 处置 |
| --- | --- | --- |
| `RunEvent.kind` TS 联合缺 `generation_started` | 后端已发（`workflow.rs:910-918`），类型未列（`models.rs:1334`、`v2-contracts.ts:116`） | 补类型 + 契约重新生成 |
| `output_reset` 后端发、前端丢 | `timeline.ts:458` | 显式消费：重置当前输出流 |
| `cancellation_requested` 前端不消费 | 类型有、渲染无 | 显式消费：运行卡切"正在停止" |
| `event.status="thinking"` 被判为失败 | `toolStatusOf` 未知值兜底 failed（`timeline.ts:269-274`） | 统一枚举，前端显式列出 |
| 4 类系统后台 run 有 run 无事件 | `canon_alignment.rs:73`、`continuity_ledger.rs:107,149`、`chapter_memory.rs:233,331`、`context_search.rs:123,513` 写 `workflow_runs` 但零 `agent_run_events` | 面板列 run 时必须区分，否则用户看到"有运行、没时间线"的空条目 |
| `get_active_agent_run` 是项目级 | `v2_storage.rs:626` 不过滤 `parent_run_id` | 多会话并行时会串台，需按 `conversation_id` 过滤 |

### 6.4 用量与成本

- 上游 usage **完全没有读取**：`ai.rs:114-122` 的响应结构只含 `choices`，流式与非流式解析都只取 content/tool_calls。
- 数据库无任何 token / 成本字段。唯一近似是 `prepared_contexts.estimated_tokens = total_chars / 4`（`v2_storage.rs:1801`），是字符估算，不是上游计数。
- `ai_providers` 无价格字段 → 金额成本需要额外的价格表。

分期：**P1 只做 token 计数**（ai.rs 透出 usage → 落库 → `list_run_usage`），**金额成本不在本方案内**，除非用户提供价格表。

### 6.5 可以直接白捡的既有能力（不改后端）

- `rename_conversation`：后端命令（`commands.rs:545`）与前端封装（`api.ts:252`）都已就绪，只差 UI → 会话重命名是纯前端改动。
- 16 个零调用 api 方法：`startAgentRun`、`startStoryArchitectRun`、`startRevisionRun`、`listArtifactSummaries`、`prepareArtifactAdoptions`、`listAdoptionProposals`、`applyAdoptionProposals`、`rejectAdoptionProposals`、`rebuildStoryIndex`、`listStoryArcs`、`replaceArtifactSpan`、`reviseArtifactSpanWithAi`、`analyzeArtifactQuality`、`searchStory`、`searchStoryFacts`、`listIndexJobs` 等。
- `get_agent_run`：一次返回 run + artifact + prepared_context + tool_invocations + proposals → 运行卡摘要与运行详情抽屉的数据源。
- `list_action_proposals_v2`：待确认条数据源。
- `export_project(project_id, "markdown")`：项目级导出已具备。

---

## 7. 前端模块边界

```
src/features/agent-panel/
  sessions/    SessionHeader  SessionTabs  会话重命名/归档/搜索
  runs/        RunCard  RunSummaryLine  RunDetail（复用 agent-runs 行原语）
  outputs/     OutputCard  OutputList
  proposals/   PendingBar  ProposalCard
  composer/    Composer  ContextChips  AttachmentPicker
  data/        conversationRuntime.ts（纯状态机）  runProjection.ts（RunEvent[]→视图模型）
```

约定（沿用仓库里最好的既有模式）：

1. **纯函数层 + 单测**：`assistant-panel/timeline.ts` 已有 11 组测试（`timeline.test.ts`），新模块必须照此：视图模型（run 折叠态摘要、产出归集、会话作用域筛选）一律做成纯函数并单测。
2. **面板不 import api**：数据宿主留在工作区层；`runProjection.ts` 只吃 `RunEvent[] + AgentRunSummary + ActionProposal[]`。
3. **先切模块再改形态**：`BookStudioWorkspace.tsx` 已 5595 行、`styles.css` 已 7599 行且有 4 层覆写（fix-plan §五 已登记为独立维护任务）。**不先拆分就动 UI 会重演覆写层堆积。**
4. **样式**：新面板样式集中在一处，按 BEM 式前缀 `agent-panel-*`，不再新增覆写层；迁移期旧类名保留但标记废弃。
5. **契约纪律**：新增 `RunEvent.kind` / 命令必须改 `models.rs` 与生成器，`src/generated/v2-contracts.ts` 由 `npm run contracts:generate` 再生成，禁止手改；提交前跑 `npm run contracts:check`。

---

## 8. 分期

### 实施进度（2026-12-19）

| 批次 | 状态 | 落点 |
| --- | --- | --- |
| P0-1 面板瘦身 | 已完成 | 工具箱与候选稿卡迁到工作台正文区；右栏只留会话头、标签、运行流、输入区、运行详情 |
| P0-2 会话头与折叠 | 已完成 | 章节作用域芯片（当前章节 / 全书）、待确认徽标、面板收起为竖条（落本地存储） |
| P0-3 运行卡与产出卡 | 部分完成 | 运行卡（折叠态：标题 · 状态 · 耗时 · 工具次数）已落地；**产出卡未做**，等 P1-3 的产出索引 |
| P0-4 可见性与动作 | 已完成 | 加载更早、失败行与重试、复制、编辑后重发、会话改名、回到底部 |
| P1 后端契约 | 未开始 | 当前环境没有 Rust 工具链（cargo/rustc 缺失），无法生成契约与跑 Rust 测试 |

P0 期间新增的纯函数模块（均带单测）：`assistant-panel/history.ts`（历史窗口）、`assistant-panel/runGroups.ts`（运行卡分组）。

### P0 · 纯前端重排（不改后端，可独立发布）

| 批次 | 内容 | 验收 |
| --- | --- | --- |
| P0-1 | **面板瘦身**：质量检查 / 门禁 / 重规划 / 连续性 / 检索 / 上下文预览 / 候选稿卡迁到中心工作台；右栏只留会话头 + 会话标签 + 运行流 + 输入区 | 中心工作台能独立完成"生成→试读→修订→采用"全流程；右栏折叠区（`:5091-5529`）清空；`BookStudioWorkspace.test.ts` 全绿 |
| P0-2 | **会话头与折叠**：章节作用域显式化（当前章节 / 全书切换）、待确认数徽标、面板收起/展开、模型与 Agent 标识 | 切章不再让对话"凭空消失"；面板可一键收起为竖条 |
| P0-3 | **运行卡与产出卡**：一次主 run 折叠为一行摘要；展开复用现有行原语；产出卡（先覆盖章节正文产物与提议） | 同一会话跑 3 轮后，折叠态即可分辨三轮；产出卡可跳转中心工作台 |
| P0-4 | **可见性与动作**：去掉 `.slice(0,12)` 与 `.slice(0,8)` 静默截断、加「加载更早」、run 失败行与重试、复制/编辑重发、会话重命名、回到底部按钮 | 长会话可完整回看；失败运行不再静默；`rename_conversation` 走通 |

P0 内部建议提交顺序：P0-1 → P0-2 → P0-4 → P0-3（P0-3 依赖 P0-1 腾出的空间与 P0-2 的会话头）。

### P1 · 后端契约补齐

| 批次 | 内容 | 验收 |
| --- | --- | --- |
| P1-1 | 事件契约补丁：`generation_started` 入类型、消费 `output_reset` 与 `cancellation_requested`、统一 `event.status` 枚举、区分零事件后台 run | Rust 单测 + `npm run contracts:check` 通过 |
| P1-2 | 历史命令：`list_messages` / `list_runs`（会话/章节过滤 + 分页） | 前端不再依赖 `LIMIT 200` 全项目切片 |
| P1-3 | 产出追溯：`run_outputs` 表 + 工具写入点带 run + `list_run_outputs` | 资料卡/章节计划可从 run 反查；产出卡覆盖全部产出类型 |
| P1-4 | 用量：ai.rs 透出 usage → 落库 → `list_run_usage`；面板显示本次 token | 面板可见本次运行的 token 数 |

每个批次的统一验收门禁：`cargo test --lib`、`npm run test`、`npx tsc --noEmit`、`npm run contracts:check`、静态文案扫描（`AGENT.md:19`）。

### P2 · 进阶

- 运行中指令队列（需先定义后端排队语义，当前有单活动运行守卫）。
- `@引用`上下文：章节 / 候选稿 / 资料卡 / 检索结果一键插入输入区。
- 会话归档与历史搜索（需消息 FTS 索引）。
- 成本金额（需 provider 价格表）。

---

## 9. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 工具箱迁出要动中心工作台布局，`styles.css` 已有 4 层覆写 | 回归面大 | P0-1 先做样式收敛（旧类标记废弃），再迁内容；每批一次走查 |
| `BookStudioWorkspace.tsx` 5595 行继续膨胀 | 后续任何改动成本上升 | P0 期间同步做模块切分（面板相关 state 与 JSX 迁入 `features/agent-panel/`） |
| 迁移 v15（产出表 / usage）影响旧库 | 用户数据 | 走 `v2_storage` 既有迁移链（可重入）；旧数据缺失字段按可空处理 |
| 主库 `db.rs` 无 `user_version` 迁移 runner | 给既有表加列无法安全升级 | 新表一律新建于 v2 迁移链，不动既有表结构（见 §6.1 方案 A） |
| 多会话并行下状态串台（`cancellingChildRunIds` 是全局的，`:671`；`get_active_agent_run` 是项目级） | 停错任务、状态错乱 | P0-2 改为按会话存；后端命令加 `conversation_id` 过滤 |
| 面板形态定得太"聊天"或太"控制台" | 返工 | 以四个问题验收：现在在做什么 / 做了什么依据什么 / 打算改什么 / 这次改了什么 |
| 后台系统 run 混进用户可见列表 | 用户困惑 | 面板只列 `run_kind ∈ {orchestrator, subagent}` 且有事件的 run |

---

## 10. 明确不做

- 不把右栏拆成独立控制台页或多标签页（Run Console 设计稿 §3 方案 3 已否）。
- 不做暗色模式、虚拟滚动（当前单会话事件量未见瓶颈）。
- 不做金额成本（缺 provider 价格表；P1 只做 token）。
- 不在面板内复刻中心区的产物编辑与审阅（正文编辑、资料卡编辑留在中心与资料库）。
- 不改运行时编排协议（orchestrator 仍 read-only、仍只委托白名单任务类型），本方案只改"看得见什么、点得动什么"。
- 不改 `prompts/v2/*.md` 的输出契约，不动 Canon 边界与确认采用流程。
- 不做运行中指令队列的语义设计（P2 才排；后端现为单活动运行守卫 `agent_run_service.rs:51,260`，前端 busy 直接拒发 `:3050-3060`）。
- 不合入未落地的历史视图分支（`origin/codex/agent-session-tabs`）的会话归档/历史视图，P2 单独设计。
- 不引入新的前端状态库或 UI 框架（沿用 React + TanStack Query + 既有 CSS 体系）。
- 不在本方案里偿还 `types.ts` 手写 Stage、api.ts 字面命令名等既有契约欠账（design-review-2026-09-10 已登记），但新增契约必须走生成流程。

---

## 附录：证据索引

| 主题 | 位置 |
| --- | --- |
| 右栏现状 JSX | `BookStudioWorkspace.tsx:4854-5533`（头部 4878 / 标签 4889 / feed 4933 / 输入 5021 / 折叠区 5091-5529） |
| 中心工作台 | `BookStudioWorkspace.tsx:4614-4852`（主行动 4626 / 版本对比 4732 / 试读结论 4804） |
| 资料卡（在 plan 面，不在章节工作台） | `BookStudioWorkspace.tsx:4582-4605` |
| 章节作用域过滤 | `BookStudioWorkspace.tsx:1622`、`:1630` |
| 静默截断 | `BookStudioWorkspace.tsx:1151`（编排 8 轮）、`:1623`（消息 12 条） |
| 运行卡数据源 | `get_agent_run` → `agent_run_service.rs:1597-1616` |
| 产出追溯现状 | `v2_storage.rs:598-607`（run→artifact）、`:534`（proposal→run）、`db.rs:413-427`（资料卡无 run） |
| 事件 kind 不一致 | `workflow.rs:910-918` vs `models.rs:1334` / `v2-contracts.ts:116` |
| usage 未读取 | `ai.rs:114-122`、`:1242-1290`；估算值 `v2_storage.rs:1801` |
| 零事件后台 run | `canon_alignment.rs:73`、`continuity_ledger.rs:107,149`、`chapter_memory.rs:233,331`、`context_search.rs:123,513` |
| run→artifact 只在 workflow 路径写 | `workflow.rs:1192`；表定义 `v2_storage.rs:598-606`；反查缺口 `v2_storage.rs:827` |
| v2 迁移链 | `v2_storage.rs:17`（`V2_SCHEMA_VERSION = 14`）、`:32-87` |
| 主库无迁移 runner | `db.rs:269-342`（`CREATE TABLE IF NOT EXISTS`）、design-review-2026-09-10.md:163-176 |
| 会话重命名已就绪 | `commands.rs:545`、`api.ts:252`；现仅自动命名 `BookStudioWorkspace.tsx:3106-3113` |
| 单活动运行守卫 | `agent_run_service.rs:51,260`；前端拒发 `BookStudioWorkspace.tsx:3050-3060` |
| UI 文案规范 | `AGENT.md` |
