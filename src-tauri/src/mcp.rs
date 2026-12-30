use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
#[cfg(any(not(target_os = "android"), test))]
use std::ffi::{OsStr, OsString};
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(any(not(target_os = "android"), test))]
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout};
#[cfg(any(not(target_os = "android"), test))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};

/// Spawn console children (uvx/python MCP servers) without flashing a terminal.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Hard caps for untrusted server output so a hostile/buggy MCP server cannot
/// exhaust the app's memory before its timeout fires.
const MAX_MCP_HTTP_BYTES: usize = 16 * 1024 * 1024;
const MAX_STDIO_LINE_BYTES: usize = 16 * 1024 * 1024;
const MAX_TOOL_LIST_PAGES: usize = 50;

static NEXT_ID: AtomicI64 = AtomicI64::new(10);
static NEXT_CHILD_GEN: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Transport {
    Http {
        url: String,
        #[serde(default)]
        headers: HashMap<String, String>,
    },
    Stdio {
        command: String,
        args: Vec<String>,
        #[serde(default)]
        env: HashMap<String, String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: Transport,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
    pub server_id: String,
    pub remote_name: String,
}

/// One live STDIO child. The stdin handle has its own lock so writing a large
/// JSON-RPC request never holds the global `children` map lock (and therefore
/// cannot deadlock `evict`/`Exit`, which only touch the map).
pub struct ChildEntry {
    pub(crate) child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    generation: u64,
    /// Fingerprint of the command/args/env this child was spawned with, so a
    /// saved configuration change can never reuse a process from the old env.
    config_key: String,
}

pub struct Waiter {
    server_id: String,
    generation: u64,
    tx: mpsc::Sender<Value>,
}

#[derive(Default)]
pub struct McpState {
    pub servers: Mutex<HashMap<String, ServerConfig>>,
    pub children: Arc<Mutex<HashMap<String, ChildEntry>>>,
    /// JSON-RPC id -> one-shot receiver. A dedicated reader thread per child
    /// dispatches responses so concurrent calls never share a stdout lock.
    pub waiters: Arc<Mutex<HashMap<i64, Waiter>>>,
    pub sessions: Mutex<HashMap<String, String>>,
    /// server id -> runtime epoch in which `initialize` completed. A mark is
    /// only valid while the server's epoch still matches, so a runtime reset
    /// (config save/evict, child respawn, expired HTTP session) during the
    /// handshake can never leave a half-initialized connection marked ready.
    pub initialized: Arc<Mutex<HashMap<String, u64>>>,
    /// Per-server runtime epoch, bumped on every transport reset.
    pub epochs: Mutex<HashMap<String, u64>>,
    pub versions: Mutex<HashMap<String, String>>,
    /// Per-server handshake lock so concurrent list/call requests do not send
    /// two `initialize` handshakes at once.
    pub(crate) init_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

/// macOS GUI apps inherit launchd's minimal PATH (`/usr/bin:/bin:/usr/sbin:/sbin`),
/// so tools installed by Homebrew or uv (`~/.local/bin/uvx`) are invisible unless
/// we add the common user bin directories ourselves.
#[cfg(any(not(target_os = "android"), test))]
fn stdio_search_path(env: &HashMap<String, String>) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let current = env
        .get("PATH")
        .cloned()
        .or_else(|| std::env::var("PATH").ok());
    if let Some(path) = current {
        dirs.extend(std::env::split_paths(&path));
    }
    let mut extra: Vec<PathBuf> = Vec::new();
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let home = PathBuf::from(home);
        extra.push(home.join(".local").join("bin"));
        extra.push(home.join(".cargo").join("bin"));
        extra.push(home.join("bin"));
    }
    #[cfg(target_os = "macos")]
    {
        extra.push(PathBuf::from("/opt/homebrew/bin"));
        extra.push(PathBuf::from("/usr/local/bin"));
        extra.push(PathBuf::from("/opt/local/bin"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        extra.push(PathBuf::from("/usr/local/bin"));
    }
    for dir in extra {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

/// Resolve a STDIO command against the augmented PATH and expand a leading `~/`.
#[cfg(any(not(target_os = "android"), test))]
fn resolve_stdio_command(command: &str, path: &OsStr) -> PathBuf {
    let trimmed = command.trim();
    let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
        match std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            Some(home) => PathBuf::from(home).join(rest),
            None => PathBuf::from(trimmed),
        }
    } else {
        PathBuf::from(trimmed)
    };
    if expanded.is_absolute() || expanded.components().count() > 1 {
        return expanded;
    }
    for dir in std::env::split_paths(path) {
        let candidate = dir.join(trimmed);
        if candidate.is_file() {
            return candidate;
        }
    }
    expanded
}

fn spawn_stdio(command: &str, args: &[String], env: &HashMap<String, String>) -> Result<Child> {
    #[cfg(target_os = "android")]
    {
        let _ = (command, args, env);
        Err(anyhow!(
            "Android 不支持 STDIO MCP 服务，请改用 Streamable HTTP"
        ))
    }
    #[cfg(not(target_os = "android"))]
    {
        let path = stdio_search_path(env);
        let resolved = resolve_stdio_command(command, &path);
        let mut cmd = Command::new(&resolved);
        cmd.args(args)
            .envs(env)
            .env("PATH", &path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                anyhow!(
                    "找不到 STDIO 命令 `{}`（{}）：请填写可执行文件绝对路径，或确认已安装且在 PATH 中",
                    resolved.display(),
                    e
                )
            } else {
                anyhow!("启动 STDIO 命令 `{}` 失败：{}", resolved.display(), e)
            }
        })
    }
}

/// Read one child's stdout forever, routing responses to their waiting callers.
/// On EOF/error/oversized line the reader marks this exact child generation as
/// dead (removing it from `children`/`initialized` and dropping its waiters so
/// pending calls fail fast instead of waiting out a 600s timeout).
fn spawn_reader(
    stdout: ChildStdout,
    server_id: String,
    generation: u64,
    waiters: Arc<Mutex<HashMap<i64, Waiter>>>,
    children: Arc<Mutex<HashMap<String, ChildEntry>>>,
    initialized: Arc<Mutex<HashMap<String, u64>>>,
) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut buf = Vec::new();
            // Bounded read: at most MAX + 1 bytes per line, so a child that
            // never emits a newline cannot allocate unbounded memory.
            let read = (&mut reader)
                .take(MAX_STDIO_LINE_BYTES as u64 + 1)
                .read_until(b'\n', &mut buf);
            let n = match read {
                Ok(0) => break,
                Ok(n) => n,
                Err(_) => break,
            };
            if n > MAX_STDIO_LINE_BYTES {
                eprintln!("[mcp] stdio line from server {server_id} exceeded size limit");
                break;
            }
            let Ok(line) = std::str::from_utf8(&buf) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            if let Some(id) = value.get("id").and_then(|v| v.as_i64()) {
                let sender = waiters.lock().ok().and_then(|mut map| {
                    let ours = map
                        .get(&id)
                        .is_some_and(|w| w.server_id == server_id && w.generation == generation);
                    if ours {
                        map.remove(&id).map(|w| w.tx)
                    } else {
                        None
                    }
                });
                if let Some(sender) = sender {
                    let _ = sender.send(value);
                }
            }
            // Requests/notifications initiated by the server have no matching
            // waiter and are ignored; the client never sends them a response.
        }
        // Only clean up if this generation is still the registered child; a
        // newer respawned child must not be torn down by a late old reader.
        let removed = children.lock().ok().and_then(|mut map| {
            if map.get(&server_id).map(|c| c.generation) == Some(generation) {
                map.remove(&server_id)
            } else {
                None
            }
        });
        if let Some(mut entry) = removed {
            // Reap the exited child outside the map lock: on Unix dropping a
            // Child without wait() leaves a zombie process behind.
            let _ = entry.child.kill();
            let _ = entry.child.wait();
            if let Ok(mut set) = initialized.lock() {
                set.remove(&server_id);
            }
        }
        if let Ok(mut map) = waiters.lock() {
            map.retain(|_, w| !(w.server_id == server_id && w.generation == generation));
        }
    });
}

fn read_http_text(mut response: reqwest::blocking::Response, limit: usize) -> Result<String> {
    if let Some(length) = response.content_length() {
        if length > limit as u64 {
            return Err(anyhow!("MCP HTTP 响应超过大小上限（{limit} 字节）"));
        }
    }
    let mut out = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let n = response.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        if out.len() + n > limit {
            return Err(anyhow!("MCP HTTP 响应超过大小上限（{limit} 字节）"));
        }
        out.extend_from_slice(&chunk[..n]);
    }
    String::from_utf8(out).map_err(|e| anyhow!("MCP HTTP 响应不是有效 UTF-8：{e}"))
}

pub fn parse_sse_data(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("data:") {
            let data = rest.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(value) = serde_json::from_str::<Value>(data) {
                out.push(value);
            }
        }
    }
    out
}

fn parse_response(text: &str, id: i64, is_http: bool) -> Result<Value> {
    if is_http {
        if let Ok(value) = serde_json::from_str::<Value>(text) {
            if value.get("id").and_then(|v| v.as_i64()) == Some(id) {
                return Ok(value);
            }
        }
    }
    let values = if is_http {
        parse_sse_data(text)
    } else {
        text.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect()
    };
    values
        .into_iter()
        .find(|v| v.get("id").and_then(|x| x.as_i64()) == Some(id))
        .ok_or_else(|| {
            let preview: String = text.chars().take(300).collect();
            anyhow!("no rpc response for {} in {}", id, preview)
        })
}

fn current_server(state: &McpState, cfg: &ServerConfig) -> Result<ServerConfig> {
    let map = state.servers.lock().map_err(|_| anyhow!("lock poisoned"))?;
    map.get(&cfg.id)
        .cloned()
        .ok_or_else(|| anyhow!("MCP server {} is no longer configured", cfg.id))
}

/// Return the live child for `cfg`, respawning when the previous process has
/// exited. A respawn clears the stale `initialized` mark so the handshake runs
/// again; a dead child is removed instead of being reused forever.
fn stdio_config_key(command: &str, args: &[String], env: &HashMap<String, String>) -> String {
    let mut env_pairs: Vec<(&String, &String)> = env.iter().collect();
    env_pairs.sort_by(|a, b| a.0.cmp(b.0));
    let mut key = String::from(command);
    for arg in args {
        key.push('\u{1f}');
        key.push_str(arg);
    }
    for (name, value) in env_pairs {
        key.push('\u{1e}');
        key.push_str(name);
        key.push('=');
        key.push_str(value);
    }
    format!("{:016x}", fnv1a64(&key))
}

/// Current runtime epoch for a server's transport state (child process / HTTP
/// session). Reset helpers bump it so an in-flight handshake can detect that
/// the state it initialized was replaced before it marks the server ready.
fn runtime_epoch(state: &McpState, id: &str) -> u64 {
    state
        .epochs
        .lock()
        .ok()
        .and_then(|map| map.get(id).copied())
        .unwrap_or(0)
}

/// Invalidate any `initialized` mark and advance the runtime epoch.
fn reset_initialized(state: &McpState, id: &str) {
    if let Ok(mut epochs) = state.epochs.lock() {
        let entry = epochs.entry(id.to_string()).or_insert(0);
        *entry = entry.wrapping_add(1);
    }
    if let Ok(mut initialized) = state.initialized.lock() {
        initialized.remove(id);
    }
}

fn is_initialized(state: &McpState, id: &str) -> bool {
    let Ok(epochs) = state.epochs.lock() else {
        return false;
    };
    let epoch = epochs.get(id).copied().unwrap_or(0);
    let Ok(initialized) = state.initialized.lock() else {
        return false;
    };
    initialized.get(id).copied() == Some(epoch)
}

/// Mark initialized only if no transport reset happened since the handshake
/// started (epoch still matches). Returns whether the mark was recorded.
fn mark_initialized(state: &McpState, id: &str, handshake_epoch: u64) -> bool {
    let Ok(epochs) = state.epochs.lock() else {
        return false;
    };
    if epochs.get(id).copied().unwrap_or(0) != handshake_epoch {
        return false;
    }
    let Ok(mut initialized) = state.initialized.lock() else {
        return false;
    };
    initialized.insert(id.to_string(), handshake_epoch);
    true
}

fn ensure_stdio_child(
    state: &McpState,
    cfg: &ServerConfig,
) -> Result<(Arc<Mutex<ChildStdin>>, u64)> {
    let Transport::Stdio { command, args, env } = &cfg.transport else {
        return Err(anyhow!("MCP server {} is not a STDIO transport", cfg.id));
    };
    let config_key = stdio_config_key(command, args, env);
    let mut children = state
        .children
        .lock()
        .map_err(|_| anyhow!("children lock poisoned"))?;
    let reuse = children.get_mut(&cfg.id).and_then(|entry| {
        if entry.config_key == config_key && matches!(entry.child.try_wait(), Ok(None)) {
            Some((Arc::clone(&entry.stdin), entry.generation))
        } else {
            None
        }
    });
    if let Some(found) = reuse {
        return Ok(found);
    }
    // Exited/reaped, or spawned with a stale command/env after a config save.
    if let Some(mut old) = children.remove(&cfg.id) {
        let _ = old.child.kill();
        let _ = old.child.wait();
    }
    reset_initialized(state, &cfg.id);
    let mut child = spawn_stdio(command, args, env)?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("no stdout pipe"))?;
    let stdin = Arc::new(Mutex::new(
        child.stdin.take().ok_or_else(|| anyhow!("no stdin pipe"))?,
    ));
    let generation = NEXT_CHILD_GEN.fetch_add(1, Ordering::Relaxed);
    spawn_reader(
        stdout,
        cfg.id.clone(),
        generation,
        Arc::clone(&state.waiters),
        Arc::clone(&state.children),
        Arc::clone(&state.initialized),
    );
    children.insert(
        cfg.id.clone(),
        ChildEntry {
            child,
            stdin: Arc::clone(&stdin),
            generation,
            config_key,
        },
    );
    Ok((stdin, generation))
}

fn clear_http_session(state: &McpState, id: &str) {
    if let Ok(mut sessions) = state.sessions.lock() {
        sessions.remove(id);
    }
    reset_initialized(state, id);
}

fn init_lock(state: &McpState, id: &str) -> Result<Arc<Mutex<()>>> {
    let mut map = state
        .init_locks
        .lock()
        .map_err(|_| anyhow!("init lock map poisoned"))?;
    Ok(Arc::clone(
        map.entry(id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    ))
}

fn rpc_with_session_retry(
    state: &McpState,
    cfg: &ServerConfig,
    method: &str,
    params: Value,
    timeout: std::time::Duration,
) -> Result<Value> {
    match rpc(state, cfg, method, params.clone(), timeout) {
        Ok(value) => Ok(value),
        Err(err) if err.to_string().contains("MCP HTTP 404") => {
            // `send` already cleared the expired session; re-initialize and
            // retry the call once per the Streamable HTTP session contract.
            ensure_initialized(state, cfg)?;
            rpc(state, cfg, method, params, timeout)
        }
        Err(err) => Err(err),
    }
}

fn send(
    state: &McpState,
    cfg: &ServerConfig,
    body: Value,
    timeout: std::time::Duration,
) -> Result<String> {
    // Always use the latest saved config: an in-flight call that captured an
    // old snapshot before the user saved new headers/env must not resurrect
    // the old endpoint or environment.
    let cfg = current_server(state, cfg)?;
    if !cfg.enabled {
        return Err(anyhow!("MCP server {} is disabled", cfg.id));
    }
    match &cfg.transport {
        Transport::Http { url, headers } => {
            let parsed = reqwest::Url::parse(url).map_err(|e| anyhow!("MCP URL 无效：{e}"))?;
            let host = parsed
                .host_str()
                .unwrap_or("")
                .trim_matches(|c| c == '[' || c == ']')
                .to_ascii_lowercase();
            let loopback = host == "localhost"
                || host
                    .parse::<std::net::IpAddr>()
                    .map(|ip| ip.is_loopback())
                    .unwrap_or(false);
            if parsed.scheme() == "http"
                && !loopback
                && headers.values().any(|value| !value.trim().is_empty())
            {
                return Err(anyhow!(
                    "拒绝通过明文 HTTP 向非本机 MCP 服务发送鉴权 Headers，请改用 HTTPS"
                ));
            }
            let client = reqwest::blocking::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(8))
                .timeout(timeout)
                // Never auto-follow redirects: they would forward custom auth
                // headers (x-api-key / Bearer) and MCP session ids off-origin.
                .redirect(reqwest::redirect::Policy::none())
                .build()?;
            let mut builder = client
                .post(url)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json, text/event-stream");
            for (k, v) in headers {
                builder = builder.header(k, v);
            }
            if let Ok(sessions) = state.sessions.lock() {
                if let Some(sid) = sessions.get(&cfg.id) {
                    builder = builder.header("Mcp-Session-Id", sid);
                }
            }
            if let Ok(versions) = state.versions.lock() {
                if let Some(version) = versions.get(&cfg.id) {
                    builder = builder.header("MCP-Protocol-Version", version);
                }
            }
            let response = builder.body(body.to_string()).send()?;
            if !response.status().is_success() {
                if response.status() == reqwest::StatusCode::NOT_FOUND {
                    // Streamable HTTP: a 404 for a request carrying (or lacking
                    // a valid) session means the client must start a new
                    // session via initialize instead of reusing stale state.
                    clear_http_session(state, &cfg.id);
                    return Err(anyhow!("MCP HTTP 404 (session expired)"));
                }
                return Err(anyhow!("MCP HTTP {}", response.status()));
            }
            if let Some(sid) = response.headers().get("mcp-session-id") {
                if let Ok(sid) = sid.to_str() {
                    if let Ok(mut sessions) = state.sessions.lock() {
                        sessions.insert(cfg.id.clone(), sid.to_string());
                    }
                }
            }
            read_http_text(response, MAX_MCP_HTTP_BYTES)
        }
        Transport::Stdio { .. } => {
            let (stdin, generation) = ensure_stdio_child(state, &cfg)?;
            let wanted = body.get("id").and_then(|v| v.as_i64());
            let receiver = if let Some(id) = wanted {
                let (tx, rx) = mpsc::channel();
                state
                    .waiters
                    .lock()
                    .map_err(|_| anyhow!("waiters lock poisoned"))?
                    .insert(
                        id,
                        Waiter {
                            server_id: cfg.id.clone(),
                            generation,
                            tx,
                        },
                    );
                Some((id, rx))
            } else {
                None
            };
            // Write under the child's own stdin lock, never the global children
            // map lock: a blocked pipe must not freeze evict/Exit.
            let write_result = {
                let mut guard = stdin.lock().map_err(|_| anyhow!("stdin lock poisoned"))?;
                writeln!(*guard, "{}", body)
                    .and_then(|_| guard.flush())
                    .map_err(|e| anyhow!("stdio write failed: {e}"))
            };
            if let Err(e) = write_result {
                if let Some((id, _)) = &receiver {
                    if let Ok(mut waiters) = state.waiters.lock() {
                        waiters.remove(id);
                    }
                }
                return Err(e);
            }
            // Notifications have no id: compliant servers never reply. Return immediately.
            let Some((id, rx)) = receiver else {
                return Ok(String::new());
            };
            match rx.recv_timeout(timeout) {
                Ok(value) => Ok(value.to_string()),
                Err(RecvTimeoutError::Timeout) => {
                    if let Ok(mut waiters) = state.waiters.lock() {
                        waiters.remove(&id);
                    }
                    Err(anyhow!("stdio response timed out after {:?}", timeout))
                }
                Err(RecvTimeoutError::Disconnected) => Err(anyhow!("stdio closed before response")),
            }
        }
    }
}

fn rpc(
    state: &McpState,
    cfg: &ServerConfig,
    method: &str,
    params: Value,
    timeout: std::time::Duration,
) -> Result<Value> {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let body = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    let text = send(state, cfg, body, timeout)?;
    let is_http = matches!(cfg.transport, Transport::Http { .. });
    parse_response(&text, id, is_http)
}

fn notify(state: &McpState, cfg: &ServerConfig, method: &str, params: Value) -> Result<()> {
    let body = json!({ "jsonrpc": "2.0", "method": method, "params": params });
    send(state, cfg, body, std::time::Duration::from_secs(25))?;
    Ok(())
}

fn ensure_initialized(state: &McpState, cfg: &ServerConfig) -> Result<()> {
    // Always resolve the latest saved configuration first: an in-flight call
    // may have captured an old snapshot before the user saved new headers/env.
    let mut cfg = current_server(state, cfg)?;
    if matches!(cfg.transport, Transport::Stdio { .. }) {
        // Make sure a live child exists first; respawning clears `initialized`.
        let _ = ensure_stdio_child(state, &cfg)?;
    }
    if is_initialized(state, &cfg.id) {
        return Ok(());
    }
    // Serialize the handshake per server: concurrent list/call requests must
    // not both send `initialize` and overwrite each other's session id.
    let lock = init_lock(state, &cfg.id)?;
    let _guard = lock.lock().map_err(|_| anyhow!("init lock poisoned"))?;
    // Re-read under the init lock: a save may have landed while we waited.
    cfg = current_server(state, &cfg)?;
    if matches!(cfg.transport, Transport::Stdio { .. }) {
        let _ = ensure_stdio_child(state, &cfg)?;
    }
    if is_initialized(state, &cfg.id) {
        return Ok(());
    }
    let handshake_epoch = runtime_epoch(state, &cfg.id);
    let init = json!({
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": { "name": "assistant", "version": "0.1.0" }
    });
    let response = rpc(
        state,
        &cfg,
        "initialize",
        init,
        std::time::Duration::from_secs(25),
    )?;
    if let Some(error) = response.get("error") {
        return Err(anyhow!("initialize failed: {}", error));
    }
    if let Some(version) = response
        .get("result")
        .and_then(|r| r.get("protocolVersion"))
        .and_then(|v| v.as_str())
    {
        if let Ok(mut versions) = state.versions.lock() {
            versions.insert(cfg.id.clone(), version.to_string());
        }
    }
    notify(state, &cfg, "notifications/initialized", json!({}))?;
    if !mark_initialized(state, &cfg.id, handshake_epoch) {
        // A save/evict, child respawn or HTTP session reset raced the
        // handshake; the new transport state has not been initialized yet.
        return Err(anyhow!(
            "MCP server {} was reset during initialize; please retry",
            cfg.id
        ));
    }
    Ok(())
}

/// Drop all runtime state for a server so a changed URL/command is
/// re-initialized immediately. The `servers` map is owned by the caller
/// (`mcp_save_server` / `mcp_remove_server`), so an evict never leaves a gap
/// where a concurrent request could fall back to the old configuration.
pub fn evict(state: &McpState, id: &str) {
    let removed_child = state
        .children
        .lock()
        .ok()
        .and_then(|mut children| children.remove(id));
    // Dropping this server's waiters turns every pending `recv_timeout` into
    // an immediate `Disconnected` error instead of hanging until 600s.
    if let Ok(mut waiters) = state.waiters.lock() {
        waiters.retain(|_, waiter| waiter.server_id != id);
    }
    if let Ok(mut sessions) = state.sessions.lock() {
        sessions.remove(id);
    }
    reset_initialized(state, id);
    if let Ok(mut versions) = state.versions.lock() {
        versions.remove(id);
    }
    // Kill/wait outside every map lock.
    if let Some(mut entry) = removed_child {
        let _ = entry.child.kill();
        let _ = entry.child.wait();
    }
}

fn fnv1a64(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn sanitize_tool_part(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Stable, provider-safe (OpenAI/Anthropic: `^[A-Za-z0-9_-]{1,64}$`) model-facing
/// tool name. A hash of the original `(server_id, remote_name)` pair keeps the
/// mapping injective even when sanitization collapses characters, when `__`
/// appears in ids/tool names, or when the raw name exceeds 64 characters.
/// Routing never parses this string; it uses the structured `server_id` and
/// `remote_name` fields on `ToolInfo`.
pub(crate) fn model_tool_name(server_id: &str, remote_name: &str) -> String {
    let mut server = sanitize_tool_part(server_id);
    if server.is_empty() {
        server.push_str("server");
    }
    let mut remote = sanitize_tool_part(remote_name);
    if remote.is_empty() {
        remote.push_str("tool");
    }
    let hash = fnv1a64(&format!("{server_id}\u{0}{remote_name}"));
    let suffix = format!("__{:010x}", hash & 0x00ff_ffff_ffff);
    let max_base = 64 - suffix.len();
    let mut base = format!("{server}__{remote}");
    if base.len() > max_base {
        base.truncate(max_base);
    }
    format!("{base}{suffix}")
}

fn normalize_input_schema(tool: &Value) -> Value {
    match tool.get("inputSchema") {
        Some(schema) if schema.is_object() => schema.clone(),
        _ => json!({ "type": "object", "properties": {} }),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsResult {
    pub tools: Vec<ToolInfo>,
    /// server id -> connection/tools-list error, so the UI can explain an empty list.
    pub errors: HashMap<String, String>,
}

/// Initialize one server and list its tools. Errors are returned as the exact
/// per-server messages the UI expects.
fn list_server_tools(
    state: &McpState,
    cfg: &ServerConfig,
) -> std::result::Result<Vec<ToolInfo>, String> {
    ensure_initialized(state, cfg).map_err(|e| format!("初始化失败：{e}"))?;
    let mut tools: Vec<Value> = Vec::new();
    let mut cursor: Option<String> = None;
    for _page in 0..MAX_TOOL_LIST_PAGES {
        let params = match &cursor {
            Some(cursor) => json!({ "cursor": cursor }),
            None => json!({}),
        };
        let response = rpc_with_session_retry(
            state,
            cfg,
            "tools/list",
            params,
            std::time::Duration::from_secs(25),
        )
        .map_err(|e| format!("tools/list 失败：{e}"))?;
        if let Some(error) = response.get("error") {
            return Err(format!("tools/list 返回错误：{error}"));
        }
        let result = response
            .get("result")
            .ok_or_else(|| "tools/list 返回格式错误：缺少 result".to_string())?;
        let page_tools = result
            .get("tools")
            .and_then(|t| t.as_array())
            .ok_or_else(|| "tools/list 返回格式错误：result.tools 不是数组".to_string())?;
        tools.extend(page_tools.iter().cloned());
        cursor = result
            .get("nextCursor")
            .and_then(|c| c.as_str())
            .filter(|c| !c.is_empty())
            .map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    if cursor.is_some() {
        return Err(format!("tools/list 分页超过 {MAX_TOOL_LIST_PAGES} 页上限"));
    }
    let mut out = Vec::new();
    for tool in tools {
        let name = tool
            .get("name")
            .and_then(|n| n.as_str())
            .unwrap_or("")
            .to_string();
        if name.is_empty() {
            continue;
        }
        out.push(ToolInfo {
            name: model_tool_name(&cfg.id, &name),
            description: tool
                .get("description")
                .and_then(|d| d.as_str())
                .map(str::to_string),
            input_schema: normalize_input_schema(&tool),
            server_id: cfg.id.clone(),
            remote_name: name,
        });
    }
    Ok(out)
}

pub fn list_tools(state: &McpState) -> Result<ToolsResult> {
    let mut servers: Vec<ServerConfig> = state
        .servers
        .lock()
        .map_err(|_| anyhow!("lock poisoned"))?
        .values()
        .filter(|s| s.enabled)
        .cloned()
        .collect();
    // Stable order keeps the merged tool list deterministic across runs.
    servers.sort_by(|a, b| a.id.cmp(&b.id));
    // Servers start independently: one slow STDIO/HTTP handshake must not
    // serialize every other server's tools behind it.
    let outcomes: Vec<(String, std::result::Result<Vec<ToolInfo>, String>)> =
        std::thread::scope(|scope| {
            let handles: Vec<_> = servers
                .into_iter()
                .map(|cfg| {
                    let id = cfg.id.clone();
                    let handle = scope.spawn(move || list_server_tools(state, &cfg));
                    (id, handle)
                })
                .collect();
            handles
                .into_iter()
                .map(|(id, handle)| match handle.join() {
                    Ok(result) => (id, result),
                    Err(_) => (id, Err("初始化失败：任务异常终止".to_string())),
                })
                .collect()
        });
    let mut out = Vec::new();
    let mut errors = HashMap::new();
    let mut seen_names = HashSet::new();
    for (id, result) in outcomes {
        match result {
            Ok(tools) => {
                for tool in tools {
                    // Hash suffixes make cross-server collisions practically
                    // impossible; still dedupe remote duplicate names so the
                    // provider never receives two tools with the same name.
                    if seen_names.insert(tool.name.clone()) {
                        out.push(tool);
                    }
                }
            }
            Err(message) => {
                errors.insert(id, message);
            }
        }
    }
    Ok(ToolsResult { tools: out, errors })
}

pub fn call_tool(state: &McpState, server_id: &str, name: &str, args: Value) -> Result<Value> {
    let cfg = state
        .servers
        .lock()
        .map_err(|_| anyhow!("lock poisoned"))?
        .get(server_id)
        .cloned()
        .ok_or_else(|| anyhow!("unknown server {}", server_id))?;
    if !cfg.enabled {
        return Err(anyhow!("MCP server {} is disabled", server_id));
    }
    ensure_initialized(state, &cfg)?;
    let response = rpc_with_session_retry(
        state,
        &cfg,
        "tools/call",
        json!({ "name": name, "arguments": args }),
        std::time::Duration::from_secs(600),
    )?;
    if let Some(error) = response.get("error") {
        return Ok(
            json!({ "isError": true, "content": [{ "type": "text", "text": error.to_string() }] }),
        );
    }
    Ok(response.get("result").cloned().unwrap_or(response))
}

#[cfg(test)]
mod tests {
    use super::{
        model_tool_name, normalize_input_schema, parse_response, parse_sse_data,
        resolve_stdio_command, stdio_search_path,
    };
    use std::collections::HashMap;
    use std::fs;
    use std::path::PathBuf;

    #[test]
    fn model_tool_names_are_provider_safe_unique_and_bounded() {
        let valid = |name: &str| {
            !name.is_empty()
                && name.len() <= 64
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        };
        let a = model_tool_name("我的 服务", "browser.click");
        assert!(valid(&a), "invalid name: {a}");
        // Sanitization collapsing two different raw names must not collide.
        let b = model_tool_name("我的 服务", "browser_click");
        assert_ne!(a, b);
        // The historical `__` ambiguity: ("a", "b__c") vs ("a__b", "c").
        let c = model_tool_name("a", "b__c");
        let d = model_tool_name("a__b", "c");
        assert_ne!(c, d);
        assert!(valid(&c) && valid(&d));
        let long = model_tool_name(&"server-".repeat(20), &"tool.".repeat(60));
        assert!(valid(&long), "invalid long name: {long}");
        assert_eq!(long.len(), 64);
        // Deterministic across calls.
        assert_eq!(
            long,
            model_tool_name(&"server-".repeat(20), &"tool.".repeat(60))
        );
    }

    #[test]
    fn input_schema_defaults_for_null_and_boolean_schemas() {
        let from_null = serde_json::json!({ "name": "x", "inputSchema": null });
        assert_eq!(
            normalize_input_schema(&from_null),
            serde_json::json!({ "type": "object", "properties": {} })
        );
        let from_bool = serde_json::json!({ "name": "x", "inputSchema": true });
        assert_eq!(
            normalize_input_schema(&from_bool),
            serde_json::json!({ "type": "object", "properties": {} })
        );
        let schema = serde_json::json!({
            "name": "x",
            "inputSchema": { "type": "object", "properties": { "q": { "type": "string" } } }
        });
        assert_eq!(
            normalize_input_schema(&schema)["properties"]["q"]["type"],
            "string"
        );
    }

    #[test]
    fn resolves_bare_stdio_command_from_search_path() {
        let dir = std::env::temp_dir().join(format!(
            "besides-mcp-resolve-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("fake-uvx");
        fs::write(&bin, "#!/bin/sh\n").unwrap();
        let path = std::env::join_paths([dir.clone()]).unwrap();
        assert_eq!(resolve_stdio_command("fake-uvx", &path), bin);
        assert_eq!(
            resolve_stdio_command("./fake-uvx", &path),
            PathBuf::from("./fake-uvx")
        );
        assert_eq!(
            resolve_stdio_command("/opt/none/fake-uvx", &path),
            PathBuf::from("/opt/none/fake-uvx")
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn augments_stdio_path_with_user_bin_dirs() {
        let first = std::env::temp_dir().join("besides-path-a");
        let second = std::env::temp_dir().join("besides-path-b");
        let existing = std::env::join_paths([&first, &second]).unwrap();
        let mut env = HashMap::new();
        env.insert("PATH".to_string(), existing.to_string_lossy().into_owned());
        let joined = stdio_search_path(&env);
        let dirs: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert!(dirs.contains(&first));
        assert!(dirs.contains(&second));
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            assert!(dirs.contains(&PathBuf::from(home).join(".local").join("bin")));
        }
        #[cfg(target_os = "macos")]
        {
            assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        }
    }

    #[test]
    fn parses_sse_frames() {
        let text = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1}\n\ndata: [DONE]\n\n";
        let values = parse_sse_data(text);
        assert_eq!(values.len(), 1);
        assert_eq!(values[0]["id"], 1);
    }

    #[test]
    fn parses_json_and_sse_responses() {
        let json = r#"{"jsonrpc":"2.0","id":7,"result":{}}"#;
        assert_eq!(parse_response(json, 7, true).unwrap()["id"], 7);
        let sse = "data: {\"jsonrpc\":\"2.0\",\"id\":8,\"result\":{}}\n\n";
        assert_eq!(parse_response(sse, 8, true).unwrap()["id"], 8);
        let stdio = "{\"jsonrpc\":\"2.0\",\"id\":9,\"result\":{}}\n";
        assert_eq!(parse_response(stdio, 9, false).unwrap()["id"], 9);
    }

    #[test]
    #[ignore = "spawns uvx and needs the MinerU Gradio server"]
    fn lists_tools_from_live_stdio_uploader() {
        use super::{list_tools, McpState, ServerConfig, Transport};

        let dir = std::env::temp_dir().join("besides-mcp-test");
        std::fs::create_dir_all(&dir).unwrap();
        let state = McpState::default();
        state.servers.lock().unwrap().insert(
            "upload".to_string(),
            ServerConfig {
                id: "upload".to_string(),
                name: "Upload".to_string(),
                enabled: true,
                transport: Transport::Stdio {
                    command: "uvx".to_string(),
                    args: vec![
                        "--from".to_string(),
                        "gradio[mcp]".to_string(),
                        "gradio".to_string(),
                        "upload-mcp".to_string(),
                        "http://127.0.0.1:7860/".to_string(),
                        dir.to_string_lossy().to_string(),
                    ],
                    env: Default::default(),
                },
            },
        );
        let listed = list_tools(&state).expect("stdio tools/list should not hang");
        assert!(listed.errors.is_empty(), "errors: {:?}", listed.errors);
        assert!(listed
            .tools
            .iter()
            .any(|t| t.remote_name == "upload_file_to_gradio"));
        let mut children = state.children.lock().unwrap();
        if let Some(mut entry) = children.remove("upload") {
            let _ = entry.child.kill();
        }
        drop(children);
    }

    #[test]
    #[ignore = "requires the self-hosted MinerU Gradio server (set MINERU_MCP_URL to override)"]
    fn lists_tools_from_live_gradio_mcp() {
        use super::{list_tools, McpState, ServerConfig, Transport};
        use std::collections::HashMap;

        let state = McpState::default();
        let url = std::env::var("MINERU_MCP_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:7860/gradio_api/mcp/".to_string());
        state.servers.lock().unwrap().insert(
            "mineru".to_string(),
            ServerConfig {
                id: "mineru".to_string(),
                name: "MinerU".to_string(),
                enabled: true,
                transport: Transport::Http {
                    url,
                    headers: HashMap::new(),
                },
            },
        );
        let listed = list_tools(&state).expect("tools/list should succeed");
        assert!(listed.errors.is_empty(), "errors: {:?}", listed.errors);
        assert!(
            listed
                .tools
                .iter()
                .any(|t| t.remote_name == "convert_handler"),
            "expected convert_handler, got {:?}",
            listed
                .tools
                .iter()
                .map(|t| t.remote_name.clone())
                .collect::<Vec<_>>()
        );
        assert!(listed.tools.iter().all(|t| t.name.starts_with("mineru__")));
    }
}
