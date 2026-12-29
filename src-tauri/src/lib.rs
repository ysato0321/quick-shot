mod endpoint_url;
mod mcp;
mod models;
mod oauth;
mod secrets;
mod settings;
mod shot;

use mcp::{fetch_server_tools, merge_tool_permissions};
use serde::Serialize;
use settings::{McpServer, McpToolPermission, Settings};
use shot::{ShotEvent, ShotRequest, ShotResult};
use tauri::ipc::Channel;
use tauri::AppHandle;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ListedMcpTool {
    name: String,
    description: String,
    allowed: bool,
}

#[tauri::command]
fn load_settings(app: AppHandle) -> Result<Settings, String> {
    settings::load(&app)
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> Result<(), String> {
    settings::save(&app, &settings)
}

#[tauri::command]
async fn run_shot(
    app: AppHandle,
    request: ShotRequest,
    on_event: Channel<ShotEvent>,
) -> Result<ShotResult, String> {
    let settings = settings::load(&app)?;
    let shot_id = request.shot_id.clone();
    let cancel = shot::begin_shot(&shot_id);
    let result = shot::run_shot(
        &settings,
        request,
        |text| {
            let _ = on_event.send(ShotEvent::Reasoning {
                text: text.to_string(),
            });
        },
        cancel,
    )
    .await;
    shot::end_shot(&shot_id);
    result
}

#[tauri::command]
fn cancel_shot(shot_id: String) {
    shot::cancel_shot(&shot_id);
}

#[tauri::command]
async fn mcp_oauth_status(server_id: String) -> Result<bool, String> {
    Ok(oauth::load_tokens(&server_id)?.is_some())
}

#[tauri::command]
async fn mcp_oauth_login(server_id: String, resource: String) -> Result<(), String> {
    let tokens = oauth::login(&resource).await?;
    oauth::save_tokens(&server_id, &tokens)?;
    Ok(())
}

#[tauri::command]
async fn mcp_oauth_logout(server_id: String) -> Result<(), String> {
    oauth::clear_tokens(&server_id)
}

#[tauri::command]
async fn list_models(base_url: String, api_key: String) -> Result<Vec<String>, String> {
    models::list_models(&base_url, &api_key).await
}

#[tauri::command]
async fn list_mcp_tools(server: McpServer) -> Result<Vec<ListedMcpTool>, String> {
    let listed = fetch_server_tools(&server).await?;
    Ok(merge_tool_permissions(&server.tools, &listed)
        .into_iter()
        .map(|tool: McpToolPermission| ListedMcpTool {
            name: tool.name,
            description: tool.description,
            allowed: tool.allowed,
        })
        .collect())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            load_settings,
            save_settings,
            run_shot,
            cancel_shot,
            list_models,
            list_mcp_tools,
            mcp_oauth_status,
            mcp_oauth_login,
            mcp_oauth_logout
        ])
        .run(tauri::generate_context!())
        .expect("error while running QuickShot");
}
