#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use symphony_board_desktop_updater::Update;

/// Installs the release the webview offers, then relaunches into it. A refused update returns its
/// code and leaves this version running.
#[tauri::command]
async fn install_app_update(app: tauri::AppHandle, update: Update) -> Result<(), &'static str> {
    tauri::async_runtime::spawn_blocking(move || symphony_board_desktop_updater::install(&update))
        .await
        .map_err(|_| "install")?
        .map_err(|error| error.code())?;
    app.request_restart();
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![install_app_update])
        .run(tauri::generate_context!())
        .expect("failed to run Symphony Board desktop app");
}
