use crate::mcp::{allocate_openai_tool_name, tool_is_allowed, tools_to_openai, McpClient, McpTool};
use crate::settings::{Settings, Skill};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

const MAX_TOOL_ROUNDS: usize = 5;
const MAX_FILES: usize = 5;
const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentIn {
    pub name: String,
    pub mime: String,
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
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotResult {
    pub content: String,
    pub model: String,
    pub tool_rounds: usize,
    pub tool_trace: Vec<String>,
}

pub async fn run_shot(settings: &Settings, request: ShotRequest) -> Result<ShotResult, String> {
    if request.attachments.len() > MAX_FILES {
        return Err("添付は最大5ファイルです".into());
    }
    for file in &request.attachments {
        if file.size > MAX_FILE_BYTES {
            return Err(format!("「{}」は 10MB を超えています", file.name));
        }
    }

    let skill = settings
        .skills
        .iter()
        .find(|s| s.id == request.skill_id)
        .ok_or_else(|| "スキルが見つかりません".to_string())?;

    let model = resolve_model(settings, skill);
    if model.trim().is_empty() {
        return Err("モデルが指定されていません。設定かスキルでモデルを指定してください".into());
    }
    if settings.base_url.trim().is_empty() {
        return Err("Base URL が空です".into());
    }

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

    let mut messages = vec![
        json!({
            "role": "system",
            "content": skill_system_prompt(&skill.content)
        }),
        json!({
            "role": "user",
            "content": build_user_content(&request)
        }),
    ];

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;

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

        let response = call_chat(&http, settings, &body).await?;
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

fn resolve_model(settings: &Settings, skill: &Skill) -> String {
    if !skill.model.trim().is_empty() {
        skill.model.trim().to_string()
    } else {
        settings.default_model.trim().to_string()
    }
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

async fn call_chat(
    http: &reqwest::Client,
    settings: &Settings,
    body: &Value,
) -> Result<Value, String> {
    let url = chat_url(&settings.base_url);
    let mut req = http.post(&url).json(body);
    if !settings.api_key.trim().is_empty() {
        req = req.bearer_auth(settings.api_key.trim());
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("API に接続できません: {e}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("API 応答を読めません: {e}"))?;
    if !status.is_success() {
        return Err(format!("API エラー {status}\n{text}"));
    }
    serde_json::from_str(&text).map_err(|e| format!("API 応答の JSON が不正です: {e}\n{text}"))
}

fn chat_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}
