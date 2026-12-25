use rusqlite::{params, Connection, OptionalExtension};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::types::AgentMessage;

#[derive(Debug, Clone)]
pub struct StoredEntry {
    pub id: i64,
    pub kind: String,
    pub message: AgentMessage,
    pub created_at: i64,
}

pub struct SessionStorage {
    conn: Connection,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn sanitize_session_id(session_id: &str) -> String {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return "default".to_string();
    }
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in trimmed.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    let prefix: String = trimmed
        .chars()
        .take(48)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("{prefix}_{hash:016x}")
}

pub fn session_db_path(app_data_dir: &Path, session_id: &str) -> PathBuf {
    app_data_dir
        .join("agent_sessions")
        .join(format!("{}.db", sanitize_session_id(session_id)))
}

impl SessionStorage {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create session storage directory: {e}"))?;
        }
        let conn = Connection::open(db_path)
            .map_err(|e| format!("Failed to open session database: {e}"))?;
        let storage = Self { conn };
        storage.init_schema()?;
        Ok(storage)
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory()
            .map_err(|e| format!("Failed to open in-memory database: {e}"))?;
        let storage = Self { conn };
        storage.init_schema()?;
        Ok(storage)
    }

    fn init_schema(&self) -> Result<(), String> {
        self.conn
            .execute_batch(
                "
                PRAGMA auto_vacuum = INCREMENTAL;
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                PRAGMA busy_timeout = 5000;
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS entries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind TEXT NOT NULL,
                    role TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                ",
            )
            .map_err(|e| format!("Failed to initialize session schema: {e}"))?;
        Ok(())
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>, String> {
        self.conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Failed to read session metadata: {e}"))
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map_err(|e| format!("Failed to write session metadata: {e}"))?;
        Ok(())
    }

    pub fn get_sync_marker(&self) -> Result<Option<String>, String> {
        self.get_meta("sync_marker")
    }

    pub fn set_sync_marker(&self, message_id: &str) -> Result<(), String> {
        self.set_meta("sync_marker", message_id)
    }

    pub fn append_entry(&self, kind: &str, message: &AgentMessage) -> Result<i64, String> {
        let payload_json = serde_json::to_string(message)
            .map_err(|e| format!("Failed to serialize transcript entry: {e}"))?;
        self.conn
            .execute(
                "INSERT INTO entries (kind, role, payload_json, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![kind, message.role, payload_json, now_millis()],
            )
            .map_err(|e| format!("Failed to append transcript entry: {e}"))?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn latest_entry_id(&self) -> Result<Option<i64>, String> {
        self.conn
            .query_row("SELECT MAX(id) FROM entries", [], |row| row.get(0))
            .map_err(|e| format!("Failed to query latest entry id: {e}"))
    }

    pub fn list_entries(
        &self,
        min_id_exclusive: Option<i64>,
        limit: usize,
        descending: bool,
    ) -> Result<Vec<StoredEntry>, String> {
        let order = if descending { "DESC" } else { "ASC" };
        let sql = if min_id_exclusive.is_some() {
            format!(
                "SELECT id, kind, payload_json, created_at FROM entries WHERE id > ?1 ORDER BY id {order} LIMIT ?2"
            )
        } else {
            format!(
                "SELECT id, kind, payload_json, created_at FROM entries ORDER BY id {order} LIMIT ?1"
            )
        };

        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare entry query: {e}"))?;

        let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<(i64, String, String, i64)> {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        };

        let rows: Vec<(i64, String, String, i64)> = if let Some(min_id) = min_id_exclusive {
            stmt.query_map(params![min_id, limit as i64], map_row)
                .map_err(|e| format!("Failed to query entries: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("Failed to read entry row: {e}"))?
        } else {
            stmt.query_map(params![limit as i64], map_row)
                .map_err(|e| format!("Failed to query entries: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("Failed to read entry row: {e}"))?
        };

        Ok(Self::decode_rows(rows))
    }

    /// Reads the whole transcript. The turn loop must see every entry it wrote,
    /// including the original user message: a bounded read silently dropped the
    /// oldest rows once a turn outgrew the limit, so the model lost its own task.
    /// Auto-compaction keeps the table small between steps.
    pub fn list_all_entries(&self, descending: bool) -> Result<Vec<StoredEntry>, String> {
        let order = if descending { "DESC" } else { "ASC" };
        let mut stmt = self
            .conn
            .prepare(&format!(
                "SELECT id, kind, payload_json, created_at FROM entries ORDER BY id {order}"
            ))
            .map_err(|e| format!("Failed to prepare entry query: {e}"))?;

        let rows = stmt
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .map_err(|e| format!("Failed to query entries: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to read entry row: {e}"))?;

        Ok(Self::decode_rows(rows))
    }

    fn decode_rows(rows: Vec<(i64, String, String, i64)>) -> Vec<StoredEntry> {
        let mut entries = Vec::with_capacity(rows.len());
        for (id, kind, payload_json, created_at) in rows {
            match serde_json::from_str::<AgentMessage>(&payload_json) {
                Ok(message) => entries.push(StoredEntry {
                    id,
                    kind,
                    message,
                    created_at,
                }),
                Err(e) => {
                    eprintln!("[agent_storage] skipping corrupt transcript entry {id}: {e}");
                }
            }
        }
        entries
    }

    pub fn reset(&self, handoff_text: Option<&str>) -> Result<(), String> {
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|e| format!("Failed to start reset transaction: {e}"))?;
        tx.execute("DELETE FROM entries", [])
            .map_err(|e| format!("Failed to clear session entries: {e}"))?;
        tx.execute("DELETE FROM meta WHERE key IN ('sync_marker', 'compaction_summary')", [])
            .map_err(|e| format!("Failed to clear session metadata: {e}"))?;
        if let Some(text) = handoff_text {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                let msg = AgentMessage {
                    role: "user".to_string(),
                    content: vec![super::types::ContentPart::Text {
                        text: trimmed.to_string(),
                    }],
                    tool_call_id: None,
                    tool_name: None,
                    is_error: false,
                    stop_reason: None,
                    usage: None,
                };
                let payload_json = serde_json::to_string(&msg)
                    .map_err(|e| format!("Failed to serialize entry: {e}"))?;
                let created_at = now_millis();
                tx.execute(
                    "INSERT INTO entries (kind, role, payload_json, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params!["aetheio.handoff", &msg.role, payload_json, created_at],
                )
                .map_err(|e| format!("Failed to append handoff entry: {e}"))?;
            }
        }
        tx.commit()
            .map_err(|e| format!("Failed to commit reset transaction: {e}"))?;
        self.reclaim_space();
        Ok(())
    }

    fn reclaim_space(&self) {
        let _ = self
            .conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum;");
    }

    pub fn replace_with_compaction(&self, summary: &str, keep_recent: usize) -> Result<bool, String> {
        let total: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM entries", [], |row| row.get(0))
            .map_err(|e| format!("Failed to count session entries: {e}"))?;
        if (total as usize) <= keep_recent {
            return Ok(false);
        }

        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|e| format!("Failed to start compaction transaction: {e}"))?;

        let mut retained = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, kind, role, payload_json, created_at FROM entries ORDER BY id DESC LIMIT ?1",
                )
                .map_err(|e| format!("Failed to prepare retained entries query: {e}"))?;
            let rows = stmt
                .query_map(params![keep_recent as i64], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                })
                .map_err(|e| format!("Failed to query retained entries: {e}"))?;
            let mut out = Vec::new();
            for row in rows {
                let (id, kind, role, payload_json, created_at) =
                    row.map_err(|e| format!("Failed to decode retained entry: {e}"))?;
                match serde_json::from_str::<AgentMessage>(&payload_json) {
                    Ok(message) => out.push((id, kind, role, message, created_at)),
                    Err(e) => {
                        eprintln!("[agent_storage] skipping corrupt retained entry {id}: {e}");
                    }
                }
            }
            out
        };
        retained.reverse();

        // Walk backward to include the matching assistant ToolCall if the slice starts on a toolResult.
        if let Some((earliest_id, _, _, _, _)) = retained.first() {
            if retained
                .first()
                .is_some_and(|(_, _, role, _, _)| role == "toolResult")
            {
                let mut stmt = tx
                    .prepare(
                        "SELECT id, kind, role, payload_json, created_at FROM entries WHERE id < ?1 ORDER BY id DESC",
                    )
                    .map_err(|e| format!("Failed to prepare backward retention query: {e}"))?;
                let mut older_rows = stmt
                    .query_map(params![*earliest_id], |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                            row.get::<_, i64>(4)?,
                        ))
                    })
                    .map_err(|e| format!("Failed to query older entries: {e}"))?;
                while retained
                    .first()
                    .is_some_and(|(_, _, role, _, _)| role == "toolResult")
                {
                    let Some(next_row) = older_rows.next() else {
                        break;
                    };
                    let (id, kind, role, payload_json, created_at) =
                        next_row.map_err(|e| format!("Failed to decode older retained entry: {e}"))?;
                    match serde_json::from_str::<AgentMessage>(&payload_json) {
                        Ok(message) => retained.insert(0, (id, kind, role, message, created_at)),
                        Err(e) => {
                            eprintln!("[agent_storage] skipping corrupt older entry {id}: {e}");
                        }
                    }
                }
            }
        }
        while retained
            .first()
            .is_some_and(|(_, _, role, _, _)| role == "toolResult")
        {
            retained.remove(0);
        }

        // If walking backward pulled in the entire transcript, nothing would be
        // compacted; skip inserting a duplicate summary.
        if retained.len() >= total as usize {
            return Ok(false);
        }

        tx.execute("DELETE FROM entries", [])
            .map_err(|e| format!("Failed to clear entries for compaction: {e}"))?;

        let summary_msg = AgentMessage {
            role: "user".to_string(),
            content: vec![super::types::ContentPart::Text {
                text: format!("[Compacted conversation summary]\n{}", summary.trim()),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: None,
            usage: None,
        };
        let summary_json = serde_json::to_string(&summary_msg)
            .map_err(|e| format!("Failed to serialize compaction summary: {e}"))?;
        tx.execute(
            "INSERT INTO entries (kind, role, payload_json, created_at) VALUES (?1, ?2, ?3, ?4)",
            params!["pi.compaction", &summary_msg.role, summary_json, now_millis()],
        )
        .map_err(|e| format!("Failed to insert compaction summary: {e}"))?;

        for (_, kind, role, message, created_at) in retained {
            let payload_json = serde_json::to_string(&message)
                .map_err(|e| format!("Failed to serialize retained entry: {e}"))?;
            tx.execute(
                "INSERT INTO entries (kind, role, payload_json, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![kind, role, payload_json, created_at],
            )
            .map_err(|e| format!("Failed to re-insert retained entry: {e}"))?;
        }

        tx.commit()
            .map_err(|e| format!("Failed to commit compaction transaction: {e}"))?;
        self.reclaim_space();
        Ok(true)
    }
}

fn remove_file_with_retry(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let mut last_err = None;
    for attempt in 0..5 {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 4 {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
        }
    }
    Err(format!(
        "Failed to delete session database: {}",
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

pub fn delete_session_db(app_data_dir: &Path, session_id: &str) -> Result<(), String> {
    let path = session_db_path(app_data_dir, session_id);
    for suffix in ["", "-wal", "-shm"] {
        let candidate = if suffix.is_empty() {
            path.clone()
        } else {
            PathBuf::from(format!("{}{}", path.display(), suffix))
        };
        remove_file_with_retry(&candidate)?;
    }
    Ok(())
}

pub fn delete_all_session_dbs(app_data_dir: &Path, session_ids: &[String]) -> Result<(), String> {
    for id in session_ids {
        delete_session_db(app_data_dir, id)?;
    }
    let dir = app_data_dir.join("agent_sessions");
    if dir.exists() && session_ids.is_empty() {
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.ends_with(".db") || name.ends_with(".db-wal") || name.ends_with(".db-shm") {
                        remove_file_with_retry(&p)?;
                    }
                }
            }
        }
        let _ = fs::remove_dir(&dir);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::types::ContentPart;

    fn sample_user_msg(text: &str) -> AgentMessage {
        AgentMessage {
            role: "user".to_string(),
            content: vec![ContentPart::Text {
                text: text.to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: None,
            usage: None,
        }
    }

    #[test]
    fn storage_roundtrip_and_reset() {
        let storage = SessionStorage::open_in_memory().expect("in-memory db");
        storage.set_sync_marker("msg-1").expect("set marker");
        assert_eq!(storage.get_sync_marker().unwrap().as_deref(), Some("msg-1"));

        let id1 = storage.append_entry("aetheio.user", &sample_user_msg("hello")).unwrap();
        let id2 = storage.append_entry("pi.assistant", &sample_user_msg("world")).unwrap();
        assert!(id2 > id1);

        let all = storage.list_entries(None, 100, false).unwrap();
        assert_eq!(all.len(), 2);

        let after_first = storage.list_entries(Some(id1), 100, false).unwrap();
        assert_eq!(after_first.len(), 1);
        assert_eq!(after_first[0].id, id2);

        storage.reset(Some("Prior context")).unwrap();
        assert_eq!(storage.get_sync_marker().unwrap(), None);
        let reset_entries = storage.list_entries(None, 100, false).unwrap();
        assert_eq!(reset_entries.len(), 1);
        assert_eq!(reset_entries[0].kind, "aetheio.handoff");
    }

    #[test]
    fn sanitize_session_id_prevents_traversal_and_collisions() {
        let evil = sanitize_session_id("../evil/path");
        assert!(!evil.contains('/'));
        assert!(!evil.contains(".."));
        assert_ne!(sanitize_session_id("a/b"), sanitize_session_id("a:b"));
        assert!(sanitize_session_id("abc-123_def").starts_with("abc-123_def_"));
    }

    #[test]
    fn replace_with_compaction_walks_back_for_tool_call_and_strips_orphans() {
        let storage = SessionStorage::open_in_memory().expect("in-memory db");
        storage
            .append_entry("aetheio.user", &sample_user_msg("start"))
            .unwrap();
        let assistant_call = AgentMessage {
            role: "assistant".to_string(),
            content: vec![ContentPart::ToolCall {
                id: "call_1".to_string(),
                name: "read_file".to_string(),
                arguments: serde_json::json!({ "path": "a.txt" }),
                raw_arguments: None,
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: Some("toolUse".to_string()),
            usage: None,
        };
        storage
            .append_entry("pi.assistant", &assistant_call)
            .unwrap();
        let tool_res = AgentMessage {
            role: "toolResult".to_string(),
            content: vec![ContentPart::Text {
                text: "file body".to_string(),
            }],
            tool_call_id: Some("call_1".to_string()),
            tool_name: Some("read_file".to_string()),
            is_error: false,
            stop_reason: None,
            usage: None,
        };
        storage.append_entry("pi.toolResult", &tool_res).unwrap();
        let mut done_msg = sample_user_msg("done");
        done_msg.role = "assistant".to_string();
        storage.append_entry("pi.assistant", &done_msg).unwrap();

        // keep_recent=2 would land on toolResult + assistant("done"); must walk back to include assistant ToolCall.
        assert!(storage.replace_with_compaction("summary", 2).unwrap());
        let rows = storage.list_entries(None, 100, false).unwrap();
        assert_eq!(rows[0].kind, "pi.compaction");
        assert_eq!(rows[1].message.role, "assistant");
        assert_eq!(rows[2].message.role, "toolResult");
        assert_eq!(rows[3].message.role, "assistant");

        // Orphaned toolResult with no preceding assistant must be stripped.
        let orphan_store = SessionStorage::open_in_memory().expect("in-memory db");
        orphan_store
            .append_entry("pi.toolResult", &tool_res)
            .unwrap();
        orphan_store
            .append_entry("aetheio.user", &sample_user_msg("u1"))
            .unwrap();
        orphan_store
            .append_entry("aetheio.user", &sample_user_msg("u2"))
            .unwrap();
        assert!(orphan_store.replace_with_compaction("sum", 2).unwrap());
        let orphan_rows = orphan_store.list_entries(None, 100, false).unwrap();
        assert!(orphan_rows.iter().skip(1).all(|r| r.message.role != "toolResult"));
    }

    #[test]
    fn replace_with_compaction_retains_newest_entries() {
        let storage = SessionStorage::open_in_memory().expect("in-memory db");
        for i in 0..5 {
            storage
                .append_entry("aetheio.user", &sample_user_msg(&format!("msg-{i}")))
                .unwrap();
        }
        assert!(storage.replace_with_compaction("summary", 2).unwrap());
        let rows = storage.list_entries(None, 100, false).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].kind, "pi.compaction");
        match &rows[1].message.content[0] {
            crate::agent::types::ContentPart::Text { text } => assert_eq!(text, "msg-3"),
            _ => panic!("expected text"),
        }
        match &rows[2].message.content[0] {
            crate::agent::types::ContentPart::Text { text } => assert_eq!(text, "msg-4"),
            _ => panic!("expected text"),
        }
    }

    #[test]
    fn list_all_entries_returns_every_row_past_any_page_size() {
        let storage = SessionStorage::open_in_memory().expect("in-memory db");
        let total = 2_500;
        for i in 0..total {
            storage
                .append_entry("aetheio.user", &sample_user_msg(&format!("msg-{i}")))
                .unwrap();
        }

        // A bounded read drops the original task; the turn loop needs all of it.
        assert_eq!(storage.list_entries(None, 2_000, true).unwrap().len(), 2_000);
        let all = storage.list_all_entries(false).unwrap();
        assert_eq!(all.len(), total);
        match &all[0].message.content[0] {
            crate::agent::types::ContentPart::Text { text } => assert_eq!(text, "msg-0"),
            _ => panic!("expected text"),
        }
    }

    #[test]
    fn corrupt_entry_is_skipped_in_list_and_compaction() {
        let storage = SessionStorage::open_in_memory().expect("in-memory db");
        storage.append_entry("aetheio.user", &sample_user_msg("ok-1")).unwrap();
        storage
            .conn
            .execute(
                "INSERT INTO entries (kind, role, payload_json, created_at) VALUES (?1, ?2, ?3, ?4)",
                params!["aetheio.user", "user", "{not valid json", now_millis()],
            )
            .unwrap();
        storage.append_entry("aetheio.user", &sample_user_msg("ok-2")).unwrap();

        let listed = storage.list_entries(None, 100, false).unwrap();
        assert_eq!(listed.len(), 2);

        assert!(storage.replace_with_compaction("summary", 2).unwrap());
        let compacted = storage.list_entries(None, 100, false).unwrap();
        assert_eq!(compacted.len(), 2);
        assert_eq!(compacted[0].kind, "pi.compaction");
    }

    #[test]
    fn replace_with_compaction_skips_when_backward_walk_retains_all_rows() {
        let storage = SessionStorage::open_in_memory().expect("in-memory db");
        let assistant = AgentMessage {
            role: "assistant".to_string(),
            content: vec![crate::agent::types::ContentPart::ToolCall {
                id: "tc-1".to_string(),
                name: "read_file".to_string(),
                arguments: serde_json::json!({}),
                raw_arguments: None,
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: Some("toolUse".to_string()),
            usage: None,
        };
        storage.append_entry("pi.assistant", &assistant).unwrap();
        for i in 0..2 {
            let res = AgentMessage {
                role: "toolResult".to_string(),
                content: vec![crate::agent::types::ContentPart::Text {
                    text: format!("out-{i}"),
                }],
                tool_call_id: Some(format!("tc-{i}")),
                tool_name: Some("read_file".to_string()),
                is_error: false,
                stop_reason: None,
                usage: None,
            };
            storage.append_entry("pi.toolResult", &res).unwrap();
        }
        assert!(!storage.replace_with_compaction("dup summary", 2).unwrap());
        assert_eq!(storage.list_all_entries(false).unwrap().len(), 3);
        assert!(storage
            .list_all_entries(false)
            .unwrap()
            .iter()
            .all(|e| e.kind != "pi.compaction"));
    }
}
