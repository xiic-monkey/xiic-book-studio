use crate::models::Agent;

const PROTOCOL_AGENT_KEYS: &[&str] = &[
    "story_architect",
    "draft",
    "review",
    "revision",
    "orchestrator",
];

const SHARED_PROTOCOL: &str = r#"1. 事实优先级依次为：正文与带来源引文的状态记录；已通过创作基准、设定、大纲和角色资料；本次人工指令；题材与写作 Skill。Skill 只能提供方法，不能补充本书事实。
2. 未经人工通过的候选稿、试读意见和模型推测都不是 Canon。你只能生成候选产物，不能替人工确认，也不能宣称已经写入正式资料。
3. 资料缺失时保留未知；资料冲突时明确指出冲突或采用不越界的最低事实，不能静默发明解释。
4. 只完成当前阶段职责。故事架构 Agent 不代写正文，写作 Agent 不修改 Canon，试读 Agent 不编造修法，修订 Agent 不引入来源中不存在的新事实。
"#;

/// 共享协议段的标题分隔串。`apply_stage_protocol` 用它追加，`review_protocol_prompt`
/// 用它摘出再拼回，避免两处硬编码的标题不一致。
const SHARED_PROTOCOL_HEADING: &str = "\n\n# 共享工作协议\n";

/// 单智能体提示词的两段标记：规划段只输出任务计划，执行段只声明身份。
const SOLO_PLAN_MARKER: &str = "<!-- variant:plan -->";
const SOLO_ROLE_MARKER: &str = "<!-- variant:role -->";

/// 单智能体提示词的两段。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SoloVariant {
    /// 规划段：决定回答还是执行，以及执行哪些任务。
    Plan,
    /// 执行段：声明单智能体身份，实际角色契约由运行时拼在后面。
    Role,
}

/// 取出单智能体提示词里对应的那一段。
///
/// 用户自定义过的提示词可能没有标记，这时原样返回：宁可让模型拿到一份
/// 完整提示词，也不要悄悄丢掉整段规则。
pub(crate) fn solo_variant_prompt(prompt: &str, variant: SoloVariant) -> String {
    let Some(plan_start) = prompt.find(SOLO_PLAN_MARKER) else {
        return prompt.to_string();
    };
    let Some(role_start) = prompt.find(SOLO_ROLE_MARKER) else {
        return prompt.to_string();
    };
    if role_start < plan_start {
        return prompt.to_string();
    }
    let common = prompt[..plan_start].trim_end();
    let section = match variant {
        SoloVariant::Plan => prompt[plan_start + SOLO_PLAN_MARKER.len()..role_start].trim(),
        SoloVariant::Role => prompt[role_start + SOLO_ROLE_MARKER.len()..].trim(),
    };
    if section.is_empty() {
        common.to_string()
    } else {
        format!("{common}\n\n{section}")
    }
}

/// 单智能体规划时的 system prompt：规划段 + 共享协议。
pub(crate) fn solo_plan_prompt(solo_prompt: &str) -> String {
    format!(
        "{}\n{}{}",
        solo_variant_prompt(solo_prompt, SoloVariant::Plan).trim(),
        SHARED_PROTOCOL_HEADING,
        SHARED_PROTOCOL
    )
}

/// 单智能体扮演某个角色时的 system prompt：身份段 + 角色契约 + 共享协议。
///
/// 角色契约来自该角色自己的 Agent 提示词，运行时只做拼接，不复制一份。
pub(crate) fn solo_role_prompt(solo_prompt: &str, role_prompt: &str) -> String {
    format!(
        "{}\n\n# 当前角色规则\n{}\n{}{}",
        solo_variant_prompt(solo_prompt, SoloVariant::Role).trim(),
        role_prompt.trim(),
        SHARED_PROTOCOL_HEADING,
        SHARED_PROTOCOL
    )
}

pub(crate) fn apply_stage_protocol(mut agent: Agent) -> Agent {
    if PROTOCOL_AGENT_KEYS.contains(&agent.stage.as_str()) {
        agent.system_prompt = format!(
            "{}{}{}",
            agent.system_prompt, SHARED_PROTOCOL_HEADING, SHARED_PROTOCOL
        );
    }
    agent
}

/// 试读输出协议的段标记。
///
/// 两套协议都写在 `prompts/v2/review.md` 里，运行时只按供应商是否支持原生
/// 工具调用选一段，避免在 Rust 侧复制一份输出契约。
const REVIEW_TOOL_PROTOCOL_MARKER: &str = "<!-- protocol:tool -->";
const REVIEW_JSON_PROTOCOL_MARKER: &str = "<!-- protocol:json -->";

/// 按供应商工具能力挑选试读 Agent 的输出协议段。
///
/// 支持原生工具调用时用 `submit_review_issues` 提交，否则退回 JSON 数组输出。
/// 用户自定义过的 Prompt 没有协议标记，原样保留。
pub(crate) fn apply_review_protocol(mut agent: Agent, use_tool_protocol: bool) -> Agent {
    agent.system_prompt = review_protocol_prompt(&agent.system_prompt, use_tool_protocol);
    agent
}

/// 角色提示词里的试读协议段：单智能体扮演试读角色时也走这条选择，
/// 保证预览与实际发送用的是同一套协议。
pub(crate) fn review_protocol_text(prompt: &str, use_tool_protocol: bool) -> String {
    review_protocol_prompt(prompt, use_tool_protocol)
}

fn review_protocol_prompt(prompt: &str, use_tool_protocol: bool) -> String {
    // 共享协议由 apply_stage_protocol 追加在末尾，处在 json 段之后。切分时先摘出，
    // 拼好选中的协议段后再拼回，否则工具分支会整段丢掉它；JSON 回退用的裸 Agent
    // 也要在调用本函数前经过 apply_stage_protocol 才有这段协议。
    let (body, shared) = match prompt.find(SHARED_PROTOCOL_HEADING) {
        Some(index) => (
            &prompt[..index],
            Some(
                prompt[index + SHARED_PROTOCOL_HEADING.len()..]
                    .trim()
                    .to_string(),
            ),
        ),
        None => (prompt, None),
    };
    let Some(tool_start) = body.find(REVIEW_TOOL_PROTOCOL_MARKER) else {
        return prompt.to_string();
    };
    let Some(json_start) = body.find(REVIEW_JSON_PROTOCOL_MARKER) else {
        return prompt.to_string();
    };
    if json_start < tool_start {
        return prompt.to_string();
    }
    let common = body[..tool_start].trim_end();
    let section = if use_tool_protocol {
        body[tool_start + REVIEW_TOOL_PROTOCOL_MARKER.len()..json_start].trim()
    } else {
        body[json_start + REVIEW_JSON_PROTOCOL_MARKER.len()..].trim()
    };
    let mut result = if section.is_empty() {
        common.to_string()
    } else {
        format!("{common}\n\n{section}")
    };
    if let Some(shared) = shared {
        if !shared.is_empty() {
            result.push_str(SHARED_PROTOCOL_HEADING);
            result.push_str(&shared);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_prompt_splits_into_tool_and_json_protocols() {
        let prompt =
            "公共部分\n\n<!-- protocol:tool -->\n工具段\n\n<!-- protocol:json -->\nJSON 段";

        let tool = review_protocol_prompt(prompt, true);
        assert!(tool.contains("公共部分"));
        assert!(tool.contains("工具段"));
        assert!(!tool.contains("JSON 段"));

        let json = review_protocol_prompt(prompt, false);
        assert!(json.contains("公共部分"));
        assert!(json.contains("JSON 段"));
        assert!(!json.contains("工具段"));
    }

    /// 用户自定义过的试读 Prompt 没有协议标记，任何协议选择都不能改写它。
    #[test]
    fn custom_review_prompt_without_markers_is_untouched() {
        let prompt = "我自己写的试读提示词";
        assert_eq!(review_protocol_prompt(prompt, true), prompt);
        assert_eq!(review_protocol_prompt(prompt, false), prompt);
    }

    /// 内置模板必须真的带两套协议，且问题字段规则在两套里都在。
    #[test]
    fn builtin_review_prompt_exposes_both_protocols() {
        let template = crate::prompt_templates::require_default_prompt("review").unwrap();

        let tool = review_protocol_prompt(template, true);
        assert!(tool.contains("用 `submit_review_issues` 工具提交"));
        // 工具版仍保留「没有工具就输出 JSON 数组」的兜底说明。
        assert!(tool.contains("只输出 JSON 数组"));
        assert!(tool.contains("evidence_quote"));

        let json = review_protocol_prompt(template, false);
        assert!(json.contains("只输出 JSON 数组"));
        assert!(!json.contains("submit_review_issues"));
        assert!(json.contains("evidence_quote"));
    }

    /// 共享协议追加在末尾、位于 json 段之后。切分时必须把它摘出再拼回，
    /// 不能因为落在 json 段之后就跟着工具版一起丢掉。用内置真实模板验证。
    #[test]
    fn review_protocol_keeps_shared_protocol_in_both_variants() {
        let template = crate::prompt_templates::require_default_prompt("review").unwrap();
        let prompt = format!("{template}{SHARED_PROTOCOL_HEADING}{SHARED_PROTOCOL}");

        for use_tool in [true, false] {
            let result = review_protocol_prompt(&prompt, use_tool);
            assert!(
                result.contains("# 共享工作协议"),
                "use_tool={use_tool}: 共享协议标题丢失"
            );
            assert!(
                result.contains("事实优先级依次为"),
                "use_tool={use_tool}: 共享协议正文丢失"
            );
        }
        let tool = review_protocol_prompt(&prompt, true);
        assert!(!tool.contains("# 输出格式"));
        let json = review_protocol_prompt(&prompt, false);
        assert!(!json.contains("# 提交方式"));
    }

    /// 单智能体提示词的两段必须能各自独立取出，且互不串味。
    #[test]
    fn solo_prompt_splits_into_plan_and_role_variants() {
        let prompt = "公共部分\n\n<!-- variant:plan -->\n规划段\n\n<!-- variant:role -->\n角色段";

        let plan = solo_variant_prompt(prompt, SoloVariant::Plan);
        assert!(plan.contains("规划段"));
        assert!(!plan.contains("角色段"));

        let role = solo_variant_prompt(prompt, SoloVariant::Role);
        assert!(role.contains("角色段"));
        assert!(!role.contains("规划段"));
    }

    /// 用户自定义过的单智能体提示词没有标记时原样保留，不能悄悄丢掉整段规则。
    #[test]
    fn custom_solo_prompt_without_markers_is_untouched() {
        let prompt = "我自己写的单智能体提示词";
        assert_eq!(solo_variant_prompt(prompt, SoloVariant::Plan), prompt);
        assert_eq!(solo_variant_prompt(prompt, SoloVariant::Role), prompt);
    }

    /// 角色合成：身份段在前、角色契约在中、共享协议在末尾。
    #[test]
    fn solo_role_prompt_keeps_role_contract_and_shared_protocol() {
        let solo = "<!-- variant:plan -->\n规划段\n\n<!-- variant:role -->\n我是单智能体";
        let composed = solo_role_prompt(solo, "只输出正文");

        assert!(composed.contains("我是单智能体"));
        assert!(composed.contains("只输出正文"));
        assert!(composed.contains("# 共享工作协议"));
        assert!(!composed.contains("规划段"));
    }

    /// 规划段不能带角色契约：规划只输出任务计划。
    #[test]
    fn solo_plan_prompt_drops_role_section() {
        let solo =
            "<!-- variant:plan -->\n只输出一个 JSON 对象\n\n<!-- variant:role -->\n我是单智能体";
        let plan = solo_plan_prompt(solo);

        assert!(plan.contains("只输出一个 JSON 对象"));
        assert!(!plan.contains("我是单智能体"));
        assert!(plan.contains("事实优先级依次为"));
    }
}
