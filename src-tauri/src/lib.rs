mod mcp;
mod memory;
mod store;

use mcp::{McpState, ServerConfig};
use memory::MemoryState;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use store::Store;
use tauri::{Manager, State};
#[cfg(desktop)]
use tauri_plugin_window_state::StateFlags;

/// Geometry only. VISIBLE is deliberately excluded: if a future tray-hide is
/// added, persisting it would make the next launch start with no window.
#[cfg(desktop)]
const WINDOW_STATE_FLAGS: StateFlags = StateFlags::POSITION
    .union(StateFlags::SIZE)
    .union(StateFlags::MAXIMIZED);

/// Managed last in `setup`. Android can load the WebView before the event-loop
/// Ready callback runs `setup`; `ipc.ts` polls `app_ready` so boot commands wait
/// until Store/MemoryState/McpState are actually available.
struct AppReady;

#[tauri::command]
fn app_ready(app: tauri::AppHandle) -> bool {
    app.try_state::<AppReady>().is_some()
}

/// Resolve the `.env` file: use the requested path when it exists, otherwise fall back
/// to the app data dir, the executable dir, the working dir and its parent.
fn resolve_env_path(requested: &str, app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let mut candidates = vec![std::path::PathBuf::from(requested)];
    if let Ok(dir) = app.path().app_data_dir() {
        candidates.push(dir.join(".env"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join(".env"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join(".env"));
        candidates.push(cwd.join("..").join(".env"));
    }
    candidates
        .into_iter()
        .find(|p| p.file_name().and_then(|n| n.to_str()) == Some(".env") && p.is_file())
}

fn load_env_blocking(
    path: String,
    app: tauri::AppHandle,
) -> Result<HashMap<String, String>, String> {
    if std::path::Path::new(&path)
        .file_name()
        .and_then(|n| n.to_str())
        != Some(".env")
    {
        return Err("只能加载名为 .env 的文件".to_string());
    }
    let path = resolve_env_path(&path, &app).ok_or_else(|| {
        format!(
            "未找到 .env：请把 .env 放到应用数据目录，或在设置中填写正确的绝对路径（当前：{path}）"
        )
    })?;
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut map = HashMap::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            let value = value
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .to_string();
            map.insert(key.trim().to_string(), value);
        }
    }
    Ok(map)
}

#[tauri::command]
async fn load_env(path: String, app: tauri::AppHandle) -> Result<HashMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(move || load_env_blocking(path, app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn list_conversations(
    view: String,
    store: State<'_, Arc<Store>>,
) -> Result<Vec<store::Conversation>, String> {
    store.list_conversations(&view).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_conversation(
    id: String,
    include_trash: bool,
    store: State<'_, Arc<Store>>,
) -> Result<Option<String>, String> {
    store
        .conversation_json(&id, include_trash)
        .map_err(|e| e.to_string())
}

/// Save-and-index is O(conversation size): JSON parse plus a full FTS rebuild.
#[tauri::command]
async fn save_conversation(
    id: String,
    title: String,
    json: String,
    remember: bool,
    store: State<'_, Arc<Store>>,
    memory: State<'_, Arc<MemoryState>>,
) -> Result<(), String> {
    let store = store.inner().clone();
    let memory = memory.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .save_conversation(&id, &title, &json, remember)
            .map_err(|e| e.to_string())?;
        // Best-effort evidence snapshot: the ledger ignores duplicate/edited
        // messages and never blocks saving the conversation itself.
        memory.ingest_conversation(&id, &json);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Persist display-only heartspeech annotations (whispers, memory refs, source
/// badges) on one message. Never restamps the conversation, renames it, or
/// triggers search indexing.
#[tauri::command]
async fn annotate_message(
    conversation_id: String,
    message_id: String,
    annotations: Value,
    store: State<'_, Arc<Store>>,
) -> Result<bool, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .annotate_message(&conversation_id, &message_id, &annotations)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn load_active_conversation(store: State<'_, Arc<Store>>) -> Result<Option<String>, String> {
    store.load_active_conversation().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_last_active_conversation(
    id: Option<String>,
    store: State<'_, Arc<Store>>,
) -> Result<(), String> {
    store
        .set_last_active_conversation(id.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn rename_conversation(
    id: String,
    title: String,
    store: State<'_, Arc<Store>>,
) -> Result<(), String> {
    store
        .rename_conversation(&id, &title)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn conversations_set_state(
    ids: Vec<String>,
    action: String,
    store: State<'_, Arc<Store>>,
) -> Result<usize, String> {
    store.set_state(&ids, &action).map_err(|e| e.to_string())
}

/// Permanently delete conversations from both the app store and the memory
/// ledger's evidence layer. Ledger evidence is removed first so a failure can
/// be retried while the rows still exist; a broken/unavailable ledger must not
/// block emptying the trash (it reports `unavailable` instead of touching data).
fn purge_conversations_with_memory(
    store: &Store,
    memory: &MemoryState,
    ids: &[String],
) -> Result<usize, String> {
    for id in ids {
        if memory.is_available() {
            memory.purge_conversation(id)?;
        } else {
            eprintln!("[memory-ledger] ledger unavailable; skipped evidence purge for {id}");
        }
    }
    store.purge(ids).map_err(|e| e.to_string())
}

#[tauri::command]
async fn conversations_purge(
    ids: Vec<String>,
    store: State<'_, Arc<Store>>,
    memory: State<'_, Arc<MemoryState>>,
) -> Result<usize, String> {
    let store = store.inner().clone();
    let memory = memory.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        purge_conversations_with_memory(&store, &memory, &ids)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn conversations_purge_expired(
    days: Option<i64>,
    store: State<'_, Arc<Store>>,
    memory: State<'_, Arc<MemoryState>>,
) -> Result<usize, String> {
    let store = store.inner().clone();
    let memory = memory.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ids = store
            .expired_trash_ids(days.unwrap_or(store::TRASH_RETENTION_DAYS))
            .map_err(|e| e.to_string())?;
        purge_conversations_with_memory(&store, &memory, &ids)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn history_search_fts(
    query: String,
    limit: i64,
    store: State<'_, Arc<Store>>,
) -> Result<Vec<store::HistoryHit>, String> {
    store.search_fts(&query, limit).map_err(|e| e.to_string())
}

/// The vector scan reads every `conv_chunks` row, so keep it off the main thread.
#[tauri::command]
async fn history_search_vectors(
    model: String,
    embedding: Vec<f32>,
    limit: i64,
    store: State<'_, Arc<Store>>,
) -> Result<Vec<store::HistoryHit>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .search_vectors(&model, &embedding, limit)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn history_index_pending(
    model: String,
    limit: i64,
    store: State<'_, Arc<Store>>,
) -> Result<Vec<store::PendingMessage>, String> {
    store
        .pending_index(&model, limit)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn history_put_embeddings(
    conv_id: String,
    msg_id: String,
    model: String,
    hash: String,
    texts: Vec<String>,
    embeddings: Vec<Vec<f32>>,
    store: State<'_, Arc<Store>>,
) -> Result<usize, String> {
    store
        .put_embeddings(&conv_id, &msg_id, &model, &hash, &texts, &embeddings)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn history_index_stats(
    model: String,
    store: State<'_, Arc<Store>>,
) -> Result<store::IndexStats, String> {
    store.index_stats(&model).map_err(|e| e.to_string())
}

#[tauri::command]
fn mcp_list_servers(store: State<'_, Arc<Store>>) -> Result<Vec<ServerConfig>, String> {
    let mut out = Vec::new();
    for raw in store.all_server_configs().map_err(|e| e.to_string())? {
        if let Ok(cfg) = serde_json::from_str::<ServerConfig>(&raw) {
            out.push(cfg);
        }
    }
    Ok(out)
}

#[tauri::command]
fn mcp_save_server(
    server: ServerConfig,
    state: State<'_, Arc<McpState>>,
    store: State<'_, Arc<Store>>,
) -> Result<(), String> {
    let raw = serde_json::to_string(&server).map_err(|e| e.to_string())?;
    store
        .save_server(&server.id, &server.name, server.enabled, &raw)
        .map_err(|e| e.to_string())?;
    mcp::evict(state.inner().as_ref(), &server.id);
    if server.enabled {
        state
            .servers
            .lock()
            .map_err(|e| e.to_string())?
            .insert(server.id.clone(), server);
    }
    Ok(())
}

#[tauri::command]
fn mcp_remove_server(
    id: String,
    state: State<'_, Arc<McpState>>,
    store: State<'_, Arc<Store>>,
) -> Result<(), String> {
    store.remove_server(&id).map_err(|e| e.to_string())?;
    mcp::evict(state.inner().as_ref(), &id);
    Ok(())
}

#[tauri::command]
async fn mcp_list_tools(state: State<'_, Arc<McpState>>) -> Result<mcp::ToolsResult, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mcp::list_tools(&state).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn mcp_call_tool(
    server_id: String,
    name: String,
    args: Value,
    state: State<'_, Arc<McpState>>,
) -> Result<Value, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        mcp::call_tool(&state, &server_id, &name, args).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn write_debug_log(
    name: String,
    text: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let safe: String = name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
            .collect();
        if safe.is_empty() {
            return Err("invalid log name".to_string());
        }
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(safe);
        std::fs::write(&path, text).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Credential-store service name; one entry per stored API key.
const SECRET_SERVICE: &str = "com.local.besides";

/// Initialize the platform's native credential store once per process.
/// Windows Credential Manager / macOS Keychain / Android Keystore.
fn init_credential_store() -> Result<(), String> {
    static INIT: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
    INIT.get_or_init(|| {
        #[cfg(windows)]
        {
            let store = windows_native_keyring_store::Store::new().map_err(|e| e.to_string())?;
            keyring_core::set_default_store(store);
            Ok(())
        }
        #[cfg(target_os = "macos")]
        {
            let store =
                apple_native_keyring_store::keychain::Store::new().map_err(|e| e.to_string())?;
            keyring_core::set_default_store(store);
            Ok(())
        }
        #[cfg(target_os = "android")]
        {
            let store = android_native_keyring_store::Store::new().map_err(|e| e.to_string())?;
            keyring_core::set_default_store(store);
            Ok(())
        }
        #[cfg(not(any(windows, target_os = "macos", target_os = "android")))]
        {
            Err("当前平台没有系统凭据存储".to_string())
        }
    })
    .clone()
}

fn secret_entry(key: &str) -> Result<keyring_core::Entry, String> {
    init_credential_store()?;
    keyring_core::Entry::new(SECRET_SERVICE, key).map_err(|e| e.to_string())
}

/// Store an API key in the OS credential store (Windows Credential Manager /
/// macOS Keychain / Android Keystore). Unavailable platforms and the browser
/// preview return an error; the frontend then keeps the key in plain settings.
#[tauri::command]
async fn secret_put(key: String, value: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        secret_entry(&key)?
            .set_password(&value)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read a stored key; `None` means the entry does not exist yet.
#[tauri::command]
async fn secret_get(key: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || match secret_entry(&key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring_core::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Remove a stored key (provider deletion). Missing entries are not an error.
#[tauri::command]
async fn secret_delete(key: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || match secret_entry(&key)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring_core::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init());
    // Remember geometry only. Never persist VISIBLE: a future tray-hide
    // would otherwise make the next launch start with no window at all.
    // The plugin is a no-op crate on Android/iOS, so it is desktop-only.
    #[cfg(desktop)]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::default()
            .with_state_flags(WINDOW_STATE_FLAGS)
            .build(),
    );
    builder
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = Store::open(&dir.join("besides.sqlite"))?;
            let memory = MemoryState::open(&dir.join("memory-ledger.db"));
            // Import pre-ledger memories once, then remember that the import ran
            // so later deletions/forgets are never resurrected on restart. Only
            // mark completion when every row migrated (unavailable ledger / row
            // failures leave the flag clear so the next start retries).
            if memory.is_available() && !store.legacy_memories_migrated()? {
                let legacy = store.legacy_memories()?;
                let outcome = memory.migrate_legacy_memories(&legacy);
                if !legacy.is_empty() {
                    eprintln!(
                        "[memory-ledger] migrated {}/{} legacy memories ({} failed)",
                        outcome.migrated,
                        legacy.len(),
                        outcome.failed
                    );
                }
                if outcome.failed == 0 {
                    // The ledger now owns these rows; remove the legacy copy so
                    // forget/purge cannot leave readable text in besides.sqlite.
                    store.clear_legacy_memories()?;
                    store.mark_legacy_memories_migrated()?;
                }
            }
            // Deleted conversations are only restorable for a limited window;
            // expired trash must also drop its ledger evidence.
            let expired = store.expired_trash_ids(store::TRASH_RETENTION_DAYS)?;
            if let Err(err) = purge_conversations_with_memory(&store, &memory, &expired) {
                eprintln!("[memory-ledger] purge expired conversations failed: {err}");
            }
            let mut servers = HashMap::new();
            for raw in store.all_server_configs()? {
                if let Ok(cfg) = serde_json::from_str::<ServerConfig>(&raw) {
                    servers.insert(cfg.id.clone(), cfg);
                }
            }
            app.manage(Arc::new(McpState {
                servers: Mutex::new(servers),
                ..Default::default()
            }));
            app.manage(Arc::new(store));
            app.manage(Arc::new(memory));
            app.manage(AppReady);
            // Windows caches the exe icon by path; set the window icon explicitly
            // so the taskbar picks up a regenerated brand mark on launch.
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(icon) = tauri::image::Image::from_app_icon_resource(256) {
                    let _ = window.set_icon(icon);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_ready,
            load_env,
            list_conversations,
            get_conversation,
            save_conversation,
            annotate_message,
            load_active_conversation,
            set_last_active_conversation,
            rename_conversation,
            conversations_set_state,
            conversations_purge,
            conversations_purge_expired,
            history_search_fts,
            history_search_vectors,
            history_index_pending,
            history_put_embeddings,
            history_index_stats,
            mcp_list_servers,
            mcp_save_server,
            mcp_remove_server,
            mcp_list_tools,
            mcp_call_tool,
            write_debug_log,
            memory::memory_ledger_list,
            memory::memory_ledger_detail,
            memory::memory_ledger_recall,
            memory::memory_ledger_begin_turn,
            memory::memory_ledger_advance_turn,
            memory::memory_ledger_cancel_turn,
            memory::memory_ledger_embedding_targets,
            memory::memory_ledger_put_embedding,
            memory::memory_ledger_embedding_stats,
            memory::memory_ledger_narrative_prompt,
            memory::memory_ledger_propose_event,
            memory::memory_ledger_events,
            memory::memory_ledger_propose,
            memory::memory_ledger_feedback,
            memory::memory_ledger_update_thread,
            memory::memory_ledger_supersede,
            memory::memory_ledger_archive,
            memory::memory_ledger_restore,
            memory::memory_ledger_purge,
            memory::memory_ledger_ingest_turn,
            secret_put,
            secret_get,
            secret_delete
        ])
        .build(tauri::generate_context!())
        .expect("error while building BeSides")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                // Never leave uvx/python MCP children orphaned on Windows.
                if let Some(state) = app_handle.try_state::<Arc<McpState>>() {
                    if let Ok(mut children) = state.children.lock() {
                        for (_, mut child) in children.drain() {
                            let _ = child.kill();
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(desktop)]
    #[test]
    fn window_state_flags_never_persist_visibility() {
        assert!(!WINDOW_STATE_FLAGS.contains(StateFlags::VISIBLE));
        assert!(WINDOW_STATE_FLAGS.contains(StateFlags::POSITION));
        assert!(WINDOW_STATE_FLAGS.contains(StateFlags::SIZE));
        assert!(WINDOW_STATE_FLAGS.contains(StateFlags::MAXIMIZED));
    }
}
