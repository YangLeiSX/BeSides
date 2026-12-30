use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;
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

/// Current Unix time in seconds (the unit used by every timestamp column).
pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

// Current on-disk schema version is 2. Append an `if version < N` block in
// `migrate` for future changes; each block stamps its own literal version so
// an interrupted upgrade can be resumed on the next open.

/// Single-row application state. The last active conversation is written when
/// the user switches conversations (and in `save_conversation`'s transaction),
/// never at exit: async IPC from a closing webview is not reliable.
const LAST_ACTIVE_CONVERSATION_KEY: &str = "last_active_conversation_id";

pub struct Store {
    conn: Mutex<Connection>,
}

/// One row from the pre-ledger `memories` table, read once on upgrade.
#[derive(Debug, Clone)]
pub struct LegacyMemory {
    pub content: String,
    pub status: String,
    pub source: String,
    pub created_at: i64,
    pub updated_at: i64,
}

const LEGACY_MEMORY_MIGRATED_KEY: &str = "legacy_memories_migrated";
/// Conversation ids already deleted from `besides.sqlite` whose memory-ledger
/// evidence still needs purging. Persisted in `app_state` in the same
/// transaction as the row deletion, so a crash, a busy/unavailable ledger or a
/// failed ledger purge can never lose the cleanup duty.
const PENDING_LEDGER_PURGE_KEY: &str = "pending_ledger_purge";
const DISPLAY_ANNOTATION_KEYS: [&str; 3] = ["whispers", "memoryRefs", "sources"];

/// Keep display-only annotation fields from the previous stored transcript when
/// an incoming save omitted them (a background annotation can finish after the
/// next turn was already composed from an older client snapshot).
fn merge_display_annotations(previous_json: Option<&str>, incoming_json: &str) -> String {
    let Some(previous_raw) = previous_json else {
        return incoming_json.to_string();
    };
    // Cheap pre-check before parsing the (potentially large, image-bearing)
    // previous transcript: most saves have no display annotations at all.
    if !DISPLAY_ANNOTATION_KEYS
        .iter()
        .any(|key| previous_raw.contains(&format!("\"{key}\"")))
    {
        return incoming_json.to_string();
    }
    let Ok(Value::Array(mut incoming)) = serde_json::from_str::<Value>(incoming_json) else {
        return incoming_json.to_string();
    };
    let Ok(Value::Array(previous)) = serde_json::from_str::<Value>(previous_raw) else {
        return incoming_json.to_string();
    };
    let mut prior: std::collections::HashMap<String, Vec<(String, Value)>> =
        std::collections::HashMap::new();
    for message in previous {
        let Some(obj) = message.as_object() else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            continue;
        };
        for key in DISPLAY_ANNOTATION_KEYS {
            if let Some(value) = obj.get(key) {
                if value
                    .as_array()
                    .map(|items| !items.is_empty())
                    .unwrap_or(false)
                {
                    prior
                        .entry(id.to_string())
                        .or_default()
                        .push((key.to_string(), value.clone()));
                }
            }
        }
    }
    if prior.is_empty() {
        return incoming_json.to_string();
    }
    let mut changed = false;
    for message in &mut incoming {
        let Some(obj) = message.as_object_mut() else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        let Some(entries) = prior.get(&id) else {
            continue;
        };
        for (key, value) in entries {
            let has_incoming = obj
                .get(key)
                .map(|existing| {
                    existing
                        .as_array()
                        .map(|items| !items.is_empty())
                        .unwrap_or(true)
                })
                .unwrap_or(false);
            if !has_incoming {
                obj.insert(key.clone(), value.clone());
                changed = true;
            }
        }
    }
    if changed {
        Value::Array(incoming).to_string()
    } else {
        incoming_json.to_string()
    }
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
    if version < 3 {
        let tx = conn.transaction()?;
        // Tombstones prevent a late/queued save from resurrecting a purged
        // conversation as a brand-new active row.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS purged_conversations (
                id TEXT PRIMARY KEY,
                purged_at INTEGER NOT NULL
             );",
        )?;
        tx.pragma_update(None, "user_version", 3)?;
        tx.commit()?;
    }
    if version < 4 {
        // FTS5 cannot index ordinary columns declared UNINDEXED: every
        // `conv_id = ?` / `role IN (...)` predicate on `conv_search` was a full
        // virtual-table scan. Keep the searchable rows in a normal table with
        // B-tree indexes and make `conv_search` an external-content FTS index
        // over `conv_entries.body` (triggers keep both in sync).
        let tx = conn.transaction()?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS conv_entries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conv_id TEXT NOT NULL,
                msg_id TEXT NOT NULL,
                role TEXT NOT NULL,
                hash TEXT NOT NULL,
                body TEXT NOT NULL,
                UNIQUE(conv_id, msg_id)
             );
             CREATE INDEX IF NOT EXISTS idx_conv_entries_conv ON conv_entries(conv_id, role);
             INSERT OR IGNORE INTO conv_entries (conv_id, msg_id, role, hash, body)
                 SELECT conv_id, msg_id, role, hash, body FROM conv_search;
             DROP TABLE conv_search;",
        )?;
        let trigram = "CREATE VIRTUAL TABLE conv_search USING fts5(
                body, content='conv_entries', content_rowid='id', tokenize='trigram'
             )";
        if tx.execute_batch(trigram).is_err() {
            tx.execute_batch(
                "CREATE VIRTUAL TABLE conv_search USING fts5(
                    body, content='conv_entries', content_rowid='id'
                 )",
            )?;
        }
        tx.execute_batch(
            "CREATE TRIGGER IF NOT EXISTS conv_entries_ai AFTER INSERT ON conv_entries BEGIN
                INSERT INTO conv_search(rowid, body) VALUES (new.id, new.body);
             END;
             CREATE TRIGGER IF NOT EXISTS conv_entries_ad AFTER DELETE ON conv_entries BEGIN
                INSERT INTO conv_search(conv_search, rowid, body) VALUES('delete', old.id, old.body);
             END;
             CREATE TRIGGER IF NOT EXISTS conv_entries_au AFTER UPDATE ON conv_entries BEGIN
                INSERT INTO conv_search(conv_search, rowid, body) VALUES('delete', old.id, old.body);
                INSERT INTO conv_search(rowid, body) VALUES (new.id, new.body);
             END;",
        )?;
        tx.execute_batch("INSERT INTO conv_search(conv_search) VALUES('rebuild');")?;
        tx.pragma_update(None, "user_version", 4)?;
        tx.commit()?;
    }
    Ok(())
}

fn read_pending_ledger_purge(conn: &Connection) -> Result<Vec<String>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_state WHERE key = ?1",
            params![PENDING_LEDGER_PURGE_KEY],
            |row| row.get(0),
        )
        .optional()?;
    Ok(raw
        .and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok())
        .unwrap_or_default())
}

fn write_pending_ledger_purge_tx(tx: &Connection, ids: &[String]) -> Result<()> {
    if ids.is_empty() {
        tx.execute(
            "DELETE FROM app_state WHERE key = ?1",
            params![PENDING_LEDGER_PURGE_KEY],
        )?;
    } else {
        tx.execute(
            "INSERT INTO app_state (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![PENDING_LEDGER_PURGE_KEY, serde_json::to_string(ids)?],
        )?;
    }
    Ok(())
}

fn append_pending_ledger_purge_tx(tx: &Connection, ids: &[String]) -> Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut pending = read_pending_ledger_purge(tx)?;
    for id in ids {
        if !pending.iter().any(|existing| existing == id) {
            pending.push(id.clone());
        }
    }
    write_pending_ledger_purge_tx(tx, &pending)
}

fn delete_conversation_tx(tx: &Connection, id: &str, now: i64) -> Result<bool> {
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM conversations WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Ok(false);
    }
    // Deleting from the content table fires the FTS delete trigger; never run
    // a non-MATCH predicate against the FTS virtual table itself.
    tx.execute("DELETE FROM conv_entries WHERE conv_id = ?1", params![id])?;
    tx.execute("DELETE FROM conv_chunks WHERE conv_id = ?1", params![id])?;
    tx.execute("DELETE FROM conversations WHERE id = ?1", params![id])?;
    tx.execute(
        "INSERT INTO purged_conversations (id, purged_at) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET purged_at = excluded.purged_at",
        params![id, now],
    )?;
    Ok(true)
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let mut conn = Connection::open(path)?;
        // SQLite's built-in lower()/LIKE only folds ASCII; short non-ASCII
        // search terms need Unicode case folding on both sides.
        conn.create_scalar_function(
            "besides_lower",
            1,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8
                | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let value: String = ctx.get(0)?;
                Ok(value.to_lowercase())
            },
        )?;
        migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// One-time upgrade path for conversations saved before the search index
    /// existed. Run on a background thread after startup so a large legacy
    /// database does not block the UI-ready gate. Each batch acquires the
    /// store lock separately so foreground commands interleave between batches.
    pub fn backfill_index(&self) -> Result<()> {
        loop {
            let mut conn = self.conn()?;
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
        now_secs()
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
                (SELECT COUNT(*) FROM conv_entries e
                  WHERE e.conv_id=c.id AND e.role IN ('user','assistant'))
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

    /// Read the legacy `memories` table left over from the store-backed memory
    /// implementation. Used once to import rows into the ledger.
    pub fn legacy_memories(&self) -> Result<Vec<LegacyMemory>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT content, status, source, created_at, COALESCE(updated_at, created_at)
             FROM memories ORDER BY COALESCE(updated_at, created_at) ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(LegacyMemory {
                content: row.get(0)?,
                status: row.get(1)?,
                source: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Drop the imported legacy rows once the ledger owns them, so permanent
    /// memory purge/forget is not undone by a stale copy in `besides.sqlite`.
    pub fn clear_legacy_memories(&self) -> Result<()> {
        let conn = self.conn()?;
        conn.execute("DELETE FROM memories", [])?;
        Ok(())
    }

    pub fn legacy_memories_migrated(&self) -> Result<bool> {
        let conn = self.conn()?;
        let flag: Option<String> = conn
            .query_row(
                "SELECT value FROM app_state WHERE key = ?1",
                params![LEGACY_MEMORY_MIGRATED_KEY],
                |row| row.get(0),
            )
            .optional()?;
        Ok(flag.is_some())
    }

    pub fn mark_legacy_memories_migrated(&self) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO app_state (key, value) VALUES (?1, '1')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![LEGACY_MEMORY_MIGRATED_KEY],
        )?;
        Ok(())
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
        // A background annotation job for an older message may finish after a
        // newer turn was composed from a stale client snapshot. Preserve those
        // display-only annotations instead of dropping them on the next save.
        let prior: Option<(String, Option<i64>)> = tx
            .query_row(
                "SELECT json, deleted_at FROM conversations WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((_, deleted_at)) = &prior {
            // A trashed conversation is read-only until restored: a late save
            // must neither write new turns into it nor silently revive it.
            if deleted_at.is_some() {
                return Err(anyhow!("conversation {id} is in trash; restore it first"));
            }
        } else {
            let purged: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM purged_conversations WHERE id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .optional()?;
            if purged.is_some() {
                return Err(anyhow!("conversation {id} was permanently deleted"));
            }
        }
        let prior_json = prior.as_ref().map(|(json, _)| json.as_str());
        let merged_json = merge_display_annotations(prior_json, json);
        tx.execute(
            "INSERT INTO conversations (id,title,created_at,updated_at,json,indexed_at)
             VALUES (?1,?2,?3,?4,?5,?4)
             ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, json=excluded.json,
                indexed_at=excluded.indexed_at, archived_at=NULL",
            params![id, title, now, now, merged_json],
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
        index_conversation(&tx, id, &stored_title, &merged_json)?;
        tx.commit()?;
        Ok(())
    }

    /// Attach display-only heartspeech annotations to one message without
    /// touching title, timestamps, search indexes or any other message.
    pub fn annotate_message(
        &self,
        conversation_id: &str,
        message_id: &str,
        annotations: &Value,
    ) -> Result<bool> {
        let Some(annotation_obj) = annotations.as_object() else {
            return Ok(false);
        };
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let raw: Option<String> = tx
            .query_row(
                "SELECT json FROM conversations WHERE id = ?1 AND deleted_at IS NULL",
                params![conversation_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(raw) = raw else {
            return Ok(false);
        };
        let Ok(Value::Array(mut messages)) = serde_json::from_str::<Value>(&raw) else {
            return Ok(false);
        };
        let Some(message) = messages
            .iter_mut()
            .find(|m| m.get("id").and_then(Value::as_str) == Some(message_id))
        else {
            return Ok(false);
        };
        let Some(target) = message.as_object_mut() else {
            return Ok(false);
        };
        for key in DISPLAY_ANNOTATION_KEYS {
            let Some(value) = annotation_obj.get(key) else {
                continue;
            };
            let non_empty = value
                .as_array()
                .map(|items| !items.is_empty())
                .unwrap_or(false);
            if non_empty {
                target.insert(key.to_string(), value.clone());
            } else if value.is_array() {
                target.remove(key);
            }
        }
        let updated = serde_json::to_string(&Value::Array(messages))?;
        tx.execute(
            "UPDATE conversations SET json = ?1 WHERE id = ?2",
            params![updated, conversation_id],
        )?;
        tx.commit()?;
        Ok(true)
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
            "UPDATE conv_entries SET body = ?1, hash = ?2 WHERE conv_id = ?3 AND role = 'title'",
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

    /// Irreversible: drop the matching rows and every search artefact attached
    /// to them in ONE transaction, tombstone the ids and queue their memory
    /// ledger evidence for cleanup. Returns the ids that actually existed.
    pub fn purge(&self, ids: &[String]) -> Result<Vec<String>> {
        let mut conn = self.conn()?;
        let now = Self::now();
        let tx = conn.transaction()?;
        let mut deleted = Vec::new();
        for id in ids {
            if delete_conversation_tx(&tx, id, now)? {
                deleted.push(id.clone());
            }
        }
        append_pending_ledger_purge_tx(&tx, &deleted)?;
        tx.commit()?;
        Ok(deleted)
    }

    /// Delete only rows that are STILL in the trash and expired at transaction
    /// time. A conversation restored just before the delete is skipped, which
    /// closes the select-then-delete TOCTOU window.
    pub fn purge_expired(&self, days: i64) -> Result<Vec<String>> {
        let cutoff = Self::now() - days.max(0) * 86_400;
        let mut conn = self.conn()?;
        let now = Self::now();
        let tx = conn.transaction()?;
        let ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM conversations WHERE deleted_at IS NOT NULL AND deleted_at <= ?1",
            )?;
            let rows = stmt.query_map(params![cutoff], |row| row.get::<_, String>(0))?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };
        let mut deleted = Vec::new();
        for id in &ids {
            if delete_conversation_tx(&tx, id, now)? {
                deleted.push(id.clone());
            }
        }
        append_pending_ledger_purge_tx(&tx, &deleted)?;
        tx.commit()?;
        Ok(deleted)
    }

    /// Ids whose SQLite row is gone but whose memory-ledger evidence has not
    /// been confirmed purged yet.
    pub fn pending_ledger_purge(&self) -> Result<Vec<String>> {
        let conn = self.conn()?;
        read_pending_ledger_purge(&conn)
    }

    /// Persist the remaining ids after a cleanup attempt.
    #[cfg(test)]
    pub fn set_pending_ledger_purge(&self, ids: &[String]) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        write_pending_ledger_purge_tx(&tx, ids)?;
        tx.commit()?;
        Ok(())
    }

    /// Atomically remove ids whose ledger cleanup succeeded from the retry
    /// queue. The read-modify-write runs in one IMMEDIATE transaction so a
    /// concurrent purge that appended new ids after our snapshot is never
    /// overwritten by a stale full-queue write.
    pub fn complete_pending_ledger_purge(&self, done: &[String]) -> Result<()> {
        if done.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut pending = read_pending_ledger_purge(&tx)?;
        let before = pending.len();
        pending.retain(|id| !done.iter().any(|d| d == id));
        if pending.len() != before {
            write_pending_ledger_purge_tx(&tx, &pending)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Keyword search over titles and message bodies. Trashed conversations are excluded.
    #[cfg(test)]
    pub fn search_fts(&self, query: &str, limit: i64) -> Result<Vec<HistoryHit>> {
        self.search_fts_excluding(query, limit, None)
    }

    /// Same as `search_fts`, optionally excluding one conversation id in SQL
    /// (so the model-facing history tool never loses candidates to top-K
    /// results that all come from the conversation currently being viewed).
    pub fn search_fts_excluding(
        &self,
        query: &str,
        limit: i64,
        exclude_conv_id: Option<&str>,
    ) -> Result<Vec<HistoryHit>> {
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
        // Sub-3-char terms cannot go through the trigram index. They are pushed
        // into SQL as LIKE predicates (with wildcards escaped) so LIMIT is only
        // applied after every term matched.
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
            let mut sql = String::from(
                "SELECT e.conv_id, e.msg_id, e.role, e.body, c.title, c.updated_at,
                        c.archived_at IS NOT NULL
                 FROM conv_search
                 JOIN conv_entries e ON e.id = conv_search.rowid
                 JOIN conversations c ON c.id = e.conv_id
                 WHERE conv_search MATCH ? AND c.deleted_at IS NULL",
            );
            for _ in &short {
                sql.push_str(" AND besides_lower(e.body) LIKE ? ESCAPE '\\'");
            }
            if exclude_conv_id.is_some() {
                sql.push_str(" AND c.id != ?");
            }
            sql.push_str(" ORDER BY bm25(conv_search) LIMIT ?");
            let mut values: Vec<rusqlite::types::Value> = Vec::new();
            values.push(expr.into());
            for term in &short {
                values.push(format!("%{}%", escape_like(term)).into());
            }
            if let Some(exclude) = exclude_conv_id {
                values.push(exclude.to_string().into());
            }
            values.push(limit.into());
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), |row| {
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
                hits.push(HistoryHit {
                    conv_id,
                    title,
                    msg_id,
                    role,
                    text: snippet(&body, query, 140),
                    // Rank-based score: the merge step uses list position anyway.
                    score: 1.0 / (1.0 + i as f64),
                    updated_at,
                    archived: archived != 0,
                });
            }
        }

        // Trigram needs 3+ characters, so short CJK queries and misspellings that
        // tokenize to nothing fall back to a substring scan over conv_entries.
        if hits.is_empty() && !terms.is_empty() {
            let mut sql = String::from(
                "SELECT e.conv_id, e.msg_id, e.role, e.body, c.title, c.updated_at,
                        c.archived_at IS NOT NULL
                 FROM conv_entries e
                 JOIN conversations c ON c.id = e.conv_id
                 WHERE c.deleted_at IS NULL",
            );
            let mut values: Vec<rusqlite::types::Value> = Vec::new();
            if let Some(exclude) = exclude_conv_id {
                sql.push_str(" AND c.id != ?");
                values.push(exclude.to_string().into());
            }
            for term in &terms {
                sql.push_str(" AND besides_lower(e.body) LIKE ? ESCAPE '\\'");
                values.push(format!("%{}%", escape_like(&term.to_lowercase())).into());
            }
            sql.push_str(" ORDER BY c.updated_at DESC, e.conv_id, e.msg_id LIMIT ?");
            values.push(limit.into());
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), |row| {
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
            for (rank, row) in rows.enumerate() {
                let (conv_id, msg_id, role, body, title, updated_at, archived) = row?;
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
            }
        }
        Ok(hits)
    }

    /// Messages whose vector is missing, stale or built with another embedding model.
    pub fn pending_index(&self, model: &str, limit: i64) -> Result<Vec<PendingMessage>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT e.conv_id, e.msg_id, e.role, e.body, e.hash
             FROM conv_entries e JOIN conversations c ON c.id = e.conv_id
             WHERE e.role IN ('user','assistant') AND c.deleted_at IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM conv_chunks h
                 WHERE h.conv_id = e.conv_id AND h.msg_id = e.msg_id
                   AND h.hash = e.hash AND h.model = ?1
               )
             ORDER BY c.updated_at DESC, e.msg_id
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
        let mut dim: Option<usize> = None;
        for (i, embedding) in embeddings.iter().enumerate() {
            if embedding.is_empty() || embedding.iter().any(|v| !v.is_finite()) {
                return Err(anyhow!("embedding vector {i} is empty or invalid"));
            }
            match dim {
                None => dim = Some(embedding.len()),
                Some(expected) if expected != embedding.len() => {
                    return Err(anyhow!(
                        "embedding vectors in one batch have mixed dimensions"
                    ));
                }
                _ => {}
            }
        }
        let Some(dim) = dim else {
            return Ok(0);
        };
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let stored: Option<String> = tx
            .query_row(
                "SELECT hash FROM conv_entries WHERE conv_id = ?1 AND msg_id = ?2",
                params![conv_id, msg_id],
                |row| row.get(0),
            )
            .optional()?;
        if stored.as_deref() != Some(hash) {
            return Ok(0);
        }
        // A model whose output dimension changed invalidates every stored vector
        // of that model; drop the other-dimension rows so they become pending
        // again instead of silently scoring 0 forever.
        tx.execute(
            "DELETE FROM conv_chunks WHERE model = ?1 AND LENGTH(embedding) != ?2",
            params![model, (dim * 4) as i64],
        )?;
        tx.execute(
            "DELETE FROM conv_chunks WHERE conv_id = ?1 AND msg_id = ?2",
            params![conv_id, msg_id],
        )?;
        for (i, (text, embedding)) in texts.iter().zip(embeddings.iter()).enumerate() {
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

    #[cfg(test)]
    pub fn search_vectors(
        &self,
        model: &str,
        embedding: &[f32],
        limit: i64,
    ) -> Result<Vec<HistoryHit>> {
        self.search_vectors_excluding(model, embedding, limit, None)
    }

    /// Same as `search_vectors`, optionally excluding one conversation in SQL.
    pub fn search_vectors_excluding(
        &self,
        model: &str,
        embedding: &[f32],
        limit: i64,
        exclude_conv_id: Option<&str>,
    ) -> Result<Vec<HistoryHit>> {
        if embedding.is_empty() {
            return Ok(Vec::new());
        }
        // Read rows while holding the store lock, then score/sort after dropping
        // it so a long vector scan cannot block saves and reads.
        type VectorRow = (String, String, String, Vec<u8>, String, i64, i64, String);
        let rows: Vec<VectorRow> = {
            let conn = self.conn()?;
            let mut sql = String::from(
                "SELECT h.conv_id, h.msg_id, h.text, h.embedding,
                        c.title, c.updated_at, c.archived_at IS NOT NULL, e.role
                 FROM conv_chunks h
                 JOIN conv_entries e ON e.conv_id = h.conv_id AND e.msg_id = h.msg_id
                     AND e.hash = h.hash
                 JOIN conversations c ON c.id = h.conv_id
                 WHERE h.model = ? AND c.deleted_at IS NULL",
            );
            let mut values: Vec<rusqlite::types::Value> = vec![model.to_string().into()];
            if let Some(exclude) = exclude_conv_id {
                sql.push_str(" AND c.id != ?");
                values.push(exclude.to_string().into());
            }
            let mut stmt = conn.prepare(&sql)?;
            let mapped = stmt.query_map(rusqlite::params_from_iter(values.iter()), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, String>(7)?,
                ))
            })?;
            mapped.collect::<std::result::Result<Vec<_>, _>>()?
        };
        let mut scored = Vec::new();
        for (conv_id, msg_id, text, blob, title, updated_at, archived, role) in rows {
            let vector = blob_to_vec(&blob);
            if vector.len() != embedding.len() {
                // A vector from another embedding dimension is stale; skip it
                // (the next put_embeddings call purges mismatched chunks).
                continue;
            }
            let score = cosine(embedding, &vector) as f64;
            scored.push((
                score,
                HistoryHit {
                    conv_id,
                    title,
                    msg_id,
                    role,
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
            "SELECT COUNT(*) FROM conv_entries e JOIN conversations c ON c.id = e.conv_id
             WHERE e.role IN ('user','assistant') AND c.deleted_at IS NULL",
            [],
            |row| row.get(0),
        )?;
        // Count indexed *messages* (a long message can have several chunks),
        // matching the `messages` denominator shown in the UI.
        let indexed: i64 = conn.query_row(
            "SELECT COUNT(*) FROM conv_entries e
             JOIN conversations c ON c.id = e.conv_id
             WHERE e.role IN ('user','assistant') AND c.deleted_at IS NULL
               AND EXISTS (
                 SELECT 1 FROM conv_chunks h
                 WHERE h.conv_id = e.conv_id AND h.msg_id = e.msg_id
                   AND h.hash = e.hash AND h.model = ?1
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
}

#[cfg(test)]
impl Store {
    pub(crate) fn test_execute(&self, sql: &str) {
        self.conn().unwrap().execute_batch(sql).unwrap();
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

/// Incrementally reconcile the searchable rows for one conversation. Only
/// changed messages touch `conv_entries` (whose triggers update the FTS index),
/// so saving a long conversation does not delete and reinsert every message.
/// Embeddings are keyed by text hash and refreshed asynchronously; chunks for
/// removed/changed messages are dropped here.
fn index_conversation(tx: &Connection, conv_id: &str, title: &str, json: &str) -> Result<()> {
    let mut desired: Vec<(String, String, String, String)> = Vec::new();
    desired.push((
        String::new(),
        "title".to_string(),
        hash_text(title),
        title.to_string(),
    ));
    let messages: Vec<Value> = serde_json::from_str(json).unwrap_or_default();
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
        let hash = hash_text(&text);
        desired.push((msg_id.to_string(), role.to_string(), hash, text));
    }
    let mut existing: std::collections::HashMap<String, (String, String, String)> =
        std::collections::HashMap::new();
    {
        let mut stmt =
            tx.prepare("SELECT msg_id, role, hash, body FROM conv_entries WHERE conv_id = ?1")?;
        let rows = stmt.query_map(params![conv_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        for row in rows {
            let (msg_id, role, hash, body) = row?;
            existing.insert(msg_id, (role, hash, body));
        }
    }
    let mut keep = std::collections::HashSet::with_capacity(desired.len());
    for (msg_id, role, hash, body) in &desired {
        if !keep.insert(msg_id.clone()) {
            continue;
        }
        match existing.get(msg_id) {
            Some((r, h, b)) if r == role && h == hash && b == body => {}
            Some(_) => {
                tx.execute(
                    "UPDATE conv_entries SET role = ?1, hash = ?2, body = ?3
                     WHERE conv_id = ?4 AND msg_id = ?5",
                    params![role, hash, body, conv_id, msg_id],
                )?;
            }
            None => {
                tx.execute(
                    "INSERT INTO conv_entries (conv_id, msg_id, role, hash, body)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![conv_id, msg_id, role, hash, body],
                )?;
            }
        }
    }
    for msg_id in existing.keys() {
        if !keep.contains(msg_id) {
            tx.execute(
                "DELETE FROM conv_entries WHERE conv_id = ?1 AND msg_id = ?2",
                params![conv_id, msg_id],
            )?;
        }
    }
    tx.execute(
        "DELETE FROM conv_chunks WHERE conv_id = ?1 AND NOT EXISTS (
            SELECT 1 FROM conv_entries e
            WHERE e.conv_id = conv_chunks.conv_id AND e.msg_id = conv_chunks.msg_id
              AND e.hash = conv_chunks.hash
         )",
        params![conv_id],
    )?;
    Ok(())
}

fn escape_like(term: &str) -> String {
    term.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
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
    fn annotate_message_merges_display_fields_without_overwriting_turns() {
        let dir = std::env::temp_dir().join(format!("besides-annotate-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let store = super::Store::open(&dir.join("annotate.sqlite")).unwrap();
        let first = r#"[{"id":"u1","role":"user","parts":[{"type":"text","text":"hi"}]},{"id":"a1","role":"assistant","parts":[{"type":"text","text":"answer"}]}]"#;
        store.save_conversation("c1", "title", first, true).unwrap();
        let annotations = serde_json::json!({
            "whispers": [{"text": "低语", "evidence": [{"kind": "user", "id": "u1"}]}],
            "memoryRefs": [{"memoryId": "m1", "content": "事实", "version": 2, "date": "2026-12-23"}],
            "sources": [{"kind": "verified"}]
        });
        assert!(store.annotate_message("c1", "a1", &annotations).unwrap());
        assert!(!store
            .annotate_message("c1", "missing", &annotations)
            .unwrap());
        let saved: serde_json::Value =
            serde_json::from_str(&store.conversation_json("c1", true).unwrap().unwrap()).unwrap();
        assert_eq!(saved[1]["whispers"][0]["text"], "低语");
        assert_eq!(saved[1]["memoryRefs"][0]["memoryId"], "m1");
        assert_eq!(saved[1]["sources"][0]["kind"], "verified");

        // A newer turn saved from a stale client snapshot (no annotations on a1)
        // must not drop the annotations that were persisted in between.
        let next = r#"[{"id":"u1","role":"user","parts":[{"type":"text","text":"hi"}]},{"id":"a1","role":"assistant","parts":[{"type":"text","text":"answer"}]},{"id":"u2","role":"user","parts":[{"type":"text","text":"again"}]}]"#;
        store.save_conversation("c1", "title", next, true).unwrap();
        let merged: serde_json::Value =
            serde_json::from_str(&store.conversation_json("c1", true).unwrap().unwrap()).unwrap();
        assert_eq!(merged.as_array().unwrap().len(), 3);
        assert_eq!(merged[1]["whispers"][0]["text"], "低语");
        assert_eq!(merged[2]["role"], "user");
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

        // A later message save must not revert a title set by the background job.
        store
            .save_conversation("c1", "新对话", "[1]", true)
            .unwrap();
        assert_eq!(
            store.list_conversations("active").unwrap()[0].title,
            "新标题"
        );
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
        // Nothing was restored: the expired trash row is deleted atomically.
        assert_eq!(
            store.purge_expired(super::TRASH_RETENTION_DAYS).unwrap(),
            vec!["c1".to_string()]
        );
        assert!(store.conversation_json("c1", true).unwrap().is_none());
        assert!(store.list_conversations("trash").unwrap().is_empty());
        // The deleted id is queued for ledger evidence cleanup and tombstoned.
        assert_eq!(
            store.pending_ledger_purge().unwrap(),
            vec!["c1".to_string()]
        );
        assert!(store.save_conversation("c1", "x", "[]", false).is_err());
        store.set_pending_ledger_purge(&[]).unwrap();
        assert!(store.pending_ledger_purge().unwrap().is_empty());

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
        assert_eq!(version, 4);
        drop(store);

        // Reopening an already-migrated database must be a no-op, not a re-run.
        let reopened = super::Store::open(&path).unwrap();
        let version2 = {
            let conn = reopened.conn().unwrap();
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(version2, 4);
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
        assert_eq!(version, 4);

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
        // ...and the startup backfill (run in the background after AppReady)
        // makes the pre-indexing row searchable.
        store.backfill_index().unwrap();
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
            // Simulate a database written by the v1 build: no app_state, and the
            // original all-columns FTS table instead of the v4 conv_entries schema.
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "DROP TABLE app_state;
                 DROP TRIGGER IF EXISTS conv_entries_ai;
                 DROP TRIGGER IF EXISTS conv_entries_ad;
                 DROP TRIGGER IF EXISTS conv_entries_au;
                 DROP TABLE conv_search;
                 DROP TABLE conv_entries;
                 CREATE VIRTUAL TABLE conv_search USING fts5(
                     conv_id UNINDEXED, msg_id UNINDEXED, role UNINDEXED, hash UNINDEXED,
                     body, tokenize='trigram'
                 );
                 PRAGMA user_version = 1;",
            )
            .unwrap();
        }

        let store = super::Store::open(&path).unwrap();
        let version = {
            let conn = store.conn().unwrap();
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(version, 4);
        {
            let conn = store.conn().unwrap();
            let rows: i64 = conn
                .query_row("SELECT COUNT(*) FROM app_state", [], |r| r.get(0))
                .unwrap();
            assert_eq!(rows, 0);
        }
        assert!(store.conversation_json("v1", true).unwrap().is_some());
    }

    #[test]
    fn purge_expired_skips_conversations_restored_before_deletion() {
        let (store, _path) = fresh_store("purge-expired-race");
        store.save_conversation("old", "旧", "[]", true).unwrap();
        store
            .save_conversation("restored", "恢复", "[]", true)
            .unwrap();
        store.save_conversation("recent", "新", "[]", true).unwrap();
        store
            .set_state(&["old".into(), "restored".into(), "recent".into()], "trash")
            .unwrap();
        {
            let conn = store.conn().unwrap();
            // `old` expired long ago; `restored` was expired too but the user
            // restored it before the purge transaction runs.
            conn.execute(
                "UPDATE conversations SET deleted_at = 0 WHERE id = 'old'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE conversations SET deleted_at = 1 WHERE id = 'restored'",
                [],
            )
            .unwrap();
        }
        store.set_state(&["restored".into()], "restore").unwrap();
        let deleted = store.purge_expired(super::TRASH_RETENTION_DAYS).unwrap();
        assert_eq!(deleted, vec!["old".to_string()]);
        // The restored conversation and the not-yet-expired trash row survive.
        assert!(store
            .conversation_json("restored", false)
            .unwrap()
            .is_some());
        assert!(store.conversation_json("recent", true).unwrap().is_some());
        assert_eq!(
            store.pending_ledger_purge().unwrap(),
            vec!["old".to_string()]
        );
    }

    #[test]
    fn trashed_conversation_rejects_chat_saves_until_restored() {
        let (store, _path) = fresh_store("trash-readonly");
        let json = r#"[{"id":"u1","role":"user","parts":[{"type":"text","text":"hi"}]}]"#;
        store.save_conversation("c1", "标题", json, true).unwrap();
        store.set_state(&["c1".into()], "trash").unwrap();
        // A late/background save must not write into or revive a trashed row.
        assert!(store.save_conversation("c1", "标题", json, false).is_err());
        assert!(store.save_conversation("c1", "标题", json, true).is_err());
        assert_eq!(store.list_conversations("trash").unwrap().len(), 1);
        assert!(store.list_conversations("active").unwrap().is_empty());
        store.set_state(&["c1".into()], "restore").unwrap();
        store.save_conversation("c1", "标题", json, true).unwrap();
        assert_eq!(store.list_conversations("active").unwrap().len(), 1);
    }

    #[test]
    fn search_filters_all_terms_in_sql_before_limit_and_escapes_like_wildcards() {
        let (store, _path) = fresh_store("search-filters");
        // An older conversation has both `besides` and the short term `部署`.
        let old_json = r#"[{"id":"m-old","role":"user","parts":[{"type":"text","text":"besides 老记录 部署方案"}]}]"#;
        store
            .save_conversation("old", "旧", old_json, true)
            .unwrap();
        // Many newer conversations match only the long term, so a LIMIT applied
        // before the short-term filter (the old bug) would hide the older hit.
        for i in 0..12 {
            let json = format!(
                r#"[{{"id":"m-new-{i}","role":"user","parts":[{{"type":"text","text":"besides 新记录 {i}"}}]}}]"#
            );
            store
                .save_conversation(&format!("new-{i}"), "新", &json, true)
                .unwrap();
        }
        let hits = store.search_fts("besides 部署", 2).unwrap();
        assert_eq!(hits.len(), 1, "hits: {hits:?}");
        assert_eq!(hits[0].conv_id, "old");

        // LIKE fallback for short terms must escape `%` / `_` wildcards.
        for i in 0..12 {
            let json = format!(
                r#"[{{"id":"lit-{i}","role":"user","parts":[{{"type":"text","text":"普通文字 xs 占位 {i}"}}]}}]"#
            );
            store
                .save_conversation(&format!("lit-{i}"), "占位", &json, true)
                .unwrap();
        }
        let literal = r#"[{"id":"m-pct","role":"user","parts":[{"type":"text","text":"百分号%s标记 在这里"}]}]"#;
        store
            .save_conversation("pct", "百分号", literal, true)
            .unwrap();
        let hits = store.search_fts("%s", 5).unwrap();
        assert_eq!(hits.len(), 1, "wildcard leaked into LIKE: {hits:?}");
        assert_eq!(hits[0].conv_id, "pct");
    }

    #[test]
    fn reindexing_reconciles_entries_and_fts_incrementally() {
        let (store, _path) = fresh_store("reindex");
        let first = r#"[{"id":"u1","role":"user","parts":[{"type":"text","text":"第一条 旧关键词甲"}]},{"id":"a1","role":"assistant","parts":[{"type":"text","text":"回答一"}]}]"#;
        store.save_conversation("c1", "标题", first, true).unwrap();
        assert!(!store.search_fts("旧关键词甲", 5).unwrap().is_empty());
        assert_eq!(
            store.list_conversations("active").unwrap()[0].message_count,
            2
        );

        // Editing replaces the first message and appends a second turn: the
        // removed text must vanish from search, new text must be indexed.
        let second = r#"[{"id":"u1b","role":"user","parts":[{"type":"text","text":"第一条 新关键词乙"}]},{"id":"a1b","role":"assistant","parts":[{"type":"text","text":"回答一"}]},{"id":"u2","role":"user","parts":[{"type":"text","text":"第二条 追加丙"}]}]"#;
        store.save_conversation("c1", "标题", second, true).unwrap();
        assert!(store.search_fts("旧关键词甲", 5).unwrap().is_empty());
        assert_eq!(store.search_fts("新关键词乙", 5).unwrap().len(), 1);
        assert_eq!(store.search_fts("追加丙", 5).unwrap().len(), 1);
        assert_eq!(
            store.list_conversations("active").unwrap()[0].message_count,
            3
        );
        // Vector pending list follows the reconciled entry hashes (3 messages).
        assert_eq!(store.pending_index("bge-m3", 10).unwrap().len(), 3);
        drop(store);
    }

    #[test]
    fn manual_purge_is_atomic_and_tombstones_every_deleted_id() {
        let (store, _path) = fresh_store("purge-atomic");
        store.save_conversation("a", "甲", "[]", true).unwrap();
        store.save_conversation("b", "乙", "[]", true).unwrap();
        let deleted = store
            .purge(&["a".into(), "b".into(), "missing".into()])
            .unwrap();
        assert_eq!(deleted, vec!["a".to_string(), "b".to_string()]);
        let mut pending = store.pending_ledger_purge().unwrap();
        pending.sort();
        assert_eq!(pending, vec!["a".to_string(), "b".to_string()]);
        assert!(store.list_conversations("active").unwrap().is_empty());
        assert!(store.save_conversation("a", "甲", "[]", false).is_err());
    }

    #[test]
    fn completing_pending_ledger_purge_removes_only_purged_ids() {
        let (store, _path) = fresh_store("pending-complete");
        for id in ["a", "b", "c"] {
            store.save_conversation(id, id, "[]", true).unwrap();
            store.purge(&[id.to_string()]).unwrap();
        }
        assert_eq!(
            store.pending_ledger_purge().unwrap(),
            vec!["a".to_string(), "b".to_string(), "c".to_string()]
        );
        // Complete only "a": a stale retry carrying an already-removed id must
        // leave the newer "c" queued rather than overwrite the whole queue.
        store
            .complete_pending_ledger_purge(&["a".to_string()])
            .unwrap();
        assert_eq!(
            store.pending_ledger_purge().unwrap(),
            vec!["b".to_string(), "c".to_string()]
        );
        store
            .complete_pending_ledger_purge(&["a".to_string(), "b".to_string()])
            .unwrap();
        assert_eq!(store.pending_ledger_purge().unwrap(), vec!["c".to_string()]);
        store
            .complete_pending_ledger_purge(&["c".to_string()])
            .unwrap();
        assert!(store.pending_ledger_purge().unwrap().is_empty());
    }

    #[test]
    fn index_stats_counts_messages_not_chunks() {
        let (store, _path) = fresh_store("stats-chunks");
        let long_body = "长消息内容 ".repeat(400);
        let json = format!(
            r#"[{{"id":"m1","role":"user","parts":[{{"type":"text","text":"{long_body}"}}]}}]"#
        );
        store.save_conversation("c1", "标题", &json, true).unwrap();
        let pending = store.pending_index("bge-m3", 10).unwrap();
        assert_eq!(pending.len(), 1);
        let hash = pending[0].hash.clone();
        let chunks = vec![pending[0].text.clone(), "第二段".to_string()];
        let embeddings = vec![vec![1.0, 0.0], vec![0.5, 0.5]];
        assert_eq!(
            store
                .put_embeddings("c1", "m1", "bge-m3", &hash, &chunks, &embeddings)
                .unwrap(),
            2
        );
        let stats = store.index_stats("bge-m3").unwrap();
        assert_eq!((stats.messages, stats.indexed), (1, 1));
    }

    #[test]
    fn short_non_ascii_terms_match_case_insensitively_in_both_search_paths() {
        let (store, _path) = fresh_store("search-unicode");
        let json =
            r#"[{"id":"m1","role":"user","parts":[{"type":"text","text":"总结记录 ÉS 方案"}]}]"#;
        store.save_conversation("c1", "标题", json, true).unwrap();
        // Fallback path (only short terms): Unicode lower-cased LIKE.
        let hits = store.search_fts("és", 5).unwrap();
        assert_eq!(hits.len(), 1, "hits: {hits:?}");
        // FTS path with a long trigram term plus the short non-ASCII term.
        let hits = store.search_fts("总结记录 és", 5).unwrap();
        assert_eq!(hits.len(), 1, "hits: {hits:?}");
        assert!(store.search_fts("éx", 5).unwrap().is_empty());
    }

    #[test]
    fn reopening_keeps_dormant_kb_tables_and_rows_untouched() {
        let (store, path) = fresh_store("kb-dormant");
        {
            let conn = store.conn().unwrap();
            conn.execute(
                "INSERT INTO kb_bases (name, embedding_model, created_at) VALUES ('旧知识库', 'bge-m3', 1)",
                [],
            )
            .unwrap();
            let base_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO kb_chunks (base_id, filename, chunk_index, text, embedding)
                 VALUES (?1, 'notes.md', 0, '旧文档内容', '[0.1,0.2]')",
                [base_id],
            )
            .unwrap();
        }
        drop(store);

        let reopened = super::Store::open(&path).unwrap();
        let conn = reopened.conn().unwrap();
        let bases: i64 = conn
            .query_row("SELECT COUNT(*) FROM kb_bases", [], |r| r.get(0))
            .unwrap();
        let chunks: i64 = conn
            .query_row("SELECT COUNT(*) FROM kb_chunks", [], |r| r.get(0))
            .unwrap();
        let name: String = conn
            .query_row("SELECT name FROM kb_bases LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let index: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_chunks_base'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(bases, 1);
        assert_eq!(chunks, 1);
        assert_eq!(name, "旧知识库");
        assert_eq!(index, 1);
    }
}
