use std::{collections::HashSet, future::Future, time::Instant};

use serde_json::{json, Value};

use crate::{
    agent_tools, ai, chapter_memory, continuity_ledger,
    db::AppState,
    error::{AppError, AppResult},
    models::{
        ActionProposal, Agent, AgentToolDefinition, ChapterSplitPlanRequest, ReferenceSelection,
        SaveCanonEntry, SaveChapterPlan, Stage, StoryContextSearchInput, ToolCall, ToolKind,
        ToolProtocol, ToolResult,
    },
    quality, workflow,
};

// The model decides when the tool loop is complete. These are circuit
// breakers for a malfunctioning provider repeatedly requesting new calls.
// Both breakers end the loop and let the run finish with the context that was
// already collected; they must not fail the whole run, because the collected
// context is still usable and the model can produce its final answer.
const MAX_TOOL_CALLS: usize = 64;
const MAX_TOOL_ROUNDS: usize = 4;

/// 主调用的多轮 tool-calling 轮次上限。
pub fn max_tool_rounds() -> usize {
    MAX_TOOL_ROUNDS
}
const MAX_RENDERED_CONTEXT_CHARS: usize = 24_000;
const CANCELLATION_POLL_MILLIS: u64 = 250;

/// 本轮工具规划轮次是否已经用尽。
fn tool_loop_round_exhausted(round: usize) -> bool {
    round > MAX_TOOL_ROUNDS
}

/// 本次运行的工具调用预算是否已经用尽。
fn tool_loop_call_budget_exhausted(total_calls: usize, pending_calls: usize) -> bool {
    total_calls.saturating_add(pending_calls) > MAX_TOOL_CALLS
}

pub struct ToolExecutionContext<'a> {
    pub state: &'a AppState,
    pub agent: &'a Agent,
    pub project_id: i64,
    pub chapter_id: Option<i64>,
    pub stage: &'a Stage,
    pub source_artifact_id: Option<i64>,
    pub user_instruction: Option<&'a str>,
    pub reference_selection: Option<&'a ReferenceSelection>,
    pub run_id: Option<i64>,
    pub preview: bool,
}

#[derive(Debug, Default)]
pub struct ToolPreparation {
    pub rendered_context: Option<String>,
    pub invocation_ids: Vec<i64>,
    pub proposals: Vec<ActionProposal>,
    pub protocol: Option<String>,
}

async fn await_run_result<T, F>(state: &AppState, run_id: Option<i64>, future: F) -> AppResult<T>
where
    F: Future<Output = AppResult<T>>,
{
    let Some(run_id) = run_id else {
        return future.await;
    };
    tokio::pin!(future);
    loop {
        tokio::select! {
            result = &mut future => return result,
            _ = tokio::time::sleep(std::time::Duration::from_millis(CANCELLATION_POLL_MILLIS)) => {
                if state.run_cancellation_requested(run_id)? {
                    return Err(AppError::Validation("Agent 运行已取消".to_string()));
                }
            }
        }
    }
}

fn ensure_run_active(context: &ToolExecutionContext<'_>) -> AppResult<()> {
    if context
        .run_id
        .map(|run_id| context.state.run_cancellation_requested(run_id))
        .transpose()?
        .unwrap_or(false)
    {
        return Err(AppError::Validation("Agent 运行已取消".to_string()));
    }
    Ok(())
}

pub fn definitions_for_agent(
    agent: &Agent,
    stage: &Stage,
    preview: bool,
) -> Vec<AgentToolDefinition> {
    agent_tools::definitions()
        .into_iter()
        // The story architect now writes world/outline/character knowledge through
        // one-card-at-a-time card operations. Keep this capability implicit for the
        // specialist so old agent configurations do not silently fall back to Markdown.
        .filter(|definition| {
            agent.has_tool(&definition.key)
                || (matches!(agent.stage.as_str(), "story_architect" | "solo")
                    && matches!(stage, Stage::Setting | Stage::Outline | Stage::Characters)
                    && matches!(
                        definition.key.as_str(),
                        agent_tools::CREATE_CANON_ENTRY
                            | agent_tools::UPDATE_CANON_ENTRY
                            | agent_tools::CREATE_CHAPTER_PLAN
                            | agent_tools::UPDATE_CHAPTER_PLAN
                            | agent_tools::PROPOSE_CANON_ENTRY
                            | agent_tools::PROPOSE_UPDATE_CANON_ENTRY
                    ))
                // 试读阶段必须能把结构化问题交回运行时，否则就只能退回"把 JSON 写进
                // 回复文本"的老做法。对所有试读 Agent 隐式提供，不要求用户改配置。
                || (matches!(stage, Stage::Review)
                    && definition.key == agent_tools::SUBMIT_REVIEW_ISSUES)
        })
        .filter(|definition| {
            definition
                .supported_stages
                .iter()
                .any(|item| item == stage.as_str())
        })
        .filter(|definition| {
            !preview || (definition.previewable && definition.kind == ToolKind::Read)
        })
        .collect()
}

pub async fn prepare_tools(
    context: ToolExecutionContext<'_>,
    task_prompt: &str,
) -> AppResult<ToolPreparation> {
    let definitions = definitions_for_agent(context.agent, context.stage, context.preview);
    if definitions.is_empty() {
        return Ok(ToolPreparation::default());
    }
    let settings = context.agent.ai_settings();
    let api_key = context
        .state
        .get_api_key_for_base_url(&settings.base_url)?
        .ok_or_else(|| AppError::Validation("请先为当前 Agent 供应商保存 API Key".to_string()))?;
    let capabilities = context.state.provider_capabilities(&settings.base_url)?;
    let configured = capabilities.configured_protocol;
    let mut detected = capabilities.detected_protocol;
    let mut planning_context = sample(task_prompt, 10_000);
    let mut preparation = ToolPreparation::default();
    let mut seen = HashSet::new();
    let mut total_calls = 0usize;

    let mut round = 0usize;
    loop {
        ensure_run_active(&context)?;
        round += 1;
        if tool_loop_round_exhausted(round) {
            // 轮次上限：模型仍在要工具时收尾。已经收集到的结果足够支撑最终答复，
            // 继续搜索只会放大噪声并拖长运行时间。
            break;
        }
        if let Some(run_id) = context.run_id {
            let _ = context.state.insert_run_event(
                run_id,
                context.project_id,
                context.chapter_id,
                "thinking_start",
                "",
                "thinking",
                None,
            );
        }
        let (mut calls, protocol, narrative) = await_run_result(
            context.state,
            context.run_id,
            plan_calls(
                context.state,
                context.project_id,
                context.run_id,
                &settings,
                &api_key,
                &context.agent.system_prompt,
                &planning_context,
                &definitions,
                configured.clone(),
                detected.clone(),
            ),
        )
        .await?;
        // 旧工具键统一改写为现行键：去重、校验、执行与落库都只见到现行实现。
        for call in &mut calls {
            call.tool_key = canonical_tool_key(&call.tool_key).to_string();
        }
        if let Some(run_id) = context.run_id {
            // 优先记录模型本轮的真实决策/推理文本；供应商没给时退回占位说明。
            let fallback = if round == 0 {
                "正在分析任务并决定是否需要调用工具……"
            } else {
                "正在结合工具结果继续分析……"
            };
            let _ = context.state.insert_run_event(
                run_id,
                context.project_id,
                context.chapter_id,
                "thinking_delta",
                narrative.as_deref().unwrap_or(fallback),
                "thinking",
                None,
            );
        }
        if matches!(configured, ToolProtocol::Auto) {
            detected = Some(ToolProtocol::parse(&protocol));
        }
        preparation.protocol = Some(protocol.clone());
        if calls.is_empty() {
            if let Some(run_id) = context.run_id {
                let _ = context.state.insert_run_event(
                    run_id,
                    context.project_id,
                    context.chapter_id,
                    "thinking_end",
                    "",
                    "thinking",
                    None,
                );
            }
            break;
        }

        let mut pending_calls = Vec::new();
        let mut round_keys = HashSet::new();
        for call in calls {
            let dedup_key = format!(
                "{}:{}",
                call.tool_key,
                serde_json::to_string(&call.arguments)?
            );
            if seen.contains(&dedup_key) || !round_keys.insert(dedup_key.clone()) {
                continue;
            }
            pending_calls.push((call, dedup_key));
        }
        if tool_loop_call_budget_exhausted(total_calls, pending_calls.len()) {
            // 预算用尽：收尾而不是让整次运行失败。已经收集到的工具结果仍然可用，
            // 交给模型产出最终答复即可（多搜一轮不会让结论更可靠）。
            break;
        }
        for (call, _) in &pending_calls {
            if let Err(error) = validate_call(&context, &definitions, call) {
                let error_message = error.to_string();
                emit_tool_event(
                    &context,
                    "tool_started",
                    &call.tool_key,
                    None,
                    "",
                    "running",
                    None,
                    None,
                );
                emit_tool_event(
                    &context,
                    "tool_completed",
                    &call.tool_key,
                    None,
                    &error_message,
                    "rejected",
                    Some(&error_message),
                    Some(0),
                );
                context.state.insert_tool_invocation(
                    context.run_id,
                    None,
                    context.project_id,
                    context.chapter_id,
                    context.stage.as_str(),
                    &call.tool_key,
                    &protocol,
                    &call.arguments,
                    &json!({}),
                    "rejected",
                    Some(&error_message),
                    0,
                )?;
                return Err(error);
            }
        }

        let mut round_results = Vec::new();
        for (call, dedup_key) in pending_calls {
            ensure_run_active(&context)?;
            seen.insert(dedup_key);
            total_calls += 1;
            emit_tool_event(
                &context,
                "tool_started",
                &call.tool_key,
                None,
                "",
                "running",
                None,
                None,
            );
            let started = Instant::now();
            let execution = execute_call(&context, &call).await;
            let elapsed_ms = started.elapsed().as_millis() as i64;
            let (result, proposal) = match execution {
                Ok((data, citations, truncated, proposal)) => (
                    ToolResult {
                        call_id: call.call_id.clone(),
                        tool_key: call.tool_key.clone(),
                        status: "success".to_string(),
                        data,
                        citations,
                        error: None,
                        elapsed_ms,
                        truncated,
                    },
                    proposal,
                ),
                Err(error) => (
                    ToolResult {
                        call_id: call.call_id.clone(),
                        tool_key: call.tool_key.clone(),
                        status: "failed".to_string(),
                        data: json!({}),
                        citations: Vec::new(),
                        error: Some(error.to_string()),
                        elapsed_ms,
                        truncated: false,
                    },
                    None,
                ),
            };
            let record = context.state.insert_tool_invocation(
                context.run_id,
                None,
                context.project_id,
                context.chapter_id,
                context.stage.as_str(),
                &call.tool_key,
                &protocol,
                &call.arguments,
                &serde_json::to_value(&result)?,
                &result.status,
                result.error.as_deref(),
                result.elapsed_ms,
            )?;
            preparation.invocation_ids.push(record.id);
            emit_tool_event(
                &context,
                "tool_completed",
                &call.tool_key,
                Some(record.id),
                &tool_result_summary(&result),
                &result.status,
                result.error.as_deref(),
                Some(result.elapsed_ms),
            );
            if let Some(proposal) = proposal {
                preparation.proposals.push(proposal);
            }
            round_results.push(result);
        }
        if round_results.is_empty() {
            break;
        }
        if let Some(run_id) = context.run_id {
            let _ = context.state.insert_run_event(
                run_id,
                context.project_id,
                context.chapter_id,
                "thinking_delta",
                "工具结果已返回，正在整理并生成最终答复……",
                "thinking",
                None,
            );
            let _ = context.state.insert_run_event(
                run_id,
                context.project_id,
                context.chapter_id,
                "thinking_end",
                "",
                "thinking",
                None,
            );
        }
        planning_context.push_str("\n\n# 已执行工具结果\n");
        planning_context.push_str(&serde_json::to_string_pretty(&round_results)?);
        if planning_context.chars().count() > MAX_RENDERED_CONTEXT_CHARS {
            planning_context = sample(&planning_context, MAX_RENDERED_CONTEXT_CHARS);
        }
    }

    if !preparation.invocation_ids.is_empty() {
        let records = preparation
            .invocation_ids
            .iter()
            .filter_map(|id| {
                context
                    .state
                    .with_conn(|conn| {
                        conn.query_row(
                            "SELECT result_json FROM tool_invocations WHERE id = ?1",
                            [id],
                            |row| row.get::<_, String>(0),
                        )
                        .map_err(Into::into)
                    })
                    .ok()
            })
            .collect::<Vec<_>>();
        let mut rendered = String::from(
            "# Agent 工具执行结果\n以下结果由 App 工具运行时执行并记录。只能使用结果中明确出现的事实；失败或未命中不得被解释为事实成立。",
        );
        for raw in records {
            if let Ok(value) = serde_json::from_str::<Value>(&raw) {
                rendered.push_str("\n\n");
                rendered.push_str(&serde_json::to_string_pretty(&value)?);
            }
        }
        preparation.rendered_context = Some(sample(&rendered, MAX_RENDERED_CONTEXT_CHARS));
    }

    Ok(preparation)
}

fn emit_tool_event(
    context: &ToolExecutionContext<'_>,
    kind: &str,
    tool_key: &str,
    tool_invocation_id: Option<i64>,
    delta: &str,
    status: &str,
    error: Option<&str>,
    elapsed_ms: Option<i64>,
) {
    let Some(run_id) = context.run_id else {
        return;
    };
    if let Err(event_error) = context.state.insert_tool_run_event(
        run_id,
        context.project_id,
        context.chapter_id,
        kind,
        tool_key,
        tool_invocation_id,
        delta,
        status,
        error,
        elapsed_ms,
    ) {
        eprintln!("记录工具运行事件失败: {event_error}");
    }
}

fn tool_result_summary(result: &ToolResult) -> String {
    if let Some(error) = result.error.as_deref() {
        return compact_tool_text(error);
    }
    for key in ["summary", "message", "description"] {
        if let Some(value) = result.data.get(key).and_then(Value::as_str) {
            if !value.trim().is_empty() {
                return compact_tool_text(value);
            }
        }
    }
    for key in ["count", "total", "result_count", "source_count"] {
        if let Some(value) = result.data.get(key).and_then(Value::as_i64) {
            return format!("返回 {value} 条结果");
        }
    }
    "已返回结构化结果".to_string()
}

fn compact_tool_text(value: &str) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = compact.chars();
    let summary: String = chars.by_ref().take(120).collect();
    if chars.next().is_some() {
        format!("{summary}…")
    } else {
        summary
    }
}

/// 规划失败重试时向时间线播报原因。
///
/// 上游「连上了但不返回」时，重试窗口可能有几分钟。不播报的话界面只剩一句
/// 「正在思考」，既看不到进展也看不到失败原因。
fn emit_planning_retry(
    state: &AppState,
    project_id: i64,
    run_id: Option<i64>,
    attempt: usize,
    reason: &str,
) {
    let Some(run_id) = run_id else {
        return;
    };
    let _ = state.insert_run_event(
        run_id,
        project_id,
        None,
        "thinking_delta",
        &format!(
            "模型未在超时窗口内响应，正在进行第 {} 次重试：{}",
            attempt + 1,
            reason
        ),
        "thinking",
        None,
    );
}

async fn plan_calls(
    state: &AppState,
    project_id: i64,
    run_id: Option<i64>,
    settings: &crate::models::AiSettings,
    api_key: &str,
    system_prompt: &str,
    task_prompt: &str,
    definitions: &[AgentToolDefinition],
    configured: ToolProtocol,
    detected: Option<ToolProtocol>,
) -> AppResult<(Vec<ToolCall>, String, Option<String>)> {
    match configured {
        ToolProtocol::Structured => {
            let (calls, narrative) = ai::plan_tool_calls_structured(
                settings,
                api_key,
                system_prompt,
                task_prompt,
                definitions,
            )
            .await?;
            Ok((calls, "structured".to_string(), narrative))
        }
        ToolProtocol::Native => {
            let mut on_retry = |attempt: usize, reason: &str| {
                emit_planning_retry(state, project_id, run_id, attempt, reason);
            };
            ai::plan_tool_calls_native(
                settings,
                api_key,
                system_prompt,
                task_prompt,
                definitions,
                &mut on_retry,
            )
            .await
            .map(|(calls, narrative)| (calls, "native".to_string(), narrative))
            .map_err(|error| AppError::Validation(error.to_string()))
        }
        ToolProtocol::Auto if matches!(detected, Some(ToolProtocol::Structured)) => {
            let (calls, narrative) = ai::plan_tool_calls_structured(
                settings,
                api_key,
                system_prompt,
                task_prompt,
                definitions,
            )
            .await?;
            Ok((calls, "structured".to_string(), narrative))
        }
        ToolProtocol::Auto => {
            let mut on_retry = |attempt: usize, reason: &str| {
                emit_planning_retry(state, project_id, run_id, attempt, reason);
            };
            match ai::plan_tool_calls_native(
                settings,
                api_key,
                system_prompt,
                task_prompt,
                definitions,
                &mut on_retry,
            )
            .await
            {
                Ok((calls, narrative)) => {
                    state.record_provider_tool_protocol(
                        &settings.base_url,
                        Some(ToolProtocol::Native),
                        None,
                    )?;
                    Ok((calls, "native".to_string(), narrative))
                }
                Err(ai::ToolPlanningError::Unsupported(message)) => {
                    state.record_provider_tool_protocol(
                        &settings.base_url,
                        Some(ToolProtocol::Structured),
                        Some(&message),
                    )?;
                    emit_planning_retry(
                        state,
                        project_id,
                        run_id,
                        0,
                        &format!("供应商不支持原生工具调用，改用结构化协议：{message}"),
                    );
                    let (calls, narrative) = ai::plan_tool_calls_structured(
                        settings,
                        api_key,
                        system_prompt,
                        task_prompt,
                        definitions,
                    )
                    .await?;
                    Ok((calls, "structured".to_string(), narrative))
                }
                Err(ai::ToolPlanningError::Other(error)) => Err(error),
            }
        }
    }
}

/// 知识卡更名 canon entry 前的旧工具键，一律路由到现行实现。
fn canonical_tool_key(tool_key: &str) -> &str {
    match tool_key {
        agent_tools::LEGACY_CREATE_KNOWLEDGE_CARD => agent_tools::CREATE_CANON_ENTRY,
        agent_tools::LEGACY_UPDATE_KNOWLEDGE_CARD => agent_tools::UPDATE_CANON_ENTRY,
        agent_tools::LEGACY_PROPOSE_KNOWLEDGE_CARD => agent_tools::PROPOSE_CANON_ENTRY,
        agent_tools::LEGACY_PROPOSE_UPDATE_KNOWLEDGE_CARD => {
            agent_tools::PROPOSE_UPDATE_CANON_ENTRY
        }
        agent_tools::LEGACY_PROPOSE_DELETE_KNOWLEDGE_CARD => {
            agent_tools::PROPOSE_DELETE_CANON_ENTRY
        }
        other => other,
    }
}

pub(crate) fn validate_call(
    context: &ToolExecutionContext<'_>,
    definitions: &[AgentToolDefinition],
    call: &ToolCall,
) -> AppResult<()> {
    let definition = definitions
        .iter()
        .find(|definition| definition.key == call.tool_key)
        .ok_or_else(|| AppError::Validation(format!("Agent 无权调用工具：{}", call.tool_key)))?;
    if context.preview && (!definition.previewable || definition.kind != ToolKind::Read) {
        return Err(AppError::Validation(format!(
            "预览阶段禁止调用写入工具：{}",
            call.tool_key
        )));
    }
    validate_arguments(&definition.parameters_schema, &call.arguments)
}

fn validate_arguments(schema: &Value, arguments: &Value) -> AppResult<()> {
    validate_schema_value(schema, arguments, "工具参数")
}

/// 用工具注册时声明的 schema 校验一组参数。落库前重新解析工具原始参数时必须
/// 走这里，否则会绕过 maxItems / additionalProperties 等约束，把已被工具拒绝
/// 的提交当成有效结果采用。
pub(crate) fn validate_tool_arguments(tool_key: &str, arguments: &Value) -> AppResult<()> {
    let definition = agent_tools::definitions()
        .into_iter()
        .find(|definition| definition.key == tool_key)
        .ok_or_else(|| AppError::Validation(format!("未知工具：{tool_key}")))?;
    validate_arguments(&definition.parameters_schema, arguments)
}

fn validate_schema_value(schema: &Value, value: &Value, path: &str) -> AppResult<()> {
    if let Some(allowed) = schema.get("enum").and_then(Value::as_array) {
        if !allowed.contains(value) {
            return Err(AppError::Validation(format!("{path} 不在允许值范围内")));
        }
    }

    match schema.get("type").and_then(Value::as_str) {
        Some("object") => {
            let object = value
                .as_object()
                .ok_or_else(|| AppError::Validation(format!("{path} 必须是 JSON 对象")))?;
            if let Some(required) = schema.get("required").and_then(Value::as_array) {
                for key in required.iter().filter_map(Value::as_str) {
                    if !object.contains_key(key) {
                        return Err(AppError::Validation(format!("{path}缺少字段：{key}")));
                    }
                }
            }
            let properties = schema.get("properties").and_then(Value::as_object);
            for (key, child) in object {
                let Some(child_schema) = properties.and_then(|items| items.get(key)) else {
                    if schema.get("additionalProperties").and_then(Value::as_bool) == Some(false) {
                        return Err(AppError::Validation(format!("{path}包含未知字段：{key}")));
                    }
                    continue;
                };
                validate_schema_value(child_schema, child, &format!("{path}.{key}"))?;
            }
        }
        Some("string") => {
            let text = value
                .as_str()
                .ok_or_else(|| AppError::Validation(format!("{path} 必须是字符串")))?;
            let chars = text.chars().count() as u64;
            if schema
                .get("minLength")
                .and_then(Value::as_u64)
                .is_some_and(|min| chars < min)
            {
                return Err(AppError::Validation(format!("{path} 长度不足")));
            }
            if schema
                .get("maxLength")
                .and_then(Value::as_u64)
                .is_some_and(|max| chars > max)
            {
                return Err(AppError::Validation(format!("{path} 长度超过限制")));
            }
        }
        Some("integer") => {
            let number = value
                .as_i64()
                .or_else(|| value.as_u64().and_then(|item| i64::try_from(item).ok()))
                .ok_or_else(|| AppError::Validation(format!("{path} 必须是整数")))?;
            if schema
                .get("minimum")
                .and_then(Value::as_i64)
                .is_some_and(|min| number < min)
            {
                return Err(AppError::Validation(format!("{path} 小于允许下限")));
            }
            if schema
                .get("maximum")
                .and_then(Value::as_i64)
                .is_some_and(|max| number > max)
            {
                return Err(AppError::Validation(format!("{path} 超过允许上限")));
            }
        }
        Some("number") if !value.is_number() => {
            return Err(AppError::Validation(format!("{path} 必须是数字")));
        }
        Some("boolean") if !value.is_boolean() => {
            return Err(AppError::Validation(format!("{path} 必须是布尔值")));
        }
        Some("array") => {
            let values = value
                .as_array()
                .ok_or_else(|| AppError::Validation(format!("{path} 必须是数组")))?;
            if let Some(max) = schema.get("maxItems").and_then(Value::as_u64) {
                if values.len() as u64 > max {
                    return Err(AppError::Validation(format!("{path} 条目数超过上限 {max}")));
                }
            }
            if let Some(min) = schema.get("minItems").and_then(Value::as_u64) {
                if (values.len() as u64) < min {
                    return Err(AppError::Validation(format!("{path} 条目数不足下限 {min}")));
                }
            }
            if let Some(item_schema) = schema.get("items") {
                for (index, item) in values.iter().enumerate() {
                    validate_schema_value(item_schema, item, &format!("{path}[{index}]"))?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

pub(crate) async fn execute_call(
    context: &ToolExecutionContext<'_>,
    call: &ToolCall,
) -> AppResult<(Value, Vec<String>, bool, Option<ActionProposal>)> {
    match call.tool_key.as_str() {
        agent_tools::SEARCH_STORY | agent_tools::HISTORY_CONTEXT => {
            let query = required_string(&call.arguments, "query")?;
            let limit = call
                .arguments
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(8)
                .clamp(1, 12) as usize;
            let snippets = workflow::search_story_context(
                context.state,
                StoryContextSearchInput {
                    project_id: context.project_id,
                    chapter_id: context.chapter_id,
                    query: query.to_string(),
                    limit: Some(limit),
                    include_immediate_previous: true,
                },
            )?;
            let citations = snippets
                .iter()
                .map(|snippet| snippet.source_label.clone())
                .collect();
            Ok((serde_json::to_value(snippets)?, citations, false, None))
        }
        agent_tools::SEARCH_STORY_FACTS => {
            let query = required_string(&call.arguments, "query")?;
            let limit = call
                .arguments
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(8)
                .clamp(1, 12) as usize;
            let facts = workflow::search_story_facts(
                context.state,
                StoryContextSearchInput {
                    project_id: context.project_id,
                    chapter_id: context.chapter_id,
                    query: query.to_string(),
                    limit: Some(limit),
                    include_immediate_previous: true,
                },
            )?;
            let citations = facts.iter().map(|fact| fact.source_label.clone()).collect();
            Ok((serde_json::to_value(facts)?, citations, false, None))
        }
        agent_tools::REFERENCE_MATERIALS => {
            let query = call
                .arguments
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("");
            let content = crate::reference::render_context(
                context.state,
                context.project_id,
                context.stage,
                context.reference_selection,
                query,
            )?;
            Ok((json!({"context": content}), Vec::new(), false, None))
        }
        agent_tools::CHAPTER_MEMORY => {
            let chapter_id = context
                .chapter_id
                .ok_or_else(|| AppError::Validation("章节记忆工具需要当前章节".to_string()))?;
            let chapters = context.state.list_chapters(context.project_id)?;
            let current = chapters
                .iter()
                .find(|chapter| chapter.id == chapter_id)
                .ok_or_else(|| AppError::Validation("当前章节不存在".to_string()))?;
            let predecessor = chapters
                .iter()
                .filter(|chapter| chapter.chapter_no < current.chapter_no)
                .max_by_key(|chapter| chapter.chapter_no);
            let memory = if let Some(predecessor) = predecessor {
                chapter_memory::current_memory_for_chapter(
                    context.state,
                    context.project_id,
                    predecessor.id,
                )?
            } else {
                None
            };
            Ok((serde_json::to_value(memory)?, Vec::new(), false, None))
        }
        agent_tools::REQUEST_CHAPTER_MEMORY => {
            let chapter_id = required_i64(&call.arguments, "chapter_id")?;
            if context
                .state
                .ensure_chapter(context.project_id, Some(chapter_id))?
                .is_none()
            {
                return Err(AppError::Validation(
                    "章节不存在或不属于当前项目".to_string(),
                ));
            }
            let memory = chapter_memory::generate_for_approved_chapter(
                context.state,
                context.project_id,
                chapter_id,
            )
            .await?
            .ok_or_else(|| AppError::Validation("章节记忆无需重新生成".to_string()))?;
            Ok((serde_json::to_value(memory)?, Vec::new(), false, None))
        }
        agent_tools::CONTINUITY_CHECK => {
            let artifact_id = optional_i64(&call.arguments, "artifact_id")
                .or(context.source_artifact_id)
                .ok_or_else(|| {
                    AppError::Validation("连续性检查需要候选产物 artifact_id".to_string())
                })?;
            let report = continuity_ledger::check_artifact_continuity(
                context.state,
                crate::models::LedgerContinuityCheckRequest {
                    project_id: context.project_id,
                    artifact_id,
                },
            )
            .await?;
            let citations = report
                .issues
                .iter()
                .map(|issue| issue.source_chapter.clone())
                .collect();
            Ok((serde_json::to_value(report)?, citations, false, None))
        }
        agent_tools::QUALITY_ANALYSIS => {
            let artifact_id = required_i64(&call.arguments, "artifact_id")?;
            let artifact = context.state.get_artifact(artifact_id)?;
            if artifact.project_id != context.project_id {
                return Err(AppError::Validation("产物不属于当前项目".to_string()));
            }
            Ok((
                serde_json::to_value(quality::analyze_artifact(&artifact))?,
                Vec::new(),
                false,
                None,
            ))
        }
        agent_tools::SUBMIT_REVIEW_ISSUES => {
            // 提交型工具：结构化数据走工具参数，不要求模型把 JSON 写进回复文本。
            // 缺 issues 必须报错：空列表是合法的「没有问题」，但没有 issues
            // 字段说明这次提交根本没按契约来，不能当成提交成功。
            let raw =
                call.arguments.get("issues").cloned().ok_or_else(|| {
                    AppError::Validation("提交的问题缺少 issues 数组".to_string())
                })?;
            let issues: Vec<crate::models::ReviewIssue> =
                serde_json::from_value(raw).map_err(|error| {
                    AppError::Validation(format!("提交的问题列表格式不正确：{error}"))
                })?;
            crate::ai::validate_review_issues(&issues)?;
            Ok((
                serde_json::json!({ "submitted": issues.len() }),
                Vec::new(),
                false,
                None,
            ))
        }
        agent_tools::CHAPTER_SPLIT => {
            let chapter_id = context
                .chapter_id
                .ok_or_else(|| AppError::Validation("拆章工具需要当前章节".to_string()))?;
            let artifact_id = required_i64(&call.arguments, "artifact_id")?;
            let plan = workflow::generate_chapter_split_plan(
                context.state,
                ChapterSplitPlanRequest {
                    project_id: context.project_id,
                    chapter_id,
                    artifact_id,
                },
            )
            .await?;
            Ok((serde_json::to_value(plan)?, Vec::new(), false, None))
        }
        agent_tools::WEB_SEARCH => {
            let explicit_query = crate::web_search::requested_query(context.user_instruction)
                .ok_or_else(|| {
                    AppError::Validation("联网搜索只能由明确的人工联网指令触发".to_string())
                })?;
            let requested = required_string(&call.arguments, "query")?;
            let query = if requested.trim().is_empty() {
                explicit_query
            } else {
                requested.to_string()
            };
            let results = crate::web_search::search_summaries(context.state, &query).await?;
            let citations = results.iter().map(|result| result.url.clone()).collect();
            Ok((serde_json::to_value(results)?, citations, false, None))
        }
        agent_tools::REPLACE_TEXT
        | agent_tools::INSERT_AFTER
        | agent_tools::DELETE_RANGE
        | agent_tools::APPLY_PATCH => {
            let artifact_id = required_i64(&call.arguments, "artifact_id")?;
            let artifact = context.state.get_artifact(artifact_id)?;
            if artifact.project_id != context.project_id
                || artifact.chapter_id != context.chapter_id
            {
                return Err(AppError::Validation(
                    "章节修订工具只能修改当前章节候选稿".to_string(),
                ));
            }
            if !matches!(artifact.stage.as_str(), "draft" | "revision") {
                return Err(AppError::Validation(
                    "章节修订工具只能修改章节草稿或修订稿".to_string(),
                ));
            }
            let mut payload = call.arguments.clone();
            payload["source_artifact_id"] = json!(artifact.id);
            payload["type"] = json!(match call.tool_key.as_str() {
                agent_tools::REPLACE_TEXT => "replace_text",
                agent_tools::INSERT_AFTER => "insert_after",
                agent_tools::DELETE_RANGE => "delete_range",
                _ => "apply_patch",
            });
            let summary = match call.tool_key.as_str() {
                agent_tools::REPLACE_TEXT => "替换章节文本",
                agent_tools::INSERT_AFTER => "在章节中插入文本",
                agent_tools::DELETE_RANGE => "删除章节文本范围",
                _ => "应用多处章节修订",
            };
            create_proposal(
                context,
                "chapter_revision",
                summary,
                &payload,
                Some(&artifact.created_at),
            )
        }
        agent_tools::PROPOSE_CREATE_CHAPTER => {
            let title = required_string(&call.arguments, "title")?;
            create_proposal(
                context,
                "create_chapter",
                &format!("创建章节《{}》", title.trim()),
                &json!({"title": title.trim()}),
                None,
            )
        }
        agent_tools::PROPOSE_RENAME_CHAPTER => {
            let chapter_id = required_i64(&call.arguments, "chapter_id")?;
            let title = required_string(&call.arguments, "title")?;
            let chapter = context
                .state
                .ensure_chapter(context.project_id, Some(chapter_id))?
                .ok_or_else(|| AppError::Validation("章节不属于当前项目".to_string()))?;
            create_proposal(
                context,
                "rename_chapter",
                &format!("将《{}》重命名为《{}》", chapter.title, title.trim()),
                &json!({"chapter_id": chapter_id, "title": title.trim()}),
                Some(&chapter.updated_at),
            )
        }
        agent_tools::PROPOSE_ARTIFACT_CANDIDATE => create_proposal(
            context,
            "artifact_candidate",
            "创建资料候选版本",
            &call.arguments,
            None,
        ),
        agent_tools::CREATE_CHAPTER_PLAN => {
            if !is_direct_story_architect_run(context) {
                return create_proposal(
                    context,
                    "chapter_plan",
                    "创建章节计划候选",
                    &call.arguments,
                    None,
                );
            }
            if !matches!(context.stage, Stage::Outline) {
                return Err(AppError::Validation(
                    "章节计划只能在大纲阶段创建".to_string(),
                ));
            }
            let chapter_no = required_i64(&call.arguments, "chapter_no")?;
            let title = required_string(&call.arguments, "title")?;
            let content = required_string(&call.arguments, "content")?;
            let story_arc_id = optional_i64(&call.arguments, "story_arc_id").or(context
                .state
                .active_story_arc(context.project_id)?
                .map(|arc| arc.id));
            let plan = context.state.save_chapter_plan(SaveChapterPlan {
                id: None,
                project_id: context.project_id,
                chapter_no,
                title: title.trim().to_string(),
                content: content.trim().to_string(),
                status: "pending_human_approval".to_string(),
                story_arc_id,
                chapter_id: None,
                source_artifact_id: context.source_artifact_id,
            })?;
            Ok((
                json!({"plan_id": plan.id, "chapter_no": plan.chapter_no, "status": plan.status, "title": plan.title}),
                Vec::new(),
                false,
                None,
            ))
        }
        agent_tools::UPDATE_CHAPTER_PLAN => {
            if !is_direct_story_architect_run(context) {
                return create_proposal(
                    context,
                    "chapter_plan_update",
                    "更新章节计划候选",
                    &call.arguments,
                    None,
                );
            }
            if !matches!(context.stage, Stage::Outline) {
                return Err(AppError::Validation(
                    "章节计划只能在大纲阶段更新".to_string(),
                ));
            }
            let plan_id = required_i64(&call.arguments, "plan_id")?;
            let existing = context
                .state
                .list_chapter_plans(context.project_id)?
                .into_iter()
                .find(|plan| plan.id == plan_id)
                .ok_or_else(|| AppError::Validation("章节计划不属于当前项目".to_string()))?;
            let chapter_no = required_i64(&call.arguments, "chapter_no")?;
            let title = required_string(&call.arguments, "title")?;
            let content = required_string(&call.arguments, "content")?;
            let story_arc_id = optional_i64(&call.arguments, "story_arc_id")
                .or(existing.story_arc_id)
                .or(context
                    .state
                    .active_story_arc(context.project_id)?
                    .map(|arc| arc.id));
            let plan = context.state.save_chapter_plan(SaveChapterPlan {
                id: Some(plan_id),
                project_id: context.project_id,
                chapter_no,
                title: title.trim().to_string(),
                content: content.trim().to_string(),
                status: "pending_human_approval".to_string(),
                story_arc_id,
                chapter_id: existing.chapter_id,
                source_artifact_id: context.source_artifact_id.or(existing.source_artifact_id),
            })?;
            Ok((
                json!({"plan_id": plan.id, "chapter_no": plan.chapter_no, "status": plan.status, "title": plan.title}),
                Vec::new(),
                false,
                None,
            ))
        }
        agent_tools::CREATE_CANON_ENTRY | agent_tools::PROPOSE_CANON_ENTRY => {
            if is_direct_story_architect_run(context) {
                let category = required_string(&call.arguments, "category")?;
                validate_story_architect_card_category(context.stage, &category)?;
                let title = required_string(&call.arguments, "title")?;
                let content = required_string(&call.arguments, "content")?;
                let card = context.state.save_canon_entry(SaveCanonEntry {
                    id: None,
                    project_id: context.project_id,
                    category: category.to_string(),
                    title: title.to_string(),
                    content: content.to_string(),
                    status: "pending_human_approval".to_string(),
                    source_artifact_id: context.source_artifact_id,
                    source_chapter_id: context.chapter_id,
                })?;
                crate::index_jobs::enqueue_project_search_job(context.state, context.project_id)?;
                Ok((
                    json!({"card_id": card.id, "status": card.status, "title": card.title}),
                    Vec::new(),
                    false,
                    None,
                ))
            } else {
                create_proposal(
                    context,
                    "canon_entry",
                    "新增资料候选",
                    &call.arguments,
                    None,
                )
            }
        }
        agent_tools::UPDATE_CANON_ENTRY | agent_tools::PROPOSE_UPDATE_CANON_ENTRY => {
            let card_id = required_i64(&call.arguments, "card_id")?;
            let card = context.state.get_canon_entry(context.project_id, card_id)?;
            if is_direct_story_architect_run(context) {
                let category = required_string(&call.arguments, "category")?;
                validate_story_architect_card_category(context.stage, &category)?;
                let title = required_string(&call.arguments, "title")?;
                let content = required_string(&call.arguments, "content")?;
                let updated = context.state.save_canon_entry(SaveCanonEntry {
                    id: Some(card_id),
                    project_id: context.project_id,
                    category: category.to_string(),
                    title: title.to_string(),
                    content: content.to_string(),
                    status: "pending_human_approval".to_string(),
                    source_artifact_id: context.source_artifact_id,
                    source_chapter_id: context.chapter_id,
                })?;
                crate::index_jobs::enqueue_project_search_job(context.state, context.project_id)?;
                Ok((
                    json!({"card_id": updated.id, "status": updated.status, "title": updated.title}),
                    Vec::new(),
                    false,
                    None,
                ))
            } else {
                create_proposal(
                    context,
                    "canon_entry_update",
                    &format!("更新资料 #{}", card_id),
                    &call.arguments,
                    Some(&card.updated_at),
                )
            }
        }
        agent_tools::PROPOSE_DELETE_CANON_ENTRY => {
            let card_id = required_i64(&call.arguments, "card_id")?;
            let card = context.state.get_canon_entry(context.project_id, card_id)?;
            create_proposal(
                context,
                "canon_entry_delete",
                &format!("删除资料 #{}", card_id),
                &call.arguments,
                Some(&card.updated_at),
            )
        }
        agent_tools::PROPOSE_FORESHADOWING => create_proposal(
            context,
            "foreshadowing",
            "创建伏笔候选",
            &call.arguments,
            None,
        ),
        _ => Err(AppError::Validation(format!(
            "未注册的工具：{}",
            call.tool_key
        ))),
    }
}

fn is_direct_story_architect_run(context: &ToolExecutionContext<'_>) -> bool {
    // 单智能体扮演故事架构角色时同样直接写结构化资料：它就是那个角色。
    matches!(context.agent.stage.as_str(), "story_architect" | "solo")
        && context.run_id.is_some()
        && matches!(
            context.stage,
            Stage::Setting | Stage::Outline | Stage::Characters
        )
        && !context.preview
}

fn validate_story_architect_card_category(stage: &Stage, category: &str) -> AppResult<()> {
    let allowed: &[&str] = match stage {
        Stage::Setting => &[
            "world",
            "cultivation",
            "map",
            "faction",
            "taboo",
            "item",
            "rule",
        ],
        Stage::Outline => &["outline"],
        Stage::Characters => &["character"],
        _ => return Ok(()),
    };
    if allowed.contains(&category) {
        Ok(())
    } else {
        Err(AppError::Validation(format!(
            "当前{}阶段不允许写入 {} 类型的资料；请把内容放入对应阶段",
            stage.title(),
            category
        )))
    }
}

fn create_proposal(
    context: &ToolExecutionContext<'_>,
    proposal_type: &str,
    summary: &str,
    payload: &Value,
    expected_version: Option<&str>,
) -> AppResult<(Value, Vec<String>, bool, Option<ActionProposal>)> {
    if context.preview {
        return Err(AppError::Validation("预览阶段禁止创建写入提案".to_string()));
    }
    let proposal = context.state.create_action_proposal(
        context.project_id,
        context.chapter_id,
        context.run_id,
        proposal_type,
        summary,
        payload,
        expected_version,
    )?;
    Ok((
        json!({"proposal_id": proposal.id, "status": proposal.status, "summary": proposal.summary}),
        Vec::new(),
        false,
        Some(proposal),
    ))
}

fn required_string<'a>(arguments: &'a Value, key: &str) -> AppResult<&'a str> {
    arguments
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| AppError::Validation(format!("工具参数 {key} 不能为空")))
}

fn required_i64(arguments: &Value, key: &str) -> AppResult<i64> {
    optional_i64(arguments, key)
        .filter(|value| *value > 0)
        .ok_or_else(|| AppError::Validation(format!("工具参数 {key} 不合法")))
}

fn optional_i64(arguments: &Value, key: &str) -> Option<i64> {
    arguments.get(key).and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_u64().map(|item| item as i64))
    })
}

fn sample(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let head = max_chars / 2;
    let tail = max_chars - head;
    format!(
        "{}\n\n[中间内容已截断]\n\n{}",
        text.chars().take(head).collect::<String>(),
        text.chars().skip(count - tail).collect::<String>()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::Agent;

    #[test]
    fn tool_loop_ends_gracefully_when_rounds_or_calls_are_exhausted() {
        assert!(!tool_loop_round_exhausted(1));
        assert!(!tool_loop_round_exhausted(MAX_TOOL_ROUNDS));
        assert!(tool_loop_round_exhausted(MAX_TOOL_ROUNDS + 1));

        assert!(!tool_loop_call_budget_exhausted(0, MAX_TOOL_CALLS));
        assert!(tool_loop_call_budget_exhausted(1, MAX_TOOL_CALLS));
        assert!(tool_loop_call_budget_exhausted(MAX_TOOL_CALLS, 1));
        assert!(!tool_loop_call_budget_exhausted(10, 10));
    }

    fn agent(keys: &[&str]) -> Agent {
        Agent {
            id: 1,
            stage: "draft".to_string(),
            name: "test".to_string(),
            role: "test".to_string(),
            editable_role: "test".to_string(),
            system_prompt: "test".to_string(),
            editable_system_prompt: "test".to_string(),
            temperature: 0.0,
            provider_base_url: "http://example.test".to_string(),
            model: "test".to_string(),
            thinking_enabled: false,
            thinking_level: "off".to_string(),
            uses_global_runtime_settings: false,
            enabled_tool_keys: keys.iter().map(|key| (*key).to_string()).collect(),
            allowed_skill_keys: Vec::new(),
        }
    }

    #[test]
    fn preview_excludes_proposal_tools() {
        let agent = agent(&[
            agent_tools::HISTORY_CONTEXT,
            agent_tools::PROPOSE_CREATE_CHAPTER,
        ]);
        let definitions = definitions_for_agent(&agent, &Stage::Draft, true);
        assert_eq!(definitions.len(), 1);
        assert_eq!(definitions[0].key, agent_tools::HISTORY_CONTEXT);
    }

    #[test]
    fn rejects_unknown_arguments_when_schema_is_closed() {
        let definition = agent_tools::get(agent_tools::CHAPTER_MEMORY).unwrap();
        assert!(
            validate_arguments(&definition.parameters_schema, &json!({"extra": true})).is_err()
        );
    }

    #[test]
    fn validates_schema_bounds_and_enums() {
        let web = agent_tools::get(agent_tools::WEB_SEARCH).unwrap();
        assert!(validate_arguments(&web.parameters_schema, &json!({"query": ""})).is_err());
        assert!(
            validate_arguments(&web.parameters_schema, &json!({"query": "x".repeat(241)})).is_err()
        );

        let artifact = agent_tools::get(agent_tools::PROPOSE_ARTIFACT_CANDIDATE).unwrap();
        assert!(validate_arguments(
            &artifact.parameters_schema,
            &json!({"stage": "draft", "title": "标题", "content": "内容"})
        )
        .is_err());
    }

    #[test]
    fn validates_schema_max_items_for_arrays() {
        let definition = agent_tools::get(agent_tools::SUBMIT_REVIEW_ISSUES).unwrap();
        let issue = json!({
            "issue_type": "事实越界",
            "severity": "major",
            "location": "章末",
            "reason": "无来源。",
            "suggestion": "删去。",
            "evidence_quote": "距离黑市明晚开市"
        });
        let within = json!({"issues": (0..8).map(|_| issue.clone()).collect::<Vec<_>>()});
        let over = json!({"issues": (0..9).map(|_| issue.clone()).collect::<Vec<_>>()});
        assert!(validate_arguments(&definition.parameters_schema, &within).is_ok());
        assert!(validate_arguments(&definition.parameters_schema, &over).is_err());
    }

    #[test]
    fn story_architect_card_categories_follow_stage_boundaries() {
        assert!(validate_story_architect_card_category(&Stage::Setting, "world").is_ok());
        assert!(validate_story_architect_card_category(&Stage::Setting, "rule").is_ok());
        assert!(validate_story_architect_card_category(&Stage::Setting, "outline").is_err());
        assert!(validate_story_architect_card_category(&Stage::Setting, "chapter_plan").is_err());
        assert!(validate_story_architect_card_category(&Stage::Outline, "outline").is_ok());
        assert!(validate_story_architect_card_category(&Stage::Outline, "world").is_err());
        assert!(validate_story_architect_card_category(&Stage::Characters, "character").is_ok());
        assert!(validate_story_architect_card_category(&Stage::Characters, "faction").is_err());
    }

    #[test]
    fn story_architect_implicitly_receives_foundation_write_tools_only_for_foundation_stages() {
        let mut agent = agent(&[]);
        agent.stage = "story_architect".to_string();

        let setting = definitions_for_agent(&agent, &Stage::Setting, false);
        for key in [
            agent_tools::CREATE_CANON_ENTRY,
            agent_tools::UPDATE_CANON_ENTRY,
            agent_tools::PROPOSE_CANON_ENTRY,
            agent_tools::PROPOSE_UPDATE_CANON_ENTRY,
        ] {
            assert!(setting.iter().any(|definition| definition.key == key));
        }

        let preview = definitions_for_agent(&agent, &Stage::Setting, true);
        assert!(preview.is_empty());
        let draft = definitions_for_agent(&agent, &Stage::Draft, false);
        assert!(draft.is_empty());
        let outline = definitions_for_agent(&agent, &Stage::Outline, false);
        assert!(outline
            .iter()
            .any(|definition| definition.key == agent_tools::CREATE_CHAPTER_PLAN));
        assert!(outline
            .iter()
            .any(|definition| definition.key == agent_tools::UPDATE_CHAPTER_PLAN));
    }
}
