use crate::endpoint_url::{check_endpoint_url, http_client_no_total_timeout};
use crate::mcp::{allocate_openai_tool_name, tool_is_allowed, tools_to_openai, McpClient, McpTool};
use crate::settings::{Settings, Skill};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use futures_util::{Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

const MAX_TOOL_ROUNDS: usize = 5;
const MAX_FILES: usize = 10;
const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES: u64 = 100 * 1024 * 1024;
/// `MAX_FILE_BYTES` を標準 base64（パディング付き）にしたときの最大文字数。
const MAX_IMAGE_BASE64_CHARS: usize = (MAX_FILE_BYTES as usize).div_ceil(3) * 4;
/// ストリーミング応答で、この時間データが1行も来ないと失敗にする。
/// 合計時間の上限は設けないので、遅いモデルでも流れ続けていれば完了まで待つ。
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentIn {
    pub name: String,
    pub mime: String,
    /// フロントが表示用に載せる値。受理の根拠には使わない。
    #[allow(dead_code)]
    pub size: u64,
    pub text: Option<String>,
    pub image_base64: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotRequest {
    pub skill_id: String,
    pub prompt: String,
    pub attachments: Vec<AttachmentIn>,
    /// フロントが選んだモデル。古いリクエストでは空文字列として扱います。
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotResult {
    pub content: String,
    pub model: String,
    pub tool_rounds: usize,
    pub tool_trace: Vec<String>,
}

/// 思考中にモデルが返した途中の応答。最終応答には含めない。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ShotEvent {
    Reasoning { text: String },
}

pub async fn run_shot<F>(
    settings: &Settings,
    request: ShotRequest,
    on_reasoning: F,
) -> Result<ShotResult, String>
where
    F: Fn(&str) + Send + Sync,
{
    validate_attachments(&request.attachments)?;

    let skill = settings
        .skills
        .iter()
        .find(|s| s.id == request.skill_id)
        .ok_or_else(|| "スキルが見つかりません".to_string())?;

    let model = resolve_model(settings, skill, &request.model);
    if model.trim().is_empty() {
        return Err("モデルが指定されていません。設定かスキルでモデルを指定してください".into());
    }
    if settings.base_url.trim().is_empty() {
        return Err("Base URL が空です".into());
    }
    check_endpoint_url(&settings.base_url)?;
    let mut messages = build_messages(&skill.content, &request)?;

    let mut clients: HashMap<String, McpClient> = HashMap::new();
    let mut tools: Vec<McpTool> = Vec::new();
    let mut used_openai_names: HashSet<String> = HashSet::new();
    let mut tool_trace: Vec<String> = Vec::new();

    for server in settings.mcp_servers.iter().filter(|s| s.enabled) {
        match McpClient::connect(server).await {
            Ok(mut client) => match client.list_tools().await {
                Ok(listed) => {
                    for item in listed {
                        let name = item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        if name.is_empty() {
                            continue;
                        }
                        if !tool_is_allowed(server, &name) {
                            continue;
                        }
                        let description = item
                            .get("description")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let parameters = item
                            .get("inputSchema")
                            .cloned()
                            .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
                        tools.push(McpTool {
                            server_id: server.id.clone(),
                            server_name: server.name.clone(),
                            openai_name: allocate_openai_tool_name(
                                &server.id,
                                &name,
                                &mut used_openai_names,
                            ),
                            name,
                            description,
                            parameters,
                        });
                    }
                    clients.insert(server.id.clone(), client);
                }
                Err(err) => {
                    tool_trace.push(format!("{}: ツール一覧の取得に失敗 ({err})", server.name));
                }
            },
            Err(err) => {
                tool_trace.push(format!("{}: 接続に失敗 ({err})", server.name));
            }
        }
    }

    // ストリーミング応答はデータが流れ続けている限り完了を待つ。
    // 合計時間の上限を設けると、大きなモデルの遅い応答で切れるため設けない。
    let http = http_client_no_total_timeout()?;

    let openai_tools = tools_to_openai(&tools);
    let mut tool_rounds = 0usize;

    loop {
        let mut body = json!({
            "model": model,
            "messages": messages,
        });
        if !openai_tools.is_empty() {
            body["tools"] = json!(openai_tools);
        }

        let response = call_chat(&http, settings, &body, &on_reasoning).await?;
        let choice = response
            .pointer("/choices/0/message")
            .cloned()
            .ok_or_else(|| format!("API 応答に message がありません: {response}"))?;

        let tool_calls = choice
            .get("tool_calls")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        if tool_calls.is_empty() {
            let content = extract_text(&choice);
            return Ok(ShotResult {
                content,
                model,
                tool_rounds,
                tool_trace,
            });
        }

        if tool_rounds >= MAX_TOOL_ROUNDS {
            let content = extract_text(&choice);
            let note = if content.trim().is_empty() {
                "ツール呼び出しが最大5ラウンドに達したため停止しました。".to_string()
            } else {
                format!("{content}\n\n（ツール呼び出しが最大5ラウンドに達したため停止しました）")
            };
            return Ok(ShotResult {
                content: note,
                model,
                tool_rounds,
                tool_trace,
            });
        }

        tool_rounds += 1;
        messages.push(choice);

        for call in tool_calls {
            let call_id = call
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let fn_name = call
                .pointer("/function/name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args_raw = call
                .pointer("/function/arguments")
                .and_then(|v| v.as_str())
                .unwrap_or("{}");
            let args: Value = serde_json::from_str(args_raw).unwrap_or_else(|_| json!({}));

            let result_text = if let Some(tool) = tools.iter().find(|t| t.openai_name == fn_name) {
                let allowed = settings
                    .mcp_servers
                    .iter()
                    .find(|server| server.id == tool.server_id)
                    .map(|server| tool_is_allowed(server, &tool.name))
                    .unwrap_or(false);
                if !allowed {
                    tool_trace.push(format!(
                        "{} / {} → 不許可のため実行しません",
                        tool.server_name, tool.name
                    ));
                    format!("ツール「{}」は許可されていません", tool.name)
                } else if let Some(client) = clients.get_mut(&tool.server_id) {
                    match client.call_tool(&tool.name, args).await {
                        Ok(text) => {
                            tool_trace.push(format!("{} / {} → 完了", tool.server_name, tool.name));
                            text
                        }
                        Err(err) => {
                            tool_trace.push(format!(
                                "{} / {} → 失敗 ({err})",
                                tool.server_name, tool.name
                            ));
                            format!("ツール実行エラー: {err}")
                        }
                    }
                } else {
                    format!("MCP サーバー {} に接続していません", tool.server_name)
                }
            } else {
                format!("未知のツールです: {fn_name}")
            };

            messages.push(json!({
                "role": "tool",
                "tool_call_id": call_id,
                "content": result_text
            }));
        }
    }
}

fn skill_system_prompt(raw: &str) -> String {
    let content = raw.trim_start_matches('\u{feff}').trim();
    if let Some(rest) = content.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            return rest[end + 4..].trim().to_string();
        }
    }
    content.to_string()
}

fn resolve_model(settings: &Settings, skill: &Skill, requested_model: &str) -> String {
    if !requested_model.trim().is_empty() {
        requested_model.trim().to_string()
    } else if !skill.model.trim().is_empty() {
        skill.model.trim().to_string()
    } else {
        settings.default_model.trim().to_string()
    }
}

fn validate_attachments(attachments: &[AttachmentIn]) -> Result<(), String> {
    if attachments.len() > MAX_FILES {
        return Err("添付は最大10ファイルです".into());
    }
    let mut total_bytes = 0u64;
    for file in attachments {
        let mut bytes = 0u64;
        if let Some(body) = &file.text {
            bytes = body.len() as u64;
            if bytes > MAX_FILE_BYTES {
                return Err(format!("「{}」は 10MB を超えています", file.name));
            }
        }
        if let Some(b64) = &file.image_base64 {
            let decoded = validate_image_base64(&file.name, b64)?;
            bytes = decoded.len() as u64;
        }
        total_bytes += bytes;
        if total_bytes > MAX_TOTAL_ATTACHMENT_BYTES {
            return Err("添付の合計は 100MB までです".into());
        }
    }
    Ok(())
}

fn validate_image_base64(name: &str, b64: &str) -> Result<Vec<u8>, String> {
    if b64.len() > MAX_IMAGE_BASE64_CHARS {
        return Err(format!("「{}」は 10MB を超えています", name));
    }
    let decoded = STANDARD
        .decode(b64)
        .map_err(|_| format!("「{}」の画像データを読めません", name))?;
    if decoded.len() as u64 > MAX_FILE_BYTES {
        return Err(format!("「{}」は 10MB を超えています", name));
    }
    Ok(decoded)
}

fn build_messages(skill_content: &str, request: &ShotRequest) -> Result<Vec<Value>, String> {
    let skill_text = skill_system_prompt(skill_content);
    // 入力も添付も無いときは、スキルの本文だけを user メッセージとして送る。
    if request.prompt.trim().is_empty() && request.attachments.is_empty() {
        if skill_text.is_empty() {
            return Err(
                "スキルの本文が空です。送信する内容を入力するか、スキルに本文を書いてください"
                    .into(),
            );
        }
        return Ok(vec![json!({ "role": "user", "content": skill_text })]);
    }
    Ok(vec![
        json!({ "role": "system", "content": skill_text }),
        json!({ "role": "user", "content": build_user_content(request) }),
    ])
}

fn build_user_content(request: &ShotRequest) -> Value {
    let mut text = request.prompt.clone();
    let mut images: Vec<Value> = Vec::new();

    for file in &request.attachments {
        if let Some(body) = &file.text {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(&format!("--- 添付テキスト: {} ---\n{}", file.name, body));
        } else if let Some(b64) = &file.image_base64 {
            let mime = if file.mime.trim().is_empty() {
                "image/png"
            } else {
                file.mime.as_str()
            };
            images.push(json!({
                "type": "image_url",
                "image_url": {
                    "url": format!("data:{mime};base64,{b64}")
                }
            }));
        }
    }

    if images.is_empty() {
        Value::String(text)
    } else {
        let mut parts = vec![json!({ "type": "text", "text": text })];
        parts.extend(images);
        Value::Array(parts)
    }
}

fn extract_text(message: &Value) -> String {
    match message.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        Some(other) if !other.is_null() => other.to_string(),
        _ => String::new(),
    }
}

/// SSE の行から JSON ペイロードを取り出す。
/// `data:` 付きの行はその中身、`data:` が無い行は行全体（生 JSON を返す API 向け）を対象にする。
/// `[DONE]`、SSE フィールド、コメント行は None。
fn stream_data_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with(':') || trimmed == "[DONE]" {
        return None;
    }
    if let Some(data) = trimmed.strip_prefix("data:") {
        let data = data.trim();
        return if data.is_empty() || data == "[DONE]" {
            None
        } else {
            Some(data.to_string())
        };
    }
    // 生 JSON の行は { か [ で始まる。event: などの SSE フィールドは無視する
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// 1つのレスポンス断片（ストリームのチャンク、または非ストリームの Choice）から
/// 完成メッセージへ必要な値を取り出す。
fn append_choice_message(message: &mut Value, choice: &Value) {
    let content_field = if choice.get("delta").is_some() || choice.get("message").is_some() {
        choice
            .get("delta")
            .or_else(|| choice.get("message"))
            .unwrap_or(&Value::Null)
    } else {
        // 生 JSON のメッセージは choice 自身が content / role を持つ
        choice
    };
    if let Some(role) = content_field.get("role").and_then(|v| v.as_str()) {
        message["role"] = json!(role);
    }
    if let Some(content) = content_field.get("content") {
        match content {
            Value::String(piece) => {
                let current = message["content"].as_str().unwrap_or("");
                message["content"] = json!(format!("{current}{piece}"));
            }
            // 非ストリーム応答の content は文字列配列や null のことがある
            other if !other.is_null() && message["content"].as_str().unwrap_or("").is_empty() => {
                message["content"] = other.clone();
            }
            _ => {}
        }
    }
    if let Some(calls) = content_field.get("tool_calls").and_then(|v| v.as_array()) {
        let existing = message
            .get("tool_calls")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut tool_calls = existing;
        for call in calls {
            let index = call.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            while tool_calls.len() <= index {
                tool_calls.push(json!({
                    "id": "",
                    "type": "function",
                    "function": { "name": "", "arguments": "" },
                }));
            }
            let slot = &mut tool_calls[index];
            if let Some(id) = call.get("id").and_then(|v| v.as_str()) {
                if !id.is_empty() {
                    slot["id"] = json!(id);
                }
            }
            if let Some(kind) = call.get("type").and_then(|v| v.as_str()) {
                slot["type"] = json!(kind);
            }
            if let Some(function) = call.get("function") {
                if let Some(name) = function.get("name").and_then(|v| v.as_str()) {
                    slot["function"]["name"] = json!(name);
                }
                if let Some(args) = function.get("arguments").and_then(|v| v.as_str()) {
                    slot["function"]["arguments"] = json!(format!(
                        "{}{}",
                        slot["function"]["arguments"].as_str().unwrap_or(""),
                        args
                    ));
                }
            }
        }
        message["tool_calls"] = Value::Array(tool_calls);
    }
    if let Some(reason) = choice.get("finish_reason").and_then(|v| v.as_str()) {
        message["finish_reason"] = json!(reason);
    }
}

/// 思考中に返された途中の応答（reasoning_content / reasoning / thinking）を取り出す。
fn extract_reasoning(value: &Value) -> String {
    let part = if value.get("choices").is_some() {
        let Some(choice) = value.pointer("/choices/0") else {
            return String::new();
        };
        choice
            .get("delta")
            .or_else(|| choice.get("message"))
            .unwrap_or(choice)
    } else if value.get("error").is_some() {
        // エラーフレームは思考の出力ではない
        return String::new();
    } else {
        value
    };
    for key in ["reasoning_content", "reasoning", "thinking"] {
        if let Some(Value::String(text)) = part.get(key) {
            if !text.is_empty() {
                return text.clone();
            }
        }
        if let Some(Value::Array(items)) = part.get(key) {
            let mut joined = String::new();
            for item in items {
                if let Some(text) = item.as_str() {
                    joined.push_str(text);
                } else if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                    joined.push_str(text);
                }
            }
            if !joined.is_empty() {
                return joined;
            }
        }
    }
    String::new()
}

/// 応答の断片から、ツール呼び出しを含む完成メッセージを組み立てる。
/// `choices` が無いメッセージ形式（生 JSON）も受け付ける。
fn assemble_response_message(chunks: &[Value]) -> Value {
    let mut message = json!({ "role": "assistant", "content": "" });
    for chunk in chunks {
        let choice = if chunk.get("choices").is_some() {
            chunk.pointer("/choices/0")
        } else if chunk.get("error").is_some() {
            // エラーフレーム（{"error": ...}）は回答ではない
            continue;
        } else {
            Some(chunk)
        };
        let Some(choice) = choice else { continue };
        append_choice_message(&mut message, choice);
    }
    message
}

/// ストリーミング（SSE）または非ストリームの応答を1行ずつ読んで、完了メッセージを組み立てる。
/// 行が来ないまま止まったときはアイドルタイムアウトで失敗にする。
async fn read_response_message<S, E>(
    mut stream: S,
    idle_timeout: Duration,
    on_reasoning: &(dyn Fn(&str) + Send + Sync),
) -> Result<Value, String>
where
    S: Stream<Item = Result<Vec<u8>, E>> + Unpin,
    E: std::fmt::Display,
{
    let mut buffer = String::new();
    let mut chunks: Vec<Value> = Vec::new();
    let mut saw_error_frame = false;

    loop {
        let chunk = match tokio::time::timeout(idle_timeout, stream.next()).await {
            Ok(Some(Ok(bytes))) => bytes,
            Ok(Some(Err(err))) => return Err(format!("ストリーミング応答を読めません: {err}")),
            Ok(None) => break,
            Err(_) => {
                return Err(format!(
                    "応答が {idle_timeout:?} 以上続きませんでした。接続は維持されていますが、サーバーからデータが来ていません"
                ))
            }
        };
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(newline) = buffer.find('\n') {
            let line = buffer[..newline].trim_end_matches('\r').to_string();
            buffer.drain(..newline + 1);
            if let Some(data) = stream_data_line(&line) {
                let value: Value = serde_json::from_str(&data)
                    .map_err(|e| format!("応答の JSON が不正です: {e}\n{data}"))?;
                if let Some(error) = value.get("error").and_then(|err| err.as_str()) {
                    saw_error_frame = true;
                    // 途中のエラー通知は捨て、後続の回答があればそれを使う
                    eprintln!("API のストリームでエラー通知: {error}");
                    continue;
                }
                let reasoning = extract_reasoning(&value);
                if !reasoning.is_empty() {
                    on_reasoning(&reasoning);
                }
                chunks.push(value);
            }
        }
    }

    if let Some(remainder) = stream_data_line(&buffer) {
        let value: Value = serde_json::from_str(&remainder)
            .map_err(|e| format!("応答の JSON が不正です: {e}\n{remainder}"))?;
        if value.get("error").is_none() {
            let reasoning = extract_reasoning(&value);
            if !reasoning.is_empty() {
                on_reasoning(&reasoning);
            }
            chunks.push(value);
        }
    }
    if chunks.is_empty() {
        if saw_error_frame {
            return Err("API のストリームでエラーが返りました".into());
        }
        return Err("ストリーミング応答が空でした".into());
    }
    Ok(assemble_response_message(&chunks))
}

async fn call_chat(
    http: &reqwest::Client,
    settings: &Settings,
    body: &Value,
    on_reasoning: &(dyn Fn(&str) + Send + Sync),
) -> Result<Value, String> {
    let url = chat_url(&settings.base_url);
    check_endpoint_url(&url)?;
    // Cloudflare 経由の API では、応答完了まで100秒で切れることがある。
    // stream: true を付けるとデータが流れ続けるため、タイムアウトを回避できる。
    let mut body = body.clone();
    body["stream"] = json!(true);
    let mut req = http.post(&url).json(&body);
    if !settings.api_key.trim().is_empty() {
        req = req.bearer_auth(settings.api_key.trim());
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("API に接続できません: {e}"))?;
    check_endpoint_url(response.url().as_str())?;
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_else(|_| String::new());
        return Err(format!("API エラー {status}\n{text}"));
    }
    let mut message = read_response_message(
        response
            .bytes_stream()
            .map(|item| item.map(|bytes| bytes.to_vec())),
        STREAM_IDLE_TIMEOUT,
        on_reasoning,
    )
    .await?;
    if message
        .get("tool_calls")
        .and_then(|v| v.as_array())
        .map(|calls| calls.is_empty())
        .unwrap_or(true)
    {
        // 空のツール呼び出し配列は残さないと、一部の API が受理しない
        message
            .as_object_mut()
            .map(|object| object.remove("tool_calls"));
    }
    Ok(json!({ "choices": [{ "message": message }] }))
}

fn chat_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_file(name: &str, size: u64, text: String) -> AttachmentIn {
        AttachmentIn {
            name: name.into(),
            mime: "text/plain".into(),
            size,
            text: Some(text),
            image_base64: None,
        }
    }

    fn image_file(name: &str, size: u64, image_base64: String) -> AttachmentIn {
        AttachmentIn {
            name: name.into(),
            mime: "image/png".into(),
            size,
            text: None,
            image_base64: Some(image_base64),
        }
    }

    #[test]
    fn max_image_base64_chars_matches_standard_encoding() {
        assert_eq!(MAX_IMAGE_BASE64_CHARS, 13_981_016);
        assert_eq!(
            STANDARD.encode(vec![0u8; MAX_FILE_BYTES as usize]).len(),
            MAX_IMAGE_BASE64_CHARS
        );
    }

    #[test]
    fn accepts_text_at_exact_limit_even_when_reported_size_is_small() {
        let file = text_file("note.txt", 0, "a".repeat(MAX_FILE_BYTES as usize));
        assert!(validate_attachments(&[file]).is_ok());
    }

    #[test]
    fn rejects_text_over_limit_even_when_reported_size_is_small() {
        let file = text_file("note.txt", 1, "a".repeat(MAX_FILE_BYTES as usize + 1));
        let err = validate_attachments(&[file]).unwrap_err();
        assert_eq!(err, "「note.txt」は 10MB を超えています");
    }

    #[test]
    fn accepts_image_at_exact_decoded_limit() {
        let encoded = STANDARD.encode(vec![0u8; MAX_FILE_BYTES as usize]);
        let file = image_file("pic.png", 0, encoded);
        assert!(validate_attachments(&[file]).is_ok());
    }

    #[test]
    fn rejects_image_when_base64_exceeds_max_standard_length() {
        let encoded = "A".repeat(MAX_IMAGE_BASE64_CHARS + 1);
        let file = image_file("pic.png", 1, encoded);
        let err = validate_attachments(&[file]).unwrap_err();
        assert_eq!(err, "「pic.png」は 10MB を超えています");
    }

    #[test]
    fn rejects_image_when_decoded_bytes_exceed_limit() {
        let encoded = STANDARD.encode(vec![0u8; MAX_FILE_BYTES as usize + 1]);
        assert!(encoded.len() <= MAX_IMAGE_BASE64_CHARS);
        let file = image_file("pic.png", 1, encoded);
        let err = validate_attachments(&[file]).unwrap_err();
        assert_eq!(err, "「pic.png」は 10MB を超えています");
    }

    #[test]
    fn rejects_invalid_base64() {
        let file = image_file("pic.png", 1, "not-base64!!".into());
        let err = validate_attachments(&[file]).unwrap_err();
        assert_eq!(err, "「pic.png」の画像データを読めません");
    }

    #[test]
    fn rejects_more_than_ten_files() {
        let files: Vec<_> = (0..11)
            .map(|i| text_file(&format!("{i}.txt"), 1, "a".into()))
            .collect();
        let err = validate_attachments(&files).unwrap_err();
        assert_eq!(err, "添付は最大10ファイルです");
    }

    #[test]
    fn accepts_ten_small_files() {
        let files: Vec<_> = (0..10)
            .map(|i| text_file(&format!("{i}.txt"), 1, "a".into()))
            .collect();
        assert!(validate_attachments(&files).is_ok());
    }

    #[test]
    fn accepts_ten_images_at_eight_megabytes_each() {
        let encoded = STANDARD.encode(vec![0u8; 8 * 1024 * 1024]);
        let files: Vec<_> = (0..10)
            .map(|i| image_file(&format!("{i}.png"), 8 * 1024 * 1024, encoded.clone()))
            .collect();
        assert!(validate_attachments(&files).is_ok());
    }

    #[test]
    fn accepts_ten_files_at_the_one_hundred_megabyte_total_limit() {
        let encoded = STANDARD.encode(vec![0u8; MAX_FILE_BYTES as usize]);
        let files: Vec<_> = (0..10)
            .map(|i| image_file(&format!("{i}.png"), MAX_FILE_BYTES, encoded.clone()))
            .collect();
        assert_eq!(10 * MAX_FILE_BYTES, MAX_TOTAL_ATTACHMENT_BYTES);
        assert!(validate_attachments(&files).is_ok());
    }

    #[test]
    fn sse_data_lines_are_parsed_and_done_is_skipped() {
        assert_eq!(
            stream_data_line("data: {\"a\":1}").as_deref(),
            Some("{\"a\":1}")
        );
        assert_eq!(stream_data_line("data:[DONE]"), None);
        assert_eq!(stream_data_line("data:"), None);
        assert_eq!(stream_data_line(": keep-alive"), None);
        assert_eq!(stream_data_line("event: ping"), None);
        // data: を付けずに JSON をそのまま1行で返す API にも対応する
        assert_eq!(
            stream_data_line(
                "{\"content\":\"回答\",\"finish_reason\":\"stop\",\"role\":\"assistant\"}"
            )
            .as_deref(),
            Some("{\"content\":\"回答\",\"finish_reason\":\"stop\",\"role\":\"assistant\"}")
        );
    }

    #[test]
    fn stream_chunks_assemble_into_a_complete_message() {
        let chunks = vec![
            json!({"choices":[{"delta":{"role":"assistant","content":"你好"}}]}),
            json!({"choices":[{"delta":{"content":"、世界"}}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"ci"}}]}}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ty\": \"東京\"}"}}]}}]}),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
        ];
        let message = assemble_response_message(&chunks);
        assert_eq!(message["role"], "assistant");
        assert_eq!(message["content"], "你好、世界");
        assert_eq!(message["tool_calls"][0]["id"], "call_1");
        assert_eq!(message["tool_calls"][0]["function"]["name"], "get_weather");
        assert_eq!(
            message["tool_calls"][0]["function"]["arguments"],
            "{\"city\": \"東京\"}"
        );
        assert_eq!(message["finish_reason"], "tool_calls");
    }

    #[test]
    fn raw_message_json_without_choices_becomes_a_message() {
        // `stream: true` を付けても choices を包まないで message を直接返す API がある
        let chunks = vec![json!({
            "content": "\n\n回答本文",
            "finish_reason": "stop",
            "role": "assistant"
        })];
        let message = assemble_response_message(&chunks);
        assert_eq!(message["content"], "\n\n回答本文");
        assert_eq!(extract_text(&message), "\n\n回答本文");
    }

    #[test]
    fn empty_content_message_is_preserved() {
        // 空の回答でもエラーにせず、空文字列の応答として扱う
        let chunks = vec![json!({"content": "", "role": "assistant"})];
        let message = assemble_response_message(&chunks);
        assert_eq!(extract_text(&message), "");
    }

    #[tokio::test]
    async fn response_message_reads_sse_until_done() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"あ\"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"い\"},\"finish_reason\":\"stop\"}]}\n\n\
                    data: [DONE]\n\n";
        let stream =
            futures_util::stream::iter(vec![Ok::<_, std::io::Error>(body.as_bytes().to_vec())]);
        let message = read_response_message(stream, Duration::from_secs(5), &|_| {})
            .await
            .expect("stream");
        assert_eq!(message["content"], "あい");
        assert_eq!(message["finish_reason"], "stop");
    }

    #[tokio::test]
    async fn response_message_reads_raw_json_lines() {
        // data: プレフィックスなしで JSON を返す例（muse-glimmer 系の応答形式）
        let body = "{\"content\":\"\\n\\nこの画像、女体描写が最高に凝縮されてるね。\",\"finish_reason\":\"stop\",\"role\":\"assistant\"}\n";
        let stream =
            futures_util::stream::iter(vec![Ok::<_, std::io::Error>(body.as_bytes().to_vec())]);
        let message = read_response_message(stream, Duration::from_secs(5), &|_| {})
            .await
            .expect("raw json");
        assert_eq!(
            message["content"],
            "\n\nこの画像、女体描写が最高に凝縮されてるね。"
        );
        assert_eq!(message["role"], "assistant");
        assert_eq!(message["finish_reason"], "stop");
    }

    #[tokio::test]
    async fn response_message_skips_error_frames() {
        let body = "data: {\"error\":\"stream interrupted\"}\n\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"続き\"}}]}\n\n";
        let stream =
            futures_util::stream::iter(vec![Ok::<_, std::io::Error>(body.as_bytes().to_vec())]);
        let message = read_response_message(stream, Duration::from_secs(5), &|_| {})
            .await
            .expect("skip error frame");
        assert_eq!(message["content"], "続き");
    }

    #[test]
    fn reasoning_event_serializes_with_the_frontend_shape() {
        let event = ShotEvent::Reasoning {
            text: "思考中".into(),
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            json!({ "type": "reasoning", "text": "思考中" })
        );
    }

    #[tokio::test]
    async fn reasoning_content_is_emitted_and_excluded_from_the_final_message() {
        let body = "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"考え\"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"中\"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"答え\"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n\
                    data: [DONE]\n\n";
        let stream =
            futures_util::stream::iter(vec![Ok::<_, std::io::Error>(body.as_bytes().to_vec())]);
        let reasoning = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorder = reasoning.clone();
        let on_reasoning = move |text: &str| {
            recorder.lock().unwrap().push(text.to_string());
        };
        let message = read_response_message(stream, Duration::from_secs(5), &on_reasoning)
            .await
            .expect("reasoning stream");
        assert_eq!(
            reasoning.lock().unwrap().as_slice(),
            ["考え".to_string(), "中".to_string()].as_slice()
        );
        assert_eq!(message["content"], "答え");
        assert_eq!(extract_text(&message), "答え");
    }

    #[tokio::test]
    async fn reasoning_field_is_emitted_but_not_in_content() {
        let body = "data: {\"choices\":[{\"delta\":{\"reasoning\":\"思考\"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"回答\"}}]}\n\n";
        let stream =
            futures_util::stream::iter(vec![Ok::<_, std::io::Error>(body.as_bytes().to_vec())]);
        let reasoning = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorder = reasoning.clone();
        let on_reasoning = move |text: &str| {
            recorder.lock().unwrap().push(text.to_string());
        };
        let message = read_response_message(stream, Duration::from_secs(5), &on_reasoning)
            .await
            .expect("reasoning field");
        assert_eq!(
            reasoning.lock().unwrap().as_slice(),
            ["思考".to_string()].as_slice()
        );
        assert_eq!(extract_text(&message), "回答");
    }

    #[tokio::test]
    async fn response_message_fails_when_no_line_arrives() {
        // データが1つも来ないまま流れ続ける。アイドルタイムアウトで失敗する
        let stream = futures_util::stream::pending::<Result<Vec<u8>, std::io::Error>>();
        let err = read_response_message(stream, Duration::from_millis(50), &|_| {})
            .await
            .expect_err("idle timeout");
        assert!(
            err.contains("データが来ていません"),
            "unexpected error: {err}"
        );
    }

    const SKILL: &str = "---\nname: daily\n---\n\n今日の予定をまとめてください。";

    fn request(prompt: &str, attachments: Vec<AttachmentIn>) -> ShotRequest {
        ShotRequest {
            skill_id: "daily".into(),
            prompt: prompt.into(),
            attachments,
            model: String::new(),
        }
    }

    #[test]
    fn empty_input_sends_only_the_skill_text() {
        for prompt in ["", " \n\t", "\u{3000}"] {
            let messages = build_messages(SKILL, &request(prompt, vec![])).unwrap();
            assert_eq!(
                messages,
                vec![json!({ "role": "user", "content": "今日の予定をまとめてください。" })]
            );
        }
    }

    #[test]
    fn input_keeps_the_skill_as_system_message() {
        let messages = build_messages(SKILL, &request(" hello ", vec![])).unwrap();
        assert_eq!(
            messages,
            vec![
                json!({ "role": "system", "content": "今日の予定をまとめてください。" }),
                json!({ "role": "user", "content": " hello " }),
            ]
        );
    }

    #[test]
    fn attachments_without_input_keep_the_skill_as_system_message() {
        let file = text_file("note.txt", 1, "body".into());
        let messages = build_messages(SKILL, &request("", vec![file])).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(
            messages[1]["content"],
            "--- 添付テキスト: note.txt ---\nbody"
        );

        let image = image_file("pic.png", 1, "AAAA".into());
        let messages = build_messages(SKILL, &request("", vec![image])).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[1]["content"][1]["type"], "image_url");
    }

    #[test]
    fn empty_input_with_empty_skill_is_rejected() {
        for skill in ["", "---\nname: daily\n---\n"] {
            let err = build_messages(skill, &request("", vec![])).unwrap_err();
            assert!(err.starts_with("スキルの本文が空です"));
            assert_eq!(
                build_messages(skill, &request("hello", vec![]))
                    .unwrap()
                    .len(),
                2
            );
        }
    }
    #[test]
    fn request_model_precedes_saved_skill_and_default_models() {
        let settings = Settings {
            default_model: "default-model".into(),
            ..Settings::default()
        };
        let skill = Skill {
            id: "skill".into(),
            name: "skill".into(),
            description: String::new(),
            model: "saved-skill-model".into(),
            content: String::new(),
        };

        assert_eq!(
            resolve_model(&settings, &skill, "chosen-model"),
            "chosen-model"
        );
        assert_eq!(resolve_model(&settings, &skill, "  "), "saved-skill-model");
        assert_eq!(
            resolve_model(
                &settings,
                &Skill {
                    model: String::new(),
                    ..skill
                },
                ""
            ),
            "default-model"
        );
    }
}
