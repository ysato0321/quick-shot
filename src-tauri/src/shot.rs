use crate::endpoint_url::{check_endpoint_url, http_client_no_total_timeout};
use crate::mcp::{allocate_openai_tool_name, tool_is_allowed, tools_to_openai, McpClient, McpTool};
use crate::settings::{is_reasoning_effort, McpServer, Settings, Skill};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use futures_util::{Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::watch;

const MAX_TOOL_ROUNDS: usize = 5;
/// キャンセルしたショットが返す文言。フロントも同じ文を使う。
pub const SHOT_CANCELLED: &str = "ショットをキャンセルしました";
const FINISHED_SHOT_CAP: usize = 256;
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
    /// フロントが決めた思考 effort。古いリクエストでは空文字列として扱います。
    #[serde(default)]
    pub reasoning_effort: String,
    /// 実行中ショットをキャンセルするための ID。古いリクエストでは空。
    #[serde(default)]
    pub shot_id: String,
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

/// 有効な MCP がすべて stdio ならラウンド上限なし。HTTP が1つでもあれば5。
/// 有効な MCP が無いショットは、ツールが返っても従来どおり5で止める。
pub fn tool_round_limit(servers: &[McpServer]) -> Option<usize> {
    let enabled: Vec<&McpServer> = servers.iter().filter(|server| server.enabled).collect();
    if enabled.is_empty() {
        return Some(MAX_TOOL_ROUNDS);
    }
    if enabled.iter().any(|server| server.transport == "http") {
        return Some(MAX_TOOL_ROUNDS);
    }
    None
}

struct ShotRegistry {
    running: HashMap<String, watch::Sender<bool>>,
    pending: HashSet<String>,
    finished: HashSet<String>,
    finished_order: Vec<String>,
}

impl ShotRegistry {
    fn new() -> Self {
        Self {
            running: HashMap::new(),
            pending: HashSet::new(),
            finished: HashSet::new(),
            finished_order: Vec::new(),
        }
    }

    fn remember_finished(&mut self, shot_id: &str) {
        if self.finished.insert(shot_id.to_string()) {
            self.finished_order.push(shot_id.to_string());
        }
        while self.finished_order.len() > FINISHED_SHOT_CAP {
            let old = self.finished_order.remove(0);
            self.finished.remove(&old);
        }
    }
}

fn shot_registry() -> &'static Mutex<ShotRegistry> {
    static REGISTRY: OnceLock<Mutex<ShotRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(ShotRegistry::new()))
}

fn cancelled_receiver() -> watch::Receiver<bool> {
    static CANCELLED: OnceLock<watch::Sender<bool>> = OnceLock::new();
    CANCELLED.get_or_init(|| watch::channel(true).0).subscribe()
}

fn idle_receiver() -> watch::Receiver<bool> {
    static IDLE: OnceLock<watch::Sender<bool>> = OnceLock::new();
    IDLE.get_or_init(|| watch::channel(false).0).subscribe()
}

/// ショット開始を登録する。開始前にキャンセルされていれば、最初からキャンセル済みの受信側を返す。
pub fn begin_shot(shot_id: &str) -> watch::Receiver<bool> {
    if shot_id.trim().is_empty() {
        return idle_receiver();
    }
    let mut registry = shot_registry()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    registry.finished.remove(shot_id);
    registry.finished_order.retain(|id| id != shot_id);
    if registry.pending.remove(shot_id) {
        registry.remember_finished(shot_id);
        return cancelled_receiver();
    }
    let (tx, rx) = watch::channel(false);
    registry.running.insert(shot_id.to_string(), tx);
    rx
}

pub fn cancel_shot(shot_id: &str) {
    if shot_id.trim().is_empty() {
        return;
    }
    let mut registry = shot_registry()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    if registry.finished.contains(shot_id) {
        return;
    }
    if let Some(tx) = registry.running.get(shot_id) {
        let _ = tx.send(true);
        return;
    }
    registry.pending.insert(shot_id.to_string());
}

pub fn end_shot(shot_id: &str) {
    if shot_id.trim().is_empty() {
        return;
    }
    let mut registry = shot_registry()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    registry.running.remove(shot_id);
    registry.pending.remove(shot_id);
    registry.remember_finished(shot_id);
}

fn shot_cancelled(cancel: &watch::Receiver<bool>) -> bool {
    *cancel.borrow()
}

async fn unless_cancelled<T>(
    cancel: &watch::Receiver<bool>,
    fut: impl std::future::Future<Output = T>,
) -> Result<T, String> {
    let mut cancel = cancel.clone();
    if shot_cancelled(&cancel) {
        return Err(SHOT_CANCELLED.into());
    }
    tokio::select! {
        biased;
        changed = cancel.wait_for(|flag| *flag) => {
            let _ = changed;
            Err(SHOT_CANCELLED.into())
        }
        result = fut => Ok(result),
    }
}

pub async fn run_shot<F>(
    settings: &Settings,
    request: ShotRequest,
    on_reasoning: F,
    cancel: watch::Receiver<bool>,
) -> Result<ShotResult, String>
where
    F: Fn(&str) + Send + Sync,
{
    if shot_cancelled(&cancel) {
        return Err(SHOT_CANCELLED.into());
    }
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
    let reasoning_effort = resolve_reasoning_effort(settings, skill, &request.reasoning_effort);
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
        if shot_cancelled(&cancel) {
            clients.clear();
            return Err(SHOT_CANCELLED.into());
        }
        match unless_cancelled(&cancel, McpClient::connect(server)).await {
            Err(err) => {
                clients.clear();
                return Err(err);
            }
            Ok(Err(err)) => {
                tool_trace.push(format!("{}: 接続に失敗 ({err})", server.name));
            }
            Ok(Ok(mut client)) => match unless_cancelled(&cancel, client.list_tools()).await {
                Err(err) => {
                    clients.clear();
                    return Err(err);
                }
                Ok(Err(err)) => {
                    tool_trace.push(format!("{}: ツール一覧の取得に失敗 ({err})", server.name));
                }
                Ok(Ok(listed)) => {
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
            },
        }
    }

    // ストリーミング応答はデータが流れ続けている限り完了を待つ。
    // 合計時間の上限を設けると、大きなモデルの遅い応答で切れるため設けない。
    let http = http_client_no_total_timeout()?;

    let openai_tools = tools_to_openai(&tools);
    let mut tool_rounds = 0usize;
    let round_limit = tool_round_limit(&settings.mcp_servers);

    loop {
        if shot_cancelled(&cancel) {
            clients.clear();
            return Err(SHOT_CANCELLED.into());
        }
        let mut body = json!({
            "model": model,
            "messages": messages,
            "reasoning_effort": reasoning_effort,
        });
        if !openai_tools.is_empty() {
            body["tools"] = json!(openai_tools);
        }

        let response =
            match unless_cancelled(&cancel, call_chat(&http, settings, &body, &on_reasoning)).await
            {
                Ok(result) => result?,
                Err(err) => {
                    clients.clear();
                    return Err(err);
                }
            };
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

        if round_limit.is_some_and(|limit| tool_rounds >= limit) {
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
            if shot_cancelled(&cancel) {
                clients.clear();
                return Err(SHOT_CANCELLED.into());
            }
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
                } else if clients.contains_key(&tool.server_id) {
                    let outcome = {
                        let client = clients
                            .get_mut(&tool.server_id)
                            .expect("直前に接続済みを確認している");
                        unless_cancelled(&cancel, client.call_tool(&tool.name, args)).await
                    };
                    match outcome {
                        Err(err) => {
                            clients.clear();
                            return Err(err);
                        }
                        Ok(Ok(text)) => {
                            tool_trace.push(format!("{} / {} → 完了", tool.server_name, tool.name));
                            text
                        }
                        Ok(Err(err)) => {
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

fn resolve_reasoning_effort(settings: &Settings, skill: &Skill, requested: &str) -> String {
    let requested = requested.trim();
    if is_reasoning_effort(requested) {
        return requested.to_string();
    }
    let skill_effort = skill.reasoning_effort.trim();
    if is_reasoning_effort(skill_effort) {
        return skill_effort.to_string();
    }
    let default_effort = settings.default_reasoning_effort.trim();
    if is_reasoning_effort(default_effort) {
        default_effort.to_string()
    } else {
        crate::settings::default_reasoning_effort()
    }
}

fn reasoning_effort_unsupported(status: reqwest::StatusCode, body: &str) -> bool {
    if status.as_u16() != 400 && status.as_u16() != 422 {
        return false;
    }
    let text = body.to_ascii_lowercase();
    if !text.contains("reasoning_effort") && !text.contains("reasoning.effort") {
        return false;
    }
    text.contains("unsupported")
        || text.contains("unknown")
        || text.contains("unrecognized")
        || text.contains("not supported")
        || text.contains("unexpected")
        || text.contains("extra inputs")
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
    let response = post_chat(http, settings, &url, &body).await?;
    check_endpoint_url(response.url().as_str())?;
    let status = response.status();
    let response = if !status.is_success() {
        let text = response.text().await.unwrap_or_else(|_| String::new());
        if body.get("reasoning_effort").is_some() && reasoning_effort_unsupported(status, &text) {
            let mut retry = body.clone();
            if let Some(object) = retry.as_object_mut() {
                object.remove("reasoning_effort");
            }
            let retry_response = post_chat(http, settings, &url, &retry).await?;
            check_endpoint_url(retry_response.url().as_str())?;
            let retry_status = retry_response.status();
            if !retry_status.is_success() {
                let retry_text = retry_response
                    .text()
                    .await
                    .unwrap_or_else(|_| String::new());
                return Err(format!("API エラー {retry_status}\n{retry_text}"));
            }
            retry_response
        } else {
            return Err(format!("API エラー {status}\n{text}"));
        }
    } else {
        response
    };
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

async fn post_chat(
    http: &reqwest::Client,
    settings: &Settings,
    url: &str,
    body: &Value,
) -> Result<reqwest::Response, String> {
    let mut req = http.post(url).json(body);
    if !settings.api_key.trim().is_empty() {
        req = req.bearer_auth(settings.api_key.trim());
    }
    req.send()
        .await
        .map_err(|e| format!("API に接続できません: {e}"))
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
            reasoning_effort: String::new(),
            shot_id: String::new(),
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
            reasoning_effort: String::new(),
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

    #[test]
    fn request_effort_precedes_saved_skill_and_default_effort() {
        let settings = Settings {
            default_reasoning_effort: "low".into(),
            ..Settings::default()
        };
        let skill = Skill {
            id: "skill".into(),
            name: "skill".into(),
            description: String::new(),
            model: String::new(),
            reasoning_effort: "high".into(),
            content: String::new(),
        };

        assert_eq!(
            resolve_reasoning_effort(&settings, &skill, "xhigh"),
            "xhigh"
        );
        assert_eq!(resolve_reasoning_effort(&settings, &skill, "max"), "max");
        assert_eq!(resolve_reasoning_effort(&settings, &skill, "  "), "high");
        assert_eq!(
            resolve_reasoning_effort(
                &settings,
                &Skill {
                    reasoning_effort: String::new(),
                    ..skill
                },
                ""
            ),
            "low"
        );
        assert_eq!(
            resolve_reasoning_effort(
                &Settings {
                    default_reasoning_effort: "turbo".into(),
                    ..Settings::default()
                },
                &Skill {
                    id: "skill".into(),
                    name: "skill".into(),
                    description: String::new(),
                    model: String::new(),
                    reasoning_effort: "minimal".into(),
                    content: String::new(),
                },
                "turbo"
            ),
            "medium"
        );
    }

    #[test]
    fn unsupported_reasoning_effort_errors_are_detected() {
        assert!(reasoning_effort_unsupported(
            reqwest::StatusCode::BAD_REQUEST,
            "Unsupported parameter: 'reasoning_effort' is not supported with this model."
        ));
        assert!(!reasoning_effort_unsupported(
            reqwest::StatusCode::BAD_REQUEST,
            "model not found"
        ));
        assert!(!reasoning_effort_unsupported(
            reqwest::StatusCode::UNAUTHORIZED,
            "reasoning_effort is not supported"
        ));
    }

    fn server(id: &str, transport: &str, enabled: bool) -> McpServer {
        McpServer {
            id: id.into(),
            name: id.into(),
            enabled,
            transport: transport.into(),
            command: String::new(),
            args: Vec::new(),
            env: String::new(),
            url: String::new(),
            tools: Vec::new(),
        }
    }

    #[test]
    fn stdio_only_shots_have_no_round_limit() {
        assert_eq!(tool_round_limit(&[server("a", "stdio", true)]), None);
        assert_eq!(
            tool_round_limit(&[server("a", "stdio", true), server("b", "stdio", true)]),
            None
        );
        // 無効な HTTP はショットに含まれない
        assert_eq!(
            tool_round_limit(&[server("a", "stdio", true), server("b", "http", false)]),
            None
        );
    }

    #[test]
    fn http_or_mixed_or_no_mcp_shots_keep_five_rounds() {
        assert_eq!(tool_round_limit(&[]), Some(5));
        assert_eq!(tool_round_limit(&[server("a", "stdio", false)]), Some(5));
        assert_eq!(tool_round_limit(&[server("h", "http", true)]), Some(5));
        assert_eq!(
            tool_round_limit(&[server("a", "stdio", true), server("h", "http", true)]),
            Some(5)
        );
    }

    #[test]
    fn cancel_before_start_is_visible_when_the_shot_begins() {
        let id = format!("pending-{}", uuid::Uuid::new_v4());
        cancel_shot(&id);
        let cancel = begin_shot(&id);
        assert!(*cancel.borrow());
        end_shot(&id);
    }

    #[test]
    fn cancel_stops_only_the_named_running_shot() {
        let first = format!("run-a-{}", uuid::Uuid::new_v4());
        let second = format!("run-b-{}", uuid::Uuid::new_v4());
        let first_rx = begin_shot(&first);
        let second_rx = begin_shot(&second);
        cancel_shot(&first);
        assert!(*first_rx.borrow());
        assert!(!*second_rx.borrow());
        end_shot(&first);
        end_shot(&second);
    }

    fn skill() -> Skill {
        Skill {
            id: "daily".into(),
            name: "daily".into(),
            description: String::new(),
            model: String::new(),
            reasoning_effort: String::new(),
            content: "調べて答えてください。".into(),
        }
    }

    fn allowed_echo() -> crate::settings::McpToolPermission {
        crate::settings::McpToolPermission {
            name: "echo".into(),
            description: String::new(),
            allowed: true,
        }
    }

    fn shot_settings(base_url: String, servers: Vec<McpServer>) -> Settings {
        Settings {
            api_key: String::new(),
            base_url,
            default_model: "mock".into(),
            default_reasoning_effort: "medium".into(),
            send_key: "enter".into(),
            dark_mode: false,
            theme: "system".into(),
            font_size: 15,
            skills: vec![skill()],
            mcp_servers: servers,
            available_models: Vec::new(),
        }
    }

    fn loop_request() -> ShotRequest {
        ShotRequest {
            skill_id: "daily".into(),
            prompt: "実行".into(),
            attachments: Vec::new(),
            model: String::new(),
            reasoning_effort: String::new(),
            shot_id: String::new(),
        }
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<(String, String)> {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut tmp = [0u8; 1024];
        loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(header_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&buf[..header_end]).into_owned();
                let length = headers
                    .lines()
                    .find_map(|line| {
                        line.split_once(':').and_then(|(name, value)| {
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())
                                .flatten()
                        })
                    })
                    .unwrap_or(0);
                let mut body = buf[header_end + 4..].to_vec();
                while body.len() < length {
                    let n = stream.read(&mut tmp).await.ok()?;
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&tmp[..n]);
                }
                body.truncate(length);
                let path = headers
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/")
                    .to_string();
                return Some((path, String::from_utf8_lossy(&body).into_owned()));
            }
        }
    }

    async fn write_http(stream: &mut tokio::net::TcpStream, content_type: &str, body: &str) {
        use tokio::io::AsyncWriteExt;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
    }

    fn sse_tool_call(name: &str) -> String {
        format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({
                "choices": [{
                    "delta": {
                        "role": "assistant",
                        "tool_calls": [{
                            "index": 0,
                            "id": "call_1",
                            "type": "function",
                            "function": { "name": name, "arguments": "{}" }
                        }]
                    },
                    "finish_reason": "tool_calls"
                }]
            })
        )
    }

    fn sse_text(text: &str) -> String {
        format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({
                "choices": [{
                    "delta": { "role": "assistant", "content": text },
                    "finish_reason": "stop"
                }]
            })
        )
    }

    /// `finish_after` 回ツール結果が戻るまで tool_calls を返し、その後に本文を返す。
    /// `finish_after` が None なら、ツール呼び出しを返し続ける。
    async fn spawn_chat_mock(finish_after: Option<usize>, hang: bool) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("chat mock");
        let port = listener.local_addr().expect("port").port();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let Some((_path, body)) = read_http_request(&mut stream).await else {
                        return;
                    };
                    if hang {
                        tokio::time::sleep(Duration::from_secs(30)).await;
                        return;
                    }
                    let payload: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                    let tool_results = payload
                        .get("messages")
                        .and_then(|v| v.as_array())
                        .map(|messages| {
                            messages
                                .iter()
                                .filter(|message| {
                                    message.get("role").and_then(|v| v.as_str()) == Some("tool")
                                })
                                .count()
                        })
                        .unwrap_or(0);
                    let tool_name = payload
                        .pointer("/tools/0/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("missing")
                        .to_string();
                    let done = finish_after.is_some_and(|limit| tool_results >= limit);
                    let body = if done {
                        sse_text("最終回答")
                    } else {
                        sse_tool_call(&tool_name)
                    };
                    write_http(&mut stream, "text/event-stream", &body).await;
                });
            }
        });
        format!("http://127.0.0.1:{port}/v1")
    }

    async fn spawn_http_mcp() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("mcp mock");
        let port = listener.local_addr().expect("port").port();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let Some((_path, body)) = read_http_request(&mut stream).await else {
                        return;
                    };
                    let payload: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                    let id = payload.get("id").cloned().unwrap_or(Value::Null);
                    let method = payload.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let result = match method {
                        "initialize" => json!({
                            "protocolVersion": "2024-11-05",
                            "capabilities": {},
                            "serverInfo": { "name": "mock", "version": "0" }
                        }),
                        "tools/list" => json!({
                            "tools": [{
                                "name": "echo",
                                "description": "echo",
                                "inputSchema": { "type": "object", "properties": {} }
                            }]
                        }),
                        "tools/call" => json!({
                            "content": [{ "type": "text", "text": "ok" }]
                        }),
                        _ => json!({}),
                    };
                    let response = if payload.get("id").is_some() {
                        json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()
                    } else {
                        "{}".into()
                    };
                    write_http(&mut stream, "application/json", &response).await;
                });
            }
        });
        format!("http://127.0.0.1:{port}/mcp")
    }

    fn write_stdio_mock(hang: bool) -> (std::path::PathBuf, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("quick-shot-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let script = dir.join("mock_mcp.py");
        let pid_file = dir.join("pid");
        let hang_flag = if hang { "1" } else { "0" };
        std::fs::write(
            &script,
            format!(
                r#"import json, os, sys, time
open({pid:?}, "w").write(str(os.getpid()))
hang = {hang_flag} == "1"
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        result = {{"protocolVersion": "2024-11-05", "capabilities": {{}}, "serverInfo": {{"name": "mock", "version": "0"}}}}
    elif method == "tools/list":
        result = {{"tools": [{{"name": "echo", "description": "echo", "inputSchema": {{"type": "object", "properties": {{}}}}}}]}}
    elif method == "tools/call":
        if hang:
            time.sleep(60)
        result = {{"content": [{{"type": "text", "text": "ok"}}]}}
    else:
        result = {{}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": result}}) + "\n")
    sys.stdout.flush()
"#,
                pid = pid_file.to_string_lossy(),
            ),
        )
        .expect("script");
        (script, pid_file)
    }

    fn stdio_server(id: &str, script: &std::path::Path) -> McpServer {
        McpServer {
            id: id.into(),
            name: id.into(),
            enabled: true,
            transport: "stdio".into(),
            command: "python3".into(),
            args: vec![script.to_string_lossy().into_owned()],
            env: String::new(),
            url: String::new(),
            tools: vec![allowed_echo()],
        }
    }

    fn http_server(id: &str, url: String) -> McpServer {
        McpServer {
            id: id.into(),
            name: id.into(),
            enabled: true,
            transport: "http".into(),
            command: String::new(),
            args: Vec::new(),
            env: String::new(),
            url,
            tools: vec![allowed_echo()],
        }
    }

    fn pid_alive(pid: u32) -> bool {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    #[tokio::test]
    async fn http_mcp_shot_stops_after_five_tool_rounds() {
        let base = spawn_chat_mock(None, false).await;
        let mcp = spawn_http_mcp().await;
        let settings = shot_settings(base, vec![http_server("http1", mcp)]);
        let result = run_shot(&settings, loop_request(), |_| {}, idle_receiver())
            .await
            .expect("shot");
        assert_eq!(result.tool_rounds, 5);
        assert!(result.content.contains("最大5ラウンド"));
    }

    #[tokio::test]
    async fn mixed_mcp_shot_stops_after_five_tool_rounds() {
        let base = spawn_chat_mock(None, false).await;
        let mcp = spawn_http_mcp().await;
        let (script, _pid) = write_stdio_mock(false);
        let settings = shot_settings(
            base,
            vec![stdio_server("stdio1", &script), http_server("http1", mcp)],
        );
        let result = run_shot(&settings, loop_request(), |_| {}, idle_receiver())
            .await
            .expect("shot");
        assert_eq!(result.tool_rounds, 5);
        assert!(result.content.contains("最大5ラウンド"));
    }

    #[tokio::test]
    async fn stdio_only_shot_continues_past_five_tool_rounds() {
        let base = spawn_chat_mock(Some(7), false).await;
        let (script, _pid) = write_stdio_mock(false);
        let settings = shot_settings(base, vec![stdio_server("stdio1", &script)]);
        let result = run_shot(&settings, loop_request(), |_| {}, idle_receiver())
            .await
            .expect("shot");
        assert_eq!(result.tool_rounds, 7);
        assert_eq!(result.content, "最終回答");
    }

    #[tokio::test]
    async fn cancel_stops_a_hanging_stdio_child() {
        let base = spawn_chat_mock(None, false).await;
        let (script, pid_file) = write_stdio_mock(true);
        let settings = shot_settings(base, vec![stdio_server("stdio1", &script)]);
        let shot_id = format!("cancel-{}", uuid::Uuid::new_v4());
        let mut request = loop_request();
        request.shot_id = shot_id.clone();
        let cancel = begin_shot(&shot_id);
        let handle =
            tokio::spawn(async move { run_shot(&settings, request, |_| {}, cancel).await });

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let pid = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    break pid;
                }
            }
            if std::time::Instant::now() > deadline {
                panic!("stdio mock did not start");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        assert!(pid_alive(pid), "mock process should be running");
        cancel_shot(&shot_id);
        let err = handle.await.expect("join").expect_err("cancelled");
        end_shot(&shot_id);
        assert_eq!(err, SHOT_CANCELLED);
        let gone_by = std::time::Instant::now() + Duration::from_secs(2);
        while pid_alive(pid) {
            if std::time::Instant::now() > gone_by {
                panic!("stdio child {pid} is still running after cancel");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn spawn_effort_mock(
        reject_effort: bool,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<Value>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("effort mock");
        let port = listener.local_addr().expect("port").port();
        let bodies = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = bodies.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let recorded = recorded.clone();
                tokio::spawn(async move {
                    let Some((_path, body)) = read_http_request(&mut stream).await else {
                        return;
                    };
                    let payload: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                    recorded.lock().unwrap().push(payload.clone());
                    if reject_effort && payload.get("reasoning_effort").is_some() {
                        use tokio::io::AsyncWriteExt;
                        let err = r#"{"error":{"message":"Unsupported parameter: 'reasoning_effort' is not supported with this model."}}"#;
                        let response = format!(
                            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err}",
                            err.len()
                        );
                        let _ = stream.write_all(response.as_bytes()).await;
                        return;
                    }
                    write_http(&mut stream, "text/event-stream", &sse_text("effort-ok")).await;
                });
            }
        });
        (format!("http://127.0.0.1:{port}/v1"), bodies)
    }

    #[tokio::test]
    async fn shot_sends_the_resolved_reasoning_effort() {
        let (base, bodies) = spawn_effort_mock(false).await;
        let mut settings = shot_settings(base, Vec::new());
        settings.default_reasoning_effort = "high".into();
        settings.skills[0].reasoning_effort = "low".into();
        let result = run_shot(&settings, loop_request(), |_| {}, idle_receiver())
            .await
            .expect("shot");
        assert_eq!(result.content, "effort-ok");
        let sent = bodies.lock().unwrap();
        assert_eq!(sent[0]["reasoning_effort"], "low");
    }

    #[tokio::test]
    async fn shot_retries_without_reasoning_effort_when_the_model_rejects_it() {
        let (base, bodies) = spawn_effort_mock(true).await;
        let settings = shot_settings(base, Vec::new());
        let result = run_shot(&settings, loop_request(), |_| {}, idle_receiver())
            .await
            .expect("retry without effort");
        assert_eq!(result.content, "effort-ok");
        let sent = bodies.lock().unwrap();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0]["reasoning_effort"], "medium");
        assert!(sent[1].get("reasoning_effort").is_none());
    }

    #[tokio::test]
    async fn cancel_stops_a_hanging_chat_request() {
        let base = spawn_chat_mock(None, true).await;
        let settings = shot_settings(base, Vec::new());
        let shot_id = format!("chat-{}", uuid::Uuid::new_v4());
        let mut request = loop_request();
        request.shot_id = shot_id.clone();
        let cancel = begin_shot(&shot_id);
        let handle =
            tokio::spawn(async move { run_shot(&settings, request, |_| {}, cancel).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        cancel_shot(&shot_id);
        let err = tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("cancel should finish")
            .expect("join")
            .expect_err("cancelled");
        end_shot(&shot_id);
        assert_eq!(err, SHOT_CANCELLED);
    }
}
