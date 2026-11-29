use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fs, io::Write, path::PathBuf};

pub type Result<T> = std::result::Result<T, String>;
pub const FIRST_WINDOW: &str = "desktop-main";

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<Value>,
    #[serde(default)]
    pub windows: BTreeMap<String, Value>,
}

impl Board {
    pub fn panel_ids(&self) -> Result<std::collections::BTreeSet<&str>> {
        let Some(layout) = &self.layout else {
            return Ok(Default::default());
        };
        layout
            .get("panels")
            .and_then(Value::as_object)
            .map(|panels| panels.keys().map(String::as_str).collect())
            .ok_or_else(|| "Invalid pane layout".into())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub revision: u64,
    #[serde(default)]
    pub board: Board,
}

impl Workspace {
    pub fn new(id: String, name: String) -> Self {
        Self {
            id,
            name,
            revision: 0,
            board: Board::default(),
        }
    }
}

#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWindow {
    pub active_id: Option<String>,
    pub sidebar_visible: bool,
    pub bounds: Option<Bounds>,
}

impl DesktopWindow {
    pub fn new(active_id: Option<String>) -> Self {
        Self {
            active_id,
            sidebar_visible: true,
            bounds: None,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Catalog {
    pub windows: BTreeMap<String, DesktopWindow>,
    pub workspaces: Vec<Workspace>,
}

impl Default for Catalog {
    fn default() -> Self {
        Self {
            windows: BTreeMap::from([(
                FIRST_WINDOW.into(),
                DesktopWindow::new(Some("unimux".into())),
            )]),
            workspaces: [
                ("unimux", "unimux"),
                ("experiments", "Experiments"),
                ("scratch", "Scratch"),
            ]
            .into_iter()
            .map(|(id, name)| Workspace::new(id.into(), name.into()))
            .collect(),
        }
    }
}

impl Catalog {
    pub fn workspace(&self, id: &str) -> Result<&Workspace> {
        self.workspaces
            .iter()
            .find(|entry| entry.id == id)
            .ok_or_else(|| "Workspace no longer exists".into())
    }

    pub fn workspace_mut(&mut self, id: &str) -> Result<&mut Workspace> {
        self.workspaces
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or_else(|| "Workspace no longer exists".into())
    }

    pub fn window(&self, label: &str) -> Result<&DesktopWindow> {
        self.windows
            .get(label)
            .ok_or_else(|| "Unknown desktop window".into())
    }

    pub fn open_window(&self, id: &str) -> Option<&str> {
        self.windows
            .iter()
            .find(|(_, window)| window.active_id.as_deref() == Some(id))
            .map(|(label, _)| label.as_str())
    }

    pub fn select(&mut self, label: &str, id: &str) -> Result<()> {
        self.window(label)?;
        if self.open_window(id).is_some() {
            return Err("Workspace is already open".into());
        }
        self.workspace_mut(id)?.revision += 1;
        self.windows
            .get_mut(label)
            .expect("window validated")
            .active_id = Some(id.into());
        Ok(())
    }

    pub fn delete_active(&mut self, label: &str, id: &str) -> Result<()> {
        if self.window(label)?.active_id.as_deref() != Some(id) {
            return Err("The active workspace changed".into());
        }
        let index = self
            .workspaces
            .iter()
            .position(|workspace| workspace.id == id)
            .ok_or("Workspace no longer exists")?;
        let replacement = self.workspaces[index + 1..]
            .iter()
            .chain(self.workspaces[..index].iter())
            .find(|workspace| self.open_window(&workspace.id).is_none())
            .map(|workspace| workspace.id.clone());
        self.workspaces.remove(index);
        if let Some(replacement) = replacement {
            self.select(label, &replacement)?;
        } else {
            self.windows
                .get_mut(label)
                .expect("window validated")
                .active_id = None;
        }
        Ok(())
    }

    pub fn ensure_window(&mut self) {
        if !self.windows.is_empty() {
            return;
        }
        let active_id = self.workspaces.first_mut().map(|workspace| {
            workspace.revision += 1;
            workspace.id.clone()
        });
        self.windows
            .insert(FIRST_WINDOW.into(), DesktopWindow::new(active_id));
    }
}

pub struct Store {
    path: PathBuf,
    pub catalog: Catalog,
}

impl Store {
    pub fn open(path: PathBuf) -> Result<Self> {
        let mut catalog: Catalog = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|error| format!("Cannot read workspace catalog: {error}"))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Catalog::default(),
            Err(error) => return Err(format!("Cannot read workspace catalog: {error}")),
        };
        catalog.ensure_window();
        Ok(Self { path, catalog })
    }

    pub fn commit<T>(&mut self, update: impl FnOnce(&mut Catalog) -> Result<T>) -> Result<T> {
        let mut next = self.catalog.clone();
        let result = update(&mut next)?;
        let parent = self.path.parent().ok_or("Invalid workspace catalog path")?;
        let save = || -> std::result::Result<(), Box<dyn std::error::Error>> {
            fs::create_dir_all(parent)?;
            let mut temp = tempfile::NamedTempFile::new_in(parent)?;
            serde_json::to_writer(temp.as_file_mut(), &next)?;
            temp.as_file_mut().flush()?;
            temp.as_file().sync_all()?;
            temp.persist(&self.path)?;
            Ok(())
        };
        save().map_err(|error| format!("Unable to save workspaces: {error}"))?;
        self.catalog = next;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deletes_active_workspace_and_selects_an_available_neighbor() {
        let mut catalog = Catalog::default();
        catalog.windows.insert(
            "desktop-other".into(),
            DesktopWindow::new(Some("experiments".into())),
        );
        assert!(catalog.delete_active(FIRST_WINDOW, "experiments").is_err());
        catalog.delete_active(FIRST_WINDOW, "unimux").unwrap();
        assert!(catalog.workspace("unimux").is_err());
        assert_eq!(
            catalog.window(FIRST_WINDOW).unwrap().active_id.as_deref(),
            Some("scratch")
        );
        assert_eq!(catalog.open_window("experiments"), Some("desktop-other"));
        catalog.delete_active(FIRST_WINDOW, "scratch").unwrap();
        assert!(catalog.window(FIRST_WINDOW).unwrap().active_id.is_none());
    }

    #[test]
    fn reopening_an_empty_catalog_does_not_restore_the_deleted_workspace() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("catalog.json");
        let mut store = Store::open(path.clone()).unwrap();
        store
            .commit(|catalog| {
                catalog.delete_active(FIRST_WINDOW, "unimux")?;
                catalog.delete_active(FIRST_WINDOW, "experiments")?;
                catalog.delete_active(FIRST_WINDOW, "scratch")?;
                Ok(())
            })
            .unwrap();
        let restored = Store::open(path).unwrap();
        assert!(restored.catalog.workspace("unimux").is_err());
        assert!(restored.catalog.workspaces.is_empty());
        assert!(restored
            .catalog
            .window(FIRST_WINDOW)
            .unwrap()
            .active_id
            .is_none());
    }

    #[test]
    fn failed_commit_keeps_the_open_workspace() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("catalog.json");
        let mut store = Store::open(path.clone()).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(store
            .commit(|catalog| {
                catalog.select(FIRST_WINDOW, "scratch")?;
                Ok(())
            })
            .is_err());
        assert_eq!(store.catalog.open_window("unimux"), Some(FIRST_WINDOW));
        assert_eq!(store.catalog.open_window("scratch"), None);
    }

    #[test]
    fn restores_open_windows_and_keeps_closed_workspaces_available() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("catalog.json");
        let mut store = Store::open(path.clone()).unwrap();
        store
            .commit(|catalog| {
                catalog.windows.insert(
                    "desktop-other".into(),
                    DesktopWindow::new(Some("other".into())),
                );
                catalog
                    .workspaces
                    .push(Workspace::new("other".into(), "Other".into()));
                catalog.windows.remove(FIRST_WINDOW);
                Ok(())
            })
            .unwrap();
        let restored = Store::open(path).unwrap();
        assert_eq!(restored.catalog.windows.len(), 1);
        assert_eq!(restored.catalog.open_window("other"), Some("desktop-other"));
        assert_eq!(restored.catalog.open_window("unimux"), None);
        assert!(restored.catalog.workspace("unimux").is_ok());
    }

    #[test]
    fn scans_down_and_wraps_to_the_top_before_using_the_create_page() {
        let mut catalog = Catalog::default();
        catalog.select(FIRST_WINDOW, "experiments").unwrap();
        catalog.windows.insert(
            "desktop-other".into(),
            DesktopWindow::new(Some("scratch".into())),
        );
        catalog.delete_active(FIRST_WINDOW, "experiments").unwrap();
        assert_eq!(
            catalog.window(FIRST_WINDOW).unwrap().active_id.as_deref(),
            Some("unimux")
        );
        catalog.delete_active(FIRST_WINDOW, "unimux").unwrap();
        assert!(catalog.window(FIRST_WINDOW).unwrap().active_id.is_none());
        assert_eq!(catalog.open_window("scratch"), Some("desktop-other"));
    }
}
