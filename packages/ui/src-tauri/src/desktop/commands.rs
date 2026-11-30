use super::{
    catalog::{Board, Catalog, DesktopWindow, Result, Store, Workspace},
    windows,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Mutex, MutexGuard},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::{oneshot, watch};
use uuid::Uuid;

pub const CATALOG_CHANGED: &str = "desktop-catalog-changed";
pub const CLOSE_REQUESTED: &str = "desktop-close-requested";
pub const QUIT_REQUESTED: &str = "desktop-quit-requested";
pub const QUIT_CANCELLED: &str = "desktop-quit-cancelled";
pub const ACTIVATED: &str = "desktop-activated";

pub struct Desktop(Mutex<DesktopState>);

struct DesktopState {
    store: Store,
    opening: BTreeMap<String, watch::Receiver<()>>,
    pending_detaches: BTreeMap<String, PendingDetach>,
    ready: BTreeSet<String>,
    quitting: Option<Quit>,
    next_quit_id: u64,
    exiting: bool,
}

struct Quit {
    id: u64,
    remaining: BTreeSet<String>,
}

struct PendingDetach {
    workspace: Workspace,
    group: Value,
    ready: Option<oneshot::Sender<Board>>,
}

impl Desktop {
    pub fn new(store: Store) -> Self {
        Self(Mutex::new(DesktopState {
            store,
            opening: BTreeMap::new(),
            pending_detaches: BTreeMap::new(),
            ready: BTreeSet::new(),
            quitting: None,
            next_quit_id: 0,
            exiting: false,
        }))
    }

    fn state(&self) -> Result<MutexGuard<'_, DesktopState>> {
        self.0
            .lock()
            .map_err(|_| "Desktop state is unavailable".into())
    }
}

#[derive(Serialize)]
pub struct WorkspaceInfo {
    id: String,
    name: String,
    open: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Shell {
    workspaces: Vec<WorkspaceInfo>,
    active_id: String,
    sidebar_visible: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    shell: Shell,
    board: Board,
    revision: u64,
    staged_group: Option<Value>,
    staged: bool,
}

fn workspace_list(catalog: &Catalog) -> Vec<WorkspaceInfo> {
    catalog
        .workspaces
        .iter()
        .map(|workspace| WorkspaceInfo {
            id: workspace.id.clone(),
            name: workspace.name.clone(),
            open: catalog.open_window(&workspace.id).is_some(),
        })
        .collect()
}

fn view(
    active: Option<&Workspace>,
    workspaces: Vec<WorkspaceInfo>,
    sidebar_visible: bool,
    staged_group: Option<Value>,
    staged: bool,
) -> View {
    View {
        shell: Shell {
            workspaces,
            active_id: active
                .map(|workspace| workspace.id.clone())
                .unwrap_or_default(),
            sidebar_visible,
        },
        board: active
            .map(|workspace| workspace.board.clone())
            .unwrap_or_default(),
        revision: active
            .map(|workspace| workspace.revision)
            .unwrap_or_default(),
        staged_group,
        staged,
    }
}

fn current_view(catalog: &Catalog, label: &str) -> Result<View> {
    let window = catalog.window(label)?;
    let active = window
        .active_id
        .as_deref()
        .map(|id| catalog.workspace(id))
        .transpose()?;
    Ok(view(
        active,
        workspace_list(catalog),
        window.sidebar_visible,
        None,
        false,
    ))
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
    if let Some(pending) = state.pending_detaches.get(label) {
        let mut workspaces = workspace_list(catalog);
        workspaces.push(WorkspaceInfo {
            id: pending.workspace.id.clone(),
            name: pending.workspace.name.clone(),
            open: true,
        });
        return Ok(view(
            Some(&pending.workspace),
            workspaces,
            true,
            Some(pending.group.clone()),
            true,
        ));
    }
    current_view(catalog, label)
}

#[tauri::command]
pub fn desktop_workspaces(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
) -> Result<Vec<WorkspaceInfo>> {
    let state = desktop.state()?;
    state.store.catalog.window(window.label())?;
    Ok(workspace_list(&state.store.catalog))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePatch {
    sidebar_visible: bool,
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

fn apply_patch(catalog: &mut Catalog, label: &str, patch: SavePatch) -> Result<u64> {
    let active_id = catalog.window(label)?.active_id.clone();
    if let Some(update) = patch.workspace {
        update.validate(catalog, label)?;
        let entry = catalog.workspace_mut(&update.id)?;
        entry.board = update.board;
        entry.revision += 1;
    }
    catalog
        .windows
        .get_mut(label)
        .expect("window validated")
        .sidebar_visible = patch.sidebar_visible;
    Ok(active_id
        .as_deref()
        .map(|id| catalog.workspace(id).map(|entry| entry.revision))
        .transpose()?
        .unwrap_or_default())
}

#[tauri::command]
pub async fn desktop_save(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    patch: SavePatch,
) -> Result<u64> {
    let mut state = desktop.state()?;
    let store = &mut state.store;
    let label = window.label();
    if patch.sidebar_visible == store.catalog.window(label)?.sidebar_visible {
        if let Some(update) = patch.workspace {
            update.validate(&store.catalog, label)?;
            return store.save_board(&update.id, update.board);
        }
        return Ok(store
            .catalog
            .window(label)?
            .active_id
            .as_deref()
            .map(|id| store.catalog.workspace(id).map(|w| w.revision))
            .transpose()?
            .unwrap_or_default());
    }
    store.commit(|catalog| apply_patch(catalog, label, patch))
}

#[tauri::command]
pub async fn desktop_open_workspace(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    id: String,
) -> Result<Option<View>> {
    let label = window.label();
    let target = {
        let mut state = desktop.state()?;
        let catalog = &state.store.catalog;
        catalog.window(label)?;
        catalog.workspace(&id)?;
        match catalog.open_window(&id) {
            Some(target) => target.to_owned(),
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
    let target = window
        .app_handle()
        .get_webview_window(&target)
        .ok_or("The workspace window is unavailable")?;
    windows::focus(&target);
    Ok(None)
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
                && state
                    .pending_detaches
                    .values()
                    .all(|pending| &pending.workspace.name != name)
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
pub async fn desktop_delete_workspace(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    id: String,
    revision: u64,
) -> Result<View> {
    let label = window.label();
    let mut state = desktop.state()?;
    if state.quitting.is_some() {
        return Err("The desktop app is quitting".into());
    }
    let replacement = state.store.commit(|catalog| {
        check_active(catalog, label, &id, revision)?;
        catalog.delete_active(label, &id)?;
        current_view(catalog, label)
    })?;
    drop(state);
    let _ = window.app_handle().emit(CATALOG_CHANGED, ());
    Ok(replacement)
}

#[tauri::command]
pub fn desktop_ready(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    board: Board,
) -> Result<()> {
    let mut state = desktop.state()?;
    if let Some(pending) = state.pending_detaches.get_mut(window.label()) {
        if let Some(ready) = pending.ready.take() {
            let _ = ready.send(board);
        }
        return Ok(());
    }
    state.store.catalog.window(window.label())?;
    if state.ready.insert(window.label().into()) {
        drop(state);
        windows::focus(&window);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detach {
    workspace_id: String,
    revision: u64,
    remaining_layout: Option<Value>,
    group: Value,
}

fn moving_ids(group: &Value) -> Result<BTreeSet<&str>> {
    let views = group
        .pointer("/group/views")
        .and_then(Value::as_array)
        .ok_or("Invalid pane")?;
    let ids = views
        .iter()
        .map(|view| view.as_str().ok_or_else(|| String::from("Invalid tab ID")))
        .collect::<Result<BTreeSet<_>>>()?;
    let panels = group
        .get("panels")
        .and_then(Value::as_object)
        .ok_or("Invalid pane")?;
    if ids.is_empty()
        || ids.len() != views.len()
        || panels.keys().map(String::as_str).collect::<BTreeSet<_>>() != ids
    {
        return Err("Invalid pane tabs".into());
    }
    Ok(ids)
}

fn partition(source: &Workspace, detach: &Detach) -> Result<(Board, Board)> {
    let moved = moving_ids(&detach.group)?;
    let before = source.board.panel_ids()?;
    let remaining = Board {
        layout: detach.remaining_layout.clone(),
        windows: BTreeMap::new(),
    };
    let after = remaining.panel_ids()?;
    if !moved.is_subset(&before) || after != before.difference(&moved).copied().collect() {
        return Err("The pane layout changed during transfer".into());
    }
    let mut destination = Board::default();
    let mut source = Board {
        windows: source.board.windows.clone(),
        ..remaining
    };
    for id in moved {
        if let Some(record) = source.windows.remove(id) {
            destination.windows.insert(id.into(), record);
        }
    }
    Ok((source, destination))
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum DetachResult {
    Revision(u64),
    Replacement(View),
}

#[tauri::command]
pub async fn desktop_detach_pane(
    source_window: WebviewWindow,
    desktop: State<'_, Desktop>,
    request: Detach,
) -> Result<DetachResult> {
    let app = source_window.app_handle();
    let label = format!("desktop-{}", Uuid::new_v4().simple());
    let workspace_id = Uuid::new_v4().simple().to_string();
    let requested_tabs = moving_ids(&request.group)?;
    let (ready, receiver) = oneshot::channel();
    {
        let mut state = desktop.state()?;
        let catalog = &state.store.catalog;
        if state.quitting.is_some() {
            return Err("The desktop app is quitting".into());
        }
        check_active(
            catalog,
            source_window.label(),
            &request.workspace_id,
            request.revision,
        )?;
        let name = next_workspace_name(&state);
        let mut workspace = Workspace::new(workspace_id.clone(), name);
        let source = catalog.workspace(&request.workspace_id)?;
        workspace.board = partition(source, &request)?.1;
        state.pending_detaches.insert(
            label.clone(),
            PendingDetach {
                workspace,
                group: request.group.clone(),
                ready: Some(ready),
            },
        );
    }

    let target = match windows::create(app, &label, None) {
        Ok(target) => target,
        Err(error) => {
            desktop.state()?.pending_detaches.remove(&label);
            return Err(error);
        }
    };

    let result = async {
        let board = tokio::time::timeout(Duration::from_secs(12), receiver)
            .await
            .map_err(|_| "The new desktop window did not load")?
            .map_err(|_| "The new desktop window closed before loading")?;
        if board.panel_ids()? != requested_tabs {
            return Err("The new desktop window could not restore the pane".into());
        }
        let bounds = windows::bounds(&target);
        let mut state = desktop.state()?;
        if state.quitting.is_some() {
            return Err("The desktop app is quitting".into());
        }
        let mut workspace = state
            .pending_detaches
            .get(&label)
            .ok_or("The new desktop window was cancelled")?
            .workspace
            .clone();
        workspace.board.layout = board.layout;
        let transfer = state.store.commit(|catalog| {
            check_active(
                catalog,
                source_window.label(),
                &request.workspace_id,
                request.revision,
            )?;
            let mut entry = DesktopWindow::new(Some(workspace_id));
            entry.bounds = bounds;
            catalog.windows.insert(label.clone(), entry);
            catalog.workspaces.push(workspace);
            let source = catalog.workspace_mut(&request.workspace_id)?;
            let remaining = partition(source, &request)?.0;
            if remaining.panel_ids()?.is_empty() {
                catalog.delete_active(source_window.label(), &request.workspace_id)?;
                Ok(DetachResult::Replacement(current_view(
                    catalog,
                    source_window.label(),
                )?))
            } else {
                source.board = remaining;
                source.revision += 1;
                Ok(DetachResult::Revision(source.revision))
            }
        })?;
        state.ready.insert(label.clone());
        Ok(transfer)
    }
    .await;

    desktop.state()?.pending_detaches.remove(&label);
    match result {
        Ok(transfer) => {
            let _ = app.emit_to(target.label(), ACTIVATED, ());
            let _ = app.emit(CATALOG_CHANGED, ());
            windows::focus(&target);
            Ok(transfer)
        }
        Err(error) => {
            let _ = target.destroy();
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn desktop_new_window(window: WebviewWindow, desktop: State<'_, Desktop>) -> Result<()> {
    let app = window.app_handle();
    let label = format!("desktop-{}", Uuid::new_v4().simple());
    let (registered, opening) = watch::channel(());
    {
        let mut state = desktop.state()?;
        state.store.catalog.window(window.label())?;
        if state.quitting.is_some() || state.exiting {
            return Err("The desktop app is quitting".into());
        }
        state.opening.insert(label.clone(), opening);
    }

    let target = windows::create(app, &label, None);
    let result = {
        let bounds = target.as_ref().ok().and_then(windows::bounds);
        let mut state = desktop.state()?;
        let result = match &target {
            Err(error) => Err(error.clone()),
            Ok(_) if state.quitting.is_some() || state.exiting => {
                Err("The desktop app is quitting".into())
            }
            Ok(_) => state
                .store
                .commit(|catalog| catalog.open_next_window(window.label(), &label, bounds)),
        };
        state.opening.remove(&label);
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
    if state.quitting.is_some() {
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
    if let Ok(mut state) = desktop.state() {
        if let Some(record) = state.store.catalog.windows.get_mut(window.label()) {
            record.bounds = Some(bounds);
        }
    };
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
    let desktop = app.state::<Desktop>();
    let Ok(mut state) = desktop.state() else {
        return false;
    };
    if state.exiting || state.ready.is_empty() {
        return false;
    }
    if state.quitting.is_none() {
        state.next_quit_id += 1;
        let request_id = state.next_quit_id;
        let labels = state.ready.clone();
        state.quitting = Some(Quit {
            id: request_id,
            remaining: labels.clone(),
        });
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
            if state
                .quitting
                .as_ref()
                .is_some_and(|quit| quit.id == request_id)
            {
                state.quitting = None;
                drop(state);
                let _ = app.emit(
                    QUIT_CANCELLED,
                    "A desktop window did not finish saving. Try quitting again.",
                );
            }
        });
    }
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
    let Some(quit) = &mut state.quitting else {
        return Ok(());
    };
    if quit.id != request_id || !quit.remaining.remove(window.label()) {
        return Ok(());
    }
    if !saved {
        state.quitting = None;
        drop(state);
        let _ = window.app_handle().emit(
            QUIT_CANCELLED,
            "A desktop window could not save its workspaces.",
        );
        return Ok(());
    }
    if !quit.remaining.is_empty() {
        return Ok(());
    }
    state.quitting = None;
    if let Err(error) = state.store.commit(|_| Ok(())) {
        drop(state);
        let _ = window.app_handle().emit(QUIT_CANCELLED, &error);
        return Err(error);
    }
    state.exiting = true;
    drop(state);
    window.app_handle().exit(0);
    Ok(())
}

pub fn focus_existing(app: &AppHandle) {
    let Some(desktop) = app.try_state::<Desktop>() else {
        return;
    };
    if let Ok(state) = desktop.state() {
        let labels = state.ready.clone();
        drop(state);
        let target = labels
            .iter()
            .filter_map(|label| app.get_webview_window(label))
            .find(|window| window.is_focused().unwrap_or(false))
            .or_else(|| {
                labels
                    .iter()
                    .find_map(|label| app.get_webview_window(label))
            });
        if let Some(target) = target {
            windows::focus(&target);
        }
    };
}

#[cfg(target_os = "macos")]
pub fn reopen(app: &AppHandle) -> Result<()> {
    let desktop = app.state::<Desktop>();
    let mut state = desktop.state()?;
    if !state.store.catalog.windows.is_empty() {
        drop(state);
        focus_existing(app);
        return Ok(());
    }
    state.store.commit(|catalog| {
        catalog.ensure_window();
        Ok(())
    })?;
    drop(state);
    windows::create(app, super::catalog::FIRST_WINDOW, None)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::catalog::FIRST_WINDOW;
    use serde_json::json;

    #[test]
    fn reject_save_from_another_window_or_an_old_revision() {
        let mut catalog = Catalog::default();
        catalog.windows.insert(
            "desktop-other".into(),
            DesktopWindow::new(Some("experiments".into())),
        );
        let patch = |revision| SavePatch {
            sidebar_visible: true,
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
    fn pane_transfer_partitions_the_layout_and_retains_window_records() {
        let mut workspace = Workspace::new("source".into(), "Source".into());
        workspace.board = Board {
            layout: Some(json!({ "panels": { "moved": {}, "remaining": {} } })),
            windows: BTreeMap::from([
                ("moved".into(), json!({ "state": "draft" })),
                ("remaining".into(), json!({ "state": "original" })),
            ]),
        };
        let mut request = Detach {
            workspace_id: workspace.id.clone(),
            revision: workspace.revision,
            remaining_layout: Some(json!({ "panels": { "remaining": {} } })),
            group: json!({ "group": { "views": ["moved"] }, "panels": { "moved": {} } }),
        };
        let (source, destination) = partition(&workspace, &request).unwrap();
        assert_eq!(source.windows.len(), 1);
        assert_eq!(destination.windows.get("moved").unwrap()["state"], "draft");
        request.remaining_layout = None;
        assert!(partition(&workspace, &request).is_err());
        workspace.board.layout = Some(json!({ "panels": { "moved": {} } }));
        workspace.board.windows.remove("remaining");
        let (source, destination) = partition(&workspace, &request).unwrap();
        assert!(source.panel_ids().unwrap().is_empty());
        assert_eq!(destination.windows.get("moved").unwrap()["state"], "draft");
    }

    #[test]
    fn both_windows_see_the_same_workspace_list_after_switching() {
        let mut catalog = Catalog::default();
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
        assert_eq!(first_list, second_list);
        assert_eq!(first_list[0]["open"], true);
        assert_eq!(first_list[1]["open"], false);
        assert_eq!(first_list[2]["open"], true);
    }
}
