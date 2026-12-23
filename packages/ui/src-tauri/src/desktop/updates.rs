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

fn ready(staged: &mut Option<Download>) -> Option<String> {
    if staged.as_ref().is_some_and(|d| !d.package.path().is_file()) {
        *staged = None;
    }
    staged.as_ref().map(|d| d.update.version.clone())
}

async fn check(app: &AppHandle) -> Result<Option<String>, String> {
    let updates = app.state::<Updates>();
    let mut staged = updates.0.lock().await;
    if let Some(version) = ready(&mut staged) {
        return Ok(Some(version));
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
    restarting: bool,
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
        ready(&mut *window.state::<Updates>().0.lock().await)
    };
    let restarting = window
        .state::<super::commands::Desktop>()
        .restarting_for_update()?;
    Ok(Some(UpdateStatus {
        version,
        restarting,
    }))
}

#[tauri::command]
pub async fn desktop_restart_to_update(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "settings"
        || ready(&mut *window.state::<Updates>().0.lock().await).is_none()
    {
        return Err("No update is ready to install".into());
    }
    super::commands::quit_for_update(window.app_handle())
}

fn verified_package(
    path: &std::path::Path,
    verify: impl FnOnce(&[u8]) -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Cannot read the update: {e}"))?;
    verify(&bytes)?;
    Ok(bytes)
}

pub async fn install(app: &AppHandle) -> Result<(), String> {
    let updates = app.state::<Updates>();
    let mut staged = updates.0.lock().await;
    let download = staged.take().ok_or("No update is ready")?;
    // The temporary file can change after download. Only keep a verified package for retries.
    let bytes = verified_package(download.package.path(), |bytes| {
        download.update.verify(bytes).map_err(|e| e.to_string())
    })?;
    let download = staged.insert(download);
    let daemon = app.state::<Daemon>();
    let _guard = daemon.startup.lock().await;
    agent_client::stop_for_update(&daemon).await?;
    download.update.install(bytes).map_err(|e| e.to_string())?;
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cached_package_must_exist_and_pass_verification_before_shutdown() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("update");
        let verify = |bytes: &[u8]| {
            if bytes == b"verified" {
                Ok(())
            } else {
                Err("Invalid package".to_owned())
            }
        };
        assert!(verified_package(&path, verify).is_err());
        std::fs::write(&path, b"incomplete").unwrap();
        assert_eq!(
            verified_package(&path, verify).unwrap_err(),
            "Invalid package"
        );
        std::fs::write(&path, b"verified").unwrap();
        assert_eq!(verified_package(&path, verify).unwrap(), b"verified");
    }
}
