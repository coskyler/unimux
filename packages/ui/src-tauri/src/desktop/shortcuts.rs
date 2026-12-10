use serde::Deserialize;
use std::collections::BTreeMap;
use tauri::{
    menu::{Menu, MenuItem, Submenu},
    AppHandle, Emitter, Manager,
};

#[derive(Deserialize)]
struct Shortcut {
    label: String,
    menu: Option<String>,
    binding: String,
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let bindings: BTreeMap<String, Shortcut> =
        serde_json::from_str(include_str!("../../../src/shortcuts/bindings.json"))?;
    let menu = match app.menu() {
        Some(menu) => menu,
        None => Menu::new(app)?,
    };
    let mut submenus = BTreeMap::new();
    #[cfg(target_os = "macos")]
    let close_title = tauri::menu::PredefinedMenuItem::close_window(app, None)?
        .text()?
        .replace('&', "");
    for item in menu.items()? {
        if let Some(submenu) = item.as_submenu() {
            // Tauri installs Close Window in both File and Window on macOS.
            #[cfg(target_os = "macos")]
            for child in submenu.items()? {
                if let Some(predefined) = child.as_predefined_menuitem() {
                    if predefined.text()?.replace('&', "") == close_title {
                        submenu.remove(predefined)?;
                    }
                }
            }
            submenus.insert(submenu.text()?, submenu.clone());
        }
    }
    for (id, shortcut) in &bindings {
        let Some(menu_name) = shortcut.menu.as_deref() else {
            continue;
        };
        let menu_name = match menu_name {
            "App" if cfg!(target_os = "macos") => app.package_info().name.as_str(),
            "App" => "File",
            name => name,
        };
        if !submenus.contains_key(menu_name) {
            let submenu = Submenu::new(app, menu_name, true)?;
            menu.append(&submenu)?;
            submenus.insert(menu_name.to_owned(), submenu);
        }
        let item = MenuItem::with_id(
            app,
            id.as_str(),
            &shortcut.label,
            true,
            Some(&shortcut.binding),
        )?;
        submenus[menu_name].append(&item)?;
    }
    app.set_menu(menu)?;
    app.on_menu_event(move |app, event| {
        let command = event.id().as_ref();
        if !bindings.contains_key(command) {
            return;
        }
        let focused = app
            .webview_windows()
            .into_values()
            .find(|w| w.is_focused().unwrap_or(false));
        if let Some(window) = focused {
            if let Err(error) = app.emit_to(window.label(), "desktop-shortcut", command) {
                eprintln!("Could not deliver shortcut {command}: {error}");
            }
        }
    });
    Ok(())
}
