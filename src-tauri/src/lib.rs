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
    // Deferred self-test helper only: release binaries must not expose a command
    // that can read arbitrary `.../.env` files from disk.
    #[cfg(not(debug_assertions))]
    {
        let _ = (path, app);
        Err("自测 .env 读取仅在开发构建中可用".to_string())
    }
    #[cfg(debug_assertions)]
    {
        tauri::async_runtime::spawn_blocking(move || load_env_blocking(path, app))
            .await
            .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
async fn list_conversations(
    view: String,
    store: State<'_, Arc<Store>>,
) -> Result<Vec<store::Conversation>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.list_conversations(&view).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_conversation(
    id: String,
    include_trash: bool,
    store: State<'_, Arc<Store>>,
) -> Result<Option<String>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .conversation_json(&id, include_trash)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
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
async fn load_active_conversation(store: State<'_, Arc<Store>>) -> Result<Option<String>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.load_active_conversation().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn set_last_active_conversation(
    id: Option<String>,
    store: State<'_, Arc<Store>>,
) -> Result<(), String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .set_last_active_conversation(id.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn rename_conversation(
    id: String,
    title: String,
    store: State<'_, Arc<Store>>,
) -> Result<(), String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .rename_conversation(&id, &title)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn conversations_set_state(
    ids: Vec<String>,
    action: String,
    store: State<'_, Arc<Store>>,
) -> Result<usize, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.set_state(&ids, &action).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Retry ledger evidence cleanup for ids already deleted from `besides.sqlite`.
/// Ids whose ledger purge still fails stay queued for the next attempt; a
/// broken or unavailable ledger must never block emptying the trash, and a
/// store deletion is never lost because the cleanup duty is committed in the
/// same SQLite transaction as the row deletion.
fn drain_pending_ledger_purge(store: &Store, memory: &MemoryState) -> usize {
    let Ok(pending) = store.pending_ledger_purge() else {
        return 0;
    };
    if pending.is_empty() {
        return 0;
    }
    let mut purged_ids = Vec::new();
    for id in pending {
        match memory.purge_conversation(&id) {
            Ok(_) => purged_ids.push(id),
            Err(err) => eprintln!("[memory-ledger] deferred evidence purge for {id}: {err}"),
        }
    }
    // Only remove the ids this attempt actually purged, inside one transaction:
    // a concurrent purge may have appended new ids since our snapshot.
    if let Err(err) = store.complete_pending_ledger_purge(&purged_ids) {
        eprintln!("[memory-ledger] failed to persist pending evidence purge: {err}");
    }
    purged_ids.len()
}

/// Permanently delete explicit conversations: one SQLite transaction removes
/// the rows/search artefacts, tombstones the ids and queues ledger cleanup;
/// the ledger purge is attempted immediately and retried later on failure.
fn purge_conversations_with_memory(
    store: &Store,
    memory: &MemoryState,
    ids: &[String],
) -> Result<usize, String> {
    let deleted = store.purge(ids).map_err(|e| e.to_string())?;
    drain_pending_ledger_purge(store, memory);
    Ok(deleted.len())
}

/// Atomically delete only conversations that are still trashed and expired at
/// deletion time, so a concurrent restore can never be deleted by a stale id
/// list. The ledger cleanup follows the same retry queue as manual purges.
fn purge_expired_conversations_with_memory(
    store: &Store,
    memory: &MemoryState,
    days: i64,
) -> Result<usize, String> {
    let deleted = store.purge_expired(days).map_err(|e| e.to_string())?;
    drain_pending_ledger_purge(store, memory);
    Ok(deleted.len())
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
        purge_expired_conversations_with_memory(
            &store,
            &memory,
            days.unwrap_or(store::TRASH_RETENTION_DAYS),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_search_fts(
    query: String,
    limit: i64,
    exclude_conv_id: Option<String>,
    store: State<'_, Arc<Store>>,
) -> Result<Vec<store::HistoryHit>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .search_fts_excluding(&query, limit, exclude_conv_id.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The vector scan reads every `conv_chunks` row, so keep it off the main thread.
#[tauri::command]
async fn history_search_vectors(
    model: String,
    embedding: Vec<f32>,
    limit: i64,
    exclude_conv_id: Option<String>,
    store: State<'_, Arc<Store>>,
) -> Result<Vec<store::HistoryHit>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .search_vectors_excluding(&model, &embedding, limit, exclude_conv_id.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_index_pending(
    model: String,
    limit: i64,
    store: State<'_, Arc<Store>>,
) -> Result<Vec<store::PendingMessage>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .pending_index(&model, limit)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_put_embeddings(
    conv_id: String,
    msg_id: String,
    model: String,
    hash: String,
    texts: Vec<String>,
    embeddings: Vec<Vec<f32>>,
    store: State<'_, Arc<Store>>,
) -> Result<usize, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .put_embeddings(&conv_id, &msg_id, &model, &hash, &texts, &embeddings)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_index_stats(
    model: String,
    store: State<'_, Arc<Store>>,
) -> Result<store::IndexStats, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.index_stats(&model).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn mcp_list_servers(store: State<'_, Arc<Store>>) -> Result<Vec<ServerConfig>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for raw in store.all_server_configs().map_err(|e| e.to_string())? {
            if let Ok(cfg) = serde_json::from_str::<ServerConfig>(&raw) {
                out.push(cfg);
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn validate_mcp_server(server: &ServerConfig) -> Result<(), String> {
    if server.id.trim().is_empty() {
        return Err("MCP 服务器 ID 不能为空".to_string());
    }
    if server.id.chars().count() > 64 {
        return Err("MCP 服务器 ID 最长 64 个字符".to_string());
    }
    Ok(())
}

#[tauri::command]
async fn mcp_save_server(
    server: ServerConfig,
    state: State<'_, Arc<McpState>>,
    store: State<'_, Arc<Store>>,
) -> Result<(), String> {
    validate_mcp_server(&server)?;
    let state = state.inner().clone();
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let raw = serde_json::to_string(&server).map_err(|e| e.to_string())?;
        store
            .save_server(&server.id, &server.name, server.enabled, &raw)
            .map_err(|e| e.to_string())?;
        // Publish the new config first, then evict old runtime state. An
        // in-flight call therefore resolves the new config on its next lookup
        // (respawned children also carry a config fingerprint) and can never
        // resurrect the old environment.
        let saved_id = server.id.clone();
        {
            let mut servers = state.servers.lock().map_err(|e| e.to_string())?;
            if server.enabled {
                servers.insert(saved_id.clone(), server);
            } else {
                servers.remove(&saved_id);
            }
        }
        mcp::evict(state.as_ref(), &saved_id);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn mcp_remove_server(
    id: String,
    state: State<'_, Arc<McpState>>,
    store: State<'_, Arc<Store>>,
) -> Result<(), String> {
    let state = state.inner().clone();
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.remove_server(&id).map_err(|e| e.to_string())?;
        if let Ok(mut servers) = state.servers.lock() {
            servers.remove(&id);
        }
        mcp::evict(state.as_ref(), &id);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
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

fn looks_like_corrupt_db(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "not a database",
        "malformed",
        "corrupt",
        "file is encrypted",
        "database disk image",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Visible startup failure: release Windows builds have no console, so a bare
/// `expect`/`?` panic would just exit silently.
fn show_startup_error(message: &str) {
    eprintln!("[startup] {message}");
    #[cfg(windows)]
    {
        #[link(name = "user32")]
        extern "system" {
            fn MessageBoxW(
                hwnd: *mut core::ffi::c_void,
                text: *const u16,
                caption: *const u16,
                utype: u32,
            ) -> i32;
        }
        let text: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
        let caption: Vec<u16> = "BeSides 启动失败"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), 0x10);
        }
    }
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
            let dir = match app.path().app_data_dir() {
                Ok(dir) => dir,
                Err(err) => {
                    show_startup_error(&format!("无法定位应用数据目录：{err}"));
                    return Err(err.into());
                }
            };
            if let Err(err) = std::fs::create_dir_all(&dir) {
                show_startup_error(&format!(
                    "无法创建应用数据目录 {}：{err}",
                    dir.display()
                ));
                return Err(err.into());
            }
            let db_path = dir.join("besides.sqlite");
            let store = match Store::open(&db_path) {
                Ok(store) => store,
                Err(err) if looks_like_corrupt_db(&err.to_string()) => {
                    // Quarantine a corrupt database instead of silently exiting
                    // forever; the user can still recover the backup file.
                    let backup = dir.join(format!(
                        "besides.sqlite.corrupt-{}.bak",
                        store::now_secs()
                    ));
                    eprintln!(
                        "[startup] besides.sqlite appears corrupt ({err}); moving to {}",
                        backup.display()
                    );
                    let _ = std::fs::rename(&db_path, &backup);
                    for suffix in ["-wal", "-shm", "-journal"] {
                        let _ = std::fs::rename(
                            dir.join(format!("besides.sqlite{suffix}")),
                            dir.join(format!("{}{suffix}", backup.display())),
                        );
                    }
                    match Store::open(&db_path) {
                        Ok(store) => store,
                        Err(err) => {
                            show_startup_error(&format!(
                                "本地数据库损坏且无法重建：{err}\n原文件已备份为 {}",
                                backup.display()
                            ));
                            return Err(err.into());
                        }
                    }
                }
                Err(err) => {
                    show_startup_error(&format!(
                        "无法打开本地数据库 {}：{err}\n请检查磁盘空间与目录权限。",
                        db_path.display()
                    ));
                    return Err(err.into());
                }
            };
            let memory = MemoryState::open(&dir.join("memory-ledger.db"));
            let servers = {
                let mut map = HashMap::new();
                match store.all_server_configs() {
                    Ok(rows) => {
                        for raw in rows {
                            if let Ok(cfg) = serde_json::from_str::<ServerConfig>(&raw) {
                                map.insert(cfg.id.clone(), cfg);
                            }
                        }
                    }
                    Err(err) => eprintln!("[startup] failed to load MCP servers: {err}"),
                }
                map
            };
            let store = Arc::new(store);
            let memory = Arc::new(memory);
            app.manage(Arc::new(McpState {
                servers: Mutex::new(servers),
                ..Default::default()
            }));
            app.manage(Arc::clone(&store));
            app.manage(Arc::clone(&memory));
            // Mark ready only after all managed state exists (see AppReady docs).
            app.manage(AppReady);

            // Heavy maintenance runs in the background so the window becomes
            // usable immediately and never trips the frontend's 20s ready gate:
            // 1) index backfill for pre-index conversations,
            // 2) one-time legacy memory import,
            // 3) expired-trash cleanup + retry of any deferred ledger purge.
            let maintenance_store = Arc::clone(&store);
            let maintenance_memory = Arc::clone(&memory);
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(err) = maintenance_store.backfill_index() {
                    eprintln!("[startup] search index backfill failed: {err}");
                }
                match maintenance_store.legacy_memories_migrated() {
                    Ok(false) if maintenance_memory.is_available() => {
                        match maintenance_store.legacy_memories() {
                            Ok(legacy) => {
                                let outcome =
                                    maintenance_memory.migrate_legacy_memories(&legacy);
                                if !legacy.is_empty() {
                                    eprintln!(
                                        "[memory-ledger] migrated {}/{} legacy memories ({} failed)",
                                        outcome.migrated,
                                        legacy.len(),
                                        outcome.failed
                                    );
                                }
                                if outcome.failed == 0 {
                                    if let Err(err) = maintenance_store.clear_legacy_memories() {
                                        eprintln!("[memory-ledger] clearing legacy rows failed: {err}");
                                    } else if let Err(err) =
                                        maintenance_store.mark_legacy_memories_migrated()
                                    {
                                        eprintln!("[memory-ledger] marking legacy migration failed: {err}");
                                    }
                                }
                            }
                            Err(err) => eprintln!("[memory-ledger] reading legacy rows failed: {err}"),
                        }
                    }
                    Ok(_) => {}
                    Err(err) => eprintln!("[memory-ledger] legacy migration flag read failed: {err}"),
                }
                if let Err(err) = purge_expired_conversations_with_memory(
                    &maintenance_store,
                    &maintenance_memory,
                    store::TRASH_RETENTION_DAYS,
                ) {
                    eprintln!("[memory-ledger] purge expired conversations failed: {err}");
                }
                drain_pending_ledger_purge(&maintenance_store, &maintenance_memory);
            });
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
                        for (_, mut entry) in children.drain() {
                            let _ = entry.child.kill();
                            let _ = entry.child.wait();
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

    #[test]
    fn purge_queues_ledger_cleanup_when_ledger_is_unavailable_and_retries_later() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("besides-purge-queue-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("store.sqlite")).unwrap();
        store
            .save_conversation(
                "c1",
                "secret",
                r#"[{"id":"u1","role":"user","parts":[{"type":"text","text":"secret chat"}]}]"#,
                true,
            )
            .unwrap();
        store.set_state(&["c1".into()], "trash").unwrap();
        store.test_execute("UPDATE conversations SET deleted_at = 0 WHERE id = 'c1'");
        // A ledger that failed to open at startup must not block trash cleanup.
        let broken = MemoryState::open(&dir.join("missing-dir").join("memory-ledger.db"));
        assert!(!broken.is_available());
        assert_eq!(
            purge_expired_conversations_with_memory(&store, &broken, 30).unwrap(),
            1
        );
        assert!(store.conversation_json("c1", true).unwrap().is_none());
        assert_eq!(
            store.pending_ledger_purge().unwrap(),
            vec!["c1".to_string()]
        );

        // The deleted row's evidence still exists until a later, working ledger
        // drains the persisted cleanup queue.
        let healthy = MemoryState::open(std::path::Path::new(":memory:"));
        assert!(healthy.is_available());
        healthy.ingest_conversation(
            "c1",
            r#"[{"id":"u1","role":"user","parts":[{"type":"text","text":"secret chat"}],"createdAt":1766400000000}]"#,
        );
        assert!(healthy.conversation_evidence_for_test("c1").is_some());
        assert_eq!(drain_pending_ledger_purge(&store, &healthy), 1);
        assert!(store.pending_ledger_purge().unwrap().is_empty());
        assert!(healthy.conversation_evidence_for_test("c1").is_none());
    }
}
