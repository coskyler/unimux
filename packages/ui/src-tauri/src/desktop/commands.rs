use super::{
    attention::{NoticeRecord, NoticeWrite},
    catalog::{Board, Bounds, Catalog, Result, Store, Workspace},
    windows,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Mutex, MutexGuard},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::watch;
use uuid::Uuid;

pub const CATALOG_CHANGED: &str = "desktop-catalog-changed";
pub const CLOSE_REQUESTED: &str = "desktop-close-requested";
pub const QUIT_REQUESTED: &str = "desktop-quit-requested";
pub const QUIT_CANCELLED: &str = "desktop-quit-cancelled";

pub struct Desktop(Mutex<DesktopState>);

struct DesktopState {
    store: Store,
    bounds_save_scheduled: bool,
    opening: BTreeMap<String, watch::Receiver<()>>,
    ready: BTreeSet<String>,
    shutdown: Shutdown,
    next_quit_id: u64,
}

enum Shutdown {
    Running,
    Saving {
        update: bool,
        id: u64,
        remaining: BTreeSet<String>,
    },
    Installing,
    Exiting,
}

enum QuitStep {
    Exit,
    Wait,
    Save(u64, BTreeSet<String>),
}

impl DesktopState {
    fn request_quit(&mut self, update: bool) -> QuitStep {
        match &mut self.shutdown {
            Shutdown::Exiting => QuitStep::Exit,
            Shutdown::Installing => QuitStep::Wait,
            Shutdown::Saving {
                update: install, ..
            } => {
                // Reuse the save already in flight without losing an explicit restart.
                *install |= update;
                QuitStep::Wait
            }
            Shutdown::Running if self.ready.is_empty() => QuitStep::Exit,
            Shutdown::Running => {
                self.next_quit_id += 1;
                let id = self.next_quit_id;
                self.shutdown = Shutdown::Saving {
                    update,
                    id,
                    remaining: self.ready.clone(),
                };
                QuitStep::Save(id, self.ready.clone())
            }
        }
    }

    fn needs_window(&self) -> bool {
        matches!(self.shutdown, Shutdown::Running)
            && self.opening.is_empty()
            && self.store.catalog.windows.is_empty()
    }

    // Ready windows normally unregister before destruction. A window that failed
    // startup can be closed by the OS without ever reaching that handshake.
    fn forget_destroyed(&mut self, label: &str) -> bool {
        if matches!(self.shutdown, Shutdown::Installing | Shutdown::Exiting)
            || self.store.catalog.windows.remove(label).is_none()
        {
            return false;
        }
        self.ready.remove(label);
        true
    }
}

impl Desktop {
    pub(super) fn restarting_for_update(&self) -> Result<bool> {
        let state = self.state()?;
        Ok(matches!(
            state.shutdown,
            Shutdown::Installing | Shutdown::Saving { update: true, .. }
        ))
    }

    pub fn new(store: Store) -> Self {
        Self(Mutex::new(DesktopState {
            store,
            bounds_save_scheduled: false,
            opening: BTreeMap::new(),
            ready: BTreeSet::new(),
            shutdown: Shutdown::Running,
            next_quit_id: 0,
        }))
    }

    fn state(&self) -> Result<MutexGuard<'_, DesktopState>> {
        self.0
            .lock()
            .map_err(|_| "Desktop state is unavailable".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    id: String,
    name: String,
    open: bool,
    observer: Option<String>,
    tab_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observed_windows: Option<BTreeMap<String, Value>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Shell {
    workspaces: Vec<WorkspaceInfo>,
    active_id: String,
    sidebar_visible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    sidebar_width: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    shell: Shell,
    board: Board,
    revision: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    notices: Vec<NoticeRecord>,
}

fn workspace_list(catalog: &Catalog, label: &str) -> Vec<WorkspaceInfo> {
    catalog
        .workspaces
        .iter()
        .map(|workspace| {
            let observer = catalog.observer(&workspace.id);
            let open = catalog.open_window(&workspace.id).is_some();
            WorkspaceInfo {
                id: workspace.id.clone(),
                name: workspace.name.clone(),
                open,
                observer: observer.map(str::to_owned),
                tab_ids: workspace.board.windows.keys().cloned().collect(),
                // The first native window observes unopened workspaces, even before a visit.
                observed_windows: (!open && observer == Some(label))
                    .then(|| workspace.board.windows.clone()),
            }
        })
        .collect()
}

fn current_view(catalog: &Catalog, label: &str) -> Result<View> {
    let window = catalog.window(label)?;
    let active = window
        .active_id
        .as_deref()
        .map(|id| catalog.workspace(id))
        .transpose()?;
    Ok(View {
        shell: Shell {
            workspaces: workspace_list(catalog, label),
            active_id: window.active_id.clone().unwrap_or_default(),
            sidebar_visible: window.sidebar_visible,
            sidebar_width: window.sidebar_width,
        },
        board: active
            .map(|workspace| workspace.board.clone())
            .unwrap_or_default(),
        revision: active
            .map(|workspace| workspace.revision)
            .unwrap_or_default(),
        notices: Vec::new(),
    })
}

#[tauri::command]
pub async fn desktop_bootstrap(window: WebviewWindow, desktop: State<'_, Desktop>) -> Result<View> {
    let label = window.label();
    // A new webview can request its view before its native window has been registered.
    let opening = desktop.state()?.opening.get(label).cloned();
    if let Some(mut opening) = opening {
        let _ = opening.changed().await;
    }
    let state = desktop.state()?;
    let catalog = &state.store.catalog;
    let mut view = current_view(catalog, label)?;
    view.notices = catalog.notice_snapshot();
    Ok(view)
}

#[tauri::command]
pub fn desktop_workspaces(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
) -> Result<Vec<WorkspaceInfo>> {
    let state = desktop.state()?;
    state.store.catalog.window(window.label())?;
    Ok(workspace_list(&state.store.catalog, window.label()))
}

#[derive(Serialize)]
pub struct ClosedLayout {
    id: String,
    name: String,
    layout: Option<Value>,
}

#[derive(Default, Serialize)]
pub struct LayoutCatalog {
    open: Vec<String>,
    closed: Vec<ClosedLayout>,
}

#[tauri::command]
pub fn desktop_layout_catalog(
    desktop: State<'_, Desktop>,
    include_closed: bool,
) -> Result<LayoutCatalog> {
    let state = desktop.state()?;
    let catalog = &state.store.catalog;
    let mut result = LayoutCatalog::default();
    for w in &catalog.workspaces {
        if catalog.open_window(&w.id).is_some() {
            result.open.push(w.id.clone());
        } else if include_closed {
            result.closed.push(ClosedLayout {
                id: w.id.clone(),
                name: w.name.clone(),
                layout: w.board.layout.clone(),
            });
        }
    }
    Ok(result)
}

#[tauri::command]
pub fn desktop_attention_snapshot(desktop: State<'_, Desktop>) -> Result<Vec<NoticeRecord>> {
    Ok(desktop.state()?.store.catalog.notice_snapshot())
}

#[tauri::command]
pub fn desktop_attention_write(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    id: String,
    revision: u64,
    value: Option<Map<String, Value>>,
    owner: Option<String>,
) -> Result<NoticeWrite> {
    let write = desktop.state()?.store.write_notice(
        window.label(),
        id,
        revision,
        value,
        owner.as_deref(),
    )?;
    if write.outcome == "saved" {
        let _ = window
            .app_handle()
            .emit("desktop-attention-changed", &write.record);
    }
    Ok(write)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePatch {
    sidebar_visible: bool,
    sidebar_width: Option<u32>,
    workspace: Option<WorkspaceUpdate>,
}

#[derive(Deserialize)]
struct WorkspaceUpdate {
    id: String,
    revision: u64,
    board: Board,
}

fn check_active(catalog: &Catalog, label: &str, id: &str, revision: u64) -> Result<()> {
    if catalog.window(label)?.active_id.as_deref() == Some(id)
        && catalog.workspace(id)?.revision == revision
    {
        Ok(())
    } else {
        Err("The active workspace or its revision changed".into())
    }
}

impl WorkspaceUpdate {
    fn validate(&self, catalog: &Catalog, label: &str) -> Result<()> {
        check_active(catalog, label, &self.id, self.revision)?;
        if self.board.panel_ids()?.is_empty() {
            return Err("A workspace must contain at least one tab".into());
        }
        Ok(())
    }
}

fn apply_patch(
    catalog: &mut Catalog,
    label: &str,
    patch: SavePatch,
) -> Result<(u64, Vec<NoticeRecord>, bool)> {
    let mut removed = Vec::new();
    let mut membership_changed = false;
    let active_id = catalog.window(label)?.active_id.clone();
    if let Some(update) = patch.workspace {
        update.validate(catalog, label)?;
        let entry = catalog.workspace_mut(&update.id)?;
        membership_changed = entry.board.windows.keys().ne(update.board.windows.keys());
        removed = entry.retain_notices(|id| update.board.windows.contains_key(id));
        entry.board = update.board;
        entry.revision += 1;
    }
    let window = catalog.windows.get_mut(label).expect("window validated");
    window.sidebar_visible = patch.sidebar_visible;
    window.sidebar_width = patch.sidebar_width;
    let revision = active_id
        .as_deref()
        .map(|id| catalog.workspace(id).map(|entry| entry.revision))
        .transpose()?
        .unwrap_or_default();
    Ok((revision, removed, membership_changed))
}

fn publish_removed(app: &AppHandle, removed: Vec<NoticeRecord>) {
    for record in removed {
        let _ = app.emit("desktop-attention-changed", &record);
    }
}

#[tauri::command]
pub async fn desktop_save(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    patch: SavePatch,
) -> Result<u64> {
    let (revision, removed, membership_changed) = desktop
        .state()?
        .store
        .commit(|catalog| apply_patch(catalog, window.label(), patch))?;
    publish_removed(window.app_handle(), removed);
    if membership_changed {
        let _ = window.app_handle().emit(CATALOG_CHANGED, ());
    }
    Ok(revision)
}

#[tauri::command]
pub async fn desktop_open_workspace(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    id: String,
    new_window: bool,
) -> Result<Option<View>> {
    let label = window.label();
    let target = {
        let mut state = desktop.state()?;
        let catalog = &state.store.catalog;
        catalog.window(label)?;
        catalog.workspace(&id)?;
        match catalog.open_window(&id) {
            Some(target) if new_window && target == label => None,
            Some(target) if state.ready.contains(target) => Some(target.to_owned()),
            Some(_) => return Ok(None), // desktop_ready will show the window.
            None if new_window => None,
            None => {
                let result = state.store.commit(|catalog| {
                    catalog.select(label, &id)?;
                    current_view(catalog, label)
                })?;
                drop(state);
                let _ = window.app_handle().emit(CATALOG_CHANGED, ());
                return Ok(Some(result));
            }
        }
    };
    if let Some(target) = target {
        let target = window
            .app_handle()
            .get_webview_window(&target)
            .ok_or("The workspace window is unavailable")?;
        windows::focus(&target);
        return Ok(None);
    }

    let new_label = format!("desktop-{}", Uuid::new_v4().simple());
    let mut replacement = None;
    create_registered_window(
        window.app_handle(),
        &desktop,
        &new_label,
        None,
        |catalog, bounds| {
            if catalog.open_workspace_window(label, &new_label, bounds, &id)? {
                replacement = Some(current_view(catalog, label)?);
            }
            Ok(())
        },
    )?;
    Ok(replacement)
}

fn workspace_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 60 {
        return Err("Invalid workspace name".into());
    }
    Ok(name)
}

fn next_workspace_name(state: &DesktopState) -> String {
    (1..)
        .map(|index| format!("Workspace {index}"))
        .find(|name| {
            state
                .store
                .catalog
                .workspaces
                .iter()
                .all(|workspace| &workspace.name != name)
        })
        .expect("available workspace name")
}

#[tauri::command]
pub async fn desktop_create_workspace(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
) -> Result<View> {
    let mut state = desktop.state()?;
    let name = next_workspace_name(&state);
    let id = Uuid::new_v4().simple().to_string();
    let result = state.store.commit(|catalog| {
        catalog.workspaces.push(Workspace::new(id.clone(), name));
        catalog.select(window.label(), &id)?;
        current_view(catalog, window.label())
    })?;
    drop(state);
    let _ = window.app_handle().emit(CATALOG_CHANGED, ());
    Ok(result)
}

#[tauri::command]
pub async fn desktop_rename_workspace(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    id: String,
    name: String,
) -> Result<()> {
    let name = workspace_name(&name)?.to_owned();
    desktop.state()?.store.commit(|catalog| {
        catalog.window(window.label())?;
        catalog.workspace_mut(&id)?.name = name;
        Ok(())
    })?;
    let _ = window.app_handle().emit(CATALOG_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub async fn desktop_reorder_workspace(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    id: String,
    before_id: Option<String>,
) -> Result<()> {
    desktop.state()?.store.commit(|catalog| {
        catalog.window(window.label())?;
        catalog.reorder_workspace(&id, before_id.as_deref())
    })?;
    let _ = window.app_handle().emit(CATALOG_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub async fn desktop_delete_workspace(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    id: String,
    revision: u64,
) -> Result<View> {
    let label = window.label();
    let mut state = desktop.state()?;
    if !matches!(state.shutdown, Shutdown::Running) {
        return Err("The desktop app is quitting".into());
    }
    let (replacement, removed) = state.store.commit(|catalog| {
        check_active(catalog, label, &id, revision)?;
        let removed = catalog.workspace_mut(&id)?.retain_notices(|_| false);
        catalog.delete_active(label, &id)?;
        Ok((current_view(catalog, label)?, removed))
    })?;
    drop(state);
    publish_removed(window.app_handle(), removed);
    let _ = window.app_handle().emit(CATALOG_CHANGED, ());
    Ok(replacement)
}

#[tauri::command]
pub fn desktop_startup_failed(window: WebviewWindow) -> Result<()> {
    window.show().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn desktop_ready(window: WebviewWindow, desktop: State<'_, Desktop>) -> Result<()> {
    let mut state = desktop.state()?;
    state.store.catalog.window(window.label())?;
    if state.ready.insert(window.label().into()) {
        drop(state);
        windows::focus(&window);
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_new_window(window: WebviewWindow, desktop: State<'_, Desktop>) -> Result<()> {
    let app = window.app_handle();
    let label = format!("desktop-{}", Uuid::new_v4().simple());
    create_registered_window(app, &desktop, &label, None, |catalog, bounds| {
        catalog.open_next_window(window.label(), &label, bounds)
    })
}

fn create_registered_window(
    app: &AppHandle,
    desktop: &Desktop,
    label: &str,
    bounds: Option<Bounds>,
    register: impl FnOnce(&mut Catalog, Option<Bounds>) -> Result<()>,
) -> Result<()> {
    let (registered, opening) = watch::channel(());
    {
        let mut state = desktop.state()?;
        if !matches!(state.shutdown, Shutdown::Running) {
            return Err("The desktop app is quitting".into());
        }
        if state.opening.contains_key(label) {
            return Ok(());
        }
        state.opening.insert(label.into(), opening);
    }

    let target = windows::create(app, label, bounds);
    let result = {
        let bounds = target.as_ref().ok().and_then(windows::bounds);
        let mut state = desktop.state()?;
        let result = match &target {
            Err(error) => Err(error.clone()),
            Ok(_) if !matches!(state.shutdown, Shutdown::Running) => {
                Err("The desktop app is quitting".into())
            }
            Ok(_) => state.store.commit(|catalog| register(catalog, bounds)),
        };
        state.opening.remove(label);
        result
    };
    if let Err(error) = result {
        if let Ok(target) = target {
            let _ = target.destroy();
        }
        return Err(error);
    }
    let _ = registered.send(());
    let _ = app.emit(CATALOG_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub async fn desktop_close_window(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
) -> Result<()> {
    let app = window.app_handle();
    let mut state = desktop.state()?;
    if !matches!(state.shutdown, Shutdown::Running) {
        return Err("The desktop app is quitting".into());
    }
    state.store.catalog.window(window.label())?;
    state.store.commit(|catalog| {
        catalog.windows.remove(window.label());
        Ok(())
    })?;
    state.ready.remove(window.label());
    drop(state);
    let _ = app.emit(CATALOG_CHANGED, ());
    window.destroy().map_err(|error| error.to_string())
}

pub fn record_bounds(window: &WebviewWindow) {
    let Some(bounds) = windows::bounds(window) else {
        return;
    };
    let desktop = window.state::<Desktop>();
    let Ok(mut state) = desktop.state() else {
        return;
    };
    let Some(record) = state.store.catalog.windows.get_mut(window.label()) else {
        return;
    };
    if record.bounds == Some(bounds) {
        return;
    }
    record.bounds = Some(bounds);
    if state.bounds_save_scheduled {
        return;
    }
    state.bounds_save_scheduled = true;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(180)).await;
        let desktop = app.state::<Desktop>();
        let Ok(mut state) = desktop.state() else {
            return;
        };
        state.bounds_save_scheduled = false;
        if let Err(error) = state.store.checkpoint() {
            eprintln!("Unable to save window placement: {error}");
        }
    });
}

pub fn request_close(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    let desktop = window.state::<Desktop>();
    let Ok(state) = desktop.state() else { return };
    if state.ready.contains(window.label()) {
        api.prevent_close();
        drop(state);
        let _ = window
            .app_handle()
            .emit_to(window.label(), CLOSE_REQUESTED, ());
    }
}

pub fn request_quit(app: &AppHandle) -> bool {
    begin_quit(app, false)
}

pub fn quit_for_update(app: &AppHandle) -> Result<()> {
    if !begin_quit(app, true) {
        return Err("Open a workspace window before restarting to update".into());
    }
    Ok(())
}

fn begin_quit(app: &AppHandle, update: bool) -> bool {
    let desktop = app.state::<Desktop>();
    let Ok(mut state) = desktop.state() else {
        return false;
    };
    let (request_id, labels) = match state.request_quit(update) {
        QuitStep::Exit => return false,
        QuitStep::Wait => return true,
        QuitStep::Save(id, labels) => (id, labels),
    };
    drop(state);
    for label in labels {
        let _ = app.emit_to(label, QUIT_REQUESTED, request_id);
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        let desktop = app.state::<Desktop>();
        let Ok(mut state) = desktop.state() else {
            return;
        };
        if matches!(state.shutdown, Shutdown::Saving {id, ..} if id == request_id) {
            state.shutdown = Shutdown::Running;
            drop(state);
            let _ = app.emit(
                QUIT_CANCELLED,
                "A desktop window did not finish saving. Try quitting again.",
            );
        }
    });
    true
}

#[tauri::command]
pub fn desktop_quit(window: WebviewWindow) {
    if !request_quit(window.app_handle()) {
        window.app_handle().exit(0);
    }
}

#[tauri::command]
pub async fn desktop_quit_ready(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    request_id: u64,
    saved: bool,
) -> Result<()> {
    let mut state = desktop.state()?;
    let Shutdown::Saving {
        id,
        update,
        remaining,
    } = &mut state.shutdown
    else {
        return Ok(());
    };
    if *id != request_id || !remaining.remove(window.label()) {
        return Ok(());
    }
    if !saved {
        state.shutdown = Shutdown::Running;
        drop(state);
        let _ = window.app_handle().emit(
            QUIT_CANCELLED,
            "A desktop window could not save its workspaces.",
        );
        return Ok(());
    }
    if !remaining.is_empty() {
        return Ok(());
    }
    let update = *update;
    state.shutdown = Shutdown::Running;
    if let Err(error) = state.store.checkpoint() {
        drop(state);
        let _ = window.app_handle().emit(QUIT_CANCELLED, &error);
        return Err(error);
    }
    state.shutdown = if update {
        Shutdown::Installing
    } else {
        Shutdown::Exiting
    };
    drop(state);
    if update {
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = super::updates::install(&app).await {
                if let Ok(mut state) = app.state::<Desktop>().state() {
                    state.shutdown = Shutdown::Running;
                }
                let _ = app.emit(QUIT_CANCELLED, error);
            }
        });
    } else {
        window.app_handle().exit(0);
    }
    Ok(())
}

pub fn window_destroyed(window: &tauri::Window) {
    let Some(desktop) = window.try_state::<Desktop>() else {
        return;
    };
    let Ok(mut state) = desktop.state() else {
        return;
    };
    if !state.forget_destroyed(window.label()) {
        return;
    }
    if let Err(error) = state.store.checkpoint() {
        eprintln!("Unable to save closed window: {error}");
    }
    drop(state);
    let _ = window.app_handle().emit(CATALOG_CHANGED, ());
}

pub fn activate(app: &AppHandle) {
    let Some(desktop) = app.try_state::<Desktop>() else {
        return;
    };
    let Ok(state) = desktop.state() else { return };
    if state.needs_window() {
        drop(state);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let desktop = app.state::<Desktop>();
            if let Err(error) = create_registered_window(
                &app,
                &desktop,
                super::catalog::FIRST_WINDOW,
                None,
                |catalog, _| {
                    catalog.ensure_window();
                    Ok(())
                },
            ) {
                eprintln!("Unable to reopen unimux: {error}");
            }
        });
        return;
    }
    let labels = state.ready.clone();
    drop(state);
    let windows = labels
        .iter()
        .filter_map(|label| app.get_webview_window(label));
    let target = windows
        .clone()
        .find(|window| window.is_focused().unwrap_or(false))
        .or_else(|| windows.into_iter().next());
    if let Some(target) = target {
        windows::focus(&target);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::catalog::{populated_catalog, DesktopWindow, FIRST_WINDOW};
    use serde_json::json;

    #[test]
    fn quitting_and_restarting_share_one_save_and_cannot_interrupt_installation() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path().join("catalog.json")).unwrap();
        let desktop = Desktop::new(store);
        let mut state = desktop.state().unwrap();
        assert!(matches!(state.request_quit(false), QuitStep::Exit));
        state.ready.insert(FIRST_WINDOW.into());
        assert!(matches!(state.request_quit(false), QuitStep::Save(1, _)));
        assert!(matches!(state.request_quit(true), QuitStep::Wait));
        assert!(matches!(state.request_quit(false), QuitStep::Wait));
        assert!(matches!(
            state.shutdown,
            Shutdown::Saving {
                update: true,
                id: 1,
                ..
            }
        ));
        state.shutdown = Shutdown::Installing;
        assert!(matches!(state.request_quit(false), QuitStep::Wait));
        assert!(!state.forget_destroyed(FIRST_WINDOW));
        state.shutdown = Shutdown::Running;
        assert!(matches!(state.request_quit(true), QuitStep::Save(2, _)));
        state.shutdown = Shutdown::Exiting;
        assert!(matches!(state.request_quit(false), QuitStep::Exit));
    }

    #[test]
    fn a_failed_secondary_window_releases_its_workspace_when_closed() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(directory.path().join("catalog.json")).unwrap();
        store.catalog = populated_catalog();
        store
            .catalog
            .open_next_window(FIRST_WINDOW, "failed", None)
            .unwrap();
        let desktop = Desktop::new(store);
        let mut state = desktop.state().unwrap();
        state.ready.insert(FIRST_WINDOW.into());
        assert_eq!(
            state.store.catalog.open_window("experiments"),
            Some("failed")
        );
        assert!(state.forget_destroyed("failed"));
        assert!(!state.forget_destroyed("failed"));
        assert!(state.store.catalog.open_window("experiments").is_none());
        assert_eq!(
            state.store.catalog.observer("experiments"),
            Some(FIRST_WINDOW)
        );
        assert!(state.ready.contains(FIRST_WINDOW));
        state.shutdown = Shutdown::Exiting;
        assert!(!state.forget_destroyed(FIRST_WINDOW));
        assert!(state.store.catalog.window(FIRST_WINDOW).is_ok());
    }

    #[test]
    fn activation_opens_a_workspace_only_when_none_is_alive_or_starting() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path().join("catalog.json")).unwrap();
        let desktop = Desktop::new(store);
        let mut state = desktop.state().unwrap();
        assert!(!state.needs_window());
        assert!(!state.forget_destroyed("settings"));
        state.ready.insert(FIRST_WINDOW.into());
        assert!(state.forget_destroyed(FIRST_WINDOW));
        assert!(state.ready.is_empty());
        assert!(state.needs_window());
        let (_sender, opening) = watch::channel(());
        state.opening.insert(FIRST_WINDOW.into(), opening);
        assert!(!state.needs_window());
        state.opening.clear();
        state.shutdown = Shutdown::Exiting;
        assert!(!state.needs_window());
    }

    fn board(tabs: &[&str]) -> Board {
        let panels: Map<_, _> = tabs.iter().map(|id| (id.to_string(), json!({}))).collect();
        Board {
            layout: Some(json!({ "panels": panels })),
            windows: tabs
                .iter()
                .map(|id| (id.to_string(), json!({"draft": id})))
                .collect(),
            ..Board::default()
        }
    }

    fn save_tabs(
        store: &mut Store,
        revision: u64,
        tabs: &[&str],
    ) -> Result<(u64, Vec<NoticeRecord>, bool)> {
        let patch = SavePatch {
            sidebar_visible: true,
            sidebar_width: None,
            workspace: Some(WorkspaceUpdate {
                id: "unimux".into(),
                revision,
                board: board(tabs),
            }),
        };
        store.commit(|catalog| apply_patch(catalog, FIRST_WINDOW, patch))
    }

    #[test]
    fn separate_layout_and_notice_writes_restore_from_one_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("catalog.json");
        let mut store = Store::open(path.clone()).unwrap();
        store.catalog = populated_catalog();
        assert!(save_tabs(&mut store, 0, &["one", "two"]).unwrap().2);

        let unread = json!({ "unread": ["notice"], "cursor": 5 });
        let write = |store: &mut Store, revision, data: &Value| {
            store
                .write_notice(
                    FIRST_WINDOW,
                    "one".into(),
                    revision,
                    data.as_object().cloned(),
                    Some("unimux"),
                )
                .unwrap()
                .outcome
        };
        assert_eq!(write(&mut store, 0, &unread), "saved");
        assert_eq!(write(&mut store, 0, &Value::Null), "conflict");
        // A pending board save still carries its original revision and tab state.
        assert!(!save_tabs(&mut store, 1, &["one", "two"]).unwrap().2);

        let mut restored = Store::open(path.clone()).unwrap();
        let notices =
            |store: &Store| serde_json::to_value(store.catalog.notice_snapshot()).unwrap();
        assert_eq!(notices(&restored)[0]["state"]["unread"], json!(["notice"]));
        let workspace = restored.catalog.workspace("unimux").unwrap();
        assert_eq!(workspace.board.windows["one"]["draft"], "one");
        assert_eq!(workspace.board.panel_ids().unwrap().len(), 2);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);

        assert_eq!(
            write(&mut restored, 1, &json!({ "unread": [], "cursor": 5 })),
            "saved"
        );
        let mut restored = Store::open(path.clone()).unwrap();
        assert_eq!(
            notices(&restored)[0]["state"],
            json!({ "workspaceId": "unimux", "unread": [], "cursor": 5 })
        );
        let (_, removed, membership_changed) = save_tabs(&mut restored, 2, &["two"]).unwrap();
        assert!(membership_changed);
        assert_eq!(
            serde_json::to_value(removed).unwrap(),
            json!([{"id":"one","revision":3,"state":null}])
        );
        assert_eq!(write(&mut restored, 2, &unread), "retired");
        assert_eq!(notices(&Store::open(path).unwrap()), json!([]));
    }

    #[test]
    fn sidebar_width_belongs_to_the_desktop_window() {
        let mut catalog = populated_catalog();
        catalog.windows.insert(
            "desktop-other".into(),
            DesktopWindow::new(Some("experiments".into())),
        );
        let patch = SavePatch {
            sidebar_visible: false,
            sidebar_width: Some(280),
            workspace: None,
        };
        apply_patch(&mut catalog, FIRST_WINDOW, patch).unwrap();
        catalog.select(FIRST_WINDOW, "scratch").unwrap();
        let restored: Catalog =
            serde_json::from_value(serde_json::to_value(&catalog).unwrap()).unwrap();
        let first = current_view(&restored, FIRST_WINDOW).unwrap();
        let second = current_view(&restored, "desktop-other").unwrap();
        assert!(!first.shell.sidebar_visible);
        assert_eq!(first.shell.sidebar_width, Some(280));
        assert!(second.shell.sidebar_visible);
        assert_eq!(second.shell.sidebar_width, None);
    }

    #[test]
    fn reject_save_from_another_window_or_an_old_revision() {
        let mut catalog = populated_catalog();
        catalog.windows.insert(
            "desktop-other".into(),
            DesktopWindow::new(Some("experiments".into())),
        );
        let patch = |revision| SavePatch {
            sidebar_visible: true,
            sidebar_width: None,
            workspace: Some(WorkspaceUpdate {
                id: "unimux".into(),
                revision,
                board: Board {
                    layout: Some(json!({ "panels": { "tab": {} } })),
                    ..Board::default()
                },
            }),
        };
        assert!(apply_patch(&mut catalog, "desktop-other", patch(0)).is_err());
        assert!(apply_patch(&mut catalog, FIRST_WINDOW, patch(0)).is_ok());
        assert!(apply_patch(&mut catalog, FIRST_WINDOW, patch(0)).is_err());
        assert_eq!(catalog.workspace("unimux").unwrap().revision, 1);
        catalog.select(FIRST_WINDOW, "scratch").unwrap();
        assert!(apply_patch(&mut catalog, FIRST_WINDOW, patch(1)).is_err());
        catalog.select(FIRST_WINDOW, "unimux").unwrap();
        assert!(apply_patch(&mut catalog, FIRST_WINDOW, patch(1)).is_err());
    }

    #[test]
    fn both_windows_see_the_same_workspace_list_after_switching() {
        let mut catalog = populated_catalog();
        catalog.windows.insert(
            "desktop-other".into(),
            DesktopWindow::new(Some("experiments".into())),
        );
        assert!(catalog.select("desktop-other", "unimux").is_err());
        catalog.select(FIRST_WINDOW, "scratch").unwrap();
        catalog.select("desktop-other", "unimux").unwrap();
        let first = current_view(&catalog, FIRST_WINDOW).unwrap();
        let second = current_view(&catalog, "desktop-other").unwrap();
        assert_eq!(first.shell.active_id, "scratch");
        assert_eq!(second.shell.active_id, "unimux");
        let first_list = serde_json::to_value(first.shell.workspaces).unwrap();
        let second_list = serde_json::to_value(second.shell.workspaces).unwrap();
        assert_eq!(first_list[0]["observer"], "desktop-other");
        assert_eq!(first_list[1]["observer"], FIRST_WINDOW);
        assert_eq!(first_list[1]["observedWindows"], serde_json::json!({}));
        assert!(second_list[1].get("observedWindows").is_none());
        for (first, second) in first_list
            .as_array()
            .unwrap()
            .iter()
            .zip(second_list.as_array().unwrap())
        {
            for field in ["id", "name", "open", "tabIds", "observer"] {
                assert_eq!(first[field], second[field]);
            }
        }
        assert_eq!(first_list[0]["open"], true);
        assert_eq!(first_list[1]["open"], false);
        assert_eq!(first_list[2]["open"], true);
    }
}
