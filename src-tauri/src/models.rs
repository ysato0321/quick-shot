use crate::endpoint_url::{check_endpoint_url, http_client};
use serde_json::Value;
use std::collections::BTreeSet;
use std::time::Duration;

pub fn models_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/models") {
        trimmed.to_string()
    } else if let Some(prefix) = trimmed.strip_suffix("/chat/completions") {
        format!("{prefix}/models")
    } else {
        format!("{trimmed}/models")
    }
}

pub fn parse_models_body(text: &str) -> Result<Vec<String>, String> {
    let payload: Value =
        serde_json::from_str(text).map_err(|_| "モデル一覧の JSON が不正です".to_string())?;
    let mut ids = BTreeSet::new();
    collect_ids(&payload, &mut ids);
    if ids.is_empty() {
        return Err("モデル一覧が空です".into());
    }
    Ok(ids.into_iter().collect())
}

fn collect_ids(payload: &Value, ids: &mut BTreeSet<String>) {
    match payload {
        Value::Array(items) => {
            for item in items {
                push_id(item, ids);
            }
        }
        Value::Object(map) => {
            if let Some(Value::Array(items)) = map.get("data") {
                for item in items {
                    push_id(item, ids);
                }
            } else if let Some(Value::Array(items)) = map.get("models") {
                for item in items {
                    push_id(item, ids);
                }
            }
        }
        _ => {}
    }
}

fn push_id(value: &Value, ids: &mut BTreeSet<String>) {
    if let Some(id) = value.as_str() {
        let trimmed = id.trim();
        if !trimmed.is_empty() {
            ids.insert(trimmed.to_string());
        }
        return;
    }
    if let Some(id) = value.get("id").and_then(|item| item.as_str()) {
        let trimmed = id.trim();
        if !trimmed.is_empty() {
            ids.insert(trimmed.to_string());
        }
    }
}

pub async fn list_models(base_url: &str, api_key: &str) -> Result<Vec<String>, String> {
    if base_url.trim().is_empty() {
        return Err("Base URL が空です".into());
    }
    check_endpoint_url(base_url)?;
    if api_key.trim().is_empty() {
        return Err("API キーが空です".into());
    }
    let http = http_client(Duration::from_secs(30))?;
    let mut req = http.get(models_url(base_url));
    req = req.bearer_auth(api_key.trim());
    let response = req
        .send()
        .await
        .map_err(|e| format!("モデル一覧を取得できません: {e}"))?;
    check_endpoint_url(response.url().as_str())?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("モデル一覧を読めません: {e}"))?;
    if !status.is_success() {
        return Err(format!("モデル一覧を取得できません ({status})\n{text}"));
    }
    parse_models_body(&text)
}

#[cfg(test)]
mod tests {
    use super::{models_url, parse_models_body};

    #[test]
    fn builds_models_url() {
        assert_eq!(
            models_url("https://api.openai.com/v1"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_url("https://api.openai.com/v1/"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_url("https://example.com/v1/chat/completions"),
            "https://example.com/v1/models"
        );
    }

    #[test]
    fn parses_openai_model_list() {
        let ids = parse_models_body(
            r#"{"data":[{"id":"gpt-4o"},{"id":"gpt-4.1-mini"},{"id":"gpt-4o"}]}"#,
        )
        .unwrap();
        assert_eq!(ids, vec!["gpt-4.1-mini".to_string(), "gpt-4o".to_string()]);
    }
}
