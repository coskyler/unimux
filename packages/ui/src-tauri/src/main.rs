#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::WebviewWindowBuilder;

#[cfg(windows)]
use tauri_plugin_window_controls::WindowControlsBuilderExt;

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_window_controls::init());

    builder
        .setup(|app| {
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or("missing main window configuration")?;
            let window = WebviewWindowBuilder::from_config(app, config)?;
            #[cfg(windows)]
            let window = window
                // Dockview needs WebView2's HTML drag events for in-window pane moves.
                .disable_drag_drop_handler()
                .window_controls_height(32);
            #[cfg(target_os = "macos")]
            let window = window
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true);
            window.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("unable to launch unimux");
}
