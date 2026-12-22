#[cfg(target_os = "ios")]
mod ios;
#[cfg(target_os = "ios")]
#[tauri::mobile_entry_point]
pub fn run() {
    tauri::Builder::default()
        .setup(ios::setup)
        .invoke_handler(tauri::generate_handler![
            ios::network,
            ios::open_link,
            ios::refresh_feedback
        ])
        .run(tauri::generate_context!())
        .expect("could not run Unimux");
}
