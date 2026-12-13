use std::collections::HashSet;

use chrono::{Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::Value;

use crate::{
    db::AppState,
    error::{AppError, AppResult},
    models::{
        ActionProposal, ActiveAgentRun, ArtifactFilters, ArtifactSummary, ContextSegment,
        PreparedContext, ProposalApplyResult, ProposalStatus, ProviderCapabilities, RunEvent,
        ToolInvocation, ToolProtocol, WorkflowRun, WorkflowRunSummary,
    },
};

const V2_SCHEMA_VERSION: i64 = 17;

pub(crate) fn migrate(state: &AppState) -> AppResult<()> {
    state.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS v2_schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at TEXT NOT NULL
            );",
        )?;
        let mut current: i64 = conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM v2_schema_migrations",
            [],
            |row| row.get(0),
        )?;
        if current < 1 {
            apply_migration(conn, 1, migrate_v1)?;
            current = 1;
        }
        if current < 2 {
            apply_migration(conn, 2, migrate_v2)?;
            current = 2;
        }
        if current < 3 {
            apply_migration(conn, 3, migrate_v3)?;
            current = 3;
        }
        if current < 4 {
            apply_migration(conn, 4, migrate_v4)?;
            current = 4;
        }
        if current < 5 {
            apply_migration(conn, 5, migrate_v5)?;
            current = 5;
        }
        if current < 6 {
            apply_migration(conn, 6, migrate_v6)?;
            current = 6;
        }
        if current < 7 {
            apply_migration(conn, 7, migrate_v7)?;
            current = 7;
        }
        if current < 8 {
            apply_migration(conn, 8, migrate_v8)?;
            current = 8;
        }
        if current < 9 {
            apply_migration(conn, 9, migrate_v9)?;
            current = 9;
        }
        if current < 10 {
            apply_migration(conn, 10, migrate_v10)?;
            current = 10;
        }
        if current < 11 {
            apply_migration(conn, 11, migrate_v11)?;
            current = 11;
        }
        if current < 12 {
            apply_migration(conn, 12, migrate_v12)?;
            current = 12;
        }
        if current < 13 {
            apply_migration(conn, 13, migrate_v13)?;
            current = 13;
        }
        if current < 14 {
            apply_migration(conn, 14, migrate_v14)?;
            current = 14;
        }
        if current < 15 {
            apply_migration(conn, 15, migrate_v15)?;
            current = 15;
        }
        if current < 16 {
            apply_migration(conn, 16, migrate_v16)?;
            current = 16;
        }
        if current < 17 {
            apply_migration(conn, 17, migrate_v17)?;
            current = 17;
        }
        debug_assert!(V2_SCHEMA_VERSION >= current);
        Ok(())
    })
}

/// v16：单智能体。新增内置 Agent 行，老库升级后也要能选到它。
///
/// 单智能体拥有全部写作 Skill 许可与全部工具，因此单独写入一套默认工具键。
fn migrate_v16(conn: &Connection) -> AppResult<()> {
    let prompt = crate::prompt_templates::require_default_prompt("solo")?;
    conn.execute(
        "INSERT INTO agents (stage, name, role, system_prompt, temperature)
         VALUES ('solo', '单智能体', '一个人完成全部工作：规划任务并亲自执行架构、写作、试读与修订', ?1, 0.5)
         ON CONFLICT(stage) DO NOTHING",
        params![prompt],
    )?;
    Ok(())
}

/// v17：会话可归档，标题生成只尝试一次，updated_at 表示最后交互时间。
fn migrate_v17(conn: &Connection) -> AppResult<()> {
    if !column_exists(conn, "conversations", "archived_at")? {
        conn.execute_batch("ALTER TABLE conversations ADD COLUMN archived_at TEXT;")?;
    }
    if !column_exists(conn, "conversations", "title_generation_attempted")? {
        // 现有标题已经在使用中：升级时保留它们，不在下一轮聊天时重命名旧会话。
        conn.execute_batch(
            "ALTER TABLE conversations
             ADD COLUMN title_generation_attempted INTEGER NOT NULL DEFAULT 1;",
        )?;
    }
    conn.execute(
        "UPDATE conversations
         SET updated_at = max(
             updated_at,
             coalesce((SELECT MAX(created_at) FROM messages
                       WHERE messages.conversation_id = conversations.id), updated_at),
             coalesce((SELECT MAX(created_at) FROM workflow_runs
                       WHERE workflow_runs.conversation_id = conversations.id
                         AND workflow_runs.parent_run_id IS NULL), updated_at)
         )",
        [],
    )?;
    Ok(())
}

fn migrate_v15(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS story_chronologies (
            project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL DEFAULT 0,
            result_json TEXT
         );",
    )?;
    Ok(())
}

/// v14：多会话并行。会话是一本书里的独立对话线程，
/// 消息与主 Agent 运行都挂在会话下，不同会话可以同时跑。
///
/// 老库没有 `conversations` 表也没有会话列：
/// - 补上 `messages.conversation_id` / `workflow_runs.conversation_id`；
/// - 每本书建一条「主会话」，把存量消息与运行全部归入它，
///   这样升级后老对话不会从界面上消失。
fn migrate_v14(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS conversations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL,
            title TEXT NOT NULL DEFAULT '主会话',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_conversations_project
            ON conversations(project_id, id);",
    )?;
    for (table, column, definition) in [
        ("messages", "conversation_id", "INTEGER"),
        ("workflow_runs", "conversation_id", "INTEGER"),
    ] {
        if !column_exists(conn, table, column)? {
            conn.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN {column} {definition};"
            ))?;
        }
    }

    let now = Utc::now().to_rfc3339();
    let projects = {
        let mut stmt = conn.prepare("SELECT id FROM projects ORDER BY id ASC")?;
        let rows = stmt.query_map([], |row| row.get::<_, i64>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for project_id in projects {
        let existing: Option<i64> = conn
            .query_row(
                "SELECT id FROM conversations WHERE project_id = ?1 ORDER BY id ASC LIMIT 1",
                params![project_id],
                |row| row.get(0),
            )
            .optional()?;
        let conversation_id = match existing {
            Some(id) => id,
            None => {
                conn.execute(
                    "INSERT INTO conversations (project_id, title, created_at, updated_at)
                     VALUES (?1, '主会话', ?2, ?2)",
                    params![project_id, now],
                )?;
                conn.last_insert_rowid()
            }
        };
        conn.execute(
            "UPDATE messages SET conversation_id = ?1
             WHERE project_id = ?2 AND conversation_id IS NULL",
            params![conversation_id, project_id],
        )?;
        conn.execute(
            "UPDATE workflow_runs SET conversation_id = ?1
             WHERE project_id = ?2 AND conversation_id IS NULL",
            params![conversation_id, project_id],
        )?;
    }
    Ok(())
}

/// v13：Agent 的工具键与辅助 Skill 许可对齐运行时实际支持范围。
///
/// - `request_chapter_memory` 是新增的委托型工具。老库的 agents 行在建库时就写死了
///   旧的默认工具键，不会自动拿到新工具，运行时也不会下发它。
/// - 辅助 Skill 目前只支持 `continuity_and_agency`。旧版设置页允许勾选所有启用的
///   写作 Skill，老库里可能残留其它 key：它们不会被注入，却仍占着许可，
///   新版设置页也不再列出它们，用户既看不到也取消不掉。
fn migrate_v13(conn: &Connection) -> AppResult<()> {
    let rows = {
        let mut stmt =
            conn.prepare("SELECT id, enabled_tool_keys, allowed_skill_keys FROM agents")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let legacy_defaults = legacy_default_tool_keys();
    let supported_skills = crate::genre_skill::supported_auxiliary_skill_keys();
    for (agent_id, tool_keys, skill_keys) in rows {
        if let Some(updated) = upgrade_default_tool_keys(&tool_keys, &legacy_defaults) {
            conn.execute(
                "UPDATE agents SET enabled_tool_keys = ?1 WHERE id = ?2",
                params![updated, agent_id],
            )?;
        }
        if let Some(raw) = skill_keys {
            if let Some(updated) = filter_unsupported_skill_keys(&raw, supported_skills) {
                conn.execute(
                    "UPDATE agents SET allowed_skill_keys = ?1 WHERE id = ?2",
                    params![updated, agent_id],
                )?;
            }
        }
    }
    Ok(())
}

/// 老库种子里写入的默认工具键集合（不含后来新增的委托型工具）。
fn legacy_default_tool_keys() -> Vec<String> {
    crate::agent_tools::default_keys()
        .into_iter()
        .filter(|key| key != crate::agent_tools::REQUEST_CHAPTER_MEMORY)
        .collect()
}

/// 只给「仍然是老库默认」的行补上新工具键。
///
/// 用户自己改过工具集合的行不动——迁移不能替用户做主。空数组视为用户显式
/// 清空，也不补。
fn upgrade_default_tool_keys(raw: &str, legacy_defaults: &[String]) -> Option<String> {
    let parsed: Vec<String> = serde_json::from_str(raw).ok()?;
    if parsed.is_empty() {
        return None;
    }
    let mut remaining: HashSet<&String> = legacy_defaults.iter().collect();
    let is_legacy_default =
        parsed.len() == legacy_defaults.len() && parsed.iter().all(|key| remaining.remove(key));
    if !is_legacy_default {
        return None;
    }
    let mut updated = parsed;
    updated.push(crate::agent_tools::REQUEST_CHAPTER_MEMORY.to_string());
    serde_json::to_string(&updated).ok()
}

/// 剔除运行时不会注入的辅助 Skill 许可。
fn filter_unsupported_skill_keys(raw: &str, supported: &[&str]) -> Option<String> {
    let parsed: Vec<String> = serde_json::from_str(raw).ok()?;
    let kept: Vec<String> = parsed
        .iter()
        .filter(|key| supported.contains(&key.as_str()))
        .cloned()
        .collect();
    if kept.len() == parsed.len() {
        return None;
    }
    serde_json::to_string(&kept).ok()
}

/// v12：内置题材 Skill 的启用状态恢复为默认可用。
///
/// 早期版本里题材 Skill 的 `enabled` 开关在注入路径上被忽略——禁用后仍静默回落到
/// 编译期内置模板——因此历史库里可能残留 `enabled = 0` 的内置题材 Skill 行。
/// 开关语义修正后这些行会真的让题材 Skill 不再注入，故在此一次性恢复为 1。
///
/// 只动内置题材 Skill：`legacy` 行、用户自建 skill、craft skill 一律不碰。
/// 这是一次性迁移，不会在用户日后主动禁用后被启动流程还原。
fn migrate_v12(conn: &Connection) -> AppResult<()> {
    let genre_keys = crate::genre_skill::default_writing_skills()
        .into_iter()
        .filter(|skill| skill.category == "genre")
        .map(|skill| skill.skill_key)
        .collect::<Vec<_>>();
    let now = Utc::now().to_rfc3339();
    for key in genre_keys {
        conn.execute(
            "UPDATE writing_skills SET enabled = 1, updated_at = ?1
             WHERE skill_key = ?2 AND category = 'genre' AND enabled = 0",
            params![now, key],
        )?;
    }
    Ok(())
}

fn migrate_v5(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "ALTER TABLE agent_run_events ADD COLUMN tool_key TEXT;
         ALTER TABLE agent_run_events ADD COLUMN tool_invocation_id INTEGER;
         ALTER TABLE agent_run_events ADD COLUMN elapsed_ms INTEGER;",
    )?;
    Ok(())
}

fn migrate_v7(conn: &Connection) -> AppResult<()> {
    for (column, definition) in [
        ("parent_run_id", "INTEGER"),
        ("agent_key", "TEXT"),
        ("run_kind", "TEXT NOT NULL DEFAULT 'legacy'"),
        ("task_title", "TEXT"),
    ] {
        if !column_exists(conn, "workflow_runs", column)? {
            conn.execute_batch(&format!(
                "ALTER TABLE workflow_runs ADD COLUMN {column} {definition};"
            ))?;
        }
    }
    for (column, definition) in [
        ("parent_run_id", "INTEGER"),
        ("agent_key", "TEXT"),
        ("agent_role", "TEXT"),
        ("task_title", "TEXT"),
    ] {
        if !column_exists(conn, "agent_run_events", column)? {
            conn.execute_batch(&format!(
                "ALTER TABLE agent_run_events ADD COLUMN {column} {definition};"
            ))?;
        }
    }
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent ON workflow_runs(parent_run_id, id);",
    )?;
    Ok(())
}

fn migrate_v8(conn: &Connection) -> AppResult<()> {
    let prompt = crate::prompt_templates::require_default_prompt("orchestrator")?;
    conn.execute(
        "INSERT INTO agents (stage, name, role, system_prompt, temperature)
         VALUES ('orchestrator', '主 Agent', '负责对话理解、只读检索和子任务编排；不直接修改项目数据', ?1, 0.2)
         ON CONFLICT(stage) DO NOTHING",
        params![prompt],
    )?;
    Ok(())
}

fn migrate_v10(conn: &Connection) -> AppResult<()> {
    // 写入端已改为同身份 upsert；历史重复行只保留最新一条，再上唯一索引兜底。
    conn.execute(
        "DELETE FROM canon_entries
         WHERE id NOT IN (
             SELECT MAX(id) FROM canon_entries GROUP BY project_id, category, lower(title)
         )",
        [],
    )?;
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_canon_entries_identity
         ON canon_entries(project_id, category, lower(title))",
        [],
    )?;
    let prompt = crate::prompt_templates::require_default_prompt("canon_align")?;
    conn.execute(
        "INSERT INTO agents (stage, name, role, system_prompt, temperature)
         VALUES ('canon_align', '资料对齐 Agent', '正文更新后修订、归档、补充资料条目，并从正文提炼写作约束', ?1, 0.0)
         ON CONFLICT(stage) DO NOTHING",
        params![prompt],
    )?;
    Ok(())
}

/// v9 的改名迁移在部分存量库上因版本号被提前占用而从未执行：这里兜底收尾。
/// 把旧 `knowledge_cards` 表的数据并入 `canon_entries`，修正检索来源标记，然后删除旧表。
fn migrate_v11(conn: &Connection) -> AppResult<()> {
    let has_old_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_cards')",
            [],
            |row| row.get(0),
        )?;
    if has_old_table {
        // 引用已不存在的 artifact/chapter 时置空，等价 ON DELETE SET NULL，避免外键约束卡住迁移。
        conn.execute(
            "INSERT OR IGNORE INTO canon_entries
                 (id, project_id, category, title, content, status,
                  source_artifact_id, source_chapter_id, created_at, updated_at)
             SELECT id, project_id, category, title, content, status,
                    CASE
                        WHEN EXISTS(SELECT 1 FROM artifacts WHERE artifacts.id = knowledge_cards.source_artifact_id)
                        THEN knowledge_cards.source_artifact_id
                    END,
                    CASE
                        WHEN EXISTS(SELECT 1 FROM chapters WHERE chapters.id = knowledge_cards.source_chapter_id)
                        THEN knowledge_cards.source_chapter_id
                    END,
                    created_at, updated_at
             FROM knowledge_cards",
            [],
        )?;
    }
    conn.execute(
        "UPDATE story_search_sources SET source_kind = 'canon_entry' WHERE source_kind = 'knowledge_card'",
        [],
    )?;
    conn.execute(
        "UPDATE story_search_documents SET source_kind = 'canon_entry' WHERE source_kind = 'knowledge_card'",
        [],
    )?;
    if has_old_table {
        conn.execute("DROP TABLE knowledge_cards", [])?;
    }
    Ok(())
}

/// 知识卡体系更名 canon entry：表名与检索来源标记跟随改名，数据保留。
fn migrate_v9(conn: &Connection) -> AppResult<()> {
    let has_old_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_cards')",
            [],
            |row| row.get(0),
        )?;
    if has_old_table {
        // 全新数据库由 ensure_schema 直接建 canon_entries（空表）；旧库才是真有 knowledge_cards。
        let canon_is_empty: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canon_entries')
                 AND NOT EXISTS(SELECT 1 FROM canon_entries)",
                [],
                |row| row.get(0),
            )?;
        if canon_is_empty != 0 {
            conn.execute("DROP TABLE canon_entries", [])?;
        }
        conn.execute("ALTER TABLE knowledge_cards RENAME TO canon_entries", [])?;
    }
    conn.execute(
        "UPDATE story_search_sources SET source_kind = 'canon_entry' WHERE source_kind = 'knowledge_card'",
        [],
    )?;
    conn.execute(
        "UPDATE story_search_documents SET source_kind = 'canon_entry' WHERE source_kind = 'knowledge_card'",
        [],
    )?;
    Ok(())
}

fn migrate_v6(conn: &Connection) -> AppResult<()> {
    let mut stmt = conn.prepare(
        "SELECT id, enabled_tool_keys FROM agents
         WHERE stage IN ('revision', 'artifact_revision')",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, raw) in rows {
        let mut keys = serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default();
        for key in [
            crate::agent_tools::REPLACE_TEXT,
            crate::agent_tools::INSERT_AFTER,
            crate::agent_tools::DELETE_RANGE,
            crate::agent_tools::APPLY_PATCH,
        ] {
            if !keys.iter().any(|item| item == key) {
                keys.push(key.to_string());
            }
        }
        conn.execute(
            "UPDATE agents SET enabled_tool_keys = ?1 WHERE id = ?2",
            params![serde_json::to_string(&keys)?, id],
        )?;
    }
    Ok(())
}

fn apply_migration(
    conn: &Connection,
    version: i64,
    migration: fn(&Connection) -> AppResult<()>,
) -> AppResult<()> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let result = (|| {
        migration(conn)?;
        conn.execute(
            "INSERT INTO v2_schema_migrations(version, applied_at) VALUES (?1, ?2)",
            params![version, Utc::now().to_rfc3339()],
        )?;
        Ok(())
    })();
    match result {
        Ok(()) => {
            conn.execute_batch("COMMIT")?;
            Ok(())
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

fn migrate_v1(conn: &Connection) -> AppResult<()> {
    if !column_exists(conn, "ai_providers", "tool_protocol")? {
        conn.execute_batch(
            "ALTER TABLE ai_providers ADD COLUMN tool_protocol TEXT NOT NULL DEFAULT 'auto';
             ALTER TABLE ai_providers ADD COLUMN detected_tool_protocol TEXT;
             ALTER TABLE ai_providers ADD COLUMN tool_capability_error TEXT;
             ALTER TABLE ai_providers ADD COLUMN tool_capability_updated_at TEXT;",
        )?;
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS prepared_contexts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL,
            chapter_id INTEGER,
            stage TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            system_prompt TEXT NOT NULL,
            prompt TEXT NOT NULL,
            segments_json TEXT NOT NULL DEFAULT '[]',
            tool_invocation_ids_json TEXT NOT NULL DEFAULT '[]',
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
            FOREIGN KEY(chapter_id) REFERENCES chapters(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_prepared_contexts_lookup
            ON prepared_contexts(project_id, stage, expires_at DESC, id DESC);

        CREATE TABLE IF NOT EXISTS tool_invocations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id INTEGER,
            prepared_context_id INTEGER,
            project_id INTEGER NOT NULL,
            chapter_id INTEGER,
            stage TEXT NOT NULL,
            tool_key TEXT NOT NULL,
            protocol TEXT NOT NULL,
            arguments_json TEXT NOT NULL,
            result_json TEXT NOT NULL DEFAULT '{}',
            status TEXT NOT NULL,
            error TEXT,
            elapsed_ms INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE SET NULL,
            FOREIGN KEY(prepared_context_id) REFERENCES prepared_contexts(id) ON DELETE SET NULL,
            FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
            FOREIGN KEY(chapter_id) REFERENCES chapters(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_tool_invocations_run ON tool_invocations(run_id, id);
        CREATE INDEX IF NOT EXISTS idx_tool_invocations_context
            ON tool_invocations(prepared_context_id, id);

        CREATE TABLE IF NOT EXISTS action_proposals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL,
            chapter_id INTEGER,
            source_run_id INTEGER,
            proposal_type TEXT NOT NULL,
            summary TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            expected_version TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            decision_note TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            decided_at TEXT,
            FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
            FOREIGN KEY(chapter_id) REFERENCES chapters(id) ON DELETE CASCADE,
            FOREIGN KEY(source_run_id) REFERENCES workflow_runs(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_action_proposals_project
            ON action_proposals(project_id, status, id DESC);

        CREATE TABLE IF NOT EXISTS agent_run_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id INTEGER NOT NULL,
            project_id INTEGER NOT NULL,
            chapter_id INTEGER,
            sequence INTEGER NOT NULL,
            kind TEXT NOT NULL,
            delta TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            error TEXT,
            created_at TEXT NOT NULL,
            UNIQUE(run_id, sequence),
            FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE,
            FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
            FOREIGN KEY(chapter_id) REFERENCES chapters(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_agent_run_events_run ON agent_run_events(run_id, sequence);",
    )?;
    Ok(())
}

fn migrate_v2(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "CREATE TABLE agent_run_contexts (
            run_id INTEGER PRIMARY KEY,
            prepared_context_id INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE,
            FOREIGN KEY(prepared_context_id) REFERENCES prepared_contexts(id) ON DELETE RESTRICT
        );
        CREATE INDEX idx_agent_run_contexts_prepared
            ON agent_run_contexts(prepared_context_id, run_id);",
    )?;
    Ok(())
}

fn migrate_v3(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "ALTER TABLE agent_run_events ADD COLUMN stage TEXT NOT NULL DEFAULT '';
         UPDATE agent_run_events
         SET stage = COALESCE((SELECT stage FROM workflow_runs WHERE id = run_id), '')
         WHERE stage = '';",
    )?;
    Ok(())
}

fn migrate_v4(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_run_artifacts (
            run_id INTEGER PRIMARY KEY,
            artifact_id INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE,
            FOREIGN KEY(artifact_id) REFERENCES artifacts(id) ON DELETE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_run_artifacts_artifact
            ON agent_run_artifacts(artifact_id);",
    )?;
    Ok(())
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> AppResult<bool> {
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('{}') WHERE name = ?1)",
        table.replace('\'', "''")
    );
    Ok(conn.query_row(&sql, [column], |row| row.get(0))?)
}

impl AppState {
    pub fn get_active_agent_run(&self, project_id: i64) -> AppResult<Option<ActiveAgentRun>> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT id, project_id, chapter_id, stage, output, status, error, elapsed_ms, created_at,
                        parent_run_id, run_kind, task_title, conversation_id
                 FROM workflow_runs
                 WHERE project_id = ?1 AND status IN ('streaming', 'running', 'cancellation_requested')
                 ORDER BY id DESC LIMIT 1",
                [project_id],
                |row| {
                    Ok(ActiveAgentRun {
                        id: row.get(0)?,
                        project_id: row.get(1)?,
                        chapter_id: row.get(2)?,
                        stage: row.get(3)?,
                        output: row.get(4)?,
                        status: row.get(5)?,
                        error: row.get(6)?,
                        elapsed_ms: row.get(7)?,
                        created_at: row.get(8)?,
                        parent_run_id: row.get(9)?,
                        run_kind: row.get(10)?,
                        task_title: row.get(11)?,
                        conversation_id: row.get(12)?,
                    })
                },
            )
            .optional()
            .map_err(AppError::from)
        })
    }

    pub fn list_artifact_summaries(
        &self,
        filters: ArtifactFilters,
    ) -> AppResult<Vec<ArtifactSummary>> {
        self.with_conn(|conn| {
            let mut sql = String::from(
                "SELECT id, project_id, chapter_id, stage, title, version, status,
                        parent_artifact_id, created_at, content
                 FROM artifacts WHERE project_id = ?",
            );
            let mut values: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(filters.project_id)];
            if let Some(stage) = filters.stage {
                sql.push_str(" AND stage = ?");
                values.push(Box::new(stage));
            }
            if let Some(chapter_id) = filters.chapter_id {
                sql.push_str(" AND chapter_id = ?");
                values.push(Box::new(chapter_id));
            }
            sql.push_str(" ORDER BY created_at DESC, id DESC");
            let params = rusqlite::params_from_iter(values.iter().map(|value| &**value));
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params, |row| {
                let content: String = row.get(9)?;
                Ok(ArtifactSummary {
                    id: row.get(0)?,
                    project_id: row.get(1)?,
                    chapter_id: row.get(2)?,
                    stage: row.get(3)?,
                    title: row.get(4)?,
                    version: row.get(5)?,
                    status: row.get(6)?,
                    parent_artifact_id: row.get(7)?,
                    created_at: row.get(8)?,
                    char_count: content.chars().filter(|ch| !ch.is_whitespace()).count() as i64,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn formal_char_count(&self, project_id: i64) -> AppResult<i64> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT a.content
                 FROM chapters c
                 JOIN artifacts a ON a.id = c.current_artifact_id
                 WHERE c.project_id = ?1
                   AND a.project_id = ?1
                   AND (a.status = 'approved' OR EXISTS (
                     SELECT 1 FROM approvals p
                     WHERE p.project_id = ?1 AND p.artifact_id = a.id
                   ))",
            )?;
            let mut rows = stmt.query(params![project_id])?;
            let mut total = 0_i64;
            while let Some(row) = rows.next()? {
                let content: String = row.get(0)?;
                total += content.chars().filter(|ch| !ch.is_whitespace()).count() as i64;
            }
            Ok(total)
        })
    }

    pub fn list_workflow_run_summaries(
        &self,
        project_id: i64,
    ) -> AppResult<Vec<WorkflowRunSummary>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, project_id, chapter_id, stage, status, error, elapsed_ms,
                        length(output), created_at, parent_run_id, agent_key, run_kind, task_title,
                        conversation_id
                 FROM workflow_runs
                 WHERE project_id = ?1
                 ORDER BY created_at DESC, id DESC
                 LIMIT 100",
            )?;
            let rows = stmt.query_map([project_id], |row| {
                let output_chars: i64 = row.get(7)?;
                Ok(WorkflowRunSummary {
                    id: row.get(0)?,
                    project_id: row.get(1)?,
                    chapter_id: row.get(2)?,
                    stage: row.get(3)?,
                    status: row.get(4)?,
                    error: row.get(5)?,
                    elapsed_ms: row.get(6)?,
                    output_chars: output_chars.max(0) as usize,
                    created_at: row.get(8)?,
                    parent_run_id: row.get(9)?,
                    agent_key: row.get(10)?,
                    run_kind: row.get(11)?,
                    task_title: row.get(12)?,
                    conversation_id: row.get(13)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn get_workflow_run_v2(&self, run_id: i64) -> AppResult<WorkflowRun> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT id, project_id, chapter_id, stage, input, output, status, error,
                        elapsed_ms, created_at, parent_run_id, agent_key, run_kind, task_title,
                        conversation_id
                 FROM workflow_runs WHERE id = ?1",
                [run_id],
                |row| {
                    Ok(WorkflowRun {
                        id: row.get(0)?,
                        project_id: row.get(1)?,
                        chapter_id: row.get(2)?,
                        stage: row.get(3)?,
                        input: row.get(4)?,
                        output: row.get(5)?,
                        status: row.get(6)?,
                        error: row.get(7)?,
                        elapsed_ms: row.get(8)?,
                        created_at: row.get(9)?,
                        parent_run_id: row.get(10)?,
                        agent_key: row.get(11)?,
                        run_kind: row.get(12)?,
                        task_title: row.get(13)?,
                        conversation_id: row.get(14)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| AppError::Validation("Agent 运行不存在".to_string()))
        })
    }

    /// 更新流式输出而不覆盖已经提交的取消请求或终态。
    pub fn update_workflow_run_progress(
        &self,
        run_id: i64,
        output: &str,
        status: &str,
        elapsed_ms: i64,
    ) -> AppResult<WorkflowRun> {
        if !matches!(status, "running" | "streaming") {
            return Err(AppError::Validation(
                "运行进度状态必须是 running 或 streaming".to_string(),
            ));
        }
        self.with_conn(|conn| {
            conn.execute(
                "UPDATE workflow_runs
                 SET output = ?1, status = ?2, error = NULL, elapsed_ms = ?3
                 WHERE id = ?4 AND status IN ('running', 'streaming')",
                params![output, status, elapsed_ms, run_id],
            )?;
            query_workflow_run_tx(conn, run_id)
        })
    }

    pub fn list_child_workflow_runs(&self, parent_run_id: i64) -> AppResult<Vec<WorkflowRun>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, project_id, chapter_id, stage, input, output, status, error, elapsed_ms, created_at, parent_run_id, agent_key, run_kind, task_title, conversation_id
                 FROM workflow_runs WHERE parent_run_id = ?1 ORDER BY id ASC",
            )?;
            let rows = stmt.query_map([parent_run_id], |row| {
                Ok(WorkflowRun {
                    id: row.get(0)?,
                    project_id: row.get(1)?,
                    chapter_id: row.get(2)?,
                    stage: row.get(3)?,
                    input: row.get(4)?,
                    output: row.get(5)?,
                    status: row.get(6)?,
                    error: row.get(7)?,
                    elapsed_ms: row.get(8)?,
                    created_at: row.get(9)?,
                    parent_run_id: row.get(10)?,
                    agent_key: row.get(11)?,
                    run_kind: row.get(12)?,
                    task_title: row.get(13)?,
                    conversation_id: row.get(14)?,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(AppError::from)
        })
    }

    pub fn link_run_artifact(&self, run_id: i64, artifact_id: i64) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO agent_run_artifacts(run_id, artifact_id, created_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(run_id) DO UPDATE SET artifact_id = excluded.artifact_id",
                params![run_id, artifact_id, Utc::now().to_rfc3339()],
            )?;
            Ok(())
        })
    }

    pub fn artifact_id_for_run(&self, run_id: i64) -> AppResult<Option<i64>> {
        self.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT artifact_id FROM agent_run_artifacts WHERE run_id = ?1",
                    [run_id],
                    |row| row.get(0),
                )
                .optional()?)
        })
    }

    pub fn run_cancellation_requested(&self, run_id: i64) -> AppResult<bool> {
        self.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT 1 FROM workflow_runs
                     WHERE id = ?1 AND status = 'cancellation_requested'",
                    [run_id],
                    |_| Ok(()),
                )
                .optional()?
                .is_some())
        })
    }

    /// 仅将活跃运行标记为取消中，并与取消事件一并提交。
    /// 重复取消和对已结束运行的迟到取消都不会追加事件或改写终态。
    pub fn request_workflow_run_cancellation(
        &self,
        run_id: i64,
        message: &str,
    ) -> AppResult<WorkflowRun> {
        let (run, event) = self.with_conn(|conn| {
            let tx = Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
            let changed = tx.execute(
                "UPDATE workflow_runs
                 SET status = 'cancellation_requested', error = ?1
                 WHERE id = ?2 AND status IN ('running', 'streaming')",
                params![message, run_id],
            )?;
            let run = query_workflow_run_tx(&tx, run_id)?;
            let event = if changed == 1 {
                Some(insert_run_event_tx(
                    &tx,
                    run.id,
                    run.project_id,
                    run.chapter_id,
                    "cancellation_requested",
                    "",
                    "cancellation_requested",
                    Some(message),
                )?)
            } else {
                None
            };
            tx.commit()?;
            Ok((run, event))
        })?;
        if let Some(event) = event {
            let _ = self.run_event_tx.send(event);
        }
        Ok(run)
    }

    /// 以条件状态迁移完成一次运行，并在同一事务写入提案警告和唯一终态事件。
    /// 取消请求若先提交，则运行只能收口为 cancelled；成功先提交时，迟到取消不会改写它。
    pub fn finish_workflow_run(
        &self,
        run_id: i64,
        output: &str,
        requested_status: &str,
        error: Option<&str>,
        elapsed_ms: i64,
        proposal_warning: Option<&str>,
    ) -> AppResult<WorkflowRun> {
        if !matches!(requested_status, "success" | "failed" | "cancelled") {
            return Err(AppError::Validation(
                "运行收口状态必须是 success、failed 或 cancelled".to_string(),
            ));
        }

        let (run, events) = self.with_conn(|conn| {
            let tx = Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
            let current = query_workflow_run_tx(&tx, run_id)?;
            let final_status = match current.status.as_str() {
                "running" | "streaming" => requested_status,
                "cancellation_requested" => "cancelled",
                "success" | "failed" | "cancelled" => {
                    tx.commit()?;
                    return Ok((current, Vec::new()));
                }
                _ => {
                    return Err(AppError::Validation(format!(
                        "运行当前状态不能收口：{}",
                        current.status
                    )))
                }
            };
            let final_error = if final_status == "cancelled" {
                Some("用户请求取消")
            } else if requested_status == "cancelled" {
                error.or(Some("Agent 运行已取消"))
            } else {
                error
            };
            let changed = tx.execute(
                "UPDATE workflow_runs
                 SET output = ?1, status = ?2, error = ?3, elapsed_ms = ?4
                 WHERE id = ?5 AND status = ?6",
                params![
                    output,
                    final_status,
                    final_error,
                    elapsed_ms,
                    run_id,
                    current.status
                ],
            )?;
            if changed != 1 {
                let latest = query_workflow_run_tx(&tx, run_id)?;
                tx.commit()?;
                return Ok((latest, Vec::new()));
            }

            let run = query_workflow_run_tx(&tx, run_id)?;
            if run.parent_run_id.is_none() {
                if let Some(conversation_id) = run.conversation_id {
                    tx.execute(
                        "UPDATE conversations SET updated_at = ?1 WHERE id = ?2",
                        params![Utc::now().to_rfc3339(), conversation_id],
                    )?;
                }
            }

            let mut events = Vec::with_capacity(2);
            if final_status == "success" {
                if let Some(warning) = proposal_warning {
                    events.push(insert_run_event_tx(
                        &tx,
                        run.id,
                        run.project_id,
                        run.chapter_id,
                        "proposal_warning",
                        "",
                        "success",
                        Some(warning),
                    )?);
                }
            }
            let event_kind = if final_status == "success" {
                "completed"
            } else {
                final_status
            };
            events.push(insert_run_event_tx(
                &tx,
                run.id,
                run.project_id,
                run.chapter_id,
                event_kind,
                "",
                final_status,
                final_error,
            )?);
            tx.commit()?;
            Ok((run, events))
        })?;
        for event in events {
            let _ = self.run_event_tx.send(event);
        }
        Ok(run)
    }

    pub fn insert_prepared_context(
        &self,
        project_id: i64,
        chapter_id: Option<i64>,
        stage: &str,
        fingerprint: &str,
        system_prompt: &str,
        prompt: &str,
        segments: &[ContextSegment],
        tool_invocation_ids: &[i64],
    ) -> AppResult<PreparedContext> {
        let created_at = Utc::now();
        let expires_at = created_at + Duration::minutes(15);
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO prepared_contexts
                    (project_id, chapter_id, stage, fingerprint, system_prompt, prompt,
                     segments_json, tool_invocation_ids_json, expires_at, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    project_id,
                    chapter_id,
                    stage,
                    fingerprint,
                    system_prompt,
                    prompt,
                    serde_json::to_string(segments)?,
                    serde_json::to_string(tool_invocation_ids)?,
                    expires_at.to_rfc3339(),
                    created_at.to_rfc3339(),
                ],
            )?;
            let prepared_context_id = tx.last_insert_rowid();
            for invocation_id in tool_invocation_ids {
                let changed = tx.execute(
                    "UPDATE tool_invocations
                     SET prepared_context_id = ?1
                     WHERE id = ?2 AND run_id IS NULL AND project_id = ?3",
                    params![prepared_context_id, invocation_id, project_id],
                )?;
                if changed != 1 {
                    return Err(AppError::Validation(
                        "工具审计记录与准备上下文不匹配".to_string(),
                    ));
                }
            }
            let prepared = query_prepared_context(&tx, prepared_context_id)?;
            tx.commit()?;
            Ok(prepared)
        })
    }

    pub fn get_prepared_context(&self, id: i64) -> AppResult<PreparedContext> {
        self.with_conn(|conn| query_prepared_context(conn, id))
    }

    pub fn purge_expired_prepared_contexts(&self) -> AppResult<usize> {
        self.with_conn(|conn| {
            // A context linked to a run is retained for that run's audit trail.
            // The association deliberately uses ON DELETE RESTRICT, so only purge
            // expired previews that were never used to start a run.
            Ok(conn.execute(
                "DELETE FROM prepared_contexts
                 WHERE expires_at <= ?1
                   AND NOT EXISTS (
                     SELECT 1 FROM agent_run_contexts
                     WHERE agent_run_contexts.prepared_context_id = prepared_contexts.id
                   )",
                [Utc::now().to_rfc3339()],
            )?)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_tool_invocation(
        &self,
        run_id: Option<i64>,
        prepared_context_id: Option<i64>,
        project_id: i64,
        chapter_id: Option<i64>,
        stage: &str,
        tool_key: &str,
        protocol: &str,
        arguments: &Value,
        result: &Value,
        status: &str,
        error: Option<&str>,
        elapsed_ms: i64,
    ) -> AppResult<ToolInvocation> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tool_invocations
                    (run_id, prepared_context_id, project_id, chapter_id, stage, tool_key,
                     protocol, arguments_json, result_json, status, error, elapsed_ms, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    run_id,
                    prepared_context_id,
                    project_id,
                    chapter_id,
                    stage,
                    tool_key,
                    protocol,
                    serde_json::to_string(arguments)?,
                    serde_json::to_string(result)?,
                    status,
                    error,
                    elapsed_ms,
                    Utc::now().to_rfc3339(),
                ],
            )?;
            query_tool_invocation(conn, conn.last_insert_rowid())
        })
    }

    pub fn list_tool_invocations_for_run(&self, run_id: i64) -> AppResult<Vec<ToolInvocation>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "{} WHERE run_id = ?1 ORDER BY id",
                TOOL_INVOCATION_SELECT
            ))?;
            let rows = stmt.query_map([run_id], map_tool_invocation)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn list_tool_invocations_for_context(
        &self,
        prepared_context_id: i64,
    ) -> AppResult<Vec<ToolInvocation>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "{} WHERE prepared_context_id = ?1 ORDER BY id",
                TOOL_INVOCATION_SELECT
            ))?;
            let rows = stmt.query_map([prepared_context_id], map_tool_invocation)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn link_run_prepared_context(
        &self,
        run_id: i64,
        prepared_context_id: i64,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO agent_run_contexts(run_id, prepared_context_id, created_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(run_id) DO UPDATE SET
                    prepared_context_id = excluded.prepared_context_id,
                    created_at = excluded.created_at",
                params![run_id, prepared_context_id, Utc::now().to_rfc3339()],
            )?;
            Ok(())
        })
    }

    pub fn prepared_context_id_for_run(&self, run_id: i64) -> AppResult<Option<i64>> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT prepared_context_id FROM agent_run_contexts WHERE run_id = ?1",
                [run_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(AppError::from)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_action_proposal(
        &self,
        project_id: i64,
        chapter_id: Option<i64>,
        source_run_id: Option<i64>,
        proposal_type: &str,
        summary: &str,
        payload: &Value,
        expected_version: Option<&str>,
    ) -> AppResult<ActionProposal> {
        self.get_project(project_id)?;
        if let Some(chapter_id) = chapter_id {
            self.ensure_chapter(project_id, Some(chapter_id))?
                .ok_or_else(|| AppError::Validation("提案章节不属于当前项目".to_string()))?;
        }
        validate_proposal_payload(proposal_type, payload)?;
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO action_proposals
                    (project_id, chapter_id, source_run_id, proposal_type, summary, payload_json,
                     expected_version, status, decision_note, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', '', ?8)",
                params![
                    project_id,
                    chapter_id,
                    source_run_id,
                    proposal_type,
                    summary.trim(),
                    serde_json::to_string(payload)?,
                    expected_version,
                    Utc::now().to_rfc3339(),
                ],
            )?;
            query_action_proposal(conn, conn.last_insert_rowid())
        })
    }

    pub fn list_action_proposals(
        &self,
        project_id: i64,
        status: Option<&str>,
    ) -> AppResult<Vec<ActionProposal>> {
        self.with_conn(|conn| {
            let sql = if status.is_some() {
                format!(
                    "{} WHERE project_id = ?1 AND status = ?2 ORDER BY id DESC",
                    ACTION_PROPOSAL_SELECT
                )
            } else {
                format!(
                    "{} WHERE project_id = ?1 ORDER BY id DESC",
                    ACTION_PROPOSAL_SELECT
                )
            };
            let mut stmt = conn.prepare(&sql)?;
            let rows = if let Some(status) = status {
                stmt.query_map(params![project_id, status], map_action_proposal)?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            } else {
                stmt.query_map([project_id], map_action_proposal)?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            Ok(rows)
        })
    }

    pub fn reject_action_proposal(
        &self,
        project_id: i64,
        proposal_id: i64,
        note: &str,
    ) -> AppResult<ActionProposal> {
        self.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE action_proposals
                 SET status = 'rejected', decision_note = ?1, decided_at = ?2
                 WHERE id = ?3 AND project_id = ?4 AND status = 'pending'",
                params![
                    note.trim(),
                    Utc::now().to_rfc3339(),
                    proposal_id,
                    project_id
                ],
            )?;
            if changed == 0 {
                return Err(AppError::Validation(
                    "提案不存在、已处理或不属于当前项目".to_string(),
                ));
            }
            query_action_proposal(conn, proposal_id)
        })
    }

    pub fn apply_action_proposal(
        &self,
        project_id: i64,
        proposal_id: i64,
        note: &str,
    ) -> AppResult<ProposalApplyResult> {
        self.with_conn(|conn| {
            let needs_vector_runtime = conn
                .query_row(
                    "SELECT proposal_type FROM action_proposals WHERE id = ?1",
                    [proposal_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .is_some_and(|proposal_type| {
                    matches!(
                        proposal_type.as_str(),
                        "canon_entry_update" | "canon_entry_delete"
                    )
                });
            if needs_vector_runtime {
                crate::story_search::ensure_sqlite_vec_loaded_if_present_on_connection(self, conn)?;
            }
            let tx = conn.unchecked_transaction()?;
            let proposal = query_action_proposal(&tx, proposal_id)?;
            if proposal.project_id != project_id || proposal.status != ProposalStatus::Pending {
                return Err(AppError::Validation(
                    "提案不存在、已处理或不属于当前项目".to_string(),
                ));
            }
            if proposal_is_stale(&tx, &proposal)? {
                tx.execute(
                    "UPDATE action_proposals
                     SET status = 'expired', decision_note = ?1, decided_at = ?2
                     WHERE id = ?3 AND status = 'pending'",
                    params![
                        "目标资源已在提案生成后变化",
                        Utc::now().to_rfc3339(),
                        proposal_id,
                    ],
                )?;
                tx.commit()?;
                return Err(AppError::Validation(
                    "目标资源已在提案生成后变化，提案已过期".to_string(),
                ));
            }
            let (entity_kind, entity_id) = apply_proposal_tx(&tx, &proposal)?;
            tx.execute(
                "UPDATE action_proposals
                 SET status = 'applied', decision_note = ?1, decided_at = ?2
                 WHERE id = ?3 AND status = 'pending'",
                params![note.trim(), Utc::now().to_rfc3339(), proposal_id],
            )?;
            let proposal = query_action_proposal(&tx, proposal_id)?;
            tx.commit()?;
            Ok(ProposalApplyResult {
                proposal,
                entity_kind,
                entity_id,
            })
        })
    }

    pub fn insert_run_event(
        &self,
        run_id: i64,
        project_id: i64,
        chapter_id: Option<i64>,
        kind: &str,
        delta: &str,
        status: &str,
        error: Option<&str>,
    ) -> AppResult<RunEvent> {
        self.insert_run_event_with_tool(
            run_id, project_id, chapter_id, kind, delta, status, error, None, None, None,
        )
    }

    pub fn insert_tool_run_event(
        &self,
        run_id: i64,
        project_id: i64,
        chapter_id: Option<i64>,
        kind: &str,
        tool_key: &str,
        tool_invocation_id: Option<i64>,
        delta: &str,
        status: &str,
        error: Option<&str>,
        elapsed_ms: Option<i64>,
    ) -> AppResult<RunEvent> {
        self.insert_run_event_with_tool(
            run_id,
            project_id,
            chapter_id,
            kind,
            delta,
            status,
            error,
            Some(tool_key),
            tool_invocation_id,
            elapsed_ms,
        )
    }

    fn insert_run_event_with_tool(
        &self,
        run_id: i64,
        project_id: i64,
        chapter_id: Option<i64>,
        kind: &str,
        delta: &str,
        status: &str,
        error: Option<&str>,
        tool_key: Option<&str>,
        tool_invocation_id: Option<i64>,
        elapsed_ms: Option<i64>,
    ) -> AppResult<RunEvent> {
        let event = self.with_conn(|conn| {
            let sequence: i64 = conn.query_row(
                "SELECT COALESCE(MAX(sequence), 0) + 1 FROM agent_run_events WHERE run_id = ?1",
                [run_id],
                |row| row.get(0),
            )?;
            conn.execute(
                "INSERT INTO agent_run_events
                    (run_id, project_id, chapter_id, stage, sequence, kind, delta, status, error,
                     tool_key, tool_invocation_id, elapsed_ms, parent_run_id, agent_key, agent_role, task_title, created_at)
                 VALUES (?1, ?2, ?3, COALESCE((SELECT stage FROM workflow_runs WHERE id = ?1), ''),
                         ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11,
                         (SELECT parent_run_id FROM workflow_runs WHERE id = ?1),
                         (SELECT agent_key FROM workflow_runs WHERE id = ?1),
                         (SELECT agent_key FROM workflow_runs WHERE id = ?1),
                         (SELECT task_title FROM workflow_runs WHERE id = ?1), ?12)",
                params![
                    run_id,
                    project_id,
                    chapter_id,
                    sequence,
                    kind,
                    delta,
                    status,
                    error,
                    tool_key,
                    tool_invocation_id,
                    elapsed_ms,
                    Utc::now().to_rfc3339(),
                ],
            )?;
            query_run_event(conn, conn.last_insert_rowid())
        })?;
        let _ = self.run_event_tx.send(event.clone());
        Ok(event)
    }

    pub fn list_run_events(&self, run_id: i64, after_sequence: i64) -> AppResult<Vec<RunEvent>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "{} WHERE run_id = ?1 AND sequence > ?2 ORDER BY sequence",
                RUN_EVENT_SELECT
            ))?;
            let rows = stmt.query_map(params![run_id, after_sequence], map_run_event)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn provider_capabilities(&self, base_url: &str) -> AppResult<ProviderCapabilities> {
        self.with_conn(|conn| {
            let capabilities = conn
                .query_row(
                    "SELECT base_url, tool_protocol, detected_tool_protocol,
                        tool_capability_error, tool_capability_updated_at
                 FROM ai_providers WHERE base_url = ?1",
                    [base_url],
                    |row| {
                        let configured: String = row.get(1)?;
                        let detected: Option<String> = row.get(2)?;
                        Ok(ProviderCapabilities {
                            provider_base_url: row.get(0)?,
                            configured_protocol: ToolProtocol::parse(&configured),
                            detected_protocol: detected.as_deref().map(ToolProtocol::parse),
                            last_error: row.get(3)?,
                            updated_at: row.get(4)?,
                        })
                    },
                )
                .optional()?;
            Ok(capabilities.unwrap_or_else(|| ProviderCapabilities {
                provider_base_url: base_url.to_string(),
                configured_protocol: ToolProtocol::Auto,
                detected_protocol: None,
                last_error: None,
                updated_at: None,
            }))
        })
    }

    pub fn record_provider_tool_protocol(
        &self,
        base_url: &str,
        protocol: Option<ToolProtocol>,
        error: Option<&str>,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "UPDATE ai_providers
                 SET detected_tool_protocol = ?1, tool_capability_error = ?2,
                     tool_capability_updated_at = ?3
                 WHERE base_url = ?4",
                params![
                    protocol.as_ref().map(ToolProtocol::as_str),
                    error,
                    Utc::now().to_rfc3339(),
                    base_url,
                ],
            )?;
            Ok(())
        })
    }
}

fn proposal_is_stale(tx: &Transaction<'_>, proposal: &ActionProposal) -> AppResult<bool> {
    let Some(expected) = proposal.expected_version.as_deref() else {
        return Ok(false);
    };
    let current = match proposal.proposal_type.as_str() {
        "rename_chapter" => {
            let chapter_id = json_i64(&proposal.payload, "chapter_id")?;
            tx.query_row(
                "SELECT updated_at FROM chapters WHERE id = ?1 AND project_id = ?2",
                params![chapter_id, proposal.project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        }
        "canon_entry_update" | "canon_entry_delete" => {
            let card_id = json_i64(&proposal.payload, "card_id")?;
            tx.query_row(
                "SELECT updated_at FROM canon_entries WHERE id = ?1 AND project_id = ?2",
                params![card_id, proposal.project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        }
        "chapter_revision" => {
            let source_artifact_id = json_i64(&proposal.payload, "source_artifact_id")?;
            tx.query_row(
                "SELECT created_at FROM artifacts WHERE id = ?1 AND project_id = ?2",
                params![source_artifact_id, proposal.project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        }
        _ => return Ok(false),
    };
    Ok(current.as_deref() != Some(expected))
}

fn validate_proposal_payload(proposal_type: &str, payload: &Value) -> AppResult<()> {
    let required = match proposal_type {
        "create_chapter" => &["title"][..],
        "rename_chapter" => &["chapter_id", "title"][..],
        "artifact_candidate" => &["stage", "title", "content"][..],
        "chapter_revision" => &["source_artifact_id"][..],
        "canon_entry" => &["category", "title", "content"][..],
        "canon_entry_update" => &["card_id", "category", "title", "content"][..],
        "canon_entry_delete" => &["card_id"][..],
        "foreshadowing" => &["title", "content"][..],
        _ => {
            return Err(AppError::Validation(format!(
                "不支持的写入提案类型：{proposal_type}"
            )))
        }
    };
    let object = payload
        .as_object()
        .ok_or_else(|| AppError::Validation("提案 payload 必须是对象".to_string()))?;
    for key in required {
        if !object.contains_key(*key) {
            return Err(AppError::Validation(format!("提案缺少字段：{key}")));
        }
    }
    Ok(())
}

fn apply_chapter_revision_payload(source: &str, payload: &Value) -> AppResult<String> {
    let operations = payload
        .get("operations")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| vec![payload.clone()]);
    let mut content = source.to_string();
    for (index, item) in operations.iter().enumerate() {
        let kind = item
            .get("type")
            .and_then(Value::as_str)
            .or_else(|| payload.get("type").and_then(Value::as_str))
            .unwrap_or("");
        match kind {
            "replace_text" => {
                let find = item.get("find_text").and_then(Value::as_str).unwrap_or("");
                let replacement = item
                    .get("replace_text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                content = replace_unique(&content, find, replacement, index)?;
            }
            "insert_after" => {
                let anchor = item
                    .get("anchor_text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let insert = item
                    .get("insert_text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if anchor.trim().is_empty() || content.matches(anchor).count() != 1 {
                    return Err(AppError::Validation(format!(
                        "第 {} 条插入操作的锚点必须唯一匹配",
                        index + 1
                    )));
                }
                let end = content.find(anchor).unwrap() + anchor.len();
                content.insert_str(end, insert);
            }
            "delete_range" => {
                let find = item.get("find_text").and_then(Value::as_str).unwrap_or("");
                content = replace_unique(&content, find, "", index)?;
            }
            _ => {
                return Err(AppError::Validation(format!(
                    "第 {} 条章节修订操作类型不支持",
                    index + 1
                )))
            }
        }
    }
    Ok(content)
}

fn replace_unique(source: &str, find: &str, replacement: &str, index: usize) -> AppResult<String> {
    if find.trim().is_empty() || source.matches(find).count() != 1 {
        return Err(AppError::Validation(format!(
            "第 {} 条修订操作的原文必须唯一匹配",
            index + 1
        )));
    }
    Ok(source.replacen(find, replacement, 1))
}

fn apply_proposal_tx(tx: &Transaction<'_>, proposal: &ActionProposal) -> AppResult<(String, i64)> {
    let now = Utc::now().to_rfc3339();
    match proposal.proposal_type.as_str() {
        "create_chapter" => {
            let title = json_string(&proposal.payload, "title")?;
            let next_no: i64 = tx.query_row(
                "SELECT COALESCE(MAX(chapter_no), 0) + 1 FROM chapters WHERE project_id = ?1",
                [proposal.project_id],
                |row| row.get(0),
            )?;
            tx.execute(
                "INSERT INTO chapters(project_id, chapter_no, title, status, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'planning', ?4, ?4)",
                params![proposal.project_id, next_no, title.trim(), now],
            )?;
            Ok(("chapter".to_string(), tx.last_insert_rowid()))
        }
        "rename_chapter" => {
            let chapter_id = json_i64(&proposal.payload, "chapter_id")?;
            let title = json_string(&proposal.payload, "title")?;
            if let Some(expected) = proposal.expected_version.as_deref() {
                let current: String = tx.query_row(
                    "SELECT updated_at FROM chapters WHERE id = ?1 AND project_id = ?2",
                    params![chapter_id, proposal.project_id],
                    |row| row.get(0),
                )?;
                if current != expected {
                    return Err(AppError::Validation(
                        "章节已在提案生成后被修改，请重新生成提案".to_string(),
                    ));
                }
            }
            let changed = tx.execute(
                "UPDATE chapters SET title = ?1, updated_at = ?2
                 WHERE id = ?3 AND project_id = ?4",
                params![title.trim(), now, chapter_id, proposal.project_id],
            )?;
            if changed == 0 {
                return Err(AppError::Validation("章节不存在".to_string()));
            }
            Ok(("chapter".to_string(), chapter_id))
        }
        "chapter_revision" => {
            let source_artifact_id = json_i64(&proposal.payload, "source_artifact_id")?;
            let source = tx
                .query_row(
                    "SELECT id, chapter_id, stage, content, created_at
                     FROM artifacts WHERE id = ?1 AND project_id = ?2",
                    params![source_artifact_id, proposal.project_id],
                    |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, Option<i64>>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                            row.get::<_, String>(4)?,
                        ))
                    },
                )
                .optional()?
                .ok_or_else(|| AppError::Validation("章节修订源稿不存在".to_string()))?;
            if let Some(expected) = proposal.expected_version.as_deref() {
                if source.4 != expected {
                    return Err(AppError::Validation(
                        "源稿已变化，请重新生成章节修订提案".to_string(),
                    ));
                }
            }
            let chapter_id = source
                .1
                .ok_or_else(|| AppError::Validation("章节修订源稿缺少章节".to_string()))?;
            if !matches!(source.2.as_str(), "draft" | "revision") {
                return Err(AppError::Validation("章节修订源稿阶段不合法".to_string()));
            }
            let content = apply_chapter_revision_payload(&source.3, &proposal.payload)?;
            let version: i64 = tx.query_row(
                "SELECT COALESCE(MAX(version), 0) + 1 FROM artifacts
                 WHERE project_id = ?1 AND chapter_id = ?2 AND stage = 'revision'",
                params![proposal.project_id, chapter_id],
                |row| row.get(0),
            )?;
            tx.execute(
                "INSERT INTO artifacts
                    (project_id, chapter_id, stage, title, content, version, status, parent_artifact_id, created_at)
                 VALUES (?1, ?2, 'revision', '章节修订稿', ?3, ?4, 'pending_human_approval', ?5, ?6)",
                params![proposal.project_id, chapter_id, content, version, source_artifact_id, now],
            )?;
            Ok(("artifact".to_string(), tx.last_insert_rowid()))
        }
        "artifact_candidate" => {
            let stage = json_string(&proposal.payload, "stage")?;
            if !matches!(stage, "setting" | "outline" | "characters") {
                return Err(AppError::Validation("候选资料阶段不合法".to_string()));
            }
            let title = json_string(&proposal.payload, "title")?;
            let content = json_string(&proposal.payload, "content")?;
            let version: i64 = tx.query_row(
                "SELECT COALESCE(MAX(version), 0) + 1 FROM artifacts
                 WHERE project_id = ?1 AND chapter_id IS NULL AND stage = ?2",
                params![proposal.project_id, stage],
                |row| row.get(0),
            )?;
            tx.execute(
                "INSERT INTO artifacts
                    (project_id, chapter_id, stage, title, content, version, status, parent_artifact_id, created_at)
                 VALUES (?1, NULL, ?2, ?3, ?4, ?5, 'pending_human_approval', NULL, ?6)",
                params![proposal.project_id, stage, title.trim(), content, version, now],
            )?;
            Ok(("artifact".to_string(), tx.last_insert_rowid()))
        }
        "canon_entry" => {
            let category = json_string(&proposal.payload, "category")?;
            let title = json_string(&proposal.payload, "title")?;
            let content = json_string(&proposal.payload, "content")?;
            let source_chapter_id =
                existing_chapter_id(tx, proposal.project_id, proposal.chapter_id)?;
            tx.execute(
                "INSERT INTO canon_entries
                    (project_id, category, title, content, status, source_artifact_id,
                     source_chapter_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 'pending_human_approval', NULL, ?5, ?6, ?6)",
                params![
                    proposal.project_id,
                    category.trim(),
                    title.trim(),
                    content,
                    source_chapter_id,
                    now,
                ],
            )?;
            Ok(("canon_entry".to_string(), tx.last_insert_rowid()))
        }
        "canon_entry_update" => {
            let card_id = json_i64(&proposal.payload, "card_id")?;
            let category = json_string(&proposal.payload, "category")?;
            let title = json_string(&proposal.payload, "title")?;
            let content = json_string(&proposal.payload, "content")?;
            let status = tx
                .query_row(
                    "SELECT status FROM canon_entries WHERE id = ?1 AND project_id = ?2",
                    params![card_id, proposal.project_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .ok_or_else(|| AppError::Validation("资料不存在或不属于当前项目".to_string()))?;
            let changed = tx.execute(
                "UPDATE canon_entries
                 SET category = ?1, title = ?2, content = ?3, updated_at = ?4
                 WHERE id = ?5 AND project_id = ?6",
                params![
                    category.trim(),
                    title.trim(),
                    content,
                    now,
                    card_id,
                    proposal.project_id
                ],
            )?;
            if changed == 0 {
                return Err(AppError::Validation(
                    "资料不存在或不属于当前项目".to_string(),
                ));
            }
            crate::story_search::delete_source(tx, proposal.project_id, "canon_entry", card_id)?;
            tx.execute(
                "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
                params![now, proposal.project_id],
            )?;
            if status == "approved" {
                crate::db::mark_story_bible_changed_tx(tx, proposal.project_id, &now)?;
            }
            Ok(("canon_entry".to_string(), card_id))
        }
        "canon_entry_delete" => {
            let card_id = json_i64(&proposal.payload, "card_id")?;
            let status = tx
                .query_row(
                    "SELECT status FROM canon_entries WHERE id = ?1 AND project_id = ?2",
                    params![card_id, proposal.project_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .ok_or_else(|| AppError::Validation("资料不存在或不属于当前项目".to_string()))?;
            crate::story_search::delete_source(tx, proposal.project_id, "canon_entry", card_id)?;
            let changed = tx.execute(
                "DELETE FROM canon_entries WHERE id = ?1 AND project_id = ?2",
                params![card_id, proposal.project_id],
            )?;
            if changed == 0 {
                return Err(AppError::Validation(
                    "资料不存在或不属于当前项目".to_string(),
                ));
            }
            tx.execute(
                "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
                params![now, proposal.project_id],
            )?;
            if status == "approved" {
                crate::db::mark_story_bible_changed_tx(tx, proposal.project_id, &now)?;
            }
            Ok(("canon_entry".to_string(), card_id))
        }
        "foreshadowing" => {
            let title = json_string(&proposal.payload, "title")?;
            let content = json_string(&proposal.payload, "content")?;
            let payoff = proposal
                .payload
                .get("planned_payoff_note")
                .and_then(Value::as_str)
                .unwrap_or("");
            let planted_chapter_id =
                existing_chapter_id(tx, proposal.project_id, proposal.chapter_id)?;
            tx.execute(
                "INSERT INTO foreshadowings
                    (project_id, title, content, status, planted_chapter_id,
                     planned_payoff_chapter_id, planned_payoff_note, source_artifact_id,
                     created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pending_human_approval', ?4, NULL, ?5, NULL, ?6, ?6)",
                params![
                    proposal.project_id,
                    title.trim(),
                    content,
                    planted_chapter_id,
                    payoff.trim(),
                    now,
                ],
            )?;
            Ok(("foreshadowing".to_string(), tx.last_insert_rowid()))
        }
        _ => Err(AppError::Validation("不支持的写入提案类型".to_string())),
    }
}

fn json_string<'a>(payload: &'a Value, key: &str) -> AppResult<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| AppError::Validation(format!("提案字段 {key} 不能为空")))
}

fn json_i64(payload: &Value, key: &str) -> AppResult<i64> {
    payload
        .get(key)
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
        .ok_or_else(|| AppError::Validation(format!("提案字段 {key} 不合法")))
}

/// Resolves a chapter id to `Some(id)` only if that chapter still exists in the
/// project. Returns `None` otherwise so callers can fall back to a NULL FK column
/// instead of failing the whole write with `FOREIGN KEY constraint failed`
/// (the referenced chapter may have been deleted after the proposal was created).
fn existing_chapter_id(
    tx: &Transaction<'_>,
    project_id: i64,
    chapter_id: Option<i64>,
) -> AppResult<Option<i64>> {
    let Some(chapter_id) = chapter_id else {
        return Ok(None);
    };
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM chapters WHERE id = ?1 AND project_id = ?2)",
        params![chapter_id, project_id],
        |row| row.get(0),
    )?;
    Ok(if exists { Some(chapter_id) } else { None })
}

fn query_prepared_context(conn: &Connection, id: i64) -> AppResult<PreparedContext> {
    conn.query_row(
        "SELECT id, project_id, chapter_id, stage, fingerprint, system_prompt, prompt,
                segments_json, tool_invocation_ids_json, expires_at, created_at
         FROM prepared_contexts WHERE id = ?1",
        [id],
        |row| {
            let prompt: String = row.get(6)?;
            let segments_json: String = row.get(7)?;
            let tool_ids_json: String = row.get(8)?;
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                prompt,
                segments_json,
                tool_ids_json,
                row.get(9)?,
                row.get(10)?,
            ))
        },
    )
    .optional()?
    .map(
        |(
            id,
            project_id,
            chapter_id,
            stage,
            fingerprint,
            system_prompt,
            prompt,
            segments_json,
            tool_ids_json,
            expires_at,
            created_at,
        ): (
            i64,
            i64,
            Option<i64>,
            String,
            String,
            String,
            String,
            String,
            String,
            String,
            String,
        )| {
            let total_chars = prompt.chars().count();
            Ok::<PreparedContext, AppError>(PreparedContext {
                id,
                project_id,
                chapter_id,
                stage,
                fingerprint,
                system_prompt,
                prompt,
                segments: serde_json::from_str(&segments_json)?,
                tool_invocation_ids: serde_json::from_str(&tool_ids_json)?,
                total_chars,
                estimated_tokens: total_chars.div_ceil(4),
                expires_at,
                created_at,
            })
        },
    )
    .transpose()?
    .ok_or_else(|| AppError::Validation("准备上下文不存在".to_string()))
}

const TOOL_INVOCATION_SELECT: &str = "SELECT id, run_id, prepared_context_id, project_id,
    chapter_id, stage, tool_key, protocol, arguments_json, result_json, status, error,
    elapsed_ms, created_at FROM tool_invocations";

fn query_tool_invocation(conn: &Connection, id: i64) -> AppResult<ToolInvocation> {
    conn.query_row(
        &format!("{} WHERE id = ?1", TOOL_INVOCATION_SELECT),
        [id],
        map_tool_invocation,
    )
    .map_err(AppError::from)
}

fn map_tool_invocation(row: &rusqlite::Row<'_>) -> rusqlite::Result<ToolInvocation> {
    let arguments: String = row.get(8)?;
    let result: String = row.get(9)?;
    Ok(ToolInvocation {
        id: row.get(0)?,
        run_id: row.get(1)?,
        prepared_context_id: row.get(2)?,
        project_id: row.get(3)?,
        chapter_id: row.get(4)?,
        stage: row.get(5)?,
        tool_key: row.get(6)?,
        protocol: row.get(7)?,
        arguments: serde_json::from_str(&arguments).map_err(json_sql_error)?,
        result: serde_json::from_str(&result).map_err(json_sql_error)?,
        status: row.get(10)?,
        error: row.get(11)?,
        elapsed_ms: row.get(12)?,
        created_at: row.get(13)?,
    })
}

const ACTION_PROPOSAL_SELECT: &str = "SELECT id, project_id, chapter_id, source_run_id,
    proposal_type, summary, payload_json, expected_version, status, decision_note, created_at,
    decided_at FROM action_proposals";

fn query_action_proposal(conn: &Connection, id: i64) -> AppResult<ActionProposal> {
    conn.query_row(
        &format!("{} WHERE id = ?1", ACTION_PROPOSAL_SELECT),
        [id],
        map_action_proposal,
    )
    .optional()?
    .ok_or_else(|| AppError::Validation("提案不存在".to_string()))
}

fn map_action_proposal(row: &rusqlite::Row<'_>) -> rusqlite::Result<ActionProposal> {
    let payload: String = row.get(6)?;
    Ok(ActionProposal {
        id: row.get(0)?,
        project_id: row.get(1)?,
        chapter_id: row.get(2)?,
        source_run_id: row.get(3)?,
        proposal_type: row.get(4)?,
        summary: row.get(5)?,
        payload: serde_json::from_str(&payload).map_err(json_sql_error)?,
        expected_version: row.get(7)?,
        status: ProposalStatus::parse(&row.get::<_, String>(8)?),
        decision_note: row.get(9)?,
        created_at: row.get(10)?,
        decided_at: row.get(11)?,
    })
}

const RUN_EVENT_SELECT: &str = "SELECT id, run_id, project_id, chapter_id, stage, sequence, kind,
    delta, status, error, tool_key, tool_invocation_id, elapsed_ms, parent_run_id, agent_key, agent_role, task_title, created_at,
    COALESCE(
        (SELECT conversation_id FROM workflow_runs WHERE id = agent_run_events.parent_run_id),
        (SELECT conversation_id FROM workflow_runs WHERE id = agent_run_events.run_id)
    ) FROM agent_run_events";

fn query_workflow_run_tx(conn: &Connection, run_id: i64) -> AppResult<WorkflowRun> {
    conn.query_row(
        "SELECT id, project_id, chapter_id, stage, input, output, status, error,
                elapsed_ms, created_at, parent_run_id, agent_key, run_kind, task_title,
                conversation_id
         FROM workflow_runs WHERE id = ?1",
        [run_id],
        |row| {
            Ok(WorkflowRun {
                id: row.get(0)?,
                project_id: row.get(1)?,
                chapter_id: row.get(2)?,
                stage: row.get(3)?,
                input: row.get(4)?,
                output: row.get(5)?,
                status: row.get(6)?,
                error: row.get(7)?,
                elapsed_ms: row.get(8)?,
                created_at: row.get(9)?,
                parent_run_id: row.get(10)?,
                agent_key: row.get(11)?,
                run_kind: row.get(12)?,
                task_title: row.get(13)?,
                conversation_id: row.get(14)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| AppError::Validation("Agent 运行不存在".to_string()))
}

fn insert_run_event_tx(
    conn: &Connection,
    run_id: i64,
    project_id: i64,
    chapter_id: Option<i64>,
    kind: &str,
    delta: &str,
    status: &str,
    error: Option<&str>,
) -> AppResult<RunEvent> {
    let sequence: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sequence), 0) + 1 FROM agent_run_events WHERE run_id = ?1",
        [run_id],
        |row| row.get(0),
    )?;
    conn.execute(
        "INSERT INTO agent_run_events
            (run_id, project_id, chapter_id, stage, sequence, kind, delta, status, error,
             tool_key, tool_invocation_id, elapsed_ms, parent_run_id, agent_key, agent_role,
             task_title, created_at)
         VALUES (?1, ?2, ?3, COALESCE((SELECT stage FROM workflow_runs WHERE id = ?1), ''),
                 ?4, ?5, ?6, ?7, ?8, NULL, NULL, NULL,
                 (SELECT parent_run_id FROM workflow_runs WHERE id = ?1),
                 (SELECT agent_key FROM workflow_runs WHERE id = ?1),
                 (SELECT agent_key FROM workflow_runs WHERE id = ?1),
                 (SELECT task_title FROM workflow_runs WHERE id = ?1), ?9)",
        params![
            run_id,
            project_id,
            chapter_id,
            sequence,
            kind,
            delta,
            status,
            error,
            Utc::now().to_rfc3339(),
        ],
    )?;
    query_run_event(conn, conn.last_insert_rowid())
}

fn query_run_event(conn: &Connection, id: i64) -> AppResult<RunEvent> {
    conn.query_row(
        &format!("{} WHERE id = ?1", RUN_EVENT_SELECT),
        [id],
        map_run_event,
    )
    .map_err(AppError::from)
}

fn map_run_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<RunEvent> {
    Ok(RunEvent {
        run_id: row.get(1)?,
        project_id: row.get(2)?,
        chapter_id: row.get(3)?,
        stage: row.get(4)?,
        sequence: row.get(5)?,
        kind: row.get(6)?,
        delta: row.get(7)?,
        status: row.get(8)?,
        error: row.get(9)?,
        tool_key: row.get(10)?,
        tool_invocation_id: row.get(11)?,
        elapsed_ms: row.get(12)?,
        parent_run_id: row.get(13)?,
        agent_key: row.get(14)?,
        agent_role: row.get(15)?,
        task_title: row.get(16)?,
        created_at: row.get(17)?,
        conversation_id: row.get(18)?,
    })
}

fn json_sql_error(error: serde_json::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{NewChapter, NewProject, SaveCanonEntry};

    /// v12：内置题材 Skill 的 enabled 一次性恢复为 1。
    /// legacy 行、用户自建 skill、craft skill 一律不碰。
    #[test]
    fn migrate_v12_restores_builtin_genre_skills_to_enabled() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();

        // 初始化时迁移链已经跑过，版本 12 已登记。
        let version = state
            .with_conn(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT version FROM v2_schema_migrations WHERE version = 12",
                        [],
                        |row| row.get::<_, i64>(0),
                    )
                    .unwrap())
            })
            .unwrap();
        assert_eq!(version, 12);

        state
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE writing_skills SET enabled = 0 WHERE skill_key = 'xianxia_power_fantasy'",
                    [],
                )?;
                conn.execute(
                    "UPDATE writing_skills SET enabled = 0 WHERE skill_key = 'continuity_and_agency'",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO writing_skills
                        (skill_key, name, category, description, content, enabled, customized, created_at, updated_at)
                     VALUES ('user_made_skill', '用户技能', 'genre', '用户自建', '## Always\n- 规则', 0, 0, 'now', 'now')",
                    [],
                )?;
                Ok(())
            })
            .unwrap();

        // 直接执行迁移：内置题材 Skill 恢复为启用。
        state
            .with_conn(|conn| {
                migrate_v12(conn)?;
                Ok(())
            })
            .unwrap();

        state
            .with_conn(|conn| {
                let enabled = |key: &str| -> i64 {
                    conn.query_row(
                        "SELECT enabled FROM writing_skills WHERE skill_key = ?1",
                        [key],
                        |row| row.get::<_, i64>(0),
                    )
                    .unwrap()
                };
                // 内置题材 Skill 恢复为启用。
                assert_eq!(enabled("xianxia_power_fantasy"), 1);
                assert_eq!(enabled("mystery"), 1);
                assert_eq!(enabled("urban_supernatural"), 1);
                assert_eq!(enabled("general_serialized"), 1);
                // craft skill 与用户自建 skill 不受影响。
                assert_eq!(enabled("continuity_and_agency"), 0);
                assert_eq!(enabled("user_made_skill"), 0);
                Ok(())
            })
            .unwrap();
    }

    /// 迁移链只跑一次：版本已登记后再次启动不会重放 v12，
    /// 用户日后主动禁用题材 Skill 不会被启动流程还原。
    #[test]
    fn migration_chain_does_not_replay_v12() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();

        state
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE writing_skills SET enabled = 0 WHERE skill_key = 'mystery'",
                    [],
                )?;
                Ok(())
            })
            .unwrap();

        // 再跑一次完整迁移链。
        migrate(&state).unwrap();

        let enabled = state
            .with_conn(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT enabled FROM writing_skills WHERE skill_key = 'mystery'",
                        [],
                        |row| row.get::<_, i64>(0),
                    )
                    .unwrap())
            })
            .unwrap();
        assert_eq!(enabled, 0);
    }

    #[test]
    fn migrate_v17_adds_archive_state() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "会话迁移测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "保留旧会话数据".to_string(),
            })
            .unwrap();
        let conversation = state.create_conversation(project.id, "旧会话标题").unwrap();
        state
            .insert_message_in_conversation(project.id, None, conversation.id, "user", "旧消息")
            .unwrap();
        let run = state
            .insert_workflow_run_with_meta(
                project.id,
                None,
                "orchestrator",
                "旧输入",
                "旧输出",
                "success",
                None,
                1,
                None,
                Some("orchestrator"),
                "orchestrator",
                Some("主 Agent"),
                Some(conversation.id),
            )
            .unwrap();

        // Put the initialized database back into its v16 shape so this exercises
        // the same upgrade path as an existing user's database.
        state
            .with_conn(|conn| {
                if column_exists(conn, "conversations", "archived_at")? {
                    conn.execute_batch("ALTER TABLE conversations DROP COLUMN archived_at")?;
                }
                if column_exists(conn, "conversations", "title_generation_attempted")? {
                    conn.execute_batch(
                        "ALTER TABLE conversations DROP COLUMN title_generation_attempted",
                    )?;
                }
                conn.execute("DELETE FROM v2_schema_migrations WHERE version > 16", [])?;
                Ok(())
            })
            .unwrap();

        migrate(&state).unwrap();

        let columns = state
            .with_conn(|conn| {
                Ok((
                    column_exists(conn, "conversations", "archived_at")?,
                    column_exists(conn, "conversations", "title_generation_attempted")?,
                ))
            })
            .unwrap();
        assert!(columns.0, "v17 must add the archive timestamp");
        assert!(columns.1, "v17 must add the title-attempt flag");
        let migrated = state
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT title, archived_at, title_generation_attempted
                     FROM conversations WHERE id = ?1",
                    [conversation.id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    },
                )
                .map_err(crate::error::AppError::from)
            })
            .unwrap();
        assert_eq!(migrated, ("旧会话标题".to_string(), None, 1));
        assert_eq!(
            state
                .list_messages(project.id, Some(conversation.id))
                .unwrap()[0]
                .content,
            "旧消息"
        );
        assert!(state
            .list_workflow_runs(project.id)
            .unwrap()
            .iter()
            .any(|item| item.id == run.id && item.conversation_id == Some(conversation.id)));
    }

    /// v14：老库里没有会话概念，迁移后要自动归入该书的「主会话」，
    /// 否则升级后用户会发现历史对话全部消失。
    #[test]
    fn migrate_v14_backfills_legacy_rows_into_the_default_conversation() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(crate::models::NewProject {
                title: "迁移测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试".to_string(),
            })
            .unwrap();
        state
            .insert_message_in_conversation(project.id, None, 1, "user", "老消息")
            .unwrap();

        // 模拟老库：没有会话表，也没有会话列。
        state
            .with_conn(|conn| {
                conn.execute("DELETE FROM conversations", [])?;
                conn.execute("UPDATE messages SET conversation_id = NULL", [])?;
                conn.execute("UPDATE workflow_runs SET conversation_id = NULL", [])?;
                Ok(())
            })
            .unwrap();

        state
            .with_conn(|conn| {
                migrate_v14(conn)?;
                Ok(())
            })
            .unwrap();

        let conversations = state.list_conversations(project.id).unwrap();
        assert_eq!(conversations.len(), 1);
        assert_eq!(conversations[0].title, "主会话");
        let messages = state
            .list_messages(project.id, Some(conversations[0].id))
            .unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "老消息");
    }

    /// v13：仍然是老库默认工具键的行补上新增的委托型工具；
    /// 用户自己改过的工具集合不动。
    #[test]
    fn migrate_v13_upgrades_only_legacy_default_tool_keys() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let legacy_defaults = legacy_default_tool_keys();
        let legacy_json = serde_json::to_string(&legacy_defaults).unwrap();
        let custom_json = serde_json::to_string(&vec!["search_story".to_string()]).unwrap();
        let empty_json = serde_json::to_string(&Vec::<String>::new()).unwrap();

        state
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE agents SET enabled_tool_keys = ?1 WHERE stage = 'review'",
                    [&legacy_json],
                )?;
                conn.execute(
                    "UPDATE agents SET enabled_tool_keys = ?1 WHERE stage = 'draft'",
                    [&custom_json],
                )?;
                conn.execute(
                    "UPDATE agents SET enabled_tool_keys = ?1 WHERE stage = 'revision'",
                    [&empty_json],
                )?;
                Ok(())
            })
            .unwrap();

        state
            .with_conn(|conn| {
                migrate_v13(conn)?;
                Ok(())
            })
            .unwrap();

        state
            .with_conn(|conn| {
                let keys = |stage: &str| -> Vec<String> {
                    let raw: String = conn
                        .query_row(
                            "SELECT enabled_tool_keys FROM agents WHERE stage = ?1",
                            [stage],
                            |row| row.get(0),
                        )
                        .unwrap();
                    serde_json::from_str(&raw).unwrap()
                };
                // 老库默认：补上新工具。
                let review = keys("review");
                assert!(review.contains(&crate::agent_tools::REQUEST_CHAPTER_MEMORY.to_string()));
                // 用户改过：不动。
                assert_eq!(keys("draft"), vec!["search_story".to_string()]);
                // 用户显式清空：不替他加回来。
                assert!(keys("revision").is_empty());
                Ok(())
            })
            .unwrap();
    }

    /// v13：运行时不会注入的辅助 Skill 许可要清掉，
    /// 否则界面上留着实际不生效的白名单，用户既看不到也取消不掉。
    #[test]
    fn migrate_v13_drops_unsupported_auxiliary_skill_keys() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let raw = serde_json::to_string(&vec![
            "continuity_and_agency".to_string(),
            "mystery".to_string(),
            "romance_craft".to_string(),
        ])
        .unwrap();

        state
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE agents SET allowed_skill_keys = ?1 WHERE stage = 'review'",
                    [&raw],
                )?;
                Ok(())
            })
            .unwrap();

        state
            .with_conn(|conn| {
                migrate_v13(conn)?;
                Ok(())
            })
            .unwrap();

        state
            .with_conn(|conn| {
                let value: String = conn
                    .query_row(
                        "SELECT allowed_skill_keys FROM agents WHERE stage = 'review'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                let keys: Vec<String> = serde_json::from_str(&value).unwrap();
                assert_eq!(keys, vec!["continuity_and_agency".to_string()]);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn proposal_does_not_mutate_until_applied() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "提案测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试".to_string(),
            })
            .unwrap();
        let chapter_count_before = state.list_chapters(project.id).unwrap().len();
        let proposal = state
            .create_action_proposal(
                project.id,
                None,
                None,
                "create_chapter",
                "创建第一章",
                &serde_json::json!({"title": "第一章"}),
                None,
            )
            .unwrap();
        assert_eq!(
            state.list_chapters(project.id).unwrap().len(),
            chapter_count_before
        );

        let applied = state
            .apply_action_proposal(project.id, proposal.id, "确认")
            .unwrap();
        assert_eq!(applied.entity_kind, "chapter");
        assert_eq!(
            state.list_chapters(project.id).unwrap().len(),
            chapter_count_before + 1
        );
    }

    #[test]
    fn rename_proposal_detects_version_conflict() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "冲突测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试".to_string(),
            })
            .unwrap();
        let chapter = state
            .create_chapter(NewChapter {
                project_id: project.id,
                title: Some("旧标题".to_string()),
            })
            .unwrap();
        let proposal = state
            .create_action_proposal(
                project.id,
                Some(chapter.id),
                None,
                "rename_chapter",
                "重命名",
                &serde_json::json!({"chapter_id": chapter.id, "title": "新标题"}),
                Some("stale-version"),
            )
            .unwrap();
        assert!(state
            .apply_action_proposal(project.id, proposal.id, "确认")
            .is_err());
        assert_eq!(
            state
                .list_action_proposals(project.id, None)
                .unwrap()
                .into_iter()
                .find(|item| item.id == proposal.id)
                .unwrap()
                .status,
            ProposalStatus::Expired
        );
    }

    #[test]
    fn canon_entry_proposal_detects_version_conflict() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "资料卡冲突测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试".to_string(),
            })
            .unwrap();
        let card = state
            .save_canon_entry(SaveCanonEntry {
                id: None,
                project_id: project.id,
                category: "人物".to_string(),
                title: "旧称".to_string(),
                content: "旧内容".to_string(),
                status: "approved".to_string(),
                source_artifact_id: None,
                source_chapter_id: None,
            })
            .unwrap();
        let proposal = state
            .create_action_proposal(
                project.id,
                None,
                None,
                "canon_entry_update",
                "更新资料卡",
                &serde_json::json!({
                    "card_id": card.id,
                    "category": "人物",
                    "title": "新称",
                    "content": "提案内容"
                }),
                Some(&card.updated_at),
            )
            .unwrap();
        state
            .save_canon_entry(SaveCanonEntry {
                id: Some(card.id),
                project_id: project.id,
                category: "人物".to_string(),
                title: "人工修改".to_string(),
                content: "人工内容".to_string(),
                status: "approved".to_string(),
                source_artifact_id: None,
                source_chapter_id: None,
            })
            .unwrap();

        assert!(state
            .apply_action_proposal(project.id, proposal.id, "确认")
            .is_err());
        assert_eq!(
            state.get_canon_entry(project.id, card.id).unwrap().content,
            "人工内容"
        );
        assert_eq!(
            state
                .list_action_proposals(project.id, None)
                .unwrap()
                .into_iter()
                .find(|item| item.id == proposal.id)
                .unwrap()
                .status,
            ProposalStatus::Expired
        );
    }

    #[test]
    fn deleting_a_canon_entry_proposal_removes_search_documents() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "资料卡删除测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试".to_string(),
            })
            .unwrap();
        let card = state
            .save_canon_entry(SaveCanonEntry {
                id: None,
                project_id: project.id,
                category: "world".to_string(),
                title: "待删除资料".to_string(),
                content: "过期检索内容".to_string(),
                status: "approved".to_string(),
                source_artifact_id: None,
                source_chapter_id: None,
            })
            .unwrap();
        state
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO story_search_documents
                        (project_id, source_kind, source_id, chapter_id, chapter_no_sort, stage,
                         title, content, search_text, chunk_no, chunk_start, chunk_end,
                         visibility_cutoff_chapter_no, source_text_hash, normalization_version,
                         updated_at)
                     VALUES (?1, 'canon_entry', ?2, NULL, NULL, NULL, ?3, ?4, ?4,
                             0, 0, 6, NULL, 'test-hash', 'test-v1', ?5)",
                    params![
                        project.id,
                        card.id,
                        card.title,
                        card.content,
                        card.updated_at,
                    ],
                )?;
                Ok(())
            })
            .unwrap();
        let proposal = state
            .create_action_proposal(
                project.id,
                None,
                None,
                "canon_entry_delete",
                "删除资料卡",
                &serde_json::json!({"card_id": card.id}),
                Some(&card.updated_at),
            )
            .unwrap();

        state
            .apply_action_proposal(project.id, proposal.id, "确认")
            .unwrap();
        assert!(state.get_canon_entry(project.id, card.id).is_err());
        state
            .with_conn(|conn| {
                let remaining: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM story_search_documents
                     WHERE project_id = ?1 AND source_kind = 'canon_entry' AND source_id = ?2",
                    params![project.id, card.id],
                    |row| row.get(0),
                )?;
                assert_eq!(remaining, 0);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn tool_run_events_persist_status_and_timing() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "工具事件测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试".to_string(),
            })
            .unwrap();
        let run = state
            .insert_workflow_run(project.id, None, "setting", "input", "", "running", None, 0)
            .unwrap();
        let started = state
            .insert_tool_run_event(
                run.id,
                project.id,
                None,
                "tool_started",
                "reference_materials",
                None,
                "",
                "running",
                None,
                None,
            )
            .unwrap();
        let completed = state
            .insert_tool_run_event(
                run.id,
                project.id,
                None,
                "tool_completed",
                "reference_materials",
                None,
                "返回 2 条结果",
                "success",
                None,
                Some(18),
            )
            .unwrap();
        assert_eq!(started.tool_key.as_deref(), Some("reference_materials"));
        assert_eq!(started.status, "running");
        assert_eq!(completed.tool_invocation_id, None);
        assert_eq!(completed.elapsed_ms, Some(18));
        let events = state.list_run_events(run.id, 0).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].kind, "tool_completed");
    }

    #[test]
    fn run_finalization_and_cancellation_are_atomic_and_idempotent() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "运行收口竞态".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试取消与终态竞争".to_string(),
            })
            .unwrap();

        let cancelled = state
            .insert_workflow_run(project.id, None, "setting", "input", "", "running", None, 0)
            .unwrap();
        assert_eq!(
            state
                .request_workflow_run_cancellation(cancelled.id, "用户请求取消")
                .unwrap()
                .status,
            "cancellation_requested"
        );
        assert_eq!(
            state
                .finish_workflow_run(
                    cancelled.id,
                    "已生成候选稿",
                    "success",
                    None,
                    10,
                    Some("提案整理失败"),
                )
                .unwrap()
                .status,
            "cancelled"
        );
        state
            .finish_workflow_run(cancelled.id, "已生成候选稿", "success", None, 10, None)
            .unwrap();
        state
            .request_workflow_run_cancellation(cancelled.id, "用户请求取消")
            .unwrap();
        let cancelled_events = state.list_run_events(cancelled.id, 0).unwrap();
        assert_eq!(
            cancelled_events
                .iter()
                .filter(|event| event.kind == "cancelled")
                .count(),
            1
        );
        assert_eq!(
            cancelled_events
                .iter()
                .filter(|event| event.kind == "cancellation_requested")
                .count(),
            1
        );
        assert!(!cancelled_events
            .iter()
            .any(|event| matches!(event.kind.as_str(), "completed" | "proposal_warning")));

        let succeeded = state
            .insert_workflow_run(
                project.id,
                None,
                "setting",
                "input",
                "",
                "streaming",
                None,
                0,
            )
            .unwrap();
        assert_eq!(
            state
                .finish_workflow_run(
                    succeeded.id,
                    "已完成",
                    "success",
                    None,
                    20,
                    Some("提案整理失败"),
                )
                .unwrap()
                .status,
            "success"
        );
        assert_eq!(
            state
                .request_workflow_run_cancellation(succeeded.id, "迟到的取消")
                .unwrap()
                .status,
            "success"
        );
        state
            .finish_workflow_run(succeeded.id, "已完成", "success", None, 20, None)
            .unwrap();
        let succeeded_events = state.list_run_events(succeeded.id, 0).unwrap();
        assert_eq!(
            succeeded_events
                .iter()
                .filter(|event| event.kind == "completed")
                .count(),
            1
        );
        assert_eq!(
            succeeded_events
                .iter()
                .filter(|event| event.kind == "proposal_warning")
                .count(),
            1
        );
        assert_eq!(
            succeeded_events
                .iter()
                .position(|event| event.kind == "proposal_warning"),
            Some(
                succeeded_events
                    .iter()
                    .position(|event| event.kind == "completed")
                    .unwrap()
                    - 1
            )
        );
    }

    #[test]
    fn purge_keeps_expired_context_linked_to_a_run() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "过期上下文测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试".to_string(),
            })
            .unwrap();
        let prepared = state
            .insert_prepared_context(
                project.id,
                None,
                "setting",
                "fingerprint",
                "system",
                "prompt",
                &[],
                &[],
            )
            .unwrap();
        let unlinked = state
            .insert_prepared_context(
                project.id,
                None,
                "setting",
                "unlinked-fingerprint",
                "system",
                "prompt",
                &[],
                &[],
            )
            .unwrap();
        let run = state
            .insert_workflow_run(project.id, None, "setting", "input", "", "success", None, 0)
            .unwrap();
        state
            .link_run_prepared_context(run.id, prepared.id)
            .unwrap();
        state
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE prepared_contexts SET expires_at = ?1 WHERE id IN (?2, ?3)",
                    params!["2000-01-01T00:00:00+00:00", prepared.id, unlinked.id],
                )?;
                Ok(())
            })
            .unwrap();

        assert_eq!(state.purge_expired_prepared_contexts().unwrap(), 1);
        assert_eq!(
            state.prepared_context_id_for_run(run.id).unwrap(),
            Some(prepared.id)
        );
        assert_eq!(
            state.get_prepared_context(prepared.id).unwrap().id,
            prepared.id
        );
        assert!(state.get_prepared_context(unlinked.id).is_err());
    }

    #[test]
    fn prepared_context_owns_preview_tool_audit_records() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let state = AppState::from_path(file.path().to_path_buf()).unwrap();
        let project = state
            .create_project(NewProject {
                title: "审计测试".to_string(),
                genre: "测试".to_string(),
                target_words: 10_000,
                premise: "测试".to_string(),
            })
            .unwrap();
        let invocation = state
            .insert_tool_invocation(
                None,
                None,
                project.id,
                None,
                "setting",
                "reference_materials",
                "structured",
                &serde_json::json!({}),
                &serde_json::json!({"status":"success"}),
                "success",
                None,
                3,
            )
            .unwrap();
        let prepared = state
            .insert_prepared_context(
                project.id,
                None,
                "setting",
                "fingerprint",
                "system",
                "prompt",
                &[],
                &[invocation.id],
            )
            .unwrap();
        let records = state
            .list_tool_invocations_for_context(prepared.id)
            .unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].prepared_context_id, Some(prepared.id));
    }
}
