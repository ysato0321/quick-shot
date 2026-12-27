mod mcp;
mod models;
mod settings;
mod shot;

use settings::Settings;
use shot::{ShotRequest, ShotResult};
use tauri::AppHandle;

#[tauri::command]
fn load_settings(app: AppHandle) -> Result<Settings, String> {
    settings::load(&app)
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> Result<(), String> {
    settings::save(&app, &settings)
}

#[tauri::command]
async fn run_shot(app: AppHandle, request: ShotRequest) -> Result<ShotResult, String> {
    let settings = settings::load(&app)?;
    shot::run_shot(&settings, request).await
}

#[tauri::command]
async fn list_models(base_url: String, api_key: String) -> Result<Vec<String>, String> {
    models::list_models(&base_url, &api_key).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            load_settings,
            save_settings,
            run_shot,
            list_models
        ])
        .run(tauri::generate_context!())
        .expect("error while running quick-shot");
}
