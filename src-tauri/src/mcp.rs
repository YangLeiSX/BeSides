use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
#[cfg(any(not(target_os = "android"), test))]
use std::ffi::{OsStr, OsString};
use std::io::{BufRead, BufReader, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(any(not(target_os = "android"), test))]
use std::path::PathBuf;
use std::process::{Child, ChildStdout};
#[cfg(any(not(target_os = "android"), test))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};

/// Spawn console children (uvx/python MCP servers) without flashing a terminal.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static NEXT_ID: AtomicI64 = AtomicI64::new(10);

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

#[derive(Default)]
pub struct McpState {
    pub servers: Mutex<HashMap<String, ServerConfig>>,
    pub children: Mutex<HashMap<String, Child>>,
    /// JSON-RPC id -> one-shot receiver. A dedicated reader thread per child
    /// dispatches responses so concurrent calls never share a stdout lock.
    pub waiters: Arc<Mutex<HashMap<i64, mpsc::Sender<Value>>>>,
    pub sessions: Mutex<HashMap<String, String>>,
    pub initialized: Mutex<HashSet<String>>,
    pub versions: Mutex<HashMap<String, String>>,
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
fn spawn_reader(stdout: ChildStdout, waiters: Arc<Mutex<HashMap<i64, mpsc::Sender<Value>>>>) {
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(id) = value.get("id").and_then(|v| v.as_i64()) {
                let sender = waiters.lock().ok().and_then(|mut map| map.remove(&id));
                if let Some(sender) = sender {
                    let _ = sender.send(value);
                }
            }
            // Requests/notifications initiated by the server have no matching
            // waiter and are ignored; the client never sends them a response.
        }
    });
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

fn send(
    state: &McpState,
    cfg: &ServerConfig,
    body: Value,
    timeout: std::time::Duration,
) -> Result<String> {
    match &cfg.transport {
        Transport::Http { url, headers } => {
            let client = reqwest::blocking::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(8))
                .timeout(timeout)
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
                return Err(anyhow!("MCP HTTP {}", response.status()));
            }
            if let Some(sid) = response.headers().get("mcp-session-id") {
                if let Ok(sid) = sid.to_str() {
                    if let Ok(mut sessions) = state.sessions.lock() {
                        sessions.insert(cfg.id.clone(), sid.to_string());
                    }
                }
            }
            Ok(response.text()?)
        }
        Transport::Stdio { command, args, env } => {
            {
                let mut children = state
                    .children
                    .lock()
                    .map_err(|_| anyhow!("children lock poisoned"))?;
                if !children.contains_key(&cfg.id) {
                    let mut child = spawn_stdio(command, args, env)?;
                    let stdout = child
                        .stdout
                        .take()
                        .ok_or_else(|| anyhow!("no stdout pipe"))?;
                    spawn_reader(stdout, Arc::clone(&state.waiters));
                    children.insert(cfg.id.clone(), child);
                }
            }

            let wanted = body.get("id").and_then(|v| v.as_i64());
            let receiver = if let Some(id) = wanted {
                let (tx, rx) = mpsc::channel();
                state
                    .waiters
                    .lock()
                    .map_err(|_| anyhow!("waiters lock poisoned"))?
                    .insert(id, tx);
                Some((id, rx))
            } else {
                None
            };

            let write_result = (|| -> Result<()> {
                let mut children = state
                    .children
                    .lock()
                    .map_err(|_| anyhow!("children lock poisoned"))?;
                let child = children
                    .get_mut(&cfg.id)
                    .ok_or_else(|| anyhow!("no child"))?;
                let stdin = child.stdin.as_mut().ok_or_else(|| anyhow!("no stdin"))?;
                writeln!(stdin, "{}", body)?;
                stdin.flush()?;
                Ok(())
            })();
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
    if state
        .initialized
        .lock()
        .map_err(|_| anyhow!("lock poisoned"))?
        .contains(&cfg.id)
    {
        return Ok(());
    }
    let init = json!({
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": { "name": "assistant", "version": "0.1.0" }
    });
    let response = rpc(
        state,
        cfg,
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
    notify(state, cfg, "notifications/initialized", json!({}))?;
    state
        .initialized
        .lock()
        .map_err(|_| anyhow!("lock poisoned"))?
        .insert(cfg.id.clone());
    Ok(())
}

/// Drop all runtime state for a server so a changed URL/command is re-initialized.
pub fn evict(state: &McpState, id: &str) {
    if let Ok(mut children) = state.children.lock() {
        if let Some(mut child) = children.remove(id) {
            let _ = child.kill();
        }
    }
    if let Ok(mut sessions) = state.sessions.lock() {
        sessions.remove(id);
    }
    if let Ok(mut initialized) = state.initialized.lock() {
        initialized.remove(id);
    }
    if let Ok(mut versions) = state.versions.lock() {
        versions.remove(id);
    }
    if let Ok(mut servers) = state.servers.lock() {
        servers.remove(id);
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
    let response = rpc(
        state,
        cfg,
        "tools/list",
        json!({}),
        std::time::Duration::from_secs(25),
    )
    .map_err(|e| format!("tools/list 失败：{e}"))?;
    if let Some(error) = response.get("error") {
        return Err(format!("tools/list 返回错误：{error}"));
    }
    let tools = response
        .get("result")
        .and_then(|r| r.get("tools"))
        .and_then(|t| t.as_array())
        .cloned()
        .unwrap_or_default();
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
            name: format!("{}__{}", cfg.id, name),
            description: tool
                .get("description")
                .and_then(|d| d.as_str())
                .map(str::to_string),
            input_schema: tool
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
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
    for (id, result) in outcomes {
        match result {
            Ok(tools) => out.extend(tools),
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
    let response = rpc(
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
    use super::{parse_response, parse_sse_data, resolve_stdio_command, stdio_search_path};
    use std::collections::HashMap;
    use std::fs;
    use std::path::PathBuf;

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
        if let Some(mut child) = children.remove("upload") {
            let _ = child.kill();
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
