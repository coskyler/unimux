use serde_json::Value;
use std::ffi::{c_char, c_void, CStr, CString};
use tauri::Manager;

extern "C" {
    fn unimuxNetwork(
        path: *const c_char,
        app_id: *const c_char,
        action: *const c_char,
        version: i32,
    ) -> *mut c_char;
    fn unimuxRefreshFeedback(prepare: bool);
    fn unimuxOpenLink(url: *const c_char);
    fn unimuxLayoutWebView(view: *mut c_void);
}

pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let window = app
        .get_webview_window("main")
        .ok_or("Missing main window")?;
    window.with_webview(|view| unsafe { unimuxLayoutWebView(view.inner()) })?;
    Ok(())
}

#[tauri::command]
pub async fn network(app: tauri::AppHandle, action: String, version: i32) -> Result<Value, String> {
    let path = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let dir = CString::new(path.as_os_str().as_encoded_bytes()).map_err(|e| e.to_string())?;
    // Use the compiled identity even when a personal signer rewrites the bundle ID.
    let app_id = CString::new(app.config().identifier.as_str()).map_err(|e| e.to_string())?;
    let op = CString::new(action).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        // The Go bridge returns an owned C string. Keep network and Keychain
        // operations off the main thread, including during logout.
        let reply = unsafe {
            let raw = unimuxNetwork(dir.as_ptr(), app_id.as_ptr(), op.as_ptr(), version);
            if raw.is_null() {
                return Err("Network unavailable".to_string());
            }
            let parsed = serde_json::from_slice::<Value>(CStr::from_ptr(raw).to_bytes());
            libc::free(raw.cast());
            parsed.map_err(|e| e.to_string())?
        };
        if let Some(error) = reply["error"].as_str() {
            return Err(error.to_string());
        }
        Ok(reply["result"].clone())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn refresh_feedback(prepare: bool) {
    unsafe { unimuxRefreshFeedback(prepare) }
}

#[tauri::command]
pub fn open_link(url: String) -> Result<(), String> {
    let parsed = tauri::Url::parse(&url).map_err(|_| "Invalid link")?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.has_host()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("Unsupported link".into());
    }
    let value = CString::new(parsed.as_str()).map_err(|_| "Invalid link")?;
    // UIKit retains the NSURL before dispatching to the main queue.
    unsafe { unimuxOpenLink(value.as_ptr()) }
    Ok(())
}
