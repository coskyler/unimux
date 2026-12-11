use crate::{agent_client, daemon::Daemon};
use std::{io::Write, time::Duration};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};
use tempfile::NamedTempFile;
use tokio::sync::Mutex;

struct Download {
    update: Update,
    package: NamedTempFile,
}

#[derive(Default)]
pub struct Updates(Mutex<Option<Download>>);

async fn check(app: &AppHandle) -> Result<Option<String>, String> {
    let updates = app.state::<Updates>();
    let mut staged = updates.0.lock().await;
    if let Some(download) = staged.as_ref() {
        return Ok(Some(download.update.version.clone()));
    }
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    let mut package = NamedTempFile::new().map_err(|e| e.to_string())?;
    package.write_all(&bytes).map_err(|e| e.to_string())?;
    let version = update.version.clone();
    *staged = Some(Download { update, package });
    let _ = app.emit("desktop-update-ready", &version);
    Ok(Some(version))
}

pub fn observe(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            if let Err(error) = check(&app).await {
                eprintln!("Update check failed: {error}");
            }
            tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
        }
    });
}

#[derive(serde::Serialize)]
pub struct UpdateStatus {
    version: Option<String>,
}

#[tauri::command]
pub async fn desktop_update_status(
    window: WebviewWindow,
    check_now: bool,
) -> Result<Option<UpdateStatus>, String> {
    if !window.state::<Daemon>().is_packaged() {
        return Ok(None);
    }
    let version = if check_now {
        check(window.app_handle()).await?
    } else {
        window
            .state::<Updates>()
            .0
            .lock()
            .await
            .as_ref()
            .map(|d| d.update.version.clone())
    };
    Ok(Some(UpdateStatus { version }))
}

#[tauri::command]
pub async fn desktop_restart_to_update(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "settings" || window.state::<Updates>().0.lock().await.is_none() {
        return Err("No update is ready to install".into());
    }
    super::commands::quit_for_update(window.app_handle())
}

pub async fn install(app: &AppHandle) -> Result<(), String> {
    let updates = app.state::<Updates>();
    let staged = updates.0.lock().await;
    let download = staged.as_ref().ok_or("No update is ready")?;
    let bytes = std::fs::read(download.package.path()).map_err(|e| e.to_string())?;
    let daemon = app.state::<Daemon>();
    let _guard = daemon.startup.lock().await;
    agent_client::stop_for_update(&daemon).await?;
    download.update.install(bytes).map_err(|e| e.to_string())?;
    app.restart();
}
