use rusqlite::{params, Connection, OptionalExtension};

use crate::{error::AppResult, workflow};

use super::AppState;

pub(super) fn initialize(state: &AppState) -> AppResult<()> {
    state.migrate()?;
    crate::v2_storage::migrate(state)?;
    migrate_derived_schema(state)?;
    state.encrypt_plaintext_api_keys()?;
    crate::index_jobs::recover_running_jobs(state)?;
    crate::index_jobs::enqueue_missing_search_jobs(state)?;
    recover_stale_workflow_runs(state)?;
    repair_terminal_event_ownership(state)?;
    workflow::rebuild_story_threads(state)
}

const DERIVED_SCHEMA_VERSION: i64 = 4;

fn migrate_derived_schema(state: &AppState) -> AppResult<()> {
    state.with_conn(|conn| {
        ensure_prompt_customized_columns(conn)?;
        sync_builtin_prompts_and_skills(conn)?;
        ensure_agent_runtime_columns(conn)?;
        ensure_ai_provider_api_key_column(conn)?;
        ensure_ai_provider_runtime_columns(conn)?;
        ensure_agent_default_models(conn)?;
        let version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version >= DERIVED_SCHEMA_VERSION {
            return Ok(());
        }

        ensure_search_vector_extension(state, conn)?;

        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| {
            migrate_search_documents(conn)?;
            migrate_search_sources(conn)?;
            mark_unverified_search_sources(conn)?;
            normalize_duplicate_artifact_versions(conn)?;
            conn.execute_batch(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_version_chapter
                     ON artifacts(project_id, chapter_id, stage, version)
                     WHERE chapter_id IS NOT NULL;
                 CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_version_project
                     ON artifacts(project_id, stage, version)
                     WHERE chapter_id IS NULL;",
            )?;
            conn.pragma_update(None, "user_version", DERIVED_SCHEMA_VERSION)?;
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
    })
}

fn ensure_ai_provider_api_key_column(conn: &Connection) -> AppResult<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM pragma_table_info('ai_providers') WHERE name = 'api_key'
         )",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute_batch(
            "ALTER TABLE ai_providers ADD COLUMN api_key TEXT NOT NULL DEFAULT '';",
        )?;
    }
    Ok(())
}

fn ensure_ai_provider_runtime_columns(conn: &Connection) -> AppResult<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM pragma_table_info('ai_providers') WHERE name = 'thinking_level'
         )",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute_batch(
            "ALTER TABLE ai_providers ADD COLUMN thinking_level TEXT NOT NULL DEFAULT 'off';",
        )?;
        conn.execute(
            "UPDATE ai_providers
             SET thinking_level = CASE WHEN thinking_enabled = 1 THEN 'medium' ELSE 'off' END
             WHERE trim(thinking_level) = '' OR thinking_level = 'off'",
            [],
        )?;
    }
    Ok(())
}

fn ensure_agent_default_models(conn: &Connection) -> AppResult<()> {
    conn.execute(
        "UPDATE agents
         SET model = 'deepseek-v4-flash'
         WHERE stage = 'context_search_rerank' AND trim(model) = ''",
        [],
    )?;
    Ok(())
}

/// 内置 prompt / Skill 的唯一事实来源是仓库里的 .md 文件。给两张表补
/// customized 标记列：0 表示与内置模板一致（含旧库未定制的存量行），允许
/// 启动时同步到最新模板；1 表示用户改过，永不被启动同步覆盖。
fn ensure_prompt_customized_columns(conn: &Connection) -> AppResult<()> {
    for (table, column) in [
        ("agents", "prompt_customized"),
        ("writing_skills", "customized"),
    ] {
        let exists: bool = conn.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('{table}') WHERE name = ?1)"),
            [column],
            |row| row.get(0),
        )?;
        if !exists {
            conn.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0;"
            ))?;
        }
    }
    Ok(())
}

fn sync_builtin_prompts_and_skills(conn: &Connection) -> AppResult<()> {
    for key in crate::prompt_templates::BUILTIN_AGENT_KEYS {
        let Some(prompt) = crate::prompt_templates::default_prompt(key) else {
            continue;
        };
        conn.execute(
            "UPDATE agents
             SET system_prompt = ?1
             WHERE stage = ?2 AND prompt_customized = 0 AND trim(system_prompt) <> ?1",
            params![prompt, key],
        )?;
    }
    for skill in crate::genre_skill::default_writing_skills() {
        conn.execute(
            "UPDATE writing_skills
             SET content = ?1, name = ?2, category = ?3, description = ?4
             WHERE skill_key = ?5 AND customized = 0
               AND (trim(content) <> trim(?1) OR name <> ?2
                    OR category <> ?3 OR description <> ?4)",
            params![
                skill.content,
                skill.name,
                skill.category,
                skill.description,
                skill.skill_key
            ],
        )?;
    }
    Ok(())
}

fn ensure_agent_runtime_columns(conn: &Connection) -> AppResult<()> {
    let mut added_thinking_level = false;
    let mut added_tool_keys = false;
    let mut added_skill_keys = false;
    for (column, definition) in [
        ("provider_base_url", "TEXT NOT NULL DEFAULT ''"),
        ("model", "TEXT NOT NULL DEFAULT ''"),
        ("thinking_enabled", "INTEGER NOT NULL DEFAULT 0"),
        ("thinking_level", "TEXT NOT NULL DEFAULT 'off'"),
        (
            "enabled_tool_keys",
            r#"TEXT NOT NULL DEFAULT '["search_story","search_story_facts","reference_materials","chapter_memory","continuity_check","quality_analysis","chapter_split","web_search"]'"#,
        ),
        (
            "allowed_skill_keys",
            r#"TEXT NOT NULL DEFAULT '["continuity_and_agency"]'"#,
        ),
    ] {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM pragma_table_info('agents') WHERE name = ?1
             )",
            [column],
            |row| row.get(0),
        )?;
        if !exists {
            conn.execute_batch(&format!(
                "ALTER TABLE agents ADD COLUMN {column} {definition};"
            ))?;
            added_thinking_level |= column == "thinking_level";
            added_tool_keys |= column == "enabled_tool_keys";
            added_skill_keys |= column == "allowed_skill_keys";
        }
    }

    if added_thinking_level {
        conn.execute(
            "UPDATE agents
             SET thinking_level = CASE WHEN thinking_enabled = 1 THEN 'medium' ELSE 'off' END
             WHERE trim(thinking_level) = '' OR thinking_level = 'off'",
            [],
        )?;
    }
    if added_tool_keys {
        conn.execute(
            r#"UPDATE agents
             SET enabled_tool_keys = '["search_story","search_story_facts","reference_materials","chapter_memory","continuity_check","quality_analysis","chapter_split","web_search"]'
             WHERE trim(enabled_tool_keys) = '' OR enabled_tool_keys = '[]'"#,
            [],
        )?;
    }
    ensure_web_search_tool_enabled(conn)?;
    if added_skill_keys {
        conn.execute(
            r#"UPDATE agents
             SET allowed_skill_keys = '["continuity_and_agency"]'
             WHERE trim(allowed_skill_keys) = '' OR allowed_skill_keys = '[]'"#,
            [],
        )?;
    }
    Ok(())
}

fn ensure_web_search_tool_enabled(conn: &Connection) -> AppResult<()> {
    // Add the newly introduced web-search capability only to rows that still
    // hold the exact old default. A custom allowlist, especially an empty one,
    // is an explicit user decision and must survive every startup unchanged.
    let old_default = r#"["history_context","reference_materials","chapter_memory","continuity_check","quality_analysis","chapter_split","web_search"]"#;
    let new_default = serde_json::to_string(&crate::agent_tools::default_keys())?;
    conn.execute(
        "UPDATE agents SET enabled_tool_keys = ?1 WHERE enabled_tool_keys = ?2",
        params![new_default, old_default],
    )?;
    Ok(())
}

fn migrate_search_documents(conn: &Connection) -> AppResult<()> {
    if table_exists(conn, "story_search_embeddings")? {
        conn.execute(
            "DELETE FROM story_search_embeddings
             WHERE rowid NOT IN (SELECT id FROM story_search_documents)",
            [],
        )?;
    }

    conn.execute_batch(
        "DROP TRIGGER IF EXISTS story_search_documents_ai;
         DROP TRIGGER IF EXISTS story_search_documents_ad;
         DROP TRIGGER IF EXISTS story_search_documents_au;
         DROP TABLE IF EXISTS story_search_document_terms;
         DROP TABLE IF EXISTS story_search_documents_fts;
         DROP INDEX IF EXISTS idx_story_search_documents_source;
         DROP INDEX IF EXISTS idx_story_search_documents_chapter;
         ALTER TABLE story_search_documents RENAME TO story_search_documents_legacy;
         CREATE TABLE story_search_documents (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             project_id INTEGER NOT NULL,
             source_kind TEXT NOT NULL,
             source_id INTEGER NOT NULL,
             chapter_id INTEGER,
             chapter_no_sort INTEGER,
             stage TEXT,
             title TEXT NOT NULL,
             content TEXT NOT NULL,
             search_text TEXT NOT NULL,
             chunk_no INTEGER NOT NULL,
             chunk_start INTEGER NOT NULL,
             chunk_end INTEGER NOT NULL,
             visibility_cutoff_chapter_no INTEGER,
             source_text_hash TEXT NOT NULL,
             normalization_version TEXT NOT NULL,
             updated_at TEXT NOT NULL,
             FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
             FOREIGN KEY(chapter_id) REFERENCES chapters(id) ON DELETE CASCADE
         );",
    )?;
    conn.execute(
        "INSERT INTO story_search_documents
            (id, project_id, source_kind, source_id, chapter_id, chapter_no_sort, stage, title,
             content, search_text, chunk_no, chunk_start, chunk_end, visibility_cutoff_chapter_no,
             source_text_hash, normalization_version, updated_at)
         SELECT d.id, d.project_id, d.source_kind, d.source_id, d.chapter_id, d.chapter_no_sort, d.stage,
                d.title, d.content, d.search_text, d.chunk_no, d.chunk_start, d.chunk_end,
                d.visibility_cutoff_chapter_no, d.source_text_hash, d.normalization_version, d.updated_at
         FROM story_search_documents_legacy d
         INNER JOIN projects p ON p.id = d.project_id
         LEFT JOIN chapters c ON c.id = d.chapter_id
         WHERE d.chapter_id IS NULL OR c.project_id = d.project_id",
        [],
    )?;
    if table_exists(conn, "story_search_embeddings")? {
        conn.execute(
            "DELETE FROM story_search_embeddings
             WHERE rowid NOT IN (SELECT id FROM story_search_documents)",
            [],
        )?;
    }
    conn.execute_batch(
        "DROP TABLE story_search_documents_legacy;
         CREATE INDEX IF NOT EXISTS idx_story_search_documents_source
             ON story_search_documents(project_id, source_kind, source_id, chunk_no);
         CREATE INDEX IF NOT EXISTS idx_story_search_documents_chapter
             ON story_search_documents(project_id, chapter_no_sort, source_kind);
         CREATE TABLE story_search_document_terms (
             project_id INTEGER NOT NULL,
             document_id INTEGER NOT NULL,
             term TEXT NOT NULL,
             PRIMARY KEY(project_id, term, document_id),
             FOREIGN KEY(document_id) REFERENCES story_search_documents(id) ON DELETE CASCADE
         );
         CREATE INDEX idx_story_search_document_terms_document
             ON story_search_document_terms(document_id);
         CREATE VIRTUAL TABLE story_search_documents_fts
             USING fts5(search_text, content='story_search_documents', content_rowid='id', tokenize='trigram');
         CREATE TRIGGER story_search_documents_ai AFTER INSERT ON story_search_documents BEGIN
             INSERT INTO story_search_documents_fts(rowid, search_text) VALUES (new.id, new.search_text);
         END;
         CREATE TRIGGER story_search_documents_ad AFTER DELETE ON story_search_documents BEGIN
             INSERT INTO story_search_documents_fts(story_search_documents_fts, rowid, search_text)
             VALUES ('delete', old.id, old.search_text);
         END;
         CREATE TRIGGER story_search_documents_au AFTER UPDATE ON story_search_documents BEGIN
             INSERT INTO story_search_documents_fts(story_search_documents_fts, rowid, search_text)
             VALUES ('delete', old.id, old.search_text);
             INSERT INTO story_search_documents_fts(rowid, search_text) VALUES (new.id, new.search_text);
         END;
         INSERT INTO story_search_documents_fts(story_search_documents_fts) VALUES ('rebuild');",
    )?;
    Ok(())
}

fn migrate_search_sources(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "DROP INDEX IF EXISTS idx_story_search_sources_status;
         ALTER TABLE story_search_sources RENAME TO story_search_sources_legacy;
         CREATE TABLE story_search_sources (
             project_id INTEGER NOT NULL,
             source_kind TEXT NOT NULL,
             source_id INTEGER NOT NULL,
             chapter_id INTEGER,
             chapter_no_sort INTEGER,
             stage TEXT,
             source_artifact_id INTEGER,
             source_text_hash TEXT NOT NULL,
             normalization_version TEXT NOT NULL,
             status TEXT NOT NULL,
             error TEXT,
             indexed_at TEXT NOT NULL,
             PRIMARY KEY(project_id, source_kind, source_id),
             FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
             FOREIGN KEY(chapter_id) REFERENCES chapters(id) ON DELETE CASCADE,
             FOREIGN KEY(source_artifact_id) REFERENCES artifacts(id) ON DELETE CASCADE
         );",
    )?;
    conn.execute(
        "INSERT INTO story_search_sources
            (project_id, source_kind, source_id, chapter_id, chapter_no_sort, stage, source_artifact_id,
             source_text_hash, normalization_version, status, error, indexed_at)
         SELECT s.project_id, s.source_kind, s.source_id, s.chapter_id, s.chapter_no_sort, s.stage,
                s.source_artifact_id, s.source_text_hash, s.normalization_version, s.status, s.error, s.indexed_at
         FROM story_search_sources_legacy s
         INNER JOIN projects p ON p.id = s.project_id
         LEFT JOIN chapters c ON c.id = s.chapter_id
         LEFT JOIN artifacts a ON a.id = s.source_artifact_id
         WHERE (s.chapter_id IS NULL OR c.project_id = s.project_id)
           AND (s.source_artifact_id IS NULL OR a.project_id = s.project_id)
         ON CONFLICT(project_id, source_kind, source_id) DO UPDATE SET
             chapter_id = excluded.chapter_id,
             chapter_no_sort = excluded.chapter_no_sort,
             stage = excluded.stage,
             source_artifact_id = excluded.source_artifact_id,
             source_text_hash = excluded.source_text_hash,
             normalization_version = excluded.normalization_version,
             status = excluded.status,
             error = excluded.error,
             indexed_at = excluded.indexed_at",
        [],
    )?;
    conn.execute_batch(
        "DROP TABLE story_search_sources_legacy;
         CREATE INDEX IF NOT EXISTS idx_story_search_sources_status
             ON story_search_sources(project_id, status, chapter_no_sort);",
    )?;
    Ok(())
}

fn mark_unverified_search_sources(conn: &Connection) -> AppResult<()> {
    let vector_sql = conn
        .query_row(
            "SELECT sql FROM sqlite_master
             WHERE type = 'table' AND name = 'story_search_embeddings'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(vector_sql) = vector_sql else {
        conn.execute(
            "UPDATE story_search_sources
             SET status = 'fts_only',
                 error = '数据库迁移后无法确认向量索引；已保留全文检索'
             WHERE status = 'success'",
            [],
        )?;
        return Ok(());
    };

    let vector_sql = vector_sql.to_ascii_lowercase();
    if !vector_sql.contains("using vec0") || !vector_sql.contains("float[512]") {
        conn.execute(
            "UPDATE story_search_sources
             SET status = 'fts_only',
                 error = '数据库迁移后无法确认向量模型；已保留全文检索'
             WHERE status = 'success'",
            [],
        )?;
        return Ok(());
    }

    conn.execute(
        "UPDATE story_search_sources AS s
         SET status = 'fts_only',
             error = '数据库迁移后部分向量无法复用；已保留全文检索'
         WHERE s.status = 'success'
           AND (
               NOT EXISTS (
                   SELECT 1 FROM story_search_documents d
                   WHERE d.project_id = s.project_id
                     AND d.source_kind = s.source_kind
                     AND d.source_id = s.source_id
               )
               OR EXISTS (
                   SELECT 1
                   FROM story_search_documents d
                   LEFT JOIN story_search_embeddings e ON e.rowid = d.id
                   WHERE d.project_id = s.project_id
                     AND d.source_kind = s.source_kind
                     AND d.source_id = s.source_id
                     AND e.rowid IS NULL
               )
           )",
        [],
    )?;
    Ok(())
}

fn ensure_search_vector_extension(state: &AppState, conn: &Connection) -> AppResult<()> {
    let vector_sql = conn
        .query_row(
            "SELECT sql FROM sqlite_master
             WHERE type = 'table' AND name = 'story_search_embeddings'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if vector_sql
        .as_deref()
        .is_some_and(|sql| sql.to_ascii_lowercase().contains("using vec0"))
    {
        crate::story_search::ensure_sqlite_vec_loaded(state, conn)?;
    }
    Ok(())
}

fn normalize_duplicate_artifact_versions(conn: &Connection) -> AppResult<()> {
    let mut groups = conn.prepare(
        "SELECT project_id, chapter_id, stage
         FROM artifacts
         GROUP BY project_id, chapter_id, stage
         HAVING COUNT(*) > 1",
    )?;
    let groups = groups
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    for (project_id, chapter_id, stage) in groups {
        let mut ids_stmt = conn.prepare(
            "SELECT id FROM artifacts
             WHERE project_id = ?1 AND chapter_id IS ?2 AND stage = ?3
             ORDER BY version ASC, id ASC",
        )?;
        let ids = ids_stmt
            .query_map(params![project_id, chapter_id, stage], |row| {
                row.get::<_, i64>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for id in &ids {
            conn.execute(
                "UPDATE artifacts SET version = -id WHERE id = ?1",
                params![id],
            )?;
        }
        for (index, id) in ids.iter().enumerate() {
            conn.execute(
                "UPDATE artifacts SET version = ?1 WHERE id = ?2",
                params![index as i64 + 1, id],
            )?;
        }
    }
    Ok(())
}

fn table_exists(conn: &Connection, table: &str) -> AppResult<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![table],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

fn recover_stale_workflow_runs(state: &AppState) -> AppResult<()> {
    // 运行由进程内 tokio 任务承载；进程启动时仍处于非终态的运行必然来自上次
    // 未正常退出的进程。若不清理，get_active_agent_run 会把它们永远视为活跃，
    // 前端也会一直显示"执行中"且停止按钮无法生效。
    state.with_conn(|conn| {
        conn.execute(
            "UPDATE workflow_runs
             SET status = 'failed',
                 error = CASE
                     WHEN error IS NULL OR trim(error) = ''
                     THEN '应用重启前未完成的 Agent 运行已中止'
                     ELSE error
                 END
             WHERE status IN ('streaming', 'running', 'cancellation_requested')",
            [],
        )?;

        // 子任务状态取自事件流最后一条：只改 run 表会让界面继续停在"思考中"，
        // 点停止又会被后端以"非运行中"拒绝。统一补齐缺失的终态事件，覆盖本次
        // 恢复的运行，以及旧版本只改表、没写事件留下的历史数据。
        let mut stmt = conn.prepare(
            "SELECT r.id, r.project_id, r.chapter_id, r.status, r.error
             FROM workflow_runs r
             WHERE r.status IN ('success', 'failed', 'cancelled')
               AND NOT EXISTS (
                   SELECT 1 FROM agent_run_events e
                   WHERE e.run_id = r.id AND e.kind IN ('completed', 'failed', 'cancelled')
               )",
        )?;
        let finished = stmt
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<(i64, i64, Option<i64>, String, Option<String>)>>>()?;
        drop(stmt);

        for (run_id, project_id, chapter_id, status, error) in finished {
            let (kind, event_status) = match status.as_str() {
                "success" => ("completed", "success"),
                "cancelled" => ("cancelled", "cancelled"),
                _ => ("failed", "failed"),
            };
            let message = if status == "failed" {
                Some(
                    error
                        .filter(|value| !value.trim().is_empty())
                        .unwrap_or_else(|| "应用重启前未完成的 Agent 运行已中止".to_string()),
                )
            } else {
                None
            };
            let sequence: i64 = conn.query_row(
                "SELECT COALESCE(MAX(sequence), 0) + 1 FROM agent_run_events WHERE run_id = ?1",
                [run_id],
                |row| row.get(0),
            )?;
            // 归属字段必须与运行表一致（正常写入路径 v2_storage::insert_run_event_with_tool
            // 同样从 workflow_runs 取值）：补写的终态事件若丢掉 parent_run_id，
            // 前端会把子任务的终态事件当成主 Agent 事件，子任务行就永远停在
            // 「等待模型响应」，看起来像界面卡死。
            conn.execute(
                "INSERT INTO agent_run_events
                    (run_id, project_id, chapter_id, stage, sequence, kind, delta, status, error,
                     parent_run_id, agent_key, agent_role, task_title, created_at)
                 VALUES (?1, ?2, ?3, COALESCE((SELECT stage FROM workflow_runs WHERE id = ?1), ''),
                         ?4, ?5, '', ?6, ?7,
                         (SELECT parent_run_id FROM workflow_runs WHERE id = ?1),
                         (SELECT agent_key FROM workflow_runs WHERE id = ?1),
                         (SELECT agent_key FROM workflow_runs WHERE id = ?1),
                         (SELECT task_title FROM workflow_runs WHERE id = ?1), ?8)",
                params![
                    run_id,
                    project_id,
                    chapter_id,
                    sequence,
                    kind,
                    event_status,
                    message,
                    chrono::Utc::now().to_rfc3339()
                ],
            )?;
        }
        Ok(())
    })
}

/// 修复历史终态事件丢失的归属字段。
///
/// 旧版补写终态事件的路径没有带上 parent_run_id / agent_key / task_title，
/// 子任务的终态事件因此被前端归到主时间线，子任务行永远停在「等待模型响应」。
/// 这里按运行表回填：只处理归属为空、而运行表本身有归属的事件，主 Agent 的
/// 顶层事件（parent_run_id 天然为空）不会被误改。
fn repair_terminal_event_ownership(state: &AppState) -> AppResult<()> {
    state.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_run_events
             SET parent_run_id = (SELECT r.parent_run_id FROM workflow_runs r WHERE r.id = agent_run_events.run_id),
                 agent_key = COALESCE(agent_key, (SELECT r.agent_key FROM workflow_runs r WHERE r.id = agent_run_events.run_id)),
                 agent_role = COALESCE(agent_role, (SELECT r.agent_key FROM workflow_runs r WHERE r.id = agent_run_events.run_id)),
                 task_title = COALESCE(task_title, (SELECT r.task_title FROM workflow_runs r WHERE r.id = agent_run_events.run_id))
             WHERE kind IN ('completed', 'failed', 'cancelled')
               AND parent_run_id IS NULL
               AND EXISTS (
                   SELECT 1 FROM workflow_runs r
                   WHERE r.id = agent_run_events.run_id AND r.parent_run_id IS NOT NULL
               )",
            [],
        )?;
        Ok(())
    })
}
