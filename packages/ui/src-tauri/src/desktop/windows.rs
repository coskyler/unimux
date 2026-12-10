use super::catalog::{Bounds, Result};
use tauri::{AppHandle, PhysicalPosition, PhysicalSize, WebviewWindow, WebviewWindowBuilder};

#[cfg(windows)]
use tauri_plugin_window_controls::WindowControlsBuilderExt;

pub fn create(app: &AppHandle, label: &str, bounds: Option<Bounds>) -> Result<WebviewWindow> {
    let mut config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("Missing desktop window configuration")?;
    config.label = label.into();
    config.visible = false;
    // Dockview owns in-webview drag and drop on every desktop platform.
    let builder = WebviewWindowBuilder::from_config(app, &config)
        .map_err(|error| error.to_string())?
        .disable_drag_drop_handler();
    #[cfg(windows)]
    let builder = builder.window_controls_height(32);
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    let window = builder.build().map_err(|error| error.to_string())?;
    #[cfg(windows)]
    window.hide_menu().map_err(|error| error.to_string())?;
    if let Some(bounds) = bounds {
        restore_bounds(&window, bounds);
    }
    Ok(window)
}

fn restore_bounds(window: &WebviewWindow, bounds: Bounds) {
    let Ok(monitors) = window.available_monitors() else {
        return;
    };
    let center_x = i64::from(bounds.x) + i64::from(bounds.width) / 2;
    let center_y = i64::from(bounds.y) + i64::from(bounds.height) / 2;
    let Some(monitor) = monitors
        .iter()
        .find(|monitor| {
            let area = monitor.work_area();
            let x = i64::from(area.position.x);
            let y = i64::from(area.position.y);
            (x..x + i64::from(area.size.width)).contains(&center_x)
                && (y..y + i64::from(area.size.height)).contains(&center_y)
        })
        .or_else(|| monitors.first())
    else {
        return;
    };
    let area = monitor.work_area();
    let width = bounds.width.min(area.size.width);
    let height = bounds.height.min(area.size.height);
    let x = bounds.x.clamp(
        area.position.x,
        area.position
            .x
            .saturating_add((area.size.width - width) as i32),
    );
    let y = bounds.y.clamp(
        area.position.y,
        area.position
            .y
            .saturating_add((area.size.height - height) as i32),
    );
    let _ = window.set_size(PhysicalSize::new(width, height));
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

pub fn bounds(window: &WebviewWindow) -> Option<Bounds> {
    if window.is_minimized().ok()? || window.is_maximized().ok()? {
        return None;
    }
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    Some(Bounds {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    })
}

pub fn focus<R: tauri::Runtime>(window: &WebviewWindow<R>) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}
