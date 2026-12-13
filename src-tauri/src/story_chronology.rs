use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    future::Future,
};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{
    ai,
    db::AppState,
    error::{AppError, AppResult},
    index_jobs::{self, STORY_CHRONOLOGY_JOB},
    models::{
        DerivedIndexJob, StoryChronology, StoryChronologyEntry, StoryChronologySection,
        StoryChronologyStatus,
    },
};

const BATCH_SIZE: usize = 12;
const PROMPT: &str = include_str!("../prompts/v2/story_chronology.md");

#[derive(Debug, Serialize)]
struct Record {
    record_key: String,
    anchor: String,
    description: String,
    excerpt: String,
    source_artifact_id: i64,
    linked_event: Option<String>,
}

#[derive(Deserialize)]
struct Clues {
    clues: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct Clue {
    record_key: String,
    quote: String,
    label: Option<String>,
    date: Option<StoryDate>,
    relation: Option<Relation>,
    anchor: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
struct StoryDate {
    calendar: String,
    year: i32,
    month: Option<u8>,
    day: Option<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Relation {
    Before,
    After,
    Same,
}

impl StoryDate {
    fn start(&self) -> (i32, u8, u8) {
        (self.year, self.month.unwrap_or(0), self.day.unwrap_or(0))
    }

    fn end(&self) -> (i32, u8, u8) {
        (
            self.year,
            self.month.unwrap_or(u8::MAX),
            self.day.unwrap_or(u8::MAX),
        )
    }

    fn supported_by(&self, label: &str) -> bool {
        let Some((year, rest)) = label.split_once('年') else {
            return false;
        };
        let prefix = if self.calendar == "公历" {
            year.strip_prefix("公元")
                .or_else(|| year.strip_prefix("公历"))
                .or_else(|| year.chars().all(|c| c.is_ascii_digit()).then_some(year))
        } else if self.calendar.is_empty() {
            None
        } else {
            year.strip_prefix(&self.calendar)
        };
        if prefix.and_then(story_number) != Some(self.year) {
            return false;
        }
        let month_day = match rest.split_once('月') {
            Some((month, rest)) => {
                let Some(month) = story_number(month)
                    .and_then(|n| u8::try_from(n).ok())
                    .filter(|n| *n > 0)
                else {
                    return false;
                };
                let day = if rest.is_empty() {
                    None
                } else {
                    let Some(day) = rest
                        .strip_suffix(['日', '号'])
                        .and_then(story_number)
                        .and_then(|n| u8::try_from(n).ok())
                        .filter(|n| *n > 0)
                    else {
                        return false;
                    };
                    Some(day)
                };
                (Some(month), day)
            }
            None if rest.is_empty() => (None, None),
            None => return false,
        };
        (self.month, self.day) == month_day
    }
}

pub(crate) fn request(state: &AppState, project_id: i64) -> AppResult<Vec<DerivedIndexJob>> {
    state.get_project(project_id)?;
    state.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute("INSERT OR IGNORE INTO story_chronologies(project_id) VALUES (?1)", [project_id])?;
        index_jobs::queue_chronology_prerequisites_tx(&tx, project_id)?;
        let active = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM derived_index_jobs WHERE project_id = ?1 AND job_type = ?2 AND status IN ('pending', 'running'))",
            params![project_id, STORY_CHRONOLOGY_JOB], |row| row.get::<_, bool>(0),
        )?;
        if !active { invalidate_tx(&tx, project_id)?; }
        tx.commit()?;
        Ok(())
    })?;
    state.wake_index_worker();
    state.list_derived_index_jobs(project_id)
}

pub(crate) fn invalidate_tx(conn: &Connection, project_id: i64) -> AppResult<()> {
    if conn.execute("UPDATE story_chronologies SET revision = revision + 1, result_json = NULL WHERE project_id = ?1", [project_id])? == 0 {
        return Ok(());
    }
    let timestamp = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO derived_index_jobs (project_id, job_type, scope_key, status, attempt_count, next_attempt_at, created_at, updated_at)
         VALUES (?1, ?2, 'project', 'pending', 0, ?3, ?3, ?3)
         ON CONFLICT(project_id, job_type, scope_key) DO UPDATE SET
           status = 'pending', attempt_count = 0, next_attempt_at = excluded.next_attempt_at,
           started_at = NULL, finished_at = NULL, last_error = NULL, updated_at = excluded.updated_at",
        params![project_id, STORY_CHRONOLOGY_JOB, timestamp],
    )?;
    Ok(())
}

fn coverage(conn: &Connection, project_id: i64) -> AppResult<(usize, usize)> {
    Ok(conn.query_row(
        "SELECT COUNT(*), COUNT(s.chapter_id) FROM chapters c
         LEFT JOIN story_index_sources s ON s.chapter_id = c.id AND s.project_id = c.project_id
           AND s.source_artifact_id = c.current_artifact_id AND s.status = 'success'
         WHERE c.project_id = ?1 AND c.current_artifact_id IS NOT NULL",
        [project_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}

pub(crate) fn read(state: &AppState, project_id: i64) -> AppResult<StoryChronology> {
    state.with_conn(|conn| {
        let (approved_chapters, indexed_chapters) = coverage(conn, project_id)?;
        let row = conn.query_row(
            "SELECT c.result_json, j.status, j.last_error FROM story_chronologies c
             LEFT JOIN derived_index_jobs j ON j.project_id = c.project_id AND j.job_type = ?2 AND j.scope_key = 'project'
             WHERE c.project_id = ?1",
            params![project_id, STORY_CHRONOLOGY_JOB],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, Option<String>>(2)?)),
        ).optional()?;
        let mut result = StoryChronology { approved_chapters, indexed_chapters, ..StoryChronology::default() };
        if let Some((stored, status, error)) = row {
            result.status = match status.as_deref() {
                Some("running") => StoryChronologyStatus::Running,
                Some("failed") => StoryChronologyStatus::Failed,
                Some("succeeded") if stored.is_some() => StoryChronologyStatus::Ready,
                _ => StoryChronologyStatus::Pending,
            };
            result.error = error;
            if let Some(stored) = stored {
                result.sections = serde_json::from_str(&stored)?;
            }
        }
        Ok(result)
    })
}

struct Snapshot {
    revision: i64,
    approved_chapters: usize,
    indexed_chapters: usize,
    records: Vec<Record>,
}

fn snapshot(conn: &Connection, project_id: i64) -> AppResult<Option<Snapshot>> {
    let Some(revision) = conn
        .query_row(
            "SELECT revision FROM story_chronologies WHERE project_id = ?1",
            [project_id],
            |row| row.get(0),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let mut stmt = conn.prepare(
        "WITH current_sources AS (
           SELECT a.id, a.content FROM chapters c
           JOIN artifacts a ON a.id = c.current_artifact_id AND a.status = 'approved' AND a.stage IN ('draft', 'revision')
           JOIN story_index_sources s ON s.project_id = c.project_id AND s.chapter_id = c.id
             AND s.source_artifact_id = a.id AND s.status = 'success'
           WHERE c.project_id = ?1
         ), records AS (
           SELECT 'event:' || e.id AS record_key, e.title AS anchor, e.summary || ' ' || e.story_time AS description,
             e.source_quote, e.source_artifact_id, NULL AS linked_event
           FROM story_events e WHERE e.project_id = ?1
           UNION ALL
           SELECT 'fact:' || f.id, se.name || '：' || f.value, f.dimension || '：' || f.value,
             f.source_quote, f.source_artifact_id, 'event:' || f.event_id
           FROM story_facts f JOIN story_entities se ON se.id = f.entity_id AND se.kind = 'character'
           WHERE f.project_id = ?1
         )
         SELECT r.record_key, r.anchor, r.description, r.source_quote, r.source_artifact_id, r.linked_event, s.content
         FROM records r JOIN current_sources s ON s.id = r.source_artifact_id ORDER BY r.record_key",
    )?;
    let rows = stmt.query_map([project_id], |row| {
        let quote: String = row.get(3)?;
        let content: String = row.get(6)?;
        Ok(Record {
            record_key: row.get(0)?,
            anchor: row.get(1)?,
            description: row.get(2)?,
            excerpt: excerpt(&content, &quote),
            source_artifact_id: row.get(4)?,
            linked_event: row.get(5)?,
        })
    })?;
    let (approved_chapters, indexed_chapters) = coverage(conn, project_id)?;
    Ok(Some(Snapshot {
        revision,
        approved_chapters,
        indexed_chapters,
        records: rows.collect::<Result<_, _>>()?,
    }))
}

fn excerpt(content: &str, quote: &str) -> String {
    if quote.trim().is_empty() {
        return String::new();
    }
    let mut matches = content.match_indices(quote);
    let Some((offset, _)) = matches.next() else {
        return String::new();
    };
    if matches.next().is_some() {
        return quote.to_string();
    }
    let start = content[..offset]
        .char_indices()
        .rev()
        .nth(159)
        .map_or(0, |(index, _)| index);
    let end = offset + quote.len();
    let after = content[end..]
        .char_indices()
        .nth(160)
        .map_or(content.len(), |(index, _)| end + index);
    content[start..after].to_string()
}

fn save_result(
    state: &AppState,
    job: &DerivedIndexJob,
    revision: i64,
    sections: &[StoryChronologySection],
) -> AppResult<bool> {
    let json = serde_json::to_string(sections)?;
    state.with_conn(|conn| {
        Ok(conn.execute(
            "UPDATE story_chronologies SET result_json = ?1 WHERE project_id = ?2 AND revision = ?3
         AND EXISTS (SELECT 1 FROM derived_index_jobs WHERE id = ?4 AND status = 'running'
           AND attempt_count = ?5 AND updated_at = ?6)",
            params![
                json,
                job.project_id,
                revision,
                job.id,
                job.attempt_count,
                job.updated_at
            ],
        )? != 0)
    })
}

pub(crate) async fn run(state: &AppState, job: &DerivedIndexJob) -> AppResult<()> {
    let credentials = tokio::sync::OnceCell::new();
    run_with(state, job, |input| {
        let credentials = &credentials;
        async move {
            let (settings, api_key) = credentials
                .get_or_try_init(|| async {
                    let settings =
                        ai::deterministic_settings(state.get_ai_settings_for_agent("story_index")?);
                    let api_key = state
                        .get_api_key_for_base_url(&settings.base_url)?
                        .ok_or_else(|| {
                            AppError::Validation(
                                "请先保存资料索引所用供应商的 AI API Key".to_string(),
                            )
                        })?;
                    Ok::<_, AppError>((settings, api_key))
                })
                .await?;
            ai::complete_json_chat(settings, api_key, PROMPT, &input, 0.0).await
        }
    })
    .await
}

pub(crate) async fn run_with<Response: Future<Output = AppResult<String>>>(
    state: &AppState,
    job: &DerivedIndexJob,
    mut complete: impl FnMut(String) -> Response,
) -> AppResult<()> {
    let project_id = job.project_id;
    let Some(snapshot) = state.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let result = if index_jobs::job_claim_matches(&tx, job)? {
            snapshot(&tx, project_id)?
        } else {
            None
        };
        tx.commit()?;
        Ok(result)
    })?
    else {
        return Ok(());
    };
    if snapshot.approved_chapters != 0 && snapshot.indexed_chapters == 0 {
        return Err(AppError::Validation("没有可用的章节资料索引".into()));
    }
    let mut clues = Vec::new();
    let evidence: Vec<_> = snapshot
        .records
        .iter()
        .filter(|record| !record.excerpt.is_empty())
        .collect();
    for batch in evidence.chunks(BATCH_SIZE) {
        if !state.with_conn(|conn| index_jobs::job_claim_matches(conn, job))? {
            return Ok(());
        }
        let raw = complete(serde_json::to_string(batch)?).await?;
        clues.extend(parse_batch(&raw, batch)?);
    }
    let sections = resolve(&snapshot.records, clues);
    save_result(state, job, snapshot.revision, &sections)?;
    Ok(())
}

fn parse_batch(raw: &str, batch: &[&Record]) -> AppResult<Vec<serde_json::Value>> {
    let (Some(start), Some(end)) = (raw.find('{'), raw.rfind('}')) else {
        return Err(AppError::Validation("故事时间分析未返回 JSON 对象".into()));
    };
    let parsed: Clues = serde_json::from_str(raw.get(start..=end).unwrap_or_default())?;
    Ok(parsed
        .clues
        .into_iter()
        .filter(|clue| {
            clue.get("record_key")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|key| batch.iter().any(|record| record.record_key == key))
        })
        .collect())
}

fn story_number(text: &str) -> Option<i32> {
    if let Ok(value) = text.parse::<i32>() {
        return Some(value);
    }
    if text == "元" {
        return Some(1);
    }
    if text.is_empty() {
        return None;
    }
    let mut total = 0_i32;
    let mut group = 0_i32;
    let mut digits = 0_i32;
    for character in text.chars() {
        match character {
            '十' | '百' | '千' => {
                let unit = match character {
                    '十' => 10,
                    '百' => 100,
                    _ => 1_000,
                };
                group = group.checked_add(digits.max(1).checked_mul(unit)?)?;
                digits = 0;
            }
            '万' => {
                total =
                    total.checked_add(group.checked_add(digits)?.max(1).checked_mul(10_000)?)?;
                group = 0;
                digits = 0;
            }
            '两' => digits = digits.checked_mul(10)?.checked_add(2)?,
            '〇' => digits = digits.checked_mul(10)?,
            _ => {
                let digit = "零一二三四五六七八九"
                    .chars()
                    .position(|digit| digit == character)? as i32;
                digits = digits.checked_mul(10)?.checked_add(digit)?;
            }
        }
    }
    total.checked_add(group)?.checked_add(digits)
}

fn resolve(records: &[Record], raw_clues: Vec<serde_json::Value>) -> Vec<StoryChronologySection> {
    let keys: BTreeMap<_, _> = records
        .iter()
        .enumerate()
        .map(|(index, record)| (record.record_key.as_str(), index))
        .collect();
    let mut groups = Union::new(records.len());
    let mut entries: Vec<_> = records
        .iter()
        .map(|record| StoryChronologyEntry {
            record_key: record.record_key.clone(),
            label: None,
            before: Vec::new(),
            evidence: None,
        })
        .collect();
    let mut dates = vec![BTreeSet::<StoryDate>::new(); records.len()];
    let mut relationships = Vec::new();

    for clue in raw_clues
        .into_iter()
        .filter_map(|value| serde_json::from_value::<Clue>(value).ok())
    {
        let Some(&source) = keys.get(clue.record_key.as_str()) else {
            continue;
        };
        let record = &records[source];
        let quote = clue.quote.trim();
        if quote.is_empty() || quote.chars().count() > 300 || !record.excerpt.contains(quote) {
            continue;
        }
        let label = clue.label.as_deref().map(str::trim).filter(|label| {
            !label.is_empty() && label.chars().count() <= 64 && quote.contains(label)
        });
        if let Some(label) = label {
            entries[source]
                .label
                .get_or_insert_with(|| label.to_string());
            entries[source]
                .evidence
                .get_or_insert_with(|| quote.to_string());
            if let Some(date) = clue.date.filter(|date| date.supported_by(label)) {
                dates[source].insert(date);
            }
        }
        let Some(relation) = clue.relation else {
            continue;
        };
        let Some(anchor) = clue
            .anchor
            .as_deref()
            .map(str::trim)
            .filter(|anchor| anchor.chars().count() >= 2 && quote.contains(anchor))
        else {
            continue;
        };
        let Some(target) = unique_anchor(records, source, anchor) else {
            continue;
        };
        if matches!(relation, Relation::Same) {
            if record.linked_event.as_deref() == Some(records[target].record_key.as_str()) {
                groups.join(source, target);
                entries[source].evidence = Some(quote.to_string());
            }
            continue;
        }
        entries[source]
            .evidence
            .get_or_insert_with(|| quote.to_string());
        relationships.push(if matches!(relation, Relation::Before) {
            (source, target)
        } else {
            (target, source)
        });
    }

    let roots: Vec<_> = (0..records.len()).map(|index| groups.root(index)).collect();
    let mut members = vec![Vec::new(); records.len()];
    let mut calendar_points =
        BTreeMap::<String, BTreeMap<(i32, u8, u8), Vec<(usize, bool)>>>::new();
    let mut invalid = BTreeSet::new();
    for (index, root) in roots.iter().copied().enumerate() {
        members[root].push(index);
    }
    for (root, group) in members
        .iter()
        .enumerate()
        .filter(|(_, group)| !group.is_empty())
    {
        let mut intervals = BTreeMap::new();
        for date in group.iter().flat_map(|&index| &dates[index]) {
            let interval = intervals
                .entry(date.calendar.clone())
                .or_insert((date.start(), date.end()));
            interval.0 = interval.0.max(date.start());
            interval.1 = interval.1.min(date.end());
        }
        if intervals.values().any(|(start, end)| start > end) {
            invalid.insert(root);
        }
        if invalid.contains(&root) {
            continue;
        }
        for (calendar, (start, end)) in intervals {
            let points = calendar_points.entry(calendar).or_default();
            points.entry(start).or_default().push((root, true));
            points.entry(end).or_default().push((root, false));
        }
    }

    let mut graph = vec![BTreeSet::new(); records.len()];
    let mut sections = Union::new(records.len());
    let mut dated = BTreeSet::new();
    for points in calendar_points.into_values() {
        let mut previous: Option<usize> = None;
        let mut first_root = None;
        for endpoints in points.into_values() {
            let barrier = graph.len();
            graph.push(BTreeSet::new());
            if let Some(prior) = previous {
                graph[prior].insert(barrier);
            }
            for (root, start) in endpoints {
                dated.insert(root);
                sections.join(*first_root.get_or_insert(root), root);
                if start {
                    if let Some(prior) = previous {
                        graph[prior].insert(root);
                    }
                } else {
                    graph[root].insert(barrier);
                }
            }
            previous = Some(barrier);
        }
    }
    for &(left, right) in &relationships {
        let (source, target) = (roots[left], roots[right]);
        if !invalid.contains(&source) && !invalid.contains(&target) {
            graph[source].insert(target);
        }
    }
    let cyclic = cycle_nodes(&graph);
    invalid.extend(
        cyclic
            .iter()
            .copied()
            .filter(|&index| index < records.len()),
    );
    let mut placed = dated;
    for (left, right) in relationships {
        let (source, target) = (roots[left], roots[right]);
        if !invalid.contains(&source) && !invalid.contains(&target) {
            placed.extend([source, target]);
            sections.join(source, target);
            entries[left].before.push(records[right].record_key.clone());
        }
    }
    for group in members.iter().filter(|group| group.len() > 1) {
        let root = roots[group[0]];
        if !invalid.contains(&root) {
            placed.insert(root);
            let label = group
                .iter()
                .filter(|&&index| records[index].linked_event.is_none())
                .find_map(|&index| entries[index].label.clone());
            for &index in group {
                if entries[index].label.is_none() {
                    entries[index].label.clone_from(&label);
                }
            }
        }
    }
    let mut sorted = BTreeMap::<_, StoryChronologySection>::new();
    let mut unknown = Vec::new();
    let order = topological_order(&graph, &invalid);
    let mut entries: Vec<_> = entries.into_iter().map(Some).collect();
    let mut latest_in_section = BTreeMap::new();
    let mut latest_predecessor = vec![None; graph.len()];
    for (position, root) in order.into_iter().enumerate() {
        let mut latest = latest_predecessor[root];
        if placed.contains(&root) {
            let section_key = sections.root(root);
            let section = sorted
                .entry(section_key)
                .or_insert_with(|| StoryChronologySection {
                    ordered: true,
                    order_is_partial: false,
                    entries: Vec::new(),
                });
            if let Some(previous) = latest_in_section.insert(section_key, position) {
                section.order_is_partial |= latest != Some(previous);
            }
            latest = Some(position);
            for &index in &members[root] {
                section.entries.push(entries[index].take().unwrap());
            }
        }
        for &target in &graph[root] {
            latest_predecessor[target] = latest_predecessor[target].max(latest);
        }
    }
    for (index, entry) in entries.into_iter().enumerate() {
        if let Some(mut entry) = entry {
            if invalid.contains(&roots[index]) {
                entry.label = None;
                entry.evidence = None;
            }
            unknown.push(entry);
        }
    }
    let mut output: Vec<_> = sorted.into_values().collect();
    if !unknown.is_empty() {
        output.push(StoryChronologySection {
            ordered: false,
            order_is_partial: false,
            entries: unknown,
        });
    }
    output
}

fn unique_anchor(records: &[Record], source: usize, anchor: &str) -> Option<usize> {
    let mut exact = records
        .iter()
        .enumerate()
        .filter(|(index, record)| *index != source && record.anchor == anchor);
    if let Some((index, _)) = exact.next() {
        return exact.next().is_none().then_some(index);
    }
    let mut matches = records
        .iter()
        .enumerate()
        .filter(|(index, record)| *index != source && record.excerpt.contains(anchor));
    let (index, _) = matches.next()?;
    matches.next().is_none().then_some(index)
}

struct Union(Vec<usize>);

impl Union {
    fn new(size: usize) -> Self {
        Self((0..size).collect())
    }

    fn root(&mut self, mut index: usize) -> usize {
        while self.0[index] != index {
            self.0[index] = self.0[self.0[index]];
            index = self.0[index];
        }
        index
    }

    fn join(&mut self, left: usize, right: usize) {
        let (left, right) = (self.root(left), self.root(right));
        self.0[left.max(right)] = left.min(right);
    }
}

fn topological_order(graph: &[BTreeSet<usize>], ignored: &BTreeSet<usize>) -> Vec<usize> {
    let mut indegree = vec![0; graph.len()];
    for (_, outgoing) in graph
        .iter()
        .enumerate()
        .filter(|(index, _)| !ignored.contains(index))
    {
        for &target in outgoing {
            indegree[target] += 1;
        }
    }
    let mut queue: VecDeque<_> = indegree
        .iter()
        .enumerate()
        .filter_map(|(index, degree)| (*degree == 0 && !ignored.contains(&index)).then_some(index))
        .collect();
    let mut order = Vec::new();
    while let Some(index) = queue.pop_front() {
        order.push(index);
        for &target in &graph[index] {
            indegree[target] -= 1;
            if indegree[target] == 0 && !ignored.contains(&target) {
                queue.push_back(target);
            }
        }
    }
    order
}

fn cycle_nodes(graph: &[BTreeSet<usize>]) -> BTreeSet<usize> {
    let mut visited = vec![false; graph.len()];
    let mut finished = Vec::new();
    let mut reverse = vec![Vec::new(); graph.len()];
    for (source, targets) in graph.iter().enumerate() {
        for &target in targets {
            reverse[target].push(source);
        }
    }
    for root in 0..graph.len() {
        if visited[root] {
            continue;
        }
        let mut stack = vec![(root, false)];
        while let Some((index, expanded)) = stack.pop() {
            if expanded {
                finished.push(index);
            } else if !std::mem::replace(&mut visited[index], true) {
                stack.push((index, true));
                stack.extend(graph[index].iter().map(|&target| (target, false)));
            }
        }
    }
    visited.fill(false);
    let mut cycles = BTreeSet::new();
    for root in finished.into_iter().rev() {
        if visited[root] {
            continue;
        }
        let mut component = Vec::new();
        let mut stack = vec![root];
        while let Some(index) = stack.pop() {
            if !std::mem::replace(&mut visited[index], true) {
                component.push(index);
                stack.extend(reverse[index].iter().copied());
            }
        }
        if component.len() > 1 || graph[root].contains(&root) {
            cycles.extend(component);
        }
    }
    cycles
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(key: &str, anchor: &str, excerpt: &str) -> Record {
        Record {
            record_key: key.into(),
            anchor: anchor.into(),
            description: String::new(),
            excerpt: excerpt.into(),
            source_artifact_id: 1,
            linked_event: None,
        }
    }

    #[test]
    fn joins_cross_chapter_relations_but_keeps_unsupported_times_out() {
        let records = vec![
            record("event:1", "入城", "他走进城中。"),
            record("event:2", "拜师", "入城三日前，他已经拜师。"),
            record("event:3", "夜谈", "当夜，他们长谈。"),
        ];
        let clues = serde_json::from_str::<Clues>(r#"{"clues":[
            {"record_key":"event:2","label":"入城三日前","quote":"入城三日前，他已经拜师。","relation":"before","anchor":"入城"},
            {"record_key":"event:3","label":"当夜","quote":"当夜，他们长谈。"},
            {"record_key":"event:3","quote":"不在原文中","relation":"before","anchor":"拜师"}
        ]}"#).unwrap();
        let sections = resolve(&records, clues.clues);
        assert_eq!(sections.len(), 2);
        assert!(sections[0].ordered);
        assert_eq!(
            sections[0]
                .entries
                .iter()
                .map(|entry| entry.record_key.as_str())
                .collect::<Vec<_>>(),
            ["event:2", "event:1"]
        );
        assert_eq!(sections[1].entries[0].record_key, "event:3");
        assert!(!sections[1].ordered);
    }

    #[test]
    fn dates_compare_only_within_a_calendar_and_cycles_do_not_poison_other_groups() {
        let records = vec![
            record("event:1", "醒来", "景元二年醒来。"),
            record("event:2", "结契", "景元元年结契。"),
            record("event:3", "搬家", "永安三年搬家。"),
            record("event:4", "开门", "开门在闭门前。闭门在开门前。"),
            record("event:5", "闭门", "闭门在开门前。"),
        ];
        let clues = serde_json::from_str::<Clues>(r#"{"clues":[
            {"record_key":"event:1","quote":"景元二年醒来。","label":"景元二年","date":{"calendar":"景元","year":2}},
            {"record_key":"event:2","quote":"景元元年结契。","label":"景元元年","date":{"calendar":"景元","year":1}},
            {"record_key":"event:3","quote":"永安三年搬家。","label":"永安三年","date":{"calendar":"永安","year":3}},
            {"record_key":"event:4","quote":"开门在闭门前。","relation":"before","anchor":"闭门"},
            {"record_key":"event:5","quote":"闭门在开门前。","relation":"before","anchor":"开门"}
        ]}"#).unwrap();
        let sections = resolve(&records, clues.clues);
        assert_eq!(sections.len(), 3);
        assert_eq!(sections[0].entries[0].record_key, "event:2");
        assert_eq!(sections[0].entries[1].record_key, "event:1");
        assert_eq!(
            serde_json::to_value(&sections[0]).unwrap()["order_is_partial"],
            false
        );
        assert_eq!(sections[1].entries[0].record_key, "event:3");
        assert_eq!(
            sections[2]
                .entries
                .iter()
                .map(|entry| entry.record_key.as_str())
                .collect::<Vec<_>>(),
            ["event:4", "event:5"]
        );
    }

    #[test]
    fn after_clues_describe_the_same_direction_as_the_display_order() {
        let records = vec![
            record("event:1", "拜师", "入城三日后，他才拜师。"),
            record("event:2", "入城", "他走进城中。"),
        ];
        let clues = serde_json::from_str::<Clues>(r#"{"clues":[
            {"record_key":"event:1","quote":"入城三日后，他才拜师。","relation":"after","anchor":"入城"}
        ]}"#).unwrap();
        let sections = resolve(&records, clues.clues);
        assert_eq!(sections[0].entries[0].record_key, "event:2");
        assert_eq!(sections[0].entries[0].before, ["event:1"]);
        assert_eq!(sections[0].entries[1].record_key, "event:1");
        assert!(sections[0].entries[1].before.is_empty());
    }

    #[test]
    fn a_year_and_a_month_in_that_year_do_not_establish_a_total_order() {
        let records = vec![
            record("event:1", "拜师", "景元二年，他拜师。"),
            record("event:2", "入城", "景元二年六月，他入城。"),
            record("event:3", "离乡", "景元元年，他离乡。"),
        ];
        let clues = serde_json::from_str::<Clues>(r#"{"clues":[
            {"record_key":"event:1","quote":"景元二年，他拜师。","label":"景元二年","date":{"calendar":"景元","year":2}},
            {"record_key":"event:2","quote":"景元二年六月，他入城。","label":"景元二年六月","date":{"calendar":"景元","year":2,"month":6}},
            {"record_key":"event:3","quote":"景元元年，他离乡。","label":"景元元年","date":{"calendar":"景元","year":1}}
        ]}"#).unwrap();
        let sections = resolve(&records, clues.clues);
        assert_eq!(
            serde_json::to_value(&sections[0]).unwrap()["order_is_partial"],
            true
        );
        assert_eq!(sections[0].entries[0].record_key, "event:3");
        assert_eq!(sections[0].entries.len(), 3);
    }

    #[test]
    fn old_cached_sections_do_not_claim_a_fully_known_order() {
        let section: StoryChronologySection =
            serde_json::from_str(r#"{"ordered":true,"entries":[]}"#).unwrap();
        assert!(section.ordered);
        assert!(section.order_is_partial);
    }

    #[test]
    fn a_linked_fact_needs_explicit_evidence_to_inherit_time() {
        let mut records = vec![
            record("event:1", "入城", "景元元年，陆烬入城。"),
            record("fact:1", "陆烬：受伤", "陆烬入城时，被飞箭射伤。"),
            record("fact:2", "陆烬：痊愈", "陆烬后来伤势痊愈。"),
        ];
        records[1].linked_event = Some("event:1".into());
        records[2].linked_event = Some("event:1".into());
        let clues = serde_json::from_str::<Clues>(r#"{"clues":[
            {"record_key":"event:1","quote":"景元元年，陆烬入城。","label":"景元元年","date":{"calendar":"景元","year":1}},
            {"record_key":"fact:1","quote":"陆烬入城时，被飞箭射伤。","relation":"same","anchor":"入城"},
            {"record_key":"fact:2","quote":"陆烬后来伤势痊愈。","relation":"same","anchor":"入城"}
        ]}"#).unwrap();
        let sections = resolve(&records, clues.clues);
        assert_eq!(sections[0].entries[1].label.as_deref(), Some("景元元年"));
        assert_eq!(sections[1].entries[0].record_key, "fact:2");
        assert!(!sections[1].ordered);
    }

    #[test]
    fn an_ambiguous_anchor_and_a_misparsed_year_do_not_place_records() {
        let records = vec![
            record("event:1", "入城", "陆烬入城。"),
            record("event:2", "入城", "小队入城。"),
            record("event:3", "拜师", "入城前三日拜师。"),
            record("event:4", "搬家", "景元三年搬家。"),
        ];
        let clues = serde_json::from_str::<Clues>(r#"{"clues":[
            {"record_key":"event:3","quote":"入城前三日拜师。","label":"入城前三日","relation":"before","anchor":"入城"},
            {"record_key":"event:4","quote":"景元三年搬家。","label":"景元三年","date":{"calendar":"景元","year":1}}
        ]}"#).unwrap();
        let sections = resolve(&records, clues.clues);
        assert_eq!(sections.len(), 1);
        assert!(!sections[0].ordered);
        assert_eq!(sections[0].entries.len(), 4);
    }
}
