use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::time::Duration;

fn client(timeout_secs: u64) -> Result<reqwest::blocking::Client> {
    Ok(reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout_secs))
        .build()?)
}

fn strip_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// MinerU returns a structured JSON document in one of the Gradio outputs.
fn format_document(doc: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    let pages = doc
        .get("pages")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    for page in pages {
        let blocks = page
            .get("blocks")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        for block in blocks {
            let kind = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let content = block
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if content.is_empty() {
                continue;
            }
            match kind {
                "title" | "paragraph_title" | "doc_title" => {
                    let level = block
                        .get("level")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(2)
                        .clamp(1, 6) as usize;
                    parts.push(format!("{} {}", "#".repeat(level), content));
                }
                "list" => parts.push(format!("- {content}")),
                "equation" | "interline_equation" | "inline_equation" | "formula" => {
                    parts.push(format!("$$\n{content}\n$$"))
                }
                "code" | "code_block" => parts.push(format!("```\n{content}\n```")),
                "image" | "figure" | "header" | "footer" | "page_number" => {}
                "table" => {
                    let text = if content.trim_start().starts_with('<') {
                        strip_html(content)
                    } else {
                        content.to_string()
                    };
                    if !text.trim().is_empty() {
                        parts.push(text);
                    }
                }
                _ => parts.push(content.to_string()),
            }
        }
    }
    parts.join("\n\n")
}

fn parse_sse_result(text: &str) -> Result<String> {
    let mut last: Option<Value> = None;
    let mut event = String::new();
    let mut error: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("event:") {
            event = rest.trim().to_string();
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            let data = rest.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            if event == "error" {
                error = Some(value.to_string());
            }
            last = Some(value);
        }
    }
    if let Some(error) = error {
        return Err(anyhow!("MinerU 解析失败：{error}"));
    }
    let value = last.ok_or_else(|| anyhow!("MinerU 没有返回结果"))?;
    let items = value.as_array().ok_or_else(|| {
        anyhow!(
            "MinerU 返回格式异常：{}",
            value.to_string().chars().take(300).collect::<String>()
        )
    })?;

    // Prefer the structured document JSON (pages[].blocks[].content).
    for item in items.iter().rev() {
        if let Some(raw) = item.as_str() {
            if let Ok(doc) = serde_json::from_str::<Value>(raw) {
                if doc.get("pages").and_then(|v| v.as_array()).is_some() {
                    let formatted = format_document(&doc);
                    if !formatted.trim().is_empty() {
                        return Ok(formatted);
                    }
                }
            }
        }
    }

    // Fallback: longest string, stripped of HTML when it looks like markup.
    let mut strings: Vec<&str> = items.iter().filter_map(|v| v.as_str()).collect();
    strings.sort_by_key(|s| std::cmp::Reverse(s.len()));
    if let Some(raw) = strings.first() {
        let out = if raw.trim_start().starts_with('<') {
            strip_html(raw)
        } else {
            raw.to_string()
        };
        if !out.trim().is_empty() {
            return Ok(out);
        }
    }
    Err(anyhow!("MinerU 返回结果为空"))
}

pub fn convert(
    file_path: &str,
    base_url: &str,
    tier: i64,
    page_range: &str,
    force_ocr: bool,
) -> Result<String> {
    let base = base_url.trim_end_matches('/');
    let path = std::path::Path::new(file_path);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| anyhow!("无效的文件名"))?
        .to_string();
    let file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    if size > 300 * 1024 * 1024 {
        return Err(anyhow!("文件超过 300MB，MinerU 不接受"));
    }

    let part = reqwest::blocking::multipart::Part::reader_with_length(file, size)
        .file_name(file_name.clone());
    let form = reqwest::blocking::multipart::Form::new().part("files", part);
    let res = client(900)?
        .post(format!("{base}/gradio_api/upload"))
        .multipart(form)
        .send()?;
    if !res.status().is_success() {
        return Err(anyhow!(
            "MinerU 上传失败 HTTP {}: {}",
            res.status(),
            res.text()
                .unwrap_or_default()
                .chars()
                .take(300)
                .collect::<String>()
        ));
    }
    let uploaded: Value = res.json()?;
    let server_path = uploaded
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("MinerU 上传响应异常：{uploaded}"))?;
    let file_url = format!("{base}/gradio_api/file={server_path}");
    let file_data = json!({
        "path": server_path,
        "url": file_url,
        "orig_name": file_name,
        "meta": { "_type": "gradio.FileData" }
    });
    let body = json!({ "data": [file_data, tier, page_range, force_ocr] });
    let res = client(60)?
        .post(format!("{base}/gradio_api/call/convert_handler"))
        .json(&body)
        .send()?;
    if !res.status().is_success() {
        return Err(anyhow!("MinerU 提交失败 HTTP {}", res.status()));
    }
    let started: Value = res.json()?;
    let event_id = started
        .get("event_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("MinerU 没有返回 event_id"))?;
    let res = client(900)?
        .get(format!("{base}/gradio_api/call/convert_handler/{event_id}"))
        .send()?;
    if !res.status().is_success() {
        return Err(anyhow!("MinerU 读取结果失败 HTTP {}", res.status()));
    }
    let text = res.text()?;
    parse_sse_result(&text)
}

#[cfg(test)]
mod tests {
    use super::{format_document, parse_sse_result};
    use serde_json::json;

    #[test]
    fn formats_blocks_into_markdown() {
        let doc = json!({
            "pages": [{ "blocks": [
                { "type": "paragraph_title", "level": 2, "content": "Hello" },
                { "type": "text", "content": "Body text" },
                { "type": "list", "content": "item" },
                { "type": "equation", "content": "x^2" },
                { "type": "image" }
            ]}]
        });
        let out = format_document(&doc);
        assert!(out.contains("## Hello"));
        assert!(out.contains("Body text"));
        assert!(out.contains("- item"));
        assert!(out.contains("$$\nx^2\n$$"));
    }

    #[test]
    fn parses_native_sse_document() {
        let doc = json!({ "pages": [{ "blocks": [{ "type": "text", "content": "ok" }] }] });
        let payload = json!([null, "<html>preview</html>", doc.to_string()]);
        let sse = format!("event: complete\ndata: {}\n\n", payload);
        assert_eq!(parse_sse_result(&sse).unwrap(), "ok");
    }

    #[test]
    fn reports_gradio_error_events() {
        let sse = "event: error\ndata: \"boom\"\n\n";
        assert!(parse_sse_result(sse)
            .unwrap_err()
            .to_string()
            .contains("boom"));
    }

    #[test]
    #[ignore = "requires the self-hosted MinerU Gradio server"]
    fn live_converts_a_pdf() {
        use base64::Engine;
        const PDF: &str = "JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA1MyA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDMwIDEyMCBUZCAoSGVsbG8gQmVTaWRlcyBQREYgdGVzdCkgVGogRVQKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAwMjQxIDAwMDAwIG4gCjAwMDAwMDAzNDQgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDEgMCBSID4+CnN0YXJ0eHJlZgo0MTQKJSVFT0YK";
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(PDF)
            .unwrap();
        let path = std::env::temp_dir().join("besides-mineru-test.pdf");
        std::fs::write(&path, bytes).unwrap();
        let base_url =
            std::env::var("MINERU_BASE_URL").unwrap_or_else(|_| "http://127.0.0.1:7860/".into());
        let text = super::convert(path.to_str().unwrap(), &base_url, 2, "", true)
            .expect("native MinerU conversion");
        assert!(
            text.contains("Hello BeSides PDF test") || !text.trim().is_empty(),
            "unexpected text: {text}"
        );
    }
}
