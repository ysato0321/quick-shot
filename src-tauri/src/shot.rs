use crate::endpoint_url::{check_endpoint_url, http_client};
use crate::mcp::{allocate_openai_tool_name, tool_is_allowed, tools_to_openai, McpClient, McpTool};
use crate::settings::{Settings, Skill};
use base64::{engine::general_purpose::STANDARD, Engine as _};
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

pub async fn run_shot(settings: &Settings, request: ShotRequest) -> Result<ShotResult, String> {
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

    let http = http_client(Duration::from_secs(180))?;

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

async fn call_chat(
    http: &reqwest::Client,
    settings: &Settings,
    body: &Value,
) -> Result<Value, String> {
    let url = chat_url(&settings.base_url);
    check_endpoint_url(&url)?;
    let mut req = http.post(&url).json(body);
    if !settings.api_key.trim().is_empty() {
        req = req.bearer_auth(settings.api_key.trim());
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("API に接続できません: {e}"))?;
    check_endpoint_url(response.url().as_str())?;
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
