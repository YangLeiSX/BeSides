use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;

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
    pub readers: Mutex<HashMap<String, BufReader<ChildStdout>>>,
    pub sessions: Mutex<HashMap<String, String>>,
    pub initialized: Mutex<HashSet<String>>,
    pub versions: Mutex<HashMap<String, String>>,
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
        .ok_or_else(|| anyhow!("no rpc response for {} in {}", id, &text[..text.len().min(300)]))
}

fn send(
    state: &McpState,
    cfg: &ServerConfig,
    body: Value,
    timeout: std::time::Duration,
) -> Result<String> {
    let has_id = body.get("id").is_some();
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
                    let mut cmd = Command::new(command);
                    cmd.args(args).envs(env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
                    let mut child = cmd.spawn()?;
                    let stdout = child
                        .stdout
                        .take()
                        .ok_or_else(|| anyhow!("no stdout pipe"))?;
                    state
                        .readers
                        .lock()
                        .map_err(|_| anyhow!("readers lock poisoned"))?
                        .insert(cfg.id.clone(), BufReader::new(stdout));
                    children.insert(cfg.id.clone(), child);
                }
            }
            {
                let mut children = state
                    .children
                    .lock()
                    .map_err(|_| anyhow!("children lock poisoned"))?;
                let child = children.get_mut(&cfg.id).ok_or_else(|| anyhow!("no child"))?;
                let stdin = child.stdin.as_mut().ok_or_else(|| anyhow!("no stdin"))?;
                writeln!(stdin, "{}", body)?;
                stdin.flush()?;
            }
            // Notifications have no id: compliant servers never reply. Return immediately.
            if !has_id {
                return Ok(String::new());
            }
            let wanted = body.get("id").and_then(|v| v.as_i64());
            let mut readers = state
                .readers
                .lock()
                .map_err(|_| anyhow!("readers lock poisoned"))?;
            let reader = readers.get_mut(&cfg.id).ok_or_else(|| anyhow!("no reader"))?;
            for line in reader.lines() {
                let line = line?;
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if value.get("id").and_then(|v| v.as_i64()) == wanted {
                        return Ok(line);
                    }
                }
            }
            Err(anyhow!("stdio closed"))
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
    if let Ok(mut readers) = state.readers.lock() {
        readers.remove(id);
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

pub fn list_tools(state: &McpState) -> Result<ToolsResult> {
    let servers: Vec<ServerConfig> = state
        .servers
        .lock()
        .map_err(|_| anyhow!("lock poisoned"))?
        .values()
        .filter(|s| s.enabled)
        .cloned()
        .collect();
    let mut out = Vec::new();
    let mut errors = HashMap::new();
    for cfg in servers {
        if let Err(e) = ensure_initialized(state, &cfg) {
            errors.insert(cfg.id.clone(), format!("初始化失败：{e}"));
            continue;
        }
        let response = match rpc(
            state,
            &cfg,
            "tools/list",
            json!({}),
            std::time::Duration::from_secs(25),
        ) {
            Ok(v) => v,
            Err(e) => {
                errors.insert(cfg.id.clone(), format!("tools/list 失败：{e}"));
                continue;
            }
        };
        if let Some(error) = response.get("error") {
            errors.insert(cfg.id.clone(), format!("tools/list 返回错误：{error}"));
            continue;
        }
        let tools = response
            .get("result")
            .and_then(|r| r.get("tools"))
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default();
        for tool in tools {
            let name = tool.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string();
            if name.is_empty() {
                continue;
            }
            out.push(ToolInfo {
                name: format!("{}__{}", cfg.id, name),
                description: tool.get("description").and_then(|d| d.as_str()).map(str::to_string),
                input_schema: tool
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
                server_id: cfg.id.clone(),
                remote_name: name,
            });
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
    ensure_initialized(state, &cfg)?;
    let response = rpc(
        state,
        &cfg,
        "tools/call",
        json!({ "name": name, "arguments": args }),
        std::time::Duration::from_secs(600),
    )?;
    if let Some(error) = response.get("error") {
        return Ok(json!({ "isError": true, "content": [{ "type": "text", "text": error.to_string() }] }));
    }
    Ok(response.get("result").cloned().unwrap_or(response))
}

#[cfg(test)]
mod tests {
    use super::{parse_response, parse_sse_data};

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
        assert!(listed.tools.iter().any(|t| t.remote_name == "upload_file_to_gradio"));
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
                transport: Transport::Http { url, headers: HashMap::new() },
            },
        );
        let listed = list_tools(&state).expect("tools/list should succeed");
        assert!(listed.errors.is_empty(), "errors: {:?}", listed.errors);
        assert!(
            listed.tools.iter().any(|t| t.remote_name == "convert_handler"),
            "expected convert_handler, got {:?}",
            listed.tools.iter().map(|t| t.remote_name.clone()).collect::<Vec<_>>()
        );
        assert!(listed.tools.iter().all(|t| t.name.starts_with("mineru__")));
    }
}
