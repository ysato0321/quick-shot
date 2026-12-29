use crate::oauth::clear_tokens_with;
use crate::secrets::{mcp_env_account, write_secret, OsSecretStore, SecretStore, API_KEY_ACCOUNT};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub model: String,
    #[serde(default)]
    pub reasoning_effort: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolPermission {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub allowed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    #[serde(default)]
    pub env: String,
    pub url: String,
    #[serde(default)]
    pub tools: Vec<McpToolPermission>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub api_key: String,
    pub base_url: String,
    pub default_model: String,
    #[serde(default = "default_reasoning_effort")]
    pub default_reasoning_effort: String,
    pub send_key: String,
    #[serde(default)]
    pub dark_mode: bool,
    #[serde(default)]
    pub theme: String,
    pub font_size: u8,
    pub skills: Vec<Skill>,
    pub mcp_servers: Vec<McpServer>,
    #[serde(default)]
    pub available_models: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            api_key: String::new(),
            base_url: "https://api.openai.com/v1".into(),
            default_model: "gpt-4o-mini".into(),
            default_reasoning_effort: default_reasoning_effort(),
            send_key: "enter".into(),
            dark_mode: false,
            theme: "system".into(),
            font_size: 15,
            skills: Vec::new(),
            mcp_servers: Vec::new(),
            available_models: Vec::new(),
        }
    }
}

impl Settings {
    pub fn normalize(&mut self) {
        if self.theme != "light" && self.theme != "dark" && self.theme != "system" {
            self.theme = if self.dark_mode {
                "dark".into()
            } else if self.theme.is_empty() {
                // Old files stored only darkMode. New installs use the Default impl.
                "light".into()
            } else {
                "system".into()
            };
        }
        self.dark_mode = self.theme == "dark";
        self.font_size = self.font_size.clamp(12, 22);
        if self.send_key != "mod-enter" {
            self.send_key = "enter".into();
        }
        if !is_reasoning_effort(&self.default_reasoning_effort) {
            self.default_reasoning_effort = default_reasoning_effort();
        }
        for skill in &mut self.skills {
            if !skill.reasoning_effort.is_empty() && !is_reasoning_effort(&skill.reasoning_effort) {
                skill.reasoning_effort.clear();
            }
        }
        for server in &mut self.mcp_servers {
            normalize_tool_permissions(&mut server.tools);
        }
    }
}

pub fn default_reasoning_effort() -> String {
    "medium".into()
}

pub fn is_reasoning_effort(value: &str) -> bool {
    matches!(value, "none" | "low" | "medium" | "high" | "xhigh" | "max")
}

fn normalize_tool_permissions(tools: &mut Vec<McpToolPermission>) {
    let mut seen = std::collections::HashSet::new();
    tools.retain(|tool| {
        let name = tool.name.trim();
        !name.is_empty() && seen.insert(name.to_string())
    });
    for tool in tools.iter_mut() {
        tool.name = tool.name.trim().to_string();
    }
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("設定ディレクトリを取得できません: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("設定ディレクトリを作成できません: {e}"))?;
    Ok(dir.join("settings.json"))
}

fn has_plaintext_secrets(settings: &Settings) -> bool {
    !settings.api_key.trim().is_empty()
        || settings
            .mcp_servers
            .iter()
            .any(|server| !server.env.trim().is_empty())
}

fn redact_secrets(settings: &Settings) -> Settings {
    let mut redacted = settings.clone();
    redacted.api_key.clear();
    for server in &mut redacted.mcp_servers {
        server.env.clear();
    }
    redacted
}

fn persist_secrets(
    store: &dyn SecretStore,
    previous: Option<&Settings>,
    settings: &Settings,
) -> Result<(), String> {
    write_secret(store, API_KEY_ACCOUNT, &settings.api_key)?;

    let current_ids: Vec<&str> = settings
        .mcp_servers
        .iter()
        .map(|server| server.id.as_str())
        .collect();
    for server in &settings.mcp_servers {
        write_secret(store, &mcp_env_account(&server.id), &server.env)?;
    }
    if let Some(previous) = previous {
        for server in &previous.mcp_servers {
            if !current_ids.iter().any(|id| *id == server.id) {
                store.delete(&mcp_env_account(&server.id))?;
                clear_tokens_with(store, &server.id)?;
            }
        }
    }
    Ok(())
}

fn hydrate_secrets(store: &dyn SecretStore, settings: &mut Settings) -> Result<(), String> {
    if settings.api_key.trim().is_empty() {
        if let Some(value) = store.get(API_KEY_ACCOUNT)? {
            settings.api_key = value;
        }
    }
    for server in &mut settings.mcp_servers {
        if server.env.trim().is_empty() {
            if let Some(value) = store.get(&mcp_env_account(&server.id))? {
                server.env = value;
            }
        }
    }
    Ok(())
}

fn migrate_plaintext_secrets(store: &dyn SecretStore, settings: &Settings) -> Result<bool, String> {
    if !has_plaintext_secrets(settings) {
        return Ok(false);
    }
    persist_secrets(store, None, settings)?;
    Ok(true)
}

fn read_settings_file(path: &Path) -> Result<Settings, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("設定を読めません: {e}"))?;
    let mut settings: Settings =
        serde_json::from_str(&raw).map_err(|e| format!("設定の形式が不正です: {e}"))?;
    settings.normalize();
    Ok(settings)
}

fn write_settings_file(path: &Path, settings: &Settings) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    fs::write(path, raw).map_err(|e| format!("設定を保存できません: {e}"))
}

pub fn load_from_path(path: &Path, store: &dyn SecretStore) -> Result<Settings, String> {
    if !path.exists() {
        return Ok(Settings::default());
    }
    let mut settings = read_settings_file(path)?;
    if migrate_plaintext_secrets(store, &settings)? {
        write_settings_file(path, &redact_secrets(&settings))?;
    }
    hydrate_secrets(store, &mut settings)?;
    Ok(settings)
}

pub fn save_to_path(
    path: &Path,
    store: &dyn SecretStore,
    settings: &Settings,
) -> Result<(), String> {
    let mut to_save = settings.clone();
    to_save.normalize();
    let previous = if path.exists() {
        read_settings_file(path).ok()
    } else {
        None
    };
    persist_secrets(store, previous.as_ref(), &to_save)?;
    write_settings_file(path, &redact_secrets(&to_save))
}

pub fn load(app: &AppHandle) -> Result<Settings, String> {
    load_from_path(&settings_path(app)?, &OsSecretStore)
}

pub fn save(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    save_to_path(&settings_path(app)?, &OsSecretStore, settings)
}

#[cfg(test)]
mod tests {
    use super::{load_from_path, save_to_path, McpServer, Settings};
    use crate::secrets::{mcp_env_account, MemorySecretStore, SecretStore, API_KEY_ACCOUNT};
    use std::fs;
    use std::path::PathBuf;
    use uuid::Uuid;

    fn temp_path() -> PathBuf {
        std::env::temp_dir().join(format!("quick-shot-settings-{}.json", Uuid::new_v4()))
    }

    fn sample_server(id: &str, env: &str) -> McpServer {
        McpServer {
            id: id.into(),
            name: "mcp".into(),
            enabled: true,
            transport: "stdio".into(),
            command: "npx".into(),
            args: vec!["server".into()],
            env: env.into(),
            url: String::new(),
            tools: Vec::new(),
        }
    }

    #[test]
    fn migrates_legacy_dark_mode() {
        let mut settings: Settings = serde_json::from_str(
            r#"{
              "apiKey": "",
              "baseUrl": "https://api.openai.com/v1",
              "defaultModel": "gpt-4o-mini",
              "sendKey": "enter",
              "darkMode": true,
              "fontSize": 15,
              "skills": [],
              "mcpServers": []
            }"#,
        )
        .unwrap();
        settings.normalize();
        assert_eq!(settings.theme, "dark");
        assert!(settings.available_models.is_empty());
        assert_eq!(settings.default_reasoning_effort, "medium");
    }

    #[test]
    fn missing_reasoning_effort_defaults_to_medium_and_invalid_skill_value_is_cleared() {
        let mut settings: Settings = serde_json::from_str(
            r#"{
              "apiKey": "",
              "baseUrl": "https://api.openai.com/v1",
              "defaultModel": "gpt-4o-mini",
              "defaultReasoningEffort": "turbo",
              "sendKey": "enter",
              "theme": "system",
              "fontSize": 15,
              "skills": [{
                "id": "s1",
                "name": "skill",
                "description": "",
                "model": "",
                "reasoningEffort": "minimal",
                "content": "body"
              }],
              "mcpServers": []
            }"#,
        )
        .unwrap();
        settings.normalize();
        assert_eq!(settings.default_reasoning_effort, "medium");
        assert_eq!(settings.skills[0].reasoning_effort, "");
    }

    #[test]
    fn keeps_max_reasoning_effort_for_default_and_skill() {
        let mut settings: Settings = serde_json::from_str(
            r#"{
              "apiKey": "",
              "baseUrl": "https://api.openai.com/v1",
              "defaultModel": "gpt-4o-mini",
              "defaultReasoningEffort": "max",
              "sendKey": "enter",
              "theme": "system",
              "fontSize": 15,
              "skills": [{
                "id": "s1",
                "name": "skill",
                "description": "",
                "model": "",
                "reasoningEffort": "max",
                "content": "body"
              }],
              "mcpServers": []
            }"#,
        )
        .unwrap();
        settings.normalize();
        assert_eq!(settings.default_reasoning_effort, "max");
        assert_eq!(settings.skills[0].reasoning_effort, "max");
    }

    #[test]
    fn keeps_explicit_system_theme() {
        let mut settings = Settings {
            theme: "system".into(),
            dark_mode: true,
            ..Settings::default()
        };
        settings.normalize();
        assert_eq!(settings.theme, "system");
        assert!(!settings.dark_mode);
    }

    #[test]
    fn legacy_mcp_server_without_tools_loads_as_empty_deny_list() {
        let mut settings: Settings = serde_json::from_str(
            r#"{
              "apiKey": "",
              "baseUrl": "https://api.openai.com/v1",
              "defaultModel": "gpt-4o-mini",
              "sendKey": "enter",
              "theme": "system",
              "fontSize": 15,
              "skills": [],
              "mcpServers": [{
                "id": "s1",
                "name": "files",
                "enabled": true,
                "transport": "stdio",
                "command": "mcp-files",
                "args": [],
                "env": "",
                "url": ""
              }]
            }"#,
        )
        .unwrap();
        settings.normalize();
        assert!(settings.mcp_servers[0].tools.is_empty());
    }

    #[test]
    fn missing_allowed_flag_defaults_to_denied() {
        let mut settings: Settings = serde_json::from_str(
            r#"{
              "apiKey": "",
              "baseUrl": "https://api.openai.com/v1",
              "defaultModel": "gpt-4o-mini",
              "sendKey": "enter",
              "theme": "system",
              "fontSize": 15,
              "skills": [],
              "mcpServers": [{
                "id": "s1",
                "name": "files",
                "enabled": true,
                "transport": "stdio",
                "command": "mcp-files",
                "args": [],
                "env": "",
                "url": "",
                "tools": [{ "name": "read_file" }]
              }]
            }"#,
        )
        .unwrap();
        settings.normalize();
        assert_eq!(settings.mcp_servers[0].tools[0].name, "read_file");
        assert!(!settings.mcp_servers[0].tools[0].allowed);
    }

    #[test]
    fn migrates_plaintext_secrets_and_redacts_the_file() {
        let path = temp_path();
        let store = MemorySecretStore::default();
        let raw = r#"{
          "apiKey": "sk-live-secret",
          "baseUrl": "https://api.openai.com/v1",
          "defaultModel": "gpt-4o-mini",
          "sendKey": "enter",
          "theme": "system",
          "fontSize": 15,
          "skills": [],
          "mcpServers": [{
            "id": "srv-1",
            "name": "files",
            "enabled": true,
            "transport": "stdio",
            "command": "npx",
            "args": ["-y", "mcp"],
            "env": "TOKEN=mcp-secret\nDEBUG=1",
            "url": ""
          }]
        }"#;
        fs::write(&path, raw).unwrap();

        let loaded = load_from_path(&path, &store).unwrap();
        assert_eq!(loaded.api_key, "sk-live-secret");
        assert_eq!(loaded.mcp_servers[0].env, "TOKEN=mcp-secret\nDEBUG=1");
        assert_eq!(
            store.get(API_KEY_ACCOUNT).unwrap().as_deref(),
            Some("sk-live-secret")
        );
        assert_eq!(
            store.get(&mcp_env_account("srv-1")).unwrap().as_deref(),
            Some("TOKEN=mcp-secret\nDEBUG=1")
        );

        let saved = fs::read_to_string(&path).unwrap();
        assert!(!saved.contains("sk-live-secret"));
        assert!(!saved.contains("mcp-secret"));
        assert!(!saved.contains("TOKEN="));
        let on_disk: Settings = serde_json::from_str(&saved).unwrap();
        assert!(on_disk.api_key.is_empty());
        assert!(on_disk.mcp_servers[0].env.is_empty());
        assert_eq!(on_disk.mcp_servers[0].command, "npx");
        assert_eq!(on_disk.base_url, "https://api.openai.com/v1");

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn save_keeps_non_secrets_in_the_file_and_secrets_in_the_store() {
        let path = temp_path();
        let store = MemorySecretStore::default();
        let settings = Settings {
            api_key: "sk-save".into(),
            mcp_servers: vec![sample_server("srv-2", "API_KEY=hidden")],
            ..Settings::default()
        };

        save_to_path(&path, &store, &settings).unwrap();
        let saved = fs::read_to_string(&path).unwrap();
        assert!(!saved.contains("sk-save"));
        assert!(!saved.contains("hidden"));
        assert!(saved.contains("srv-2"));
        assert!(saved.contains("https://api.openai.com/v1"));

        let loaded = load_from_path(&path, &store).unwrap();
        assert_eq!(loaded.api_key, "sk-save");
        assert_eq!(loaded.mcp_servers[0].env, "API_KEY=hidden");

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn clearing_or_removing_secrets_deletes_store_entries() {
        let path = temp_path();
        let store = MemorySecretStore::default();
        let first = Settings {
            api_key: "sk-old".into(),
            mcp_servers: vec![
                sample_server("keep", "KEEP=1"),
                sample_server("drop", "DROP=secret"),
            ],
            ..Settings::default()
        };
        save_to_path(&path, &store, &first).unwrap();

        let second = Settings {
            api_key: String::new(),
            mcp_servers: vec![sample_server("keep", "")],
            ..Settings::default()
        };
        save_to_path(&path, &store, &second).unwrap();

        assert_eq!(store.get(API_KEY_ACCOUNT).unwrap(), None);
        assert_eq!(store.get(&mcp_env_account("keep")).unwrap(), None);
        assert_eq!(store.get(&mcp_env_account("drop")).unwrap(), None);

        let loaded = load_from_path(&path, &store).unwrap();
        assert!(loaded.api_key.is_empty());
        assert!(loaded.mcp_servers[0].env.is_empty());

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn missing_file_returns_defaults_without_creating_one() {
        let path = temp_path();
        let store = MemorySecretStore::default();
        store.set(API_KEY_ACCOUNT, "sk-store-only").unwrap();

        let loaded = load_from_path(&path, &store).unwrap();
        assert!(loaded.api_key.is_empty());
        assert!(!path.exists());
    }
}
