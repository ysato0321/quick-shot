use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub model: String,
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
    pub env: String,
    pub url: String,
    #[serde(default)]
    pub tools: Vec<McpToolPermission>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub api_key: String,
    pub base_url: String,
    pub default_model: String,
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
        for server in &mut self.mcp_servers {
            normalize_tool_permissions(&mut server.tools);
        }
    }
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

pub fn load(app: &AppHandle) -> Result<Settings, String> {
    let path = settings_path(app)?;
    if !path.exists() {
        return Ok(Settings::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("設定を読めません: {e}"))?;
    let mut settings: Settings =
        serde_json::from_str(&raw).map_err(|e| format!("設定の形式が不正です: {e}"))?;
    settings.normalize();
    Ok(settings)
}

pub fn save(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let path = settings_path(app)?;
    let mut to_save = settings.clone();
    to_save.normalize();
    let raw = serde_json::to_string_pretty(&to_save).map_err(|e| e.to_string())?;
    fs::write(&path, raw).map_err(|e| format!("設定を保存できません: {e}"))
}

#[cfg(test)]
mod tests {
    use super::Settings;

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
}
