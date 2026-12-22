use super::{catalog::Result, windows};
use tauri::{window::Color, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::Mutex;

const LABEL: &str = "settings";

// The section survives closing the webview, and expires with the desktop process.
#[derive(Default)]
pub struct Settings(Mutex<String>);

#[tauri::command]
pub async fn desktop_open_settings<R: tauri::Runtime>(
    window: WebviewWindow<R>,
    settings: State<'_, Settings>,
    canvas: Color,
) -> Result<()> {
    let section = settings.0.lock().await;
    let app = window.app_handle();
    if let Some(existing) = app.get_webview_window(LABEL) {
        if existing.is_visible().map_err(|e| e.to_string())?
            || existing.is_minimized().map_err(|e| e.to_string())?
        {
            windows::focus(&existing);
        }
        return Ok(());
    }
    let url = WebviewUrl::App(format!("settings.html#{section}").into());
    let builder = WebviewWindowBuilder::new(app, LABEL, url)
        .title("Settings")
        .always_on_top(true)
        .inner_size(680.0, 480.0)
        .min_inner_size(420.0, 320.0)
        .theme(window.theme().ok())
        // The native surface can be visible for a frame before the webview paints.
        .background_color(canvas)
        .visible(false);
    let settings_window = builder.build().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    settings_window.hide_menu().map_err(|e| e.to_string())?;
    if let (Ok(position), Ok(source), Ok(size)) = (
        window.outer_position(),
        window.outer_size(),
        settings_window.outer_size(),
    ) {
        let _ = settings_window.set_position(tauri::PhysicalPosition::new(
            position.x + (source.width as i32 - size.width as i32) / 2,
            position.y + (source.height as i32 - size.height as i32) / 2,
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_settings_ready<R: tauri::Runtime>(
    window: WebviewWindow<R>,
    settings: State<'_, Settings>,
) -> Result<()> {
    if window.label() != LABEL {
        return Err("Only Settings can report its readiness".into());
    }
    // Finish positioning the hidden window before its first reveal.
    let _guard = settings.0.lock().await;
    windows::focus(&window);
    Ok(())
}

#[tauri::command]
pub async fn desktop_remember_settings_section<R: tauri::Runtime>(
    window: WebviewWindow<R>,
    settings: State<'_, Settings>,
    section: String,
) -> Result<()> {
    if window.label() != LABEL {
        return Err("Only Settings can change its section".into());
    }
    *settings.0.lock().await = section;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn workspaces_share_one_settings_window_and_only_it_remembers_the_section() {
        let app = tauri::test::mock_app();
        app.manage(Settings(Mutex::new("providers".into())));
        let workspace = |label| {
            WebviewWindowBuilder::new(&app, label, WebviewUrl::default())
                .build()
                .unwrap()
        };
        let first = workspace("desktop-one");
        let second = workspace("desktop-two");

        let (a, b) = tokio::join!(
            desktop_open_settings(first.clone(), app.state(), Color::default()),
            desktop_open_settings(second, app.state(), Color::default()),
        );
        a.unwrap();
        b.unwrap();
        assert_eq!(app.webview_windows().len(), 3);
        let settings = app.get_webview_window(LABEL).unwrap();
        assert_eq!(settings.url().unwrap().fragment(), Some("providers"));
        assert!(
            desktop_remember_settings_section(first, app.state(), "appearance".into())
                .await
                .is_err()
        );
        desktop_remember_settings_section(settings, app.state(), "shortcuts".into())
            .await
            .unwrap();
        assert_eq!(&*app.state::<Settings>().0.lock().await, "shortcuts");
    }
}
