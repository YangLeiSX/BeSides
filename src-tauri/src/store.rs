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
}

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

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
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
        Ok(Self { conn: Mutex::new(conn) })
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

    pub fn list_conversations(&self) -> Result<Vec<Conversation>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, title, created_at, updated_at FROM conversations ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Conversation {
                id: row.get(0)?,
                title: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn conversation_json(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT json FROM conversations WHERE id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        Ok(rows.next()?.map(|r| r.get(0)).transpose()?)
    }

    pub fn save_conversation(&self, id: &str, title: &str, json: &str) -> Result<()> {
        let conn = self.conn()?;
        let now = Self::now();
        conn.execute(
            "INSERT INTO conversations (id,title,created_at,updated_at,json) VALUES (?1,?2,?3,?4,?5)
             ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, json=excluded.json",
            params![id, title, now, now, json],
        )?;
        Ok(())
    }

    pub fn delete_conversation(&self, id: &str) -> Result<()> {
        let conn = self.conn()?;
        conn.execute("DELETE FROM conversations WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Update only the title, so a slow background title job cannot overwrite
    /// messages saved after it started.
    pub fn rename_conversation(&self, id: &str, title: &str) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE conversations SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, Self::now(), id],
        )?;
        Ok(())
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

    /// Changing the embedding model invalidates every stored vector, so clear the index.
    pub fn update_base_embedding_model(&self, id: i64, model: &str) -> Result<i64> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let deleted = tx.execute("DELETE FROM kb_chunks WHERE base_id = ?1", params![id])? as i64;
        tx.execute(
            "UPDATE kb_bases SET embedding_model = ?1 WHERE id = ?2",
            params![model, id],
        )?;
        tx.commit()?;
        Ok(deleted)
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
            Ok(KbFile { filename: row.get(0)?, chunks: row.get(1)? })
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
        hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
        hits.truncate(top_k.max(0) as usize);
        Ok(hits)
    }

    pub fn save_memory(&self, entry: &Value) -> Result<()> {
        let conn = self.conn()?;
        let get = |k: &str| entry.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let related = match entry.get("relatedIds") {
            Some(Value::Array(_)) => entry.get("relatedIds").unwrap().to_string(),
            Some(Value::String(s)) if !s.is_empty() => json!([s]).to_string(),
            _ => "[]".to_string(),
        };
        let created_at = entry
            .get("createdAt")
            .and_then(|v| v.as_i64())
            .unwrap_or_else(Self::now);
        conn.execute(
            "INSERT INTO memories (id,type,content,source,scope,assistant_id,status,related,created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(id) DO UPDATE SET
                content=excluded.content, type=excluded.type, source=excluded.source,
                scope=excluded.scope, assistant_id=excluded.assistant_id,
                status=excluded.status, related=excluded.related, created_at=excluded.created_at",
            params![
                get("id"), get("type"), get("content"), get("source"), get("scope"),
                get("assistantId"), get("status"), related, created_at
            ],
        )?;
        Ok(())
    }

    pub fn delete_memory(&self, id: &str) -> Result<()> {
        let conn = self.conn()?;
        conn.execute("DELETE FROM memories WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn list_memories(&self) -> Result<Vec<Value>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT id,type,content,source,scope,assistant_id,status,related,created_at FROM memories ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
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
            }))
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }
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
        store.save_conversation("c1", "title", "[]").unwrap();
        assert_eq!(store.list_conversations().unwrap().len(), 1);
        assert!(store.conversation_json("c1").unwrap().is_some());
        store.rename_conversation("c1", "新标题").unwrap();
        assert_eq!(store.list_conversations().unwrap()[0].title, "新标题");
        assert_eq!(store.conversation_json("c1").unwrap().unwrap(), "[]");
        let base = store.create_base("kb", "bge-m3").unwrap();
        let texts = vec!["hello".to_string(), "world".to_string()];
        let embeddings = vec![vec![1.0f32, 0.0], vec![0.0, 1.0]];
        assert_eq!(
            store.add_document(base, "bge-m3", "a.txt", &texts, &embeddings).unwrap(),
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
        let removed = store.update_base_embedding_model(base, "other-model").unwrap();
        assert_eq!(removed, 2);
        assert!(store.search(base, "other-model", &[1.0, 0.0], 2).unwrap().is_empty());
        assert_eq!(store.list_bases().unwrap()[0].embedding_model, "other-model");

        // A later message save must not revert a title set by the background job.
        store.save_conversation("c1", "新对话", "[1]").unwrap();
        assert_eq!(store.list_conversations().unwrap()[0].title, "新标题");

        store
            .save_memory(&serde_json::json!({
                "id": "m1", "type": "identity", "content": "x", "source": "extracted",
                "scope": "global", "status": "active", "relatedIds": ["m0"], "createdAt": 1
            }))
            .unwrap();
        let memories = store.list_memories().unwrap();
        assert_eq!(memories[0]["relatedIds"], serde_json::json!(["m0"]));
    }
}
