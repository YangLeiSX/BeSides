use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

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
    pub sessions: Mutex<HashMap<String, String>>,
    pub initialized: Mutex<HashSet<String>>,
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

fn send(state: &McpState, cfg: &ServerConfig, body: Value) -> Result<String> {
    match &cfg.transport {
        Transport::Http { url, headers } => {
            let client = reqwest::blocking::Client::new();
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
            let mut children = state
                .children
                .lock()
                .map_err(|_| anyhow!("children lock poisoned"))?;
            if !children.contains_key(&cfg.id) {
                let mut cmd = Command::new(command);
                cmd.args(args).envs(env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
                let child = cmd.spawn()?;
                children.insert(cfg.id.clone(), child);
            }
            let child = children.get_mut(&cfg.id).ok_or_else(|| anyhow!("no child"))?;
            {
                let stdin = child.stdin.as_mut().ok_or_else(|| anyhow!("no stdin"))?;
                writeln!(stdin, "{}", body)?;
                stdin.flush()?;
            }
            let mut lines = String::new();
            let stdout = child.stdout.as_mut().ok_or_else(|| anyhow!("no stdout"))?;
            for line in BufReader::new(stdout).lines() {
                let line = line?;
                lines.push_str(&line);
                lines.push('\n');
                if body.get("id").is_some() {
                    if let Ok(value) = serde_json::from_str::<Value>(&line) {
                        if value.get("id") == body.get("id") {
                            return Ok(line);
                        }
                    }
                } else {
                    return Ok(String::new());
                }
            }
            Ok(lines)
        }
    }
}

fn rpc(state: &McpState, cfg: &ServerConfig, method: &str, params: Value, id: i64) -> Result<Value> {
    let body = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    let text = send(state, cfg, body)?;
    let values = match &cfg.transport {
        Transport::Http { .. } => parse_sse_data(&text),
        Transport::Stdio { .. } => text
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .collect(),
    };
    values
        .into_iter()
        .find(|v| v.get("id").and_then(|x| x.as_i64()) == Some(id))
        .ok_or_else(|| anyhow!("no rpc response for {} in {}", id, &text[..text.len().min(300)]))
}

fn notify(state: &McpState, cfg: &ServerConfig, method: &str, params: Value) -> Result<()> {
    let body = json!({ "jsonrpc": "2.0", "method": method, "params": params });
    send(state, cfg, body)?;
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
    let response = rpc(state, cfg, "initialize", init, 1)?;
    if response.get("error").is_some() {
        return Err(anyhow!("initialize failed: {}", response));
    }
    notify(state, cfg, "notifications/initialized", json!({}))?;
    state
        .initialized
        .lock()
        .map_err(|_| anyhow!("lock poisoned"))?
        .insert(cfg.id.clone());
    Ok(())
}

pub fn list_tools(state: &McpState) -> Result<Vec<ToolInfo>> {
    let servers: Vec<ServerConfig> = state
        .servers
        .lock()
        .map_err(|_| anyhow!("lock poisoned"))?
        .values()
        .filter(|s| s.enabled)
        .cloned()
        .collect();
    let mut out = Vec::new();
    for cfg in servers {
        if let Err(e) = ensure_initialized(state, &cfg) {
            eprintln!("[mcp] init {} failed: {}", cfg.id, e);
            continue;
        }
        let response = match rpc(state, &cfg, "tools/list", json!({}), 2) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[mcp] tools/list {} failed: {}", cfg.id, e);
                continue;
            }
        };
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
    Ok(out)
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
        3,
    )?;
    if let Some(error) = response.get("error") {
        return Ok(json!({ "isError": true, "content": [{ "type": "text", "text": error.to_string() }] }));
    }
    Ok(response.get("result").cloned().unwrap_or(response))
}

#[cfg(test)]
mod tests {
    use super::parse_sse_data;

    #[test]
    fn parses_sse_frames() {
        let text = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1}\n\ndata: [DONE]\n\n";
        let values = parse_sse_data(text);
        assert_eq!(values.len(), 1);
        assert_eq!(values[0]["id"], 1);
    }
}
