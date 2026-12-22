#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent_client;
mod daemon;
mod desktop;
use desktop::{catalog, commands, windows};
use tauri::{Manager, RunEvent, WindowEvent};

fn main() {
    #[cfg(windows)]
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--start-daemon")
    {
        if let Err(error) = daemon::launch_at_login() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }

    let builder =
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, _, _| {
            commands::focus_existing(app);
        }));
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_window_controls::init());

    builder
        .manage(desktop::updates::Updates::default())
        .manage(desktop::settings::Settings::default())
        .manage(agent_client::AgentConnections::default())
        .setup(|app| {
            app.manage(daemon::Daemon::resolve(app.handle())?);
            if app.state::<daemon::Daemon>().is_packaged() {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                desktop::updates::observe(app.handle().clone());
            }
            desktop::shortcuts::install(app.handle())?;
            let path = app.path().app_data_dir()?.join("workspaces-v3.json");
            let store = catalog::Store::open(path)?;
            let saved_windows = store.catalog.windows.clone();
            app.manage(commands::Desktop::new(store));
            for (label, saved) in saved_windows {
                windows::create(app.handle(), &label, saved.bounds)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            agent_client::agent_connect,
            agent_client::agent_send,
            agent_client::agent_disconnect,
            agent_client::agent_home_directory,
            agent_client::agent_choose_attachments,
            agent_client::agent_open_external_link,
            agent_client::agent_open_sign_in_page,
            desktop::updates::desktop_update_status,
            desktop::updates::desktop_restart_to_update,
            commands::desktop_bootstrap,
            commands::desktop_workspaces,
            commands::desktop_layout_catalog,
            commands::desktop_attention_snapshot,
            commands::desktop_attention_write,
            commands::desktop_save,
            commands::desktop_open_workspace,
            commands::desktop_create_workspace,
            commands::desktop_rename_workspace,
            commands::desktop_reorder_workspace,
            commands::desktop_delete_workspace,
            commands::desktop_ready,
            commands::desktop_startup_failed,
            commands::desktop_new_window,
            desktop::settings::desktop_open_settings,
            desktop::settings::desktop_settings_ready,
            desktop::settings::desktop_remember_settings_section,
            commands::desktop_close_window,
            commands::desktop_quit,
            commands::desktop_quit_ready,
        ])
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => commands::request_close(window, api),
            WindowEvent::Destroyed => window
                .state::<agent_client::AgentConnections>()
                .forget_window(window.label()),
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                if let Some(window) = window.get_webview_window(window.label()) {
                    commands::record_bounds(&window);
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("unable to launch unimux")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, .. } => {
                if commands::request_quit(app) {
                    api.prevent_exit();
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                if let Err(error) = commands::reopen(app) {
                    eprintln!("Unable to reopen unimux: {error}");
                }
            }
            _ => {}
        });
}
