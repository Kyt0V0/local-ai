mod docs;
mod http;
mod models;
mod store;
pub mod tools;
mod vault;

use std::{collections::HashMap, sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, State};
use tokio_util::sync::CancellationToken;

pub struct AppState {
    pub client: reqwest::Client,
    cancels: Mutex<HashMap<String, CancellationToken>>,
}

impl AppState {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .user_agent("LocalAI/2.0 (local AI workspace)")
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(900))
            .build()
            .expect("failed to build HTTP client");
        Self {
            client,
            cancels: Mutex::new(HashMap::new()),
        }
    }

    pub fn register(&self, id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        self.cancels
            .lock()
            .unwrap()
            .insert(id.to_string(), token.clone());
        token
    }

    pub fn finish(&self, id: &str) {
        self.cancels.lock().unwrap().remove(id);
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

pub fn data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    if cfg!(debug_assertions) {
        if let Some(dir) = std::env::var("LOCALAI_DATA_DIR").ok().filter(|d| !d.is_empty()) {
            return Ok(dir.into());
        }
    }
    app.path().app_data_dir().map_err(|e| e.to_string())
}

#[tauri::command]
fn cancel(state: State<'_, AppState>, id: String) {
    if let Some(token) = state.cancels.lock().unwrap().get(&id) {
        token.cancel();
    }
}

#[tauri::command]
fn selftest_config() -> Option<String> {
    if cfg!(debug_assertions) {
        std::env::var("LOCALAI_SELFTEST").ok().filter(|v| !v.is_empty())
    } else {
        None
    }
}

#[tauri::command]
fn selftest_report(report: String) -> Result<(), String> {
    if !cfg!(debug_assertions) {
        return Err("unavailable".into());
    }
    let out = std::env::var("LOCALAI_SELFTEST_OUT").map_err(|_| "no output path".to_string())?;
    std::fs::write(out, report).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::new())
        .manage(vault::Vault::default())
        .invoke_handler(tauri::generate_handler![
            cancel,
            selftest_config,
            selftest_report,
            http::http_stream,
            vault::vault_status,
            vault::vault_unlock,
            vault::vault_set_password,
            vault::vault_lock,
            vault::vault_reset,
            store::store_read,
            store::store_write,
            store::store_delete,
            store::store_set_aside,
            store::store_list,
            store::save_text_file,
            store::workspace_for,
            store::workspace_discard,
            docs::extract_document,
            tools::fs_read,
            tools::fs_write,
            tools::fs_edit,
            tools::fs_list,
            tools::fs_search,
            tools::fs_entries,
            tools::fs_import,
            tools::run_command,
            models::system_info,
            models::memory_info,
            models::start_ollama,
            models::scan_local_gguf,
            models::import_gguf,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Local AI");
}
