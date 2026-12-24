use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use super::types::ToolExecutionResult;

pub const MEMORY_DB_FILENAME: &str = "agent_memory.db";
const DEFAULT_SEARCH_LIMIT: usize = 8;
const MAX_SEARCH_LIMIT: usize = 50;
const MAX_SNIPPET_CHARS: usize = 240;
const MAX_PROJECT_NOTES_BLOCK_CHARS: usize = 6_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedMessageInput {
    pub session_id: String,
    pub message_id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchHit {
    pub session_id: String,
    pub message_id: String,
    pub role: String,
    pub snippet: String,
    pub score: f64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNote {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub content: String,
    pub updated_at: i64,
}

pub struct MemoryStore {
    conn: Connection,
    has_fts5: bool,
}

pub fn memory_db_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(MEMORY_DB_FILENAME)
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl MemoryStore {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create memory storage directory: {e}"))?;
        }
        let conn = Connection::open(db_path)
            .map_err(|e| format!("Failed to open memory database: {e}"))?;
        let mut store = Self {
            conn,
            has_fts5: false,
        };
        store.init_schema()?;
        Ok(store)
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory()
            .map_err(|e| format!("Failed to open in-memory memory database: {e}"))?;
        let mut store = Self {
            conn,
            has_fts5: false,
        };
        store.init_schema()?;
        Ok(store)
    }

    pub fn has_fts5(&self) -> bool {
        self.has_fts5
    }

    fn init_schema(&mut self) -> Result<(), String> {
        self.conn
            .execute_batch(
                "
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                PRAGMA busy_timeout = 5000;
                CREATE TABLE IF NOT EXISTS indexed_messages (
                    session_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (session_id, message_id)
                );
                CREATE INDEX IF NOT EXISTS idx_indexed_messages_session
                    ON indexed_messages (session_id);
                CREATE TABLE IF NOT EXISTS project_notes (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    content TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_project_notes_project
                    ON project_notes (project_id, updated_at DESC);
                ",
            )
            .map_err(|e| format!("Failed to initialize memory schema: {e}"))?;

        let fts_ok = self
            .conn
            .execute_batch(
                "CREATE VIRTUAL TABLE IF NOT EXISTS indexed_messages_fts
                 USING fts5(session_id UNINDEXED, message_id UNINDEXED, role UNINDEXED, content);",
            )
            .is_ok();
        self.has_fts5 = fts_ok;
        if fts_ok {
            self.backfill_fts()?;
        }
        Ok(())
    }

    /// Rebuilds the FTS index from the base table when they disagree.
    ///
    /// The virtual table can be missing or partial even though the base table is
    /// fine: a failed `CREATE VIRTUAL TABLE` on a locked DB, or rows written
    /// while `has_fts5` was false. Without this those messages are unsearchable
    /// forever.
    fn backfill_fts(&self) -> Result<(), String> {
        let base: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM indexed_messages", [], |r| r.get(0))
            .map_err(|e| format!("Failed to count indexed messages: {e}"))?;
        let indexed: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM indexed_messages_fts", [], |r| r.get(0))
            .map_err(|e| format!("Failed to count FTS rows: {e}"))?;
        if base == indexed {
            return Ok(());
        }
        self.conn
            .execute_batch(
                "INSERT INTO indexed_messages_fts (session_id, message_id, role, content)
                 SELECT session_id, message_id, role, content
                 FROM indexed_messages
                 WHERE NOT EXISTS (
                   SELECT 1 FROM indexed_messages_fts f
                   WHERE f.session_id = indexed_messages.session_id
                     AND f.message_id = indexed_messages.message_id
                 );",
            )
            .map_err(|e| format!("Failed to backfill FTS index: {e}"))?;
        Ok(())
    }

    pub fn index_messages(&self, messages: &[IndexedMessageInput]) -> Result<usize, String> {
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|e| format!("Failed to begin memory transaction: {e}"))?;
        let mut count = 0usize;
        for msg in messages {
            let sid = msg.session_id.trim();
            let mid = msg.message_id.trim();
            if sid.is_empty() || mid.is_empty() || msg.content.trim().is_empty() {
                continue;
            }
            let created_at = if msg.created_at > 0 {
                msg.created_at
            } else {
                now_millis()
            };
            tx.execute(
                "INSERT INTO indexed_messages (session_id, message_id, role, content, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(session_id, message_id) DO UPDATE SET
                   role = excluded.role,
                   content = excluded.content,
                   created_at = excluded.created_at",
                params![sid, mid, msg.role.trim(), msg.content, created_at],
            )
            .map_err(|e| format!("Failed to index message: {e}"))?;

            if self.has_fts5 {
                let _ = tx.execute(
                    "DELETE FROM indexed_messages_fts WHERE session_id = ?1 AND message_id = ?2",
                    params![sid, mid],
                );
                tx.execute(
                    "INSERT INTO indexed_messages_fts (session_id, message_id, role, content)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![sid, mid, msg.role.trim(), msg.content],
                )
                .map_err(|e| format!("Failed to update FTS5 index: {e}"))?;
            }
            count += 1;
        }
        tx.commit()
            .map_err(|e| format!("Failed to commit memory index: {e}"))?;
        Ok(count)
    }

    pub fn search(
        &self,
        query: &str,
        session_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<MemorySearchHit>, String> {
        let clamped_limit = limit.clamp(1, MAX_SEARCH_LIMIT);
        let tokens = tokenize_query(query);
        if tokens.is_empty() {
            return Ok(vec![]);
        }
        let sid_filter = session_id.map(str::trim).filter(|s| !s.is_empty());

        if self.has_fts5 {
            match self.search_fts5(&tokens, sid_filter, clamped_limit) {
                Ok(hits) if !hits.is_empty() => return Ok(hits),
                // Empty FTS results can mean an index/base desync rather than a
                // genuine miss, so the substring fallback still gets a turn.
                _ => {}
            }
        }
        self.search_bm25_fallback(&tokens, sid_filter, clamped_limit)
    }

    fn search_fts5(
        &self,
        tokens: &[String],
        session_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<MemorySearchHit>, String> {
        let fts_query = tokens
            .iter()
            .map(|t| format!("\"{}\"*", t.replace('"', "")))
            .collect::<Vec<_>>()
            .join(" OR ");

        let mut hits = Vec::new();
        if let Some(sid) = session_id {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT m.session_id, m.message_id, m.role, m.content, m.created_at, bm25(indexed_messages_fts) AS rank
                     FROM indexed_messages_fts
                     JOIN indexed_messages m
                       ON m.session_id = indexed_messages_fts.session_id
                      AND m.message_id = indexed_messages_fts.message_id
                     WHERE indexed_messages_fts MATCH ?1 AND m.session_id = ?2
                     ORDER BY rank ASC, m.created_at DESC
                     LIMIT ?3",
                )
                .map_err(|e| format!("FTS5 prepare failed: {e}"))?;
            let rows = stmt
                .query_map(params![fts_query, sid, limit as i64], |row| {
                    let content: String = row.get(3)?;
                    let raw_rank: f64 = row.get(5)?;
                    Ok(MemorySearchHit {
                        session_id: row.get(0)?,
                        message_id: row.get(1)?,
                        role: row.get(2)?,
                        snippet: make_snippet(&content, tokens),
                        // SQLite bm25() returns negative scores where more negative is better.
                        score: -raw_rank,
                        created_at: row.get(4)?,
                    })
                })
                .map_err(|e| format!("FTS5 query failed: {e}"))?;
            for row in rows.flatten() {
                hits.push(row);
            }
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT m.session_id, m.message_id, m.role, m.content, m.created_at, bm25(indexed_messages_fts) AS rank
                     FROM indexed_messages_fts
                     JOIN indexed_messages m
                       ON m.session_id = indexed_messages_fts.session_id
                      AND m.message_id = indexed_messages_fts.message_id
                     WHERE indexed_messages_fts MATCH ?1
                     ORDER BY rank ASC, m.created_at DESC
                     LIMIT ?2",
                )
                .map_err(|e| format!("FTS5 prepare failed: {e}"))?;
            let rows = stmt
                .query_map(params![fts_query, limit as i64], |row| {
                    let content: String = row.get(3)?;
                    let raw_rank: f64 = row.get(5)?;
                    Ok(MemorySearchHit {
                        session_id: row.get(0)?,
                        message_id: row.get(1)?,
                        role: row.get(2)?,
                        snippet: make_snippet(&content, tokens),
                        score: -raw_rank,
                        created_at: row.get(4)?,
                    })
                })
                .map_err(|e| format!("FTS5 query failed: {e}"))?;
            for row in rows.flatten() {
                hits.push(row);
            }
        }
        Ok(hits)
    }

    fn search_bm25_fallback(
        &self,
        tokens: &[String],
        session_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<MemorySearchHit>, String> {
        let mut docs: Vec<(String, String, String, String, i64)> = Vec::new();
        if let Some(sid) = session_id {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT session_id, message_id, role, content, created_at
                     FROM indexed_messages WHERE session_id = ?1",
                )
                .map_err(|e| format!("Memory search query failed: {e}"))?;
            let rows = stmt
                .query_map(params![sid], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                })
                .map_err(|e| format!("Memory search query failed: {e}"))?;
            for row in rows.flatten() {
                docs.push(row);
            }
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT session_id, message_id, role, content, created_at
                     FROM indexed_messages",
                )
                .map_err(|e| format!("Memory search query failed: {e}"))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                })
                .map_err(|e| format!("Memory search query failed: {e}"))?;
            for row in rows.flatten() {
                docs.push(row);
            }
        }

        let mut hits = score_docs_bm25(docs, tokens);
        hits.truncate(limit);
        Ok(hits)
    }

    pub fn list_notes(&self, project_id: Option<&str>) -> Result<Vec<ProjectNote>, String> {
        let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
        let mut notes = Vec::new();
        if let Some(project) = pid {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT id, project_id, title, content, updated_at
                     FROM project_notes WHERE project_id = ?1
                     ORDER BY updated_at DESC",
                )
                .map_err(|e| format!("Failed to list project notes: {e}"))?;
            let rows = stmt
                .query_map(params![project], |row| {
                    Ok(ProjectNote {
                        id: row.get(0)?,
                        project_id: row.get(1)?,
                        title: row.get(2)?,
                        content: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                })
                .map_err(|e| format!("Failed to list project notes: {e}"))?;
            for row in rows.flatten() {
                notes.push(row);
            }
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT id, project_id, title, content, updated_at
                     FROM project_notes
                     ORDER BY updated_at DESC",
                )
                .map_err(|e| format!("Failed to list project notes: {e}"))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(ProjectNote {
                        id: row.get(0)?,
                        project_id: row.get(1)?,
                        title: row.get(2)?,
                        content: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                })
                .map_err(|e| format!("Failed to list project notes: {e}"))?;
            for row in rows.flatten() {
                notes.push(row);
            }
        }
        Ok(notes)
    }

    pub fn save_note(
        &self,
        project_id: &str,
        id: Option<&str>,
        title: &str,
        content: &str,
    ) -> Result<ProjectNote, String> {
        let pid = project_id.trim();
        let clean_title = title.trim();
        if pid.is_empty() {
            return Err("project_id is required.".to_string());
        }
        if clean_title.is_empty() {
            return Err("Note title is required.".to_string());
        }
        let note_id = id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let updated_at = now_millis();

        self.conn
            .execute(
                "INSERT INTO project_notes (id, project_id, title, content, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET
                   project_id = excluded.project_id,
                   title = excluded.title,
                   content = excluded.content,
                   updated_at = excluded.updated_at",
                params![note_id, pid, clean_title, content, updated_at],
            )
            .map_err(|e| format!("Failed to save project note: {e}"))?;
        self.sync_note_index(&note_id, pid, clean_title, content);

        let saved: Option<ProjectNote> = self
            .conn
            .query_row(
                "SELECT id, project_id, title, content, updated_at FROM project_notes WHERE id = ?1",
                params![note_id],
                |row| {
                    Ok(ProjectNote {
                        id: row.get(0)?,
                        project_id: row.get(1)?,
                        title: row.get(2)?,
                        content: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("Failed to load saved note: {e}"))?;

        saved.ok_or_else(|| "Failed to retrieve saved note.".to_string())
    }

    /// Mirrors a note into the search index so `memory_search` can find notes,
    /// which are the only memory the user can author directly. Best-effort: a
    /// note must save even if the index is unavailable.
    fn sync_note_index(&self, note_id: &str, project_id: &str, title: &str, content: &str) {
        let sid = format!("note:{project_id}");
        let body = format!("{title}\n{content}");
        let _ = self.conn.execute(
            "INSERT INTO indexed_messages (session_id, message_id, role, content, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id, message_id) DO UPDATE SET
               content = excluded.content,
               created_at = excluded.created_at",
            params![sid, note_id, "note", body, now_millis()],
        );
        if !self.has_fts5 {
            return;
        }
        let _ = self.conn.execute(
            "DELETE FROM indexed_messages_fts WHERE session_id = ?1 AND message_id = ?2",
            params![sid, note_id],
        );
        let _ = self.conn.execute(
            "INSERT INTO indexed_messages_fts (session_id, message_id, role, content)
             VALUES (?1, ?2, ?3, ?4)",
            params![sid, note_id, "note", body],
        );
    }

    pub fn delete_note(&self, id: &str) -> Result<bool, String> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let deleted = self
            .conn
            .execute("DELETE FROM project_notes WHERE id = ?1", params![trimmed])
            .map_err(|e| format!("Failed to delete project note: {e}"))?;
        if deleted > 0 {
            let _ = self.conn.execute(
                "DELETE FROM indexed_messages WHERE message_id = ?1 AND role = 'note'",
                params![trimmed],
            );
            if self.has_fts5 {
                let _ = self.conn.execute(
                    "DELETE FROM indexed_messages_fts WHERE message_id = ?1 AND role = 'note'",
                    params![trimmed],
                );
            }
        }
        Ok(deleted > 0)
    }
}

/// Indexes one completed turn into local memory.
///
/// Nothing else writes to `indexed_messages`, so without this call the FTS5
/// table stays empty and `memory_search` can only ever return no matches.
pub fn index_turn(
    app_data_dir: &Path,
    session_id: &str,
    user_message_id: &str,
    user_text: &str,
    assistant_text: &str,
) {
    let sid = session_id.trim();
    let mid = user_message_id.trim();
    if sid.is_empty() || mid.is_empty() {
        return;
    }
    let now = now_millis();
    let mut batch = Vec::with_capacity(2);
    if !user_text.trim().is_empty() {
        batch.push(IndexedMessageInput {
            session_id: sid.to_string(),
            message_id: mid.to_string(),
            role: "user".to_string(),
            content: user_text.to_string(),
            created_at: now,
        });
    }
    if !assistant_text.trim().is_empty() {
        batch.push(IndexedMessageInput {
            session_id: sid.to_string(),
            message_id: format!("{mid}:assistant"),
            role: "assistant".to_string(),
            content: assistant_text.to_string(),
            created_at: now,
        });
    }
    if batch.is_empty() {
        return;
    }
    let db_path = memory_db_path(app_data_dir);
    let Ok(store) = MemoryStore::open(&db_path) else {
        return;
    };
    // Indexing is best-effort: a locked or corrupt memory DB must never fail a turn.
    let _ = store.index_messages(&batch);
}

pub fn format_project_notes_block(app_data_dir: &Path, project_id: &str) -> Option<String> {
    let pid = project_id.trim();
    if pid.is_empty() {
        return None;
    }
    let db_path = memory_db_path(app_data_dir);
    if !db_path.is_file() {
        return None;
    }
    let store = MemoryStore::open(&db_path).ok()?;
    let notes = store.list_notes(Some(pid)).ok()?;
    render_project_notes_block(&notes)
}

pub fn render_project_notes_block(notes: &[ProjectNote]) -> Option<String> {
    if notes.is_empty() {
        return None;
    }
    let mut out = String::new();
    for note in notes {
        let body = note.content.trim();
        if body.is_empty() {
            continue;
        }
        let section = format!("### {}\n{}", note.title.trim(), body);
        if !out.is_empty() && out.len() + section.len() + 2 > MAX_PROJECT_NOTES_BLOCK_CHARS {
            out.push_str("\n\n[Additional project notes omitted]");
            break;
        }
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(&section);
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

pub fn execute_memory_search(app_data_dir: &Path, args: &Value) -> ToolExecutionResult {
    let query = args
        .get("query")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if query.is_empty() {
        return ToolExecutionResult {
            text: "Missing `query` parameter for memory_search.".to_string(),
            is_error: true,
            ..Default::default()
        };
    }
    let session_id = args
        .get("session_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_SEARCH_LIMIT as u64) as usize;

    let db_path = memory_db_path(app_data_dir);
    let store = match MemoryStore::open(&db_path) {
        Ok(s) => s,
        Err(e) => {
            return ToolExecutionResult {
                text: e,
                is_error: true,
                ..Default::default()
            };
        }
    };
    match store.search(query, session_id, limit) {
        Ok(hits) if hits.is_empty() => ToolExecutionResult {
            text: format!("No indexed memory matches found for \"{query}\"."),
            is_error: false,
            ..Default::default()
        },
        Ok(hits) => {
            let lines: Vec<String> = hits
                .iter()
                .map(|h| {
                    format!(
                        "[session:{} msg:{} role:{} score:{:.2}] {}",
                        h.session_id, h.message_id, h.role, h.score, h.snippet
                    )
                })
                .collect();
            ToolExecutionResult {
                text: lines.join("\n"),
                is_error: false,
                ui_summary: Some(format!("{} memory match(es)", hits.len())),
                ..Default::default()
            }
        }
        Err(e) => ToolExecutionResult {
            text: e,
            is_error: true,
            ..Default::default()
        },
    }
}

fn tokenize_query(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in text.split(|c: char| !c.is_alphanumeric() && c != '_') {
        let lower = part.trim().to_lowercase();
        // Keep single characters: CJK glyphs are single tokens, and dropping
        // them makes those queries match nothing at all.
        if !lower.is_empty() && !out.contains(&lower) {
            out.push(lower);
        }
    }
    out
}

fn score_docs_bm25(
    docs: Vec<(String, String, String, String, i64)>,
    tokens: &[String],
) -> Vec<MemorySearchHit> {
    if docs.is_empty() || tokens.is_empty() {
        return vec![];
    }
    let n = docs.len() as f64;
    let doc_tokens: Vec<Vec<String>> = docs
        .iter()
        .map(|(_, _, _, content, _)| {
            content
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_lowercase())
                .collect()
        })
        .collect();
    let avgdl = (doc_tokens.iter().map(|t| t.len()).sum::<usize>() as f64 / n).max(1.0);

    // Exact token equality, not substring: "cat" must not match "category".
    let matches = |doc: &[String], needle: &str| doc.iter().filter(|w| w.as_str() == needle).count();

    let mut df: HashMap<&str, usize> = HashMap::new();
    for t in tokens {
        let count = doc_tokens
            .iter()
            .filter(|dt| matches(dt, t.as_str()) > 0)
            .count();
        df.insert(t.as_str(), count);
    }

    let k1 = 1.5;
    let b = 0.75;
    let mut scored = Vec::new();
    for ((sid, mid, role, content, created_at), dt) in docs.into_iter().zip(doc_tokens.iter()) {
        let dl = dt.len() as f64;
        let mut score = 0.0;
        for t in tokens {
            let tf = matches(dt, t.as_str()) as f64;
            if tf == 0.0 {
                continue;
            }
            let doc_freq = *df.get(t.as_str()).unwrap_or(&0) as f64;
            let idf = ((n - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0).ln();
            score += idf * ((tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * dl / avgdl)));
        }
        if score > 0.0 {
            scored.push(MemorySearchHit {
                session_id: sid,
                message_id: mid,
                role,
                snippet: make_snippet(&content, tokens),
                score,
                created_at,
            });
        }
    }
    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.created_at.cmp(&a.created_at))
    });
    scored
}

fn make_snippet(content: &str, tokens: &[String]) -> String {
    let compact = content.replace('\n', " ");
    // Lowercasing is not byte-length-preserving (e.g. "İ" expands), so the
    // offset found in `lower` is mapped back by char count, not byte index.
    let lower = compact.to_lowercase();
    let match_char = tokens
        .iter()
        .filter_map(|t| {
            let byte = lower.find(t.as_str())?;
            Some(lower[..byte].chars().count())
        })
        .min()
        .unwrap_or(0);

    let skip = match_char.saturating_sub(60);
    let mut start_byte = 0usize;
    let mut seen = 0usize;
    for (i, _) in compact.char_indices() {
        if seen == skip {
            start_byte = i;
            break;
        }
        seen += 1;
    }
    let slice = &compact[start_byte..];
    let mut chars = slice.chars();
    let body: String = chars.by_ref().take(MAX_SNIPPET_CHARS).collect();
    let prefix = if start_byte > 0 { "..." } else { "" };
    let suffix = if chars.next().is_some() { "..." } else { "" };
    format!("{prefix}{}{suffix}", body.trim())
}

fn open_app_memory(app: &AppHandle) -> Result<MemoryStore, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    MemoryStore::open(&memory_db_path(&data_dir))
}

#[tauri::command]
pub async fn memory_search(
    app: AppHandle,
    query: String,
    session_id: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<MemorySearchHit>, String> {
    tokio::task::spawn_blocking(move || {
        let store = open_app_memory(&app)?;
        store.search(
            &query,
            session_id.as_deref(),
            limit.unwrap_or(DEFAULT_SEARCH_LIMIT),
        )
    })
    .await
    .map_err(|e| format!("Memory search task failed: {e}"))?
}

#[tauri::command]
pub async fn memory_list_notes(
    app: AppHandle,
    project_id: Option<String>,
) -> Result<Vec<ProjectNote>, String> {
    tokio::task::spawn_blocking(move || {
        let store = open_app_memory(&app)?;
        store.list_notes(project_id.as_deref())
    })
    .await
    .map_err(|e| format!("Memory list notes task failed: {e}"))?
}

#[tauri::command]
pub async fn memory_save_note(
    app: AppHandle,
    project_id: String,
    id: Option<String>,
    title: String,
    content: String,
) -> Result<ProjectNote, String> {
    tokio::task::spawn_blocking(move || {
        let store = open_app_memory(&app)?;
        store.save_note(&project_id, id.as_deref(), &title, &content)
    })
    .await
    .map_err(|e| format!("Memory save note task failed: {e}"))?
}

#[tauri::command]
pub async fn memory_delete_note(app: AppHandle, id: String) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        let store = open_app_memory(&app)?;
        store.delete_note(&id)
    })
    .await
    .map_err(|e| format!("Memory delete note task failed: {e}"))?
}

#[tauri::command]
pub async fn memory_index_messages(
    app: AppHandle,
    messages: Vec<IndexedMessageInput>,
) -> Result<usize, String> {
    tokio::task::spawn_blocking(move || {
        let store = open_app_memory(&app)?;
        store.index_messages(&messages)
    })
    .await
    .map_err(|e| format!("Memory index task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indexes_and_ranks_search_results() {
        let store = MemoryStore::open_in_memory().unwrap();
        let indexed = store
            .index_messages(&[
                IndexedMessageInput {
                    session_id: "s1".to_string(),
                    message_id: "m1".to_string(),
                    role: "user".to_string(),
                    content: "We decided to use SQLite WAL mode for local persistence.".to_string(),
                    created_at: 100,
                },
                IndexedMessageInput {
                    session_id: "s1".to_string(),
                    message_id: "m2".to_string(),
                    role: "assistant".to_string(),
                    content: "Configured SQLite WAL mode and busy_timeout in storage.rs. SQLite handles concurrent reads.".to_string(),
                    created_at: 200,
                },
                IndexedMessageInput {
                    session_id: "s2".to_string(),
                    message_id: "m3".to_string(),
                    role: "user".to_string(),
                    content: "Unrelated note about React CSS layout.".to_string(),
                    created_at: 300,
                },
            ])
            .unwrap();
        assert_eq!(indexed, 3);

        let hits = store.search("SQLite WAL", None, 10).unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].message_id, "m2");

        let scoped = store.search("SQLite", Some("s2"), 10).unwrap();
        assert!(scoped.is_empty());

        // Re-indexing updates existing row without duplicating.
        store
            .index_messages(&[IndexedMessageInput {
                session_id: "s1".to_string(),
                message_id: "m1".to_string(),
                role: "user".to_string(),
                content: "Updated decision: Postgres migration deferred.".to_string(),
                created_at: 150,
            }])
            .unwrap();
        let after = store.search("Postgres", None, 10).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].message_id, "m1");
    }

    #[test]
    fn bm25_fallback_scores_relevant_docs_higher() {
        let docs = vec![
            ("s1".into(), "a".into(), "user".into(), "rust async tokio runtime".into(), 1),
            ("s1".into(), "b".into(), "user".into(), "rust rust rust compiler".into(), 2),
            ("s1".into(), "c".into(), "user".into(), "python pandas dataframe".into(), 3),
        ];
        let hits = score_docs_bm25(docs, &["rust".into()]);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].message_id, "b");
        assert!(hits[0].score > hits[1].score);
    }

    #[test]
    fn note_crud_and_prompt_block_formatting() {
        let store = MemoryStore::open_in_memory().unwrap();
        assert!(store.list_notes(Some("p1")).unwrap().is_empty());

        let created = store
            .save_note("p1", None, "Build Target", "Always compile with cargo check.")
            .unwrap();
        assert_eq!(created.project_id, "p1");
        assert_eq!(created.title, "Build Target");

        let updated = store
            .save_note("p1", Some(&created.id), "Build Rules", "Run cargo test and check.")
            .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.title, "Build Rules");

        let notes = store.list_notes(Some("p1")).unwrap();
        assert_eq!(notes.len(), 1);

        let block = render_project_notes_block(&notes).unwrap();
        assert!(block.contains("### Build Rules"));
        assert!(block.contains("Run cargo test and check."));

        assert!(store.delete_note(&created.id).unwrap());
        assert!(!store.delete_note(&created.id).unwrap());
        assert!(store.list_notes(Some("p1")).unwrap().is_empty());
        assert!(render_project_notes_block(&[]).is_none());
    }

    #[test]
    fn bm25_fallback_matches_whole_tokens_only() {
        let docs = vec![
            ("s1".into(), "a".into(), "user".into(), "the category is empty".into(), 1),
            ("s1".into(), "b".into(), "user".into(), "a cat sat here".into(), 2),
        ];
        let hits = score_docs_bm25(docs, &["cat".into()]);
        assert_eq!(hits.len(), 1, "substring match on 'category' must not count");
        assert_eq!(hits[0].message_id, "b");
    }

    #[test]
    fn single_character_tokens_are_searchable() {
        assert_eq!(tokenize_query("猫"), vec!["猫".to_string()]);
        assert_eq!(tokenize_query("a"), vec!["a".to_string()]);
        assert!(tokenize_query("   ").is_empty());

        let store = MemoryStore::open_in_memory().unwrap();
        store
            .index_messages(&[IndexedMessageInput {
                session_id: "s1".to_string(),
                message_id: "m1".to_string(),
                role: "user".to_string(),
                content: "猫が好き".to_string(),
                created_at: 1,
            }])
            .unwrap();
        assert_eq!(store.search("猫", None, 10).unwrap().len(), 1);
    }

    #[test]
    fn notes_are_searchable_and_removed_with_the_note() {
        let store = MemoryStore::open_in_memory().unwrap();
        let note = store
            .save_note("global", None, "Deploy steps", "Run the release pipeline twice.")
            .unwrap();
        assert_eq!(store.search("release pipeline", None, 10).unwrap().len(), 1);

        store
            .save_note("global", Some(&note.id), "Deploy steps", "Run the release pipeline once.")
            .unwrap();
        let hits = store.search("release pipeline", None, 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].snippet.contains("once"));

        store.delete_note(&note.id).unwrap();
        assert!(store.search("release pipeline", None, 10).unwrap().is_empty());
    }

    #[test]
    fn fts_index_backfills_rows_written_while_unavailable() {
        let store = MemoryStore::open_in_memory().unwrap();
        store
            .index_messages(&[IndexedMessageInput {
                session_id: "s1".to_string(),
                message_id: "m1".to_string(),
                role: "user".to_string(),
                content: "sqlite wal mode".to_string(),
                created_at: 1,
            }])
            .unwrap();
        // Simulate rows that landed in the base table while FTS was unavailable.
        store
            .conn
            .execute("DELETE FROM indexed_messages_fts", [])
            .unwrap();
        let fts_count = |s: &MemoryStore| -> i64 {
            s.conn
                .query_row("SELECT COUNT(*) FROM indexed_messages_fts", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(fts_count(&store), 0);

        store.backfill_fts().unwrap();
        assert_eq!(fts_count(&store), 1);

        // Running it again must not duplicate the row.
        store.backfill_fts().unwrap();
        assert_eq!(fts_count(&store), 1);
    }

    #[test]
    fn snippet_window_survives_lowercase_expansion() {
        let content = format!("{}needle tail", "İ".repeat(80));
        let snippet = make_snippet(&content, &["needle".to_string()]);
        assert!(snippet.contains("needle"));
    }

    #[test]
    fn index_turn_writes_user_and_assistant_rows() {
        let dir = std::env::temp_dir().join(format!("aetheio_mem_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        index_turn(&dir, "sess-9", "msg-1", "how do I build", "run cargo build");
        let store = MemoryStore::open(&memory_db_path(&dir)).unwrap();
        let hits = store.search("cargo build", None, 10).unwrap();
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().any(|h| h.role == "assistant"));
        assert!(hits.iter().any(|h| h.role == "user"));
        let _ = fs::remove_dir_all(&dir);
    }
}
