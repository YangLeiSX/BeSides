use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Mutex;

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub archived_at: Option<i64>,
    pub deleted_at: Option<i64>,
    pub message_count: i64,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HistoryHit {
    pub conv_id: String,
    pub title: String,
    pub msg_id: String,
    pub role: String,
    pub text: String,
    pub score: f64,
    pub updated_at: i64,
    pub archived: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PendingMessage {
    pub conv_id: String,
    pub msg_id: String,
    pub role: String,
    pub text: String,
    pub hash: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IndexStats {
    pub messages: i64,
    pub indexed: i64,
}

/// How long trashed conversations stay restorable.
pub const TRASH_RETENTION_DAYS: i64 = 30;

// Current on-disk schema version is 2. Append an `if version < N` block in
// `migrate` for future changes; each block stamps its own literal version so
// an interrupted upgrade can be resumed on the next open.

/// Single-row application state. The last active conversation is written when
/// the user switches conversations (and in `save_conversation`'s transaction),
/// never at exit: async IPC from a closing webview is not reliable.
const LAST_ACTIVE_CONVERSATION_KEY: &str = "last_active_conversation_id";

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBase {
    pub id: i64,
    pub name: String,
    pub embedding_model: String,
    pub created_at: i64,
    pub file_count: i64,
    pub chunk_count: i64,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KbFile {
    pub filename: String,
    pub chunks: i64,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub text: String,
    pub filename: String,
    pub chunk_index: i64,
    pub score: f64,
}

pub struct Store {
    conn: Mutex<Connection>,
}

/// Ordered schema migrations keyed on `PRAGMA user_version`.
///
/// Version 0 is what every database created before versioning shipped has, so
/// the v1 statements must stay idempotent (`IF NOT EXISTS` / `ensure_column`)
/// for old installs to converge on first open. Append one `if version < N`
/// block per future change; never rewrite an old block.
fn migrate(conn: &mut Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version < 1 {
        let tx = conn.transaction()?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY, title TEXT NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, json TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS mcp_servers (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, config TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS kb_bases (
                id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
                embedding_model TEXT NOT NULL, created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS kb_chunks (
                id INTEGER PRIMARY KEY AUTOINCREMENT, base_id INTEGER NOT NULL,
                filename TEXT NOT NULL, chunk_index INTEGER NOT NULL,
                text TEXT NOT NULL, embedding TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_chunks_base ON kb_chunks(base_id);
             CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY, type TEXT NOT NULL, content TEXT NOT NULL,
                source TEXT NOT NULL, scope TEXT NOT NULL, assistant_id TEXT,
                status TEXT NOT NULL, related TEXT, created_at INTEGER NOT NULL
             );",
        )?;
        ensure_column(&tx, "conversations", "archived_at", "INTEGER")?;
        ensure_column(&tx, "conversations", "deleted_at", "INTEGER")?;
        ensure_column(&tx, "conversations", "indexed_at", "INTEGER")?;
        ensure_column(&tx, "memories", "updated_at", "INTEGER")?;
        tx.execute(
            "UPDATE memories SET updated_at = created_at WHERE updated_at IS NULL",
            [],
        )?;
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_conv_updated ON conversations(updated_at DESC);
             CREATE INDEX IF NOT EXISTS idx_conv_deleted ON conversations(deleted_at);
             CREATE TABLE IF NOT EXISTS conv_chunks (
                conv_id TEXT NOT NULL, msg_id TEXT NOT NULL, chunk_index INTEGER NOT NULL,
                model TEXT NOT NULL, hash TEXT NOT NULL, text TEXT NOT NULL,
                embedding BLOB NOT NULL,
                PRIMARY KEY (conv_id, msg_id, chunk_index)
             );
             CREATE INDEX IF NOT EXISTS idx_conv_chunks_conv ON conv_chunks(conv_id);",
        )?;
        // Trigram gives substring matching for CJK; fall back to the default tokenizer
        // when the bundled SQLite predates it. The LIKE fallback in `search_fts` keeps
        // short queries working either way.
        let fts = "CREATE VIRTUAL TABLE IF NOT EXISTS conv_search USING fts5(
                conv_id UNINDEXED, msg_id UNINDEXED, role UNINDEXED, hash UNINDEXED,
                body, tokenize='trigram'
             )";
        if let Err(err) = tx.execute_batch(fts) {
            tx.execute_batch(&fts.replace(", tokenize='trigram'", ""))?;
            let _ = err;
        }
        // Stamp the version this block actually creates, not the newest one,
        // so an interrupted upgrade can still be completed on the next open.
        tx.pragma_update(None, "user_version", 1)?;
        tx.commit()?;
    }
    if version < 2 {
        let tx = conn.transaction()?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS app_state (
                key TEXT PRIMARY KEY, value TEXT NOT NULL
             );",
        )?;
        tx.pragma_update(None, "user_version", 2)?;
        tx.commit()?;
    }
    Ok(())
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let mut conn = Connection::open(path)?;
        migrate(&mut conn)?;
        let store = Self {
            conn: Mutex::new(conn),
        };
        store.backfill_index()?;
        Ok(store)
    }

    /// One-time upgrade path for conversations saved before the search index existed.
    fn backfill_index(&self) -> Result<()> {
        let mut conn = self.conn()?;
        loop {
            let rows: Vec<(String, String, String)> = {
                let mut stmt = conn.prepare(
                    "SELECT id,title,json FROM conversations WHERE indexed_at IS NULL LIMIT 200",
                )?;
                let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
                rows.collect::<std::result::Result<Vec<_>, _>>()?
            };
            if rows.is_empty() {
                return Ok(());
            }
            let tx = conn.transaction()?;
            for (id, title, json) in rows {
                index_conversation(&tx, &id, &title, &json)?;
                tx.execute(
                    "UPDATE conversations SET indexed_at = ?1 WHERE id = ?2",
                    params![Self::now(), id],
                )?;
            }
            tx.commit()?;
        }
    }

    fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.conn.lock().map_err(|_| anyhow!("store lock poisoned"))
    }

    fn now() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64
    }

    /// Millisecond clock for memory versions; conversation timestamps stay in seconds.
    fn now_ms() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    }

    pub fn list_conversations(&self, view: &str) -> Result<Vec<Conversation>> {
        let (filter, order) = match view {
            "archived" => (
                "c.archived_at IS NOT NULL AND c.deleted_at IS NULL",
                "c.updated_at DESC",
            ),
            "trash" => ("c.deleted_at IS NOT NULL", "c.deleted_at DESC"),
            _ => (
                "c.archived_at IS NULL AND c.deleted_at IS NULL",
                "c.updated_at DESC",
            ),
        };
        let conn = self.conn()?;
        let mut stmt = conn.prepare(&format!(
            "SELECT c.id,c.title,c.created_at,c.updated_at,c.archived_at,c.deleted_at,
                (SELECT COUNT(*) FROM conv_search s
                  WHERE s.conv_id=c.id AND s.role IN ('user','assistant'))
             FROM conversations c WHERE {filter} ORDER BY {order}"
        ))?;
        let rows = stmt.query_map([], |row| {
            Ok(Conversation {
                id: row.get(0)?,
                title: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
                archived_at: row.get(4)?,
                deleted_at: row.get(5)?,
                message_count: row.get(6)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn conversation_json(&self, id: &str, include_trash: bool) -> Result<Option<String>> {
        let conn = self.conn()?;
        let sql = if include_trash {
            "SELECT json FROM conversations WHERE id = ?1"
        } else {
            "SELECT json FROM conversations WHERE id = ?1 AND deleted_at IS NULL"
        };
        let mut stmt = conn.prepare(sql)?;
        let mut rows = stmt.query(params![id])?;
        Ok(rows.next()?.map(|r| r.get(0)).transpose()?)
    }

    /// The conversation to reopen on the next launch. `None` clears the key so
    /// startup falls back to the most recently updated active conversation.
    pub fn set_last_active_conversation(&self, id: Option<&str>) -> Result<()> {
        let conn = self.conn()?;
        match id {
            Some(id) if !id.trim().is_empty() => {
                conn.execute(
                    "INSERT INTO app_state (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![LAST_ACTIVE_CONVERSATION_KEY, id.trim()],
                )?;
            }
            _ => {
                conn.execute(
                    "DELETE FROM app_state WHERE key = ?1",
                    params![LAST_ACTIVE_CONVERSATION_KEY],
                )?;
            }
        }
        Ok(())
    }

    /// Prefer the remembered conversation, but never restore an archived or
    /// trashed one. With no valid key, fall back to the newest active row.
    pub fn load_active_conversation(&self) -> Result<Option<String>> {
        let conn = self.conn()?;
        let remembered: Option<String> = conn
            .query_row(
                "SELECT value FROM app_state WHERE key = ?1",
                params![LAST_ACTIVE_CONVERSATION_KEY],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(id) = remembered {
            let still_active: Option<String> = conn
                .query_row(
                    "SELECT id FROM conversations
                     WHERE id = ?1 AND archived_at IS NULL AND deleted_at IS NULL",
                    params![id],
                    |row| row.get(0),
                )
                .optional()?;
            if still_active.is_some() {
                return Ok(Some(id));
            }
        }
        let latest: Option<String> = conn
            .query_row(
                "SELECT id FROM conversations
                 WHERE archived_at IS NULL AND deleted_at IS NULL
                 ORDER BY updated_at DESC, id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        Ok(latest)
    }

    /// `remember` is false for background turns: a save landing after the user
    /// switched away must not drag the last-active pointer back to that chat.
    pub fn save_conversation(
        &self,
        id: &str,
        title: &str,
        json: &str,
        remember: bool,
    ) -> Result<()> {
        let mut conn = self.conn()?;
        let now = Self::now();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO conversations (id,title,created_at,updated_at,json,indexed_at)
             VALUES (?1,?2,?3,?4,?5,?4)
             ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, json=excluded.json,
                indexed_at=excluded.indexed_at, archived_at=NULL",
            params![id, title, now, now, json],
        )?;
        // A focused message just landed: remember it in the same transaction so
        // a crash between send and save cannot lose the pointer. Background
        // saves deliberately opt out so a late write cannot undo a switch.
        if remember {
            tx.execute(
                "INSERT INTO app_state (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![LAST_ACTIVE_CONVERSATION_KEY, id],
            )?;
        }
        // Titles are renamed by a background job, so index the title that actually lives
        // in the row rather than the one this save was called with.
        let stored_title: String = tx.query_row(
            "SELECT title FROM conversations WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )?;
        index_conversation(&tx, id, &stored_title, json)?;
        tx.commit()?;
        Ok(())
    }

    /// Hard delete of one row plus its search artefacts. Internal only: `purge`
    /// uses it. The UI soft-deletes via `set_state`, so no command exposes this.
    fn delete_conversation(&self, id: &str) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM conv_search WHERE conv_id = ?1", params![id])?;
        tx.execute("DELETE FROM conv_chunks WHERE conv_id = ?1", params![id])?;
        tx.execute("DELETE FROM conversations WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    /// Update only the title, so a slow background title job cannot overwrite
    /// messages saved after it started.
    pub fn rename_conversation(&self, id: &str, title: &str) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE conversations SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, Self::now(), id],
        )?;
        tx.execute(
            "UPDATE conv_search SET body = ?1, hash = ?2 WHERE conv_id = ?3 AND role = 'title'",
            params![title, hash_text(title), id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Move conversations between 最近 / 已归档 / 回收站.
    pub fn set_state(&self, ids: &[String], action: &str) -> Result<usize> {
        let now = Self::now();
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let mut changed = 0usize;
        for id in ids {
            let sql = match action {
                "archive" => {
                    "UPDATE conversations SET archived_at = ?1 WHERE id = ?2 AND deleted_at IS NULL"
                }
                "unarchive" => "UPDATE conversations SET archived_at = NULL WHERE id = ?1",
                "trash" => "UPDATE conversations SET deleted_at = ?1 WHERE id = ?2",
                "restore" => {
                    "UPDATE conversations SET deleted_at = NULL, archived_at = NULL WHERE id = ?1"
                }
                _ => return Err(anyhow!("unknown conversation action: {action}")),
            };
            changed += match action {
                "archive" | "trash" => tx.execute(sql, params![now, id])?,
                _ => tx.execute(sql, params![id])?,
            };
        }
        tx.commit()?;
        Ok(changed)
    }

    /// Irreversible: drop the row and every search artefact attached to it.
    pub fn purge(&self, ids: &[String]) -> Result<usize> {
        for id in ids {
            self.delete_conversation(id)?;
        }
        Ok(ids.len())
    }

    /// Trash is emptied automatically after `days`; 0 or less means "everything in trash".
    pub fn purge_expired(&self, days: i64) -> Result<usize> {
        let cutoff = Self::now() - days.max(0) * 86_400;
        let ids: Vec<String> = {
            let conn = self.conn()?;
            let mut stmt = conn.prepare(
                "SELECT id FROM conversations WHERE deleted_at IS NOT NULL AND deleted_at <= ?1",
            )?;
            let rows = stmt.query_map(params![cutoff], |row| row.get::<_, String>(0))?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };
        self.purge(&ids)
    }

    /// Keyword search over titles and message bodies. Trashed conversations are excluded.
    pub fn search_fts(&self, query: &str, limit: i64) -> Result<Vec<HistoryHit>> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, 200);
        let terms: Vec<String> = query.split_whitespace().map(|t| t.to_string()).collect();
        let long: Vec<&str> = terms
            .iter()
            .filter(|t| t.chars().count() >= 3)
            .map(|t| t.as_str())
            .collect();
        // Sub-3-char terms cannot go through the trigram index; enforce them as a
        // post-filter so a mixed query like "ai 部署" still requires "ai".
        let short: Vec<String> = terms
            .iter()
            .filter(|t| t.chars().count() < 3)
            .map(|t| t.to_lowercase())
            .collect();
        let conn = self.conn()?;
        let mut hits: Vec<HistoryHit> = Vec::new();

        if !long.is_empty() {
            let expr = long
                .iter()
                .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(" AND ");
            let mut stmt = conn.prepare(
                "SELECT conv_search.conv_id, conv_search.msg_id, conv_search.role,
                        conv_search.body, c.title, c.updated_at, c.archived_at IS NOT NULL
                 FROM conv_search JOIN conversations c ON c.id = conv_search.conv_id
                 WHERE conv_search MATCH ?1 AND c.deleted_at IS NULL
                 ORDER BY bm25(conv_search) LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![expr, limit], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })?;
            for (i, row) in rows.enumerate() {
                let (conv_id, msg_id, role, body, title, updated_at, archived) = row?;
                if !short.is_empty() {
                    let lower = body.to_lowercase();
                    if !short.iter().all(|t| lower.contains(t.as_str())) {
                        continue;
                    }
                }
                hits.push(HistoryHit {
                    conv_id,
                    title,
                    msg_id,
                    role: role.clone(),
                    text: snippet(&body, query, 140),
                    // Rank-based score: the merge step uses list position anyway.
                    score: 1.0 / (1.0 + i as f64),
                    updated_at,
                    archived: archived != 0,
                });
            }
        }

        // Trigram needs 3+ characters, so short CJK queries and misspellings that
        // tokenize to nothing fall back to a substring scan.
        if hits.is_empty() {
            let first = terms.first().cloned().unwrap_or_default().to_lowercase();
            let mut stmt = conn.prepare(
                "SELECT conv_search.conv_id, conv_search.msg_id, conv_search.role,
                        conv_search.body, c.title, c.updated_at, c.archived_at IS NOT NULL
                 FROM conv_search JOIN conversations c ON c.id = conv_search.conv_id
                 WHERE conv_search.body LIKE ?1 AND c.deleted_at IS NULL
                 ORDER BY c.updated_at DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![format!("%{first}%"), limit * 4], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })?;
            for row in rows {
                let (conv_id, msg_id, role, body, title, updated_at, archived) = row?;
                let lower = body.to_lowercase();
                if !terms.iter().all(|t| lower.contains(&t.to_lowercase())) {
                    continue;
                }
                let rank = hits.len();
                hits.push(HistoryHit {
                    conv_id,
                    title,
                    msg_id,
                    role,
                    text: snippet(&body, query, 140),
                    score: 1.0 / (1.0 + rank as f64),
                    updated_at,
                    archived: archived != 0,
                });
                if hits.len() >= limit as usize {
                    break;
                }
            }
        }
        Ok(hits)
    }

    /// Messages whose vector is missing, stale or built with another embedding model.
    pub fn pending_index(&self, model: &str, limit: i64) -> Result<Vec<PendingMessage>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT s.conv_id, s.msg_id, s.role, s.body, s.hash
             FROM conv_search s JOIN conversations c ON c.id = s.conv_id
             WHERE s.role IN ('user','assistant') AND c.deleted_at IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM conv_chunks h
                 WHERE h.conv_id = s.conv_id AND h.msg_id = s.msg_id
                   AND h.hash = s.hash AND h.model = ?1
               )
             ORDER BY c.updated_at DESC, s.msg_id
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![model, limit.clamp(1, 500)], |row| {
            Ok(PendingMessage {
                conv_id: row.get(0)?,
                msg_id: row.get(1)?,
                role: row.get(2)?,
                text: row.get(3)?,
                hash: row.get(4)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Replace one message's chunks. Stale writes (the message changed while the
    /// embedding request was in flight) are dropped by matching the text hash.
    pub fn put_embeddings(
        &self,
        conv_id: &str,
        msg_id: &str,
        model: &str,
        hash: &str,
        texts: &[String],
        embeddings: &[Vec<f32>],
    ) -> Result<usize> {
        if texts.len() != embeddings.len() {
            return Err(anyhow!(
                "embedding count {} does not match chunk count {}",
                embeddings.len(),
                texts.len()
            ));
        }
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let stored: Option<String> = tx
            .query_row(
                "SELECT hash FROM conv_search WHERE conv_id = ?1 AND msg_id = ?2",
                params![conv_id, msg_id],
                |row| row.get(0),
            )
            .optional()?;
        if stored.as_deref() != Some(hash) {
            return Ok(0);
        }
        tx.execute(
            "DELETE FROM conv_chunks WHERE conv_id = ?1 AND msg_id = ?2",
            params![conv_id, msg_id],
        )?;
        for (i, (text, embedding)) in texts.iter().zip(embeddings.iter()).enumerate() {
            if embedding.is_empty() {
                continue;
            }
            tx.execute(
                "INSERT INTO conv_chunks (conv_id,msg_id,chunk_index,model,hash,text,embedding)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![
                    conv_id,
                    msg_id,
                    i as i64,
                    model,
                    hash,
                    text,
                    vec_to_blob(embedding)
                ],
            )?;
        }
        tx.commit()?;
        Ok(texts.len())
    }

    pub fn search_vectors(
        &self,
        model: &str,
        embedding: &[f32],
        limit: i64,
    ) -> Result<Vec<HistoryHit>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT h.conv_id, h.msg_id, h.text, h.embedding,
                    c.title, c.updated_at, c.archived_at IS NOT NULL,
                    (SELECT MAX(role) FROM conv_search s
                      WHERE s.conv_id = h.conv_id AND s.msg_id = h.msg_id)
             FROM conv_chunks h JOIN conversations c ON c.id = h.conv_id
             WHERE h.model = ?1 AND c.deleted_at IS NULL",
        )?;
        let rows = stmt.query_map(params![model], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Vec<u8>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, Option<String>>(7)?,
            ))
        })?;
        let mut scored = Vec::new();
        for row in rows {
            let (conv_id, msg_id, text, blob, title, updated_at, archived, role) = row?;
            let score = cosine(embedding, &blob_to_vec(&blob)) as f64;
            scored.push((
                score,
                HistoryHit {
                    conv_id,
                    title,
                    msg_id,
                    role: role.unwrap_or_else(|| "user".into()),
                    text: text.chars().take(220).collect(),
                    score,
                    updated_at,
                    archived: archived != 0,
                },
            ));
        }
        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        scored.truncate(limit.clamp(1, 200) as usize);
        Ok(scored.into_iter().map(|(_, hit)| hit).collect())
    }

    pub fn index_stats(&self, model: &str) -> Result<IndexStats> {
        let conn = self.conn()?;
        let messages: i64 = conn.query_row(
            "SELECT COUNT(*) FROM conv_search s JOIN conversations c ON c.id = s.conv_id
             WHERE s.role IN ('user','assistant') AND c.deleted_at IS NULL",
            [],
            |row| row.get(0),
        )?;
        let indexed: i64 = conn.query_row(
            "SELECT COUNT(*) FROM (
                SELECT DISTINCT s.conv_id, s.msg_id FROM conv_search s
                JOIN conversations c ON c.id = s.conv_id
                JOIN conv_chunks h ON h.conv_id = s.conv_id AND h.msg_id = s.msg_id
                     AND h.model = ?1
                WHERE s.role IN ('user','assistant') AND c.deleted_at IS NULL
             )",
            params![model],
            |row| row.get(0),
        )?;
        Ok(IndexStats { messages, indexed })
    }

    pub fn save_server(&self, id: &str, name: &str, enabled: bool, config: &str) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO mcp_servers (id,name,enabled,config) VALUES (?1,?2,?3,?4)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, enabled=excluded.enabled, config=excluded.config",
            params![id, name, enabled as i64, config],
        )?;
        Ok(())
    }

    fn configs(&self, sql: &str) -> Result<Vec<String>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn all_server_configs(&self) -> Result<Vec<String>> {
        self.configs("SELECT config FROM mcp_servers")
    }

    pub fn remove_server(&self, id: &str) -> Result<()> {
        let conn = self.conn()?;
        conn.execute("DELETE FROM mcp_servers WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn delete_base(&self, id: i64) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM kb_chunks WHERE base_id = ?1", params![id])?;
        tx.execute("DELETE FROM kb_bases WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    /// Chunk texts in the exact order `reembed_base` expects the new vectors.
    pub fn base_chunk_texts(&self, base_id: i64) -> Result<Vec<String>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT text FROM kb_chunks WHERE base_id = ?1
             ORDER BY filename, chunk_index, id",
        )?;
        let rows = stmt.query_map(params![base_id], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Swap in vectors computed with a new embedding model without touching chunk
    /// text or row ids. Everything validates before the single commit, so a failed
    /// or cancelled rebuild leaves the old vectors and model name intact.
    pub fn reembed_base(
        &self,
        id: i64,
        from_model: &str,
        to_model: &str,
        embeddings: &[Vec<f32>],
    ) -> Result<usize> {
        if to_model.trim().is_empty() {
            return Err(anyhow!("new embedding model must not be empty"));
        }
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let stored: Option<String> = tx
            .query_row(
                "SELECT embedding_model FROM kb_bases WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        let stored = stored.ok_or_else(|| anyhow!("knowledge base {} does not exist", id))?;
        if stored != from_model {
            return Err(anyhow!(
                "embedding model mismatch: base uses {stored}, request used {from_model}"
            ));
        }
        let chunk_ids: Vec<i64> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM kb_chunks WHERE base_id = ?1
                 ORDER BY filename, chunk_index, id",
            )?;
            let rows = stmt.query_map(params![id], |row| row.get::<_, i64>(0))?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };
        if chunk_ids.len() != embeddings.len() {
            return Err(anyhow!(
                "embedding count {} does not match chunk count {}",
                embeddings.len(),
                chunk_ids.len()
            ));
        }
        for (i, (chunk_id, embedding)) in chunk_ids.iter().zip(embeddings.iter()).enumerate() {
            if embedding.is_empty() {
                return Err(anyhow!("chunk {} has an empty embedding", i));
            }
            let json = serde_json::to_string(embedding)?;
            tx.execute(
                "UPDATE kb_chunks SET embedding = ?1 WHERE id = ?2",
                params![json, chunk_id],
            )?;
        }
        tx.execute(
            "UPDATE kb_bases SET embedding_model = ?1 WHERE id = ?2",
            params![to_model, id],
        )?;
        tx.commit()?;
        Ok(chunk_ids.len())
    }

    pub fn create_base(&self, name: &str, embedding_model: &str) -> Result<i64> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO kb_bases (name,embedding_model,created_at) VALUES (?1,?2,?3)",
            params![name, embedding_model, Self::now()],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_bases(&self) -> Result<Vec<KnowledgeBase>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT b.id,b.name,b.embedding_model,b.created_at,
                (SELECT COUNT(DISTINCT filename) FROM kb_chunks c WHERE c.base_id=b.id),
                (SELECT COUNT(*) FROM kb_chunks c WHERE c.base_id=b.id)
             FROM kb_bases b ORDER BY b.id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(KnowledgeBase {
                id: row.get(0)?,
                name: row.get(1)?,
                embedding_model: row.get(2)?,
                created_at: row.get(3)?,
                file_count: row.get(4)?,
                chunk_count: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn list_files(&self, base_id: i64) -> Result<Vec<KbFile>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT filename, COUNT(*) FROM kb_chunks WHERE base_id = ?1
             GROUP BY filename ORDER BY filename",
        )?;
        let rows = stmt.query_map(params![base_id], |row| {
            Ok(KbFile {
                filename: row.get(0)?,
                chunks: row.get(1)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn add_document(
        &self,
        base_id: i64,
        expected_model: &str,
        filename: &str,
        texts: &[String],
        embeddings: &[Vec<f32>],
    ) -> Result<usize> {
        if texts.is_empty() {
            return Ok(0);
        }
        if texts.len() != embeddings.len() {
            return Err(anyhow!(
                "embedding count {} does not match chunk count {}",
                embeddings.len(),
                texts.len()
            ));
        }
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let stored: Option<String> = tx
            .query_row(
                "SELECT embedding_model FROM kb_bases WHERE id = ?1",
                params![base_id],
                |row| row.get(0),
            )
            .optional()?;
        let stored = stored.ok_or_else(|| anyhow!("knowledge base {} does not exist", base_id))?;
        if stored != expected_model {
            return Err(anyhow!(
                "embedding model mismatch: base uses {stored}, request used {expected_model}"
            ));
        }
        for (i, (text, embedding)) in texts.iter().zip(embeddings.iter()).enumerate() {
            if embedding.is_empty() {
                return Err(anyhow!("chunk {} has an empty embedding", i));
            }
            let json = serde_json::to_string(embedding)?;
            tx.execute(
                "INSERT INTO kb_chunks (base_id,filename,chunk_index,text,embedding) VALUES (?1,?2,?3,?4,?5)",
                params![base_id, filename, i as i64, text, json],
            )?;
        }
        tx.commit()?;
        Ok(texts.len())
    }

    pub fn search(
        &self,
        base_id: i64,
        expected_model: &str,
        embedding: &[f32],
        top_k: i64,
    ) -> Result<Vec<SearchHit>> {
        let conn = self.conn()?;
        let stored: Option<String> = conn
            .query_row(
                "SELECT embedding_model FROM kb_bases WHERE id = ?1",
                params![base_id],
                |row| row.get(0),
            )
            .optional()?;
        let stored = stored.ok_or_else(|| anyhow!("knowledge base {} does not exist", base_id))?;
        if stored != expected_model {
            return Err(anyhow!(
                "embedding model mismatch: base uses {stored}, query used {expected_model}"
            ));
        }
        let mut stmt = conn.prepare(
            "SELECT filename, chunk_index, text, embedding FROM kb_chunks WHERE base_id = ?1",
        )?;
        let rows = stmt.query_map(params![base_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        let mut hits = Vec::new();
        for row in rows {
            let (filename, chunk_index, text, json) = row?;
            let vec: Vec<f32> = serde_json::from_str(&json).unwrap_or_default();
            hits.push(SearchHit {
                text,
                filename,
                chunk_index,
                score: cosine(embedding, &vec) as f64,
            });
        }
        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        hits.truncate(top_k.max(0) as usize);
        Ok(hits)
    }

    /// Text-only fallback for a down/unconfigured embedding endpoint. All query
    /// terms must appear in the chunk (substring, so CJK works without a
    /// tokenizer); the score is the number of term occurrences.
    pub fn search_text(&self, base_id: i64, query: &str, top_k: i64) -> Result<Vec<SearchHit>> {
        let terms: Vec<String> = query
            .split_whitespace()
            .map(|term| term.to_lowercase())
            .filter(|term| !term.is_empty())
            .collect();
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn()?;
        let mut stmt =
            conn.prepare("SELECT filename, chunk_index, text FROM kb_chunks WHERE base_id = ?1")?;
        let rows = stmt.query_map(params![base_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        let mut hits = Vec::new();
        for row in rows {
            let (filename, chunk_index, text) = row?;
            let lower = text.to_lowercase();
            let mut occurrences = 0usize;
            for term in &terms {
                let mut from = 0usize;
                while let Some(at) = lower[from..].find(term) {
                    occurrences += 1;
                    from += at + term.len();
                    if from >= lower.len() {
                        break;
                    }
                }
            }
            if occurrences == 0 || !terms.iter().all(|term| lower.contains(term)) {
                continue;
            }
            hits.push(SearchHit {
                text,
                filename,
                chunk_index,
                score: occurrences as f64,
            });
        }
        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.chunk_index.cmp(&b.chunk_index))
        });
        hits.truncate(top_k.max(0) as usize);
        Ok(hits)
    }

    pub fn delete_memory(&self, id: &str) -> Result<()> {
        let conn = self.conn()?;
        conn.execute("DELETE FROM memories WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Single write path for memories. Each op is applied in one transaction and
    /// returns `applied` / `duplicate` / `conflict` / `forbidden` / `missing` /
    /// `invalid`, plus the current row when the caller needs to reconcile.
    pub fn apply_memories(&self, ops: &[Value]) -> Result<Vec<Value>> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let mut out = Vec::with_capacity(ops.len());
        for op in ops {
            out.push(apply_memory_op(&tx, op)?);
        }
        tx.commit()?;
        Ok(out)
    }

    pub fn list_memories(&self) -> Result<Vec<Value>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT id,type,content,source,scope,assistant_id,status,related,created_at,
                    COALESCE(updated_at,created_at)
             FROM memories ORDER BY COALESCE(updated_at,created_at) DESC",
        )?;
        let rows = stmt.query_map([], memory_value)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }
}

fn related_json(value: Option<&Value>) -> String {
    match value {
        Some(Value::Array(items)) => Value::Array(items.clone()).to_string(),
        Some(Value::String(s)) if !s.is_empty() => json!([s]).to_string(),
        _ => "[]".to_string(),
    }
}

fn memory_value(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let related_raw: Option<String> = row.get(7)?;
    let related_ids = match related_raw.and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
        Some(Value::Array(items)) => Value::Array(items),
        Some(Value::String(s)) if !s.is_empty() => json!([s]),
        _ => json!([]),
    };
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "type": row.get::<_, String>(1)?,
        "content": row.get::<_, String>(2)?,
        "source": row.get::<_, String>(3)?,
        "scope": row.get::<_, String>(4)?,
        "assistantId": row.get::<_, Option<String>>(5)?,
        "status": row.get::<_, String>(6)?,
        "relatedIds": related_ids,
        "createdAt": row.get::<_, i64>(8)?,
        "updatedAt": row.get::<_, i64>(9)?,
    }))
}

fn load_memory(tx: &Connection, id: &str) -> Result<Option<Value>> {
    let mut stmt = tx.prepare(
        "SELECT id,type,content,source,scope,assistant_id,status,related,created_at,
                COALESCE(updated_at,created_at)
         FROM memories WHERE id = ?1",
    )?;
    let mut rows = stmt.query(params![id])?;
    Ok(rows.next()?.map(memory_value).transpose()?)
}

/// Equality is punctuation- and whitespace-insensitive so "用户叫 Alice。" and
/// "用户叫Alice" collapse into one memory.
fn normalize_memory_text(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        if ch.is_whitespace() || "，。、；：！？,.;:!?（）()【】[]「」\"'“”‘’".contains(ch)
        {
            continue;
        }
        out.extend(ch.to_lowercase());
    }
    out
}

fn find_active_by_content(tx: &Connection, content: &str) -> Result<Option<Value>> {
    let target = normalize_memory_text(content);
    if target.is_empty() {
        return Ok(None);
    }
    let mut stmt = tx.prepare(
        "SELECT id,type,content,source,scope,assistant_id,status,related,created_at,
                COALESCE(updated_at,created_at)
         FROM memories WHERE status = 'active'",
    )?;
    let rows = stmt.query_map([], memory_value)?;
    for row in rows {
        let entry = row?;
        let candidate = entry.get("content").and_then(|v| v.as_str()).unwrap_or("");
        if normalize_memory_text(candidate) == target {
            return Ok(Some(entry));
        }
    }
    Ok(None)
}

/// The background pipeline may only rewrite its own extracted rows. The agent
/// (`tool`) and the user (`manual`) can correct anything, but still need a
/// matching version when they supply one.
fn can_write_memory(source: &str, existing: &str) -> bool {
    source != "extracted" || existing == "extracted"
}

fn memory_op_result(action: &str, status: &str, id: Option<&str>, entry: Option<Value>) -> Value {
    json!({
        "action": action,
        "status": status,
        "id": id,
        "entry": entry,
    })
}

fn apply_memory_op(tx: &Connection, op: &Value) -> Result<Value> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(1);

    let action = op.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let source = op.get("source").and_then(|v| v.as_str()).unwrap_or("tool");
    let requested_id = op
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let expected = op.get("expectedUpdatedAt").and_then(|v| v.as_i64());
    let now = Store::now_ms();

    match action {
        "add" => {
            let content = op
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if content.is_empty() {
                return Ok(memory_op_result(action, "invalid", None, None));
            }
            if let Some(existing) = find_active_by_content(tx, &content)? {
                let id = existing
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                return Ok(memory_op_result(
                    action,
                    "duplicate",
                    Some(&id),
                    Some(existing),
                ));
            }
            let id = if requested_id.is_empty() {
                format!("mem_{}_{}", now, SEQ.fetch_add(1, Ordering::Relaxed))
            } else {
                requested_id
            };
            let kind = op
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("identity");
            let scope = op.get("scope").and_then(|v| v.as_str()).unwrap_or("global");
            let status = op
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("active");
            let related = related_json(op.get("relatedIds"));
            tx.execute(
                "INSERT INTO memories (id,type,content,source,scope,assistant_id,status,related,created_at,updated_at)
                 VALUES (?1,?2,?3,?4,?5,NULL,?6,?7,?8,?8)",
                params![id.as_str(), kind, content, source, scope, status, related, now],
            )?;
            let entry = load_memory(tx, &id)?;
            Ok(memory_op_result(action, "applied", Some(&id), entry))
        }
        "update" | "archive" | "restore" => {
            if requested_id.is_empty() {
                return Ok(memory_op_result(action, "invalid", None, None));
            }
            let Some(current) = load_memory(tx, &requested_id)? else {
                return Ok(memory_op_result(
                    action,
                    "missing",
                    Some(&requested_id),
                    None,
                ));
            };
            let actual = current
                .get("updatedAt")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            if let Some(expected) = expected {
                if expected != actual {
                    return Ok(memory_op_result(
                        action,
                        "conflict",
                        Some(&requested_id),
                        Some(current),
                    ));
                }
            }
            let existing_source = current.get("source").and_then(|v| v.as_str()).unwrap_or("");
            if !can_write_memory(source, existing_source) {
                return Ok(memory_op_result(
                    action,
                    "forbidden",
                    Some(&requested_id),
                    Some(current),
                ));
            }
            if action == "update" {
                let content = op
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let content = if content.is_empty() {
                    current
                        .get("content")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string()
                } else {
                    content.to_string()
                };
                let kind = op.get("type").and_then(|v| v.as_str()).unwrap_or_else(|| {
                    current
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("identity")
                });
                tx.execute(
                    "UPDATE memories SET content=?1,type=?2,source=?3,updated_at=?4 WHERE id=?5",
                    params![content, kind, source, now, requested_id.as_str()],
                )?;
            } else {
                let status = if action == "archive" {
                    "archived"
                } else {
                    "active"
                };
                tx.execute(
                    "UPDATE memories SET status=?1,updated_at=?2 WHERE id=?3",
                    params![status, now, requested_id.as_str()],
                )?;
            }
            let entry = load_memory(tx, &requested_id)?;
            Ok(memory_op_result(
                action,
                "applied",
                Some(&requested_id),
                entry,
            ))
        }
        _ => Ok(memory_op_result(action, "invalid", None, None)),
    }
}

fn ensure_column(conn: &Connection, table: &str, column: &str, decl: &str) -> Result<()> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let existing = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    if !existing.iter().any(|c| c == column) {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"))?;
    }
    Ok(())
}

fn message_text(msg: &Value) -> String {
    let mut out = String::new();
    if let Some(parts) = msg.get("parts").and_then(|v| v.as_array()) {
        for part in parts {
            if part.get("type").and_then(|v| v.as_str()) != Some("text") {
                continue;
            }
            if let Some(text) = part.get("text").and_then(|v| v.as_str()) {
                if text.trim().is_empty() {
                    continue;
                }
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(text);
            }
        }
    }
    out
}

fn hash_text(text: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn vec_to_blob(values: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 4);
    for v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn blob_to_vec(bytes: &[u8]) -> Vec<f32> {
    bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|c| f32::from_le_bytes(*c))
        .collect()
}

/// Rebuild the searchable rows for one conversation. Embeddings are deliberately
/// untouched here: they are keyed by the text hash and refreshed asynchronously.
fn index_conversation(tx: &Connection, conv_id: &str, title: &str, json: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM conv_search WHERE conv_id = ?1",
        params![conv_id],
    )?;
    tx.execute(
        "INSERT INTO conv_search (conv_id,msg_id,role,hash,body) VALUES (?1,'','title',?2,?3)",
        params![conv_id, hash_text(title), title],
    )?;
    let messages: Vec<Value> = serde_json::from_str(json).unwrap_or_default();
    {
        let mut stmt = tx.prepare(
            "INSERT INTO conv_search (conv_id,msg_id,role,hash,body) VALUES (?1,?2,?3,?4,?5)",
        )?;
        for msg in &messages {
            let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
            if role != "user" && role != "assistant" {
                continue;
            }
            let msg_id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let text = message_text(msg);
            if msg_id.is_empty() || text.trim().is_empty() {
                continue;
            }
            stmt.execute(params![conv_id, msg_id, role, hash_text(&text), text])?;
        }
    }
    tx.execute(
        "DELETE FROM conv_chunks WHERE conv_id = ?1 AND NOT EXISTS (
            SELECT 1 FROM conv_search s
            WHERE s.conv_id = conv_chunks.conv_id AND s.msg_id = conv_chunks.msg_id
              AND s.hash = conv_chunks.hash
         )",
        params![conv_id],
    )?;
    Ok(())
}

/// A readable window around the first matching term, so long answers do not flood
/// the result list.
fn snippet(body: &str, query: &str, width: usize) -> String {
    let chars: Vec<char> = body.chars().collect();
    if chars.len() <= width {
        return body.to_string();
    }
    let lower = body.to_lowercase();
    let mut center = 0usize;
    for term in query.split_whitespace() {
        let term = term.to_lowercase();
        if term.is_empty() {
            continue;
        }
        if let Some(byte) = lower.find(&term) {
            center = lower[..byte].chars().count();
            break;
        }
    }
    let half = width / 2;
    let start = center.saturating_sub(half).min(chars.len() - width);
    let end = (start + width).min(chars.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(&chars[start..end]);
    if end < chars.len() {
        out.push('…');
    }
    out
}

fn cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut na = 0.0f32;
    let mut nb = 0.0f32;
    for i in 0..a.len() {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if na == 0.0 || nb == 0.0 {
        0.0
    } else {
        dot / (na.sqrt() * nb.sqrt())
    }
}

#[cfg(test)]
mod tests {
    use super::cosine;
    use rusqlite::Connection;

    #[test]
    fn kb_text_search_falls_back_without_embeddings() {
        let dir = std::env::temp_dir().join(format!("besides-text-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let store = super::Store::open(&dir.join("text.sqlite")).unwrap();
        let base = store.create_base("kb", "bge-m3").unwrap();
        let texts = vec![
            "OpenAI 兼容的嵌入模型".to_string(),
            "关键词检索也很有用".to_string(),
            "嵌入与检索".to_string(),
        ];
        let embeddings = vec![vec![1.0f32, 0.0]; 3];
        store
            .add_document(base, "bge-m3", "a.txt", &texts, &embeddings)
            .unwrap();
        let all_terms = store.search_text(base, "嵌入 检索", 5).unwrap();
        assert_eq!(all_terms.len(), 1);
        assert_eq!(all_terms[0].text, "嵌入与检索");
        let one_term = store.search_text(base, "嵌入", 5).unwrap();
        assert_eq!(one_term.len(), 2);
        assert!(store.search_text(base, "不存在", 5).unwrap().is_empty());
        assert!(store.search_text(base, "   ", 5).unwrap().is_empty());
    }

    #[test]
    fn cosine_works() {
        assert!((cosine(&[1.0, 0.0], &[1.0, 0.0]) - 1.0).abs() < 1e-6);
        assert!((cosine(&[1.0, 0.0], &[0.0, 1.0])).abs() < 1e-6);
        assert_eq!(cosine(&[1.0], &[1.0, 2.0]), 0.0);
    }

    #[test]
    fn store_round_trip() {
        let dir = std::env::temp_dir().join(format!("besides-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let store = super::Store::open(&dir.join("test.sqlite")).unwrap();
        store.save_conversation("c1", "title", "[]", true).unwrap();
        assert_eq!(store.list_conversations("active").unwrap().len(), 1);
        assert!(store.conversation_json("c1", true).unwrap().is_some());
        store.rename_conversation("c1", "新标题").unwrap();
        assert_eq!(
            store.list_conversations("active").unwrap()[0].title,
            "新标题"
        );
        assert_eq!(store.conversation_json("c1", true).unwrap().unwrap(), "[]");
        let base = store.create_base("kb", "bge-m3").unwrap();
        let texts = vec!["hello".to_string(), "world".to_string()];
        let embeddings = vec![vec![1.0f32, 0.0], vec![0.0, 1.0]];
        assert_eq!(
            store
                .add_document(base, "bge-m3", "a.txt", &texts, &embeddings)
                .unwrap(),
            2
        );
        // A mismatched embedding model must be rejected without writing a partial index.
        assert!(store
            .add_document(base, "other-model", "b.txt", &texts, &embeddings)
            .is_err());
        assert_eq!(store.list_files(base).unwrap().len(), 1);
        let hits = store.search(base, "bge-m3", &[1.0, 0.0], 2).unwrap();
        assert_eq!(hits[0].text, "hello");
        assert!(hits[0].score > 0.9);
        assert!(store.search(base, "other-model", &[1.0, 0.0], 2).is_err());
        assert_eq!(
            store.base_chunk_texts(base).unwrap(),
            vec!["hello".to_string(), "world".to_string()]
        );
        // Re-embedding fails closed: wrong chunk count, wrong old model or an
        // empty vector must not touch the existing vectors or model name.
        assert!(store
            .reembed_base(base, "bge-m3", "other-model", &[vec![1.0f32, 0.0]])
            .is_err());
        assert!(store
            .reembed_base(base, "wrong", "other-model", &embeddings)
            .is_err());
        assert!(store
            .reembed_base(base, "bge-m3", "other-model", &[vec![1.0f32, 0.0], vec![]])
            .is_err());
        assert_eq!(store.list_bases().unwrap()[0].embedding_model, "bge-m3");
        assert_eq!(
            store.search(base, "bge-m3", &[1.0, 0.0], 2).unwrap()[0].text,
            "hello"
        );

        // A successful re-embed swaps vectors and model name while keeping chunks.
        let reembedded = vec![vec![0.0f32, 1.0], vec![1.0, 0.0]];
        assert_eq!(
            store
                .reembed_base(base, "bge-m3", "other-model", &reembedded)
                .unwrap(),
            2
        );
        assert_eq!(
            store.list_bases().unwrap()[0].embedding_model,
            "other-model"
        );
        assert_eq!(store.list_files(base).unwrap()[0].chunks, 2);
        assert_eq!(
            store.base_chunk_texts(base).unwrap(),
            vec!["hello".to_string(), "world".to_string()]
        );
        assert!(store.search(base, "bge-m3", &[1.0, 0.0], 2).is_err());
        let swapped = store.search(base, "other-model", &[1.0, 0.0], 2).unwrap();
        assert_eq!(swapped[0].text, "world");
        assert!(swapped[0].score > 0.9);

        // A later message save must not revert a title set by the background job.
        store
            .save_conversation("c1", "新对话", "[1]", true)
            .unwrap();
        assert_eq!(
            store.list_conversations("active").unwrap()[0].title,
            "新标题"
        );

        let added = store
            .apply_memories(&[serde_json::json!({
                "action": "add", "id": "m1", "type": "identity", "content": "x",
                "source": "extracted", "scope": "global", "relatedIds": ["m0"]
            })])
            .unwrap();
        assert_eq!(added[0]["status"], "applied");
        let memories = store.list_memories().unwrap();
        assert_eq!(memories[0]["relatedIds"], serde_json::json!(["m0"]));
    }

    #[test]
    fn memory_apply_dedupes_and_guards_versions() {
        let dir = std::env::temp_dir().join(format!("besides-memory-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("memory.sqlite");
        let _ = std::fs::remove_file(&path);
        let store = super::Store::open(&path).unwrap();

        let added = store
            .apply_memories(&[serde_json::json!({
                "action": "add", "content": "用户叫 Alice。", "type": "identity",
                "source": "manual", "scope": "global"
            })])
            .unwrap();
        assert_eq!(added[0]["status"], "applied");
        let id = added[0]["id"].as_str().unwrap().to_string();
        let version = added[0]["entry"]["updatedAt"].as_i64().unwrap();

        // Same fact, different punctuation, written by the background pipeline.
        let duplicate = store
            .apply_memories(&[serde_json::json!({
                "action": "add", "content": "用户叫Alice", "type": "identity", "source": "extracted"
            })])
            .unwrap();
        assert_eq!(duplicate[0]["status"], "duplicate");
        assert_eq!(duplicate[0]["id"], id);
        assert_eq!(store.list_memories().unwrap().len(), 1);

        // Stale version must not clobber the row.
        let conflict = store
            .apply_memories(&[serde_json::json!({
                "action": "update", "id": id, "content": "用户叫 Bob",
                "source": "tool", "expectedUpdatedAt": version - 1
            })])
            .unwrap();
        assert_eq!(conflict[0]["status"], "conflict");
        assert_eq!(conflict[0]["entry"]["content"], "用户叫 Alice。");

        // The pipeline cannot rewrite a manual row, even with the right version.
        let forbidden = store
            .apply_memories(&[serde_json::json!({
                "action": "archive", "id": id, "source": "extracted", "expectedUpdatedAt": version
            })])
            .unwrap();
        assert_eq!(forbidden[0]["status"], "forbidden");

        // The agent can, with the current version; the write bumps the version.
        let updated = store
            .apply_memories(&[serde_json::json!({
                "action": "update", "id": id, "content": "用户叫 Bob",
                "type": "identity", "source": "tool", "expectedUpdatedAt": version
            })])
            .unwrap();
        assert_eq!(updated[0]["status"], "applied");
        assert_eq!(updated[0]["entry"]["content"], "用户叫 Bob");
        assert!(updated[0]["entry"]["updatedAt"].as_i64().unwrap() >= version);
        assert_eq!(updated[0]["entry"]["source"], "tool");

        let archived = store
            .apply_memories(&[serde_json::json!({
                "action": "archive", "id": id, "source": "tool"
            })])
            .unwrap();
        assert_eq!(archived[0]["status"], "applied");
        assert_eq!(archived[0]["entry"]["status"], "archived");
        assert!(store
            .list_memories()
            .unwrap()
            .iter()
            .all(|m| m["updatedAt"].as_i64().unwrap_or(0) > 0));

        let restored = store
            .apply_memories(&[serde_json::json!({
                "action": "restore", "id": id, "source": "manual"
            })])
            .unwrap();
        assert_eq!(restored[0]["status"], "applied");
        assert_eq!(restored[0]["entry"]["status"], "active");

        let missing = store
            .apply_memories(&[serde_json::json!({
                "action": "archive", "id": "nope", "source": "tool"
            })])
            .unwrap();
        assert_eq!(missing[0]["status"], "missing");
    }

    #[test]
    fn history_search_archive_trash_and_vectors() {
        let dir = std::env::temp_dir().join(format!("besides-history-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("history.sqlite");
        let _ = std::fs::remove_file(&path);
        let store = super::Store::open(&path).unwrap();
        let json = r#"[
            {"id":"m1","role":"user","parts":[{"type":"text","text":"帮我部署 BeSides 到服务器"}]},
            {"id":"m2","role":"assistant","parts":[{"type":"text","text":"好的，先构建 release 包。"}]},
            {"id":"m3","role":"tool","parts":[{"type":"tool_result","text":"ignored"}]}
        ]"#;
        store
            .save_conversation("c1", "部署记录", json, true)
            .unwrap();
        let active = store.list_conversations("active").unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].message_count, 2);

        // 2-char CJK queries cannot hit the trigram index, so this proves the LIKE fallback.
        let hits = store.search_fts("部署", 10).unwrap();
        assert!(hits
            .iter()
            .any(|h| h.msg_id == "m1" && h.text.contains("部署")));
        assert!(!store.search_fts("besides", 10).unwrap().is_empty());
        assert!(store
            .search_fts("部署记录", 10)
            .unwrap()
            .iter()
            .any(|h| h.role == "title"));
        assert!(store.search_fts("不存在的词", 10).unwrap().is_empty());
        // A sub-3-char term must still filter results, even when a long term matches.
        assert!(!store.search_fts("besides 部署", 10).unwrap().is_empty());
        assert!(store.search_fts("besides zz", 10).unwrap().is_empty());

        assert_eq!(store.set_state(&["c1".into()], "archive").unwrap(), 1);
        assert!(store.list_conversations("active").unwrap().is_empty());
        assert_eq!(store.list_conversations("archived").unwrap().len(), 1);
        // Archived history stays searchable, otherwise old notes would disappear.
        assert!(!store.search_fts("部署", 10).unwrap().is_empty());
        // Continuing an archived conversation brings it back to 最近.
        store
            .save_conversation("c1", "部署记录", json, true)
            .unwrap();
        assert!(store.list_conversations("archived").unwrap().is_empty());

        store.set_state(&["c1".into()], "trash").unwrap();
        assert!(store.search_fts("部署", 10).unwrap().is_empty());
        assert_eq!(store.list_conversations("trash").unwrap().len(), 1);
        // The model-facing read path must not see trashed content, but the UI
        // preview still needs the raw row.
        assert!(store.conversation_json("c1", false).unwrap().is_none());
        assert!(store.conversation_json("c1", true).unwrap().is_some());
        store.set_state(&["c1".into()], "restore").unwrap();
        assert!(store.list_conversations("trash").unwrap().is_empty());
        assert!(!store.search_fts("部署", 10).unwrap().is_empty());

        let pending = store.pending_index("bge-m3", 10).unwrap();
        assert_eq!(pending.len(), 2);
        let first = pending.iter().find(|p| p.msg_id == "m1").unwrap();
        let text = first.text.clone();
        let hash = first.hash.clone();
        assert_eq!(
            store
                .put_embeddings("c1", "m1", "bge-m3", &hash, &[text], &[vec![1.0, 0.0]])
                .unwrap(),
            1
        );
        assert_eq!(store.pending_index("bge-m3", 10).unwrap().len(), 1);
        // A write racing with an edit carries a stale hash and must be dropped.
        assert_eq!(
            store
                .put_embeddings(
                    "c1",
                    "m1",
                    "bge-m3",
                    "stale",
                    &["x".into()],
                    &[vec![1.0, 0.0]]
                )
                .unwrap(),
            0
        );
        let hits = store.search_vectors("bge-m3", &[1.0, 0.0], 5).unwrap();
        assert_eq!(hits[0].msg_id, "m1");
        assert!(store
            .search_vectors("other-model", &[1.0, 0.0], 5)
            .unwrap()
            .is_empty());
        // Changing the embedding model makes every message pending again.
        assert_eq!(store.pending_index("other-model", 10).unwrap().len(), 2);
        let stats = store.index_stats("bge-m3").unwrap();
        assert_eq!((stats.messages, stats.indexed), (2, 1));

        store.set_state(&["c1".into()], "trash").unwrap();
        {
            let conn = store.conn().unwrap();
            conn.execute(
                "UPDATE conversations SET deleted_at = 0 WHERE id = 'c1'",
                [],
            )
            .unwrap();
        }
        assert_eq!(store.purge_expired(super::TRASH_RETENTION_DAYS).unwrap(), 1);
        assert!(store.conversation_json("c1", true).unwrap().is_none());
        assert!(store.list_conversations("trash").unwrap().is_empty());

        // A fresh store on the same file must not duplicate or lose the index.
        store.save_conversation("c2", "第二条", json, true).unwrap();
        drop(store);
        let reopened = super::Store::open(&path).unwrap();
        assert_eq!(reopened.list_conversations("active").unwrap().len(), 1);
        assert!(!reopened.search_fts("部署", 10).unwrap().is_empty());
    }

    #[test]
    fn schema_is_versioned_and_reopening_is_stable() {
        let dir = std::env::temp_dir().join(format!("besides-schema-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("schema.sqlite");
        let _ = std::fs::remove_file(&path);

        let store = super::Store::open(&path).unwrap();
        let version = {
            let conn = store.conn().unwrap();
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(version, 2);
        drop(store);

        // Reopening an already-migrated database must be a no-op, not a re-run.
        let reopened = super::Store::open(&path).unwrap();
        let version2 = {
            let conn = reopened.conn().unwrap();
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(version2, 2);
    }

    #[test]
    fn pre_versioning_database_converges_on_open() {
        // What a build from before `user_version` shipped would have left on
        // disk: the original conversations table, no lifecycle columns, version 0.
        let dir = std::env::temp_dir().join(format!("besides-legacy-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("legacy.sqlite");
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                r#"CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, json TEXT NOT NULL
                 );
                 INSERT INTO conversations (id,title,created_at,updated_at,json)
                 VALUES ('c1','旧对话',1,1,'[{"id":"m1","role":"user","parts":[{"type":"text","text":"旧数据要能被检索"}]}]');"#,
            )
            .unwrap();
        }

        let store = super::Store::open(&path).unwrap();
        let version = {
            let conn = store.conn().unwrap();
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(version, 2);

        // The lifecycle columns were backfilled onto the legacy table... (the
        // guard is scoped: `search_fts` below locks the same mutex, and a
        // std::sync::Mutex deadlocks if the same thread locks it twice.)
        {
            let conn = store.conn().unwrap();
            let archived: Option<i64> = conn
                .query_row(
                    "SELECT archived_at FROM conversations WHERE id = 'c1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(archived.is_none());
            let state_rows: i64 = conn
                .query_row("SELECT COUNT(*) FROM app_state", [], |r| r.get(0))
                .unwrap();
            assert_eq!(state_rows, 0);
        }
        // ...and the boot backfill made the pre-indexing row searchable.
        assert!(!store.search_fts("旧数据", 10).unwrap().is_empty());
    }

    fn fresh_store(name: &str) -> (super::Store, std::path::PathBuf) {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("besides-{name}-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.sqlite");
        let _ = std::fs::remove_file(&path);
        (super::Store::open(&path).unwrap(), path)
    }

    #[test]
    fn last_active_conversation_prefers_the_key_then_falls_back() {
        let (store, _path) = fresh_store("last-active");
        assert_eq!(store.load_active_conversation().unwrap(), None);

        store.save_conversation("c1", "一", "[]", true).unwrap();
        store.save_conversation("c2", "二", "[]", true).unwrap();
        // Saving c2 records it as active, but an explicit switch can point elsewhere.
        assert_eq!(
            store.load_active_conversation().unwrap().as_deref(),
            Some("c2")
        );
        store.set_last_active_conversation(Some("c1")).unwrap();
        assert_eq!(
            store.load_active_conversation().unwrap().as_deref(),
            Some("c1")
        );

        // Archived and trashed rows are never restored; the newest active wins.
        store.set_state(&["c1".into()], "archive").unwrap();
        assert_eq!(
            store.load_active_conversation().unwrap().as_deref(),
            Some("c2")
        );
        store.set_state(&["c2".into()], "trash").unwrap();
        assert_eq!(store.load_active_conversation().unwrap(), None);

        store.set_last_active_conversation(Some("c1")).unwrap();
        assert_eq!(store.load_active_conversation().unwrap(), None);
        store.set_last_active_conversation(Some("")).unwrap();
        assert_eq!(store.load_active_conversation().unwrap(), None);
    }

    #[test]
    fn saving_a_conversation_marks_it_active_in_the_same_transaction() {
        let (store, _path) = fresh_store("save-marks-active");
        store.save_conversation("old", "旧", "[]", true).unwrap();
        store.set_last_active_conversation(Some("old")).unwrap();
        store.save_conversation("fresh", "新", "[]", true).unwrap();
        assert_eq!(
            store.load_active_conversation().unwrap().as_deref(),
            Some("fresh")
        );
    }

    #[test]
    fn background_save_does_not_steal_last_active() {
        let (store, _path) = fresh_store("background-save");
        store.save_conversation("a", "甲", "[]", true).unwrap();
        store.save_conversation("b", "乙", "[]", false).unwrap();
        assert_eq!(
            store.load_active_conversation().unwrap().as_deref(),
            Some("a")
        );
    }

    #[test]
    fn version_one_database_gains_app_state() {
        let (store, path) = fresh_store("v1-upgrade");
        store.save_conversation("v1", "旧会话", "[]", true).unwrap();
        drop(store);
        {
            // Simulate a database written by the v1 build: no app_state yet.
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("DROP TABLE app_state; PRAGMA user_version = 1;")
                .unwrap();
        }

        let store = super::Store::open(&path).unwrap();
        let version = {
            let conn = store.conn().unwrap();
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(version, 2);
        {
            let conn = store.conn().unwrap();
            let rows: i64 = conn
                .query_row("SELECT COUNT(*) FROM app_state", [], |r| r.get(0))
                .unwrap();
            assert_eq!(rows, 0);
        }
        assert!(store.conversation_json("v1", true).unwrap().is_some());
    }
}
