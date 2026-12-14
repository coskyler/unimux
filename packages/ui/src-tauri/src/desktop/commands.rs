use super::{
    attention::{NoticeRecord, NoticeWrite},
    catalog::{Board, Bounds, Catalog, DesktopWindow, Result, Store, Workspace},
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
    bounds_save_scheduled: bool,
    opening: BTreeMap<String, watch::Receiver<()>>,
    pending_detaches: BTreeMap<String, PendingDetach>,
    ready: BTreeSet<String>,
    quitting: Option<Quit>,
    next_quit_id: u64,
    exiting: bool,
}

struct Quit {
    update: bool,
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
            bounds_save_scheduled: false,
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
    staged_group: Option<Value>,
    staged: bool,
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

fn view(
    active: Option<&Workspace>,
    workspaces: Vec<WorkspaceInfo>,
    sidebar_visible: bool,
    sidebar_width: Option<u32>,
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
            sidebar_width,
        },
        board: active
            .map(|workspace| workspace.board.clone())
            .unwrap_or_default(),
        revision: active
            .map(|workspace| workspace.revision)
            .unwrap_or_default(),
        staged_group,
        staged,
        notices: Vec::new(),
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
        workspace_list(catalog, label),
        window.sidebar_visible,
        window.sidebar_width,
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
        let mut workspaces = workspace_list(catalog, label);
        workspaces.push(WorkspaceInfo {
            id: pending.workspace.id.clone(),
            name: pending.workspace.name.clone(),
            open: true,
            observer: Some(label.into()),
            tab_ids: pending.workspace.board.windows.keys().cloned().collect(),
            observed_windows: None,
        });
        return Ok(view(
            Some(&pending.workspace),
            workspaces,
            true,
            None,
            Some(pending.group.clone()),
            true,
        ));
    }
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
) -> Result<Option<View>> {
    let label = window.label();
    let target = {
        let mut state = desktop.state()?;
        let catalog = &state.store.catalog;
        catalog.window(label)?;
        catalog.workspace(&id)?;
        match catalog.open_window(&id) {
            Some(target) if state.ready.contains(target) => target.to_owned(),
            Some(_) => return Ok(None), // desktop_ready will show the window.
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
    if state.quitting.is_some() {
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
pub fn desktop_startup_failed(window: WebviewWindow, desktop: State<'_, Desktop>) -> Result<()> {
    let mut state = desktop.state()?;
    if let Some(pending) = state.pending_detaches.get_mut(window.label()) {
        pending.ready.take();
        return Ok(());
    }
    drop(state);
    window.show().map_err(|error| error.to_string())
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
        ..Board::default()
    };
    let after = remaining.panel_ids()?;
    if !moved.is_subset(&before) || after != before.difference(&moved).copied().collect() {
        return Err("The pane layout changed during transfer".into());
    }
    let pane_id = detach
        .group
        .pointer("/group/id")
        .and_then(Value::as_str)
        .ok_or("Invalid pane ID")?;
    let (moved_history, remaining_history) = source
        .board
        .focus_history
        .iter()
        .cloned()
        .partition(|pane| pane.pane_id == pane_id);
    let mut destination = Board {
        focus_history: moved_history,
        ..Board::default()
    };
    let mut source = Board {
        focus_history: remaining_history,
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

fn commit_detach(
    catalog: &mut Catalog,
    source_label: &str,
    target_label: &str,
    mut destination: Workspace,
    bounds: Option<Bounds>,
    request: &Detach,
) -> Result<DetachResult> {
    check_active(
        catalog,
        source_label,
        &request.workspace_id,
        request.revision,
    )?;
    let source = catalog.workspace_mut(&request.workspace_id)?;
    let remaining = partition(source, request)?.0;
    let closed_source = remaining.panel_ids()?.is_empty();
    source.move_notices_to(&mut destination);
    source.board = remaining;
    source.revision += 1;
    let revision = source.revision;

    let mut window = DesktopWindow::new(Some(destination.id.clone()));
    window.bounds = bounds;
    catalog.windows.insert(target_label.into(), window);
    catalog.workspaces.push(destination);

    if closed_source {
        catalog.delete_active(source_label, &request.workspace_id)?;
        Ok(DetachResult::Replacement(current_view(
            catalog,
            source_label,
        )?))
    } else {
        Ok(DetachResult::Revision(revision))
    }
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
        workspace.board.focus_history = board.focus_history;
        let transfer = state.store.commit(|catalog| {
            commit_detach(
                catalog,
                source_window.label(),
                &label,
                workspace,
                bounds,
                &request,
            )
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
        if state.quitting.is_some() || state.exiting {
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
            Ok(_) if state.quitting.is_some() || state.exiting => {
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
    if state.exiting || state.ready.is_empty() {
        return false;
    }
    if state.quitting.is_none() {
        state.next_quit_id += 1;
        let request_id = state.next_quit_id;
        let labels = state.ready.clone();
        state.quitting = Some(Quit {
            update,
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
    let update = quit.update;
    state.quitting = None;
    if let Err(error) = state.store.checkpoint() {
        drop(state);
        let _ = window.app_handle().emit(QUIT_CANCELLED, &error);
        return Err(error);
    }
    state.exiting = true;
    drop(state);
    if update {
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = super::updates::install(&app).await {
                if let Ok(mut state) = app.state::<Desktop>().state() {
                    state.exiting = false;
                }
                let _ = app.emit(QUIT_CANCELLED, error);
            }
        });
    } else {
        window.app_handle().exit(0);
    }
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
    let state = desktop.state()?;
    let existing = state.store.catalog.windows.iter().next();
    if existing.is_some()
        && state
            .store
            .catalog
            .windows
            .keys()
            .any(|label| app.get_webview_window(label).is_some())
    {
        drop(state);
        focus_existing(app);
        return Ok(());
    }
    let (label, bounds) = existing
        .map(|(label, window)| (label.clone(), window.bounds))
        .unwrap_or_else(|| (super::catalog::FIRST_WINDOW.to_owned(), None));
    drop(state);
    create_registered_window(app, &desktop, &label, bounds, |catalog, _| {
        catalog.ensure_window();
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::catalog::{populated_catalog, FIRST_WINDOW};
    use serde_json::json;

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
    fn detach_checkpoints_latest_notices_with_transferred_tabs() {
        for remaining_tabs in [vec!["stays"], Vec::new()] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("catalog.json");
            let mut store = Store::open(path.clone()).unwrap();
            store.catalog = populated_catalog();
            let mut tabs = remaining_tabs.clone();
            tabs.push("moves");
            save_tabs(&mut store, 0, &tabs).unwrap();
            let request = Detach {
                workspace_id: "unimux".into(),
                revision: 1,
                remaining_layout: board(&remaining_tabs).layout,
                group: json!({"group":{"id":"pane","views":["moves"]}, "panels":{"moves":{}}}),
            };
            let mut destination = Workspace::new("dest".into(), "Destination".into());
            destination.board = board(&["moves"]);
            // The new window is ready; a notice arrived after its board was staged.
            for id in &tabs {
                store
                    .write_notice(
                        FIRST_WINDOW,
                        id.to_string(),
                        0,
                        json!({"unread":[id], "cursor":6}).as_object().cloned(),
                        Some("unimux"),
                    )
                    .unwrap();
            }
            store
                .commit(|catalog| {
                    commit_detach(
                        catalog,
                        FIRST_WINDOW,
                        "desktop-other",
                        destination,
                        None,
                        &request,
                    )
                })
                .unwrap();
            let mut restored = Store::open(path).unwrap();
            let stale = restored
                .write_notice(FIRST_WINDOW, "moves".into(), 1, None, Some("unimux"))
                .unwrap();
            assert_eq!(stale.outcome, "retired");
            let record = serde_json::to_value(stale.record).unwrap();
            assert_eq!(record["state"]["workspaceId"], "dest");
            assert_eq!(record["state"]["unread"], json!(["moves"]));
            assert_eq!(
                restored.catalog.workspace("dest").unwrap().board.windows["moves"]["draft"],
                "moves"
            );
            if remaining_tabs.is_empty() {
                assert!(restored.catalog.workspace("unimux").is_err());
            } else {
                assert!(restored
                    .catalog
                    .workspace("unimux")
                    .unwrap()
                    .notices
                    .contains_key("stays"));
            }
        }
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
    fn pane_transfer_partitions_the_layout_and_retains_window_records() {
        let mut workspace = Workspace::new("source".into(), "Source".into());
        workspace.board = Board {
            layout: Some(json!({ "panels": { "moved": {}, "moved2": {}, "remaining": {} } })),
            focus_history: serde_json::from_value(json!([
                { "paneId": "stays", "tabs": ["remaining"] },
                { "paneId": "moving-pane", "tabs": ["moved2", "moved"] }
            ]))
            .unwrap(),
            windows: BTreeMap::from([
                ("moved".into(), json!({ "state": "draft" })),
                ("remaining".into(), json!({ "state": "original" })),
            ]),
        };
        let mut request = Detach {
            workspace_id: workspace.id.clone(),
            revision: workspace.revision,
            remaining_layout: Some(json!({ "panels": { "remaining": {} } })),
            group: json!({ "group": { "id": "moving-pane", "views": ["moved", "moved2"] }, "panels": { "moved": {}, "moved2": {} } }),
        };
        let (source, destination) = partition(&workspace, &request).unwrap();
        assert_eq!(source.focus_history.len(), 1);
        assert_eq!(source.focus_history[0].pane_id, "stays");
        assert_eq!(destination.focus_history.len(), 1);
        assert_eq!(destination.focus_history[0].tabs, ["moved2", "moved"]);
        assert_eq!(source.windows.len(), 1);
        assert_eq!(destination.windows.get("moved").unwrap()["state"], "draft");
        request.remaining_layout = None;
        assert!(partition(&workspace, &request).is_err());
        workspace.board.layout = Some(json!({ "panels": { "moved": {}, "moved2": {} } }));
        workspace.board.focus_history.remove(0);
        workspace.board.windows.remove("remaining");
        let (source, destination) = partition(&workspace, &request).unwrap();
        assert!(source.panel_ids().unwrap().is_empty());
        assert_eq!(destination.windows.get("moved").unwrap()["state"], "draft");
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
