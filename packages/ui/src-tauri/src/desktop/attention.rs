use super::catalog::{Catalog, Result, Store, Workspace};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub fn observer<'a>(catalog: &'a Catalog, workspace: &str) -> Option<&'a str> {
    catalog
        .open_window(workspace)
        .or_else(|| catalog.windows.keys().next().map(String::as_str))
}

// A notice revision is independent of the workspace layout revision: each writer
// replaces only the state it owns. Workspace membership comes from the catalog.
#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Notice {
    revision: u64,
    state: Option<Map<String, Value>>,
}

#[derive(Serialize)]
pub struct NoticeRecord {
    id: String,
    #[serde(flatten)]
    notice: Notice,
}

impl Notice {
    fn record(&self, workspace: &str, id: &str) -> NoticeRecord {
        let mut notice = self.clone();
        if let Some(state) = &mut notice.state {
            state.insert("workspaceId".into(), workspace.into());
        }
        NoticeRecord {
            id: id.into(),
            notice,
        }
    }

    fn retired(id: String, revision: u64) -> NoticeRecord {
        NoticeRecord {
            id,
            notice: Notice {
                revision: revision.saturating_add(1),
                state: None,
            },
        }
    }
}

#[derive(Serialize)]
pub struct NoticeWrite {
    #[serde(flatten)]
    pub record: NoticeRecord,
    pub outcome: &'static str,
}

impl Workspace {
    pub fn retain_notices(&mut self, keep: impl Fn(&str) -> bool) -> Vec<NoticeRecord> {
        let mut removed = Vec::new();
        self.notices.retain(|id, notice| {
            if keep(id) {
                return true;
            }
            removed.push(Notice::retired(id.clone(), notice.revision));
            false
        });
        removed
    }

    pub fn move_notices_to(&mut self, destination: &mut Workspace) {
        for id in destination.board.windows.keys() {
            if let Some(notice) = self.notices.remove(id) {
                destination.notices.insert(id.clone(), notice);
            }
        }
    }
}

impl Catalog {
    pub fn notice_snapshot(&self) -> Vec<NoticeRecord> {
        self.workspaces
            .iter()
            .flat_map(|workspace| {
                workspace
                    .notices
                    .iter()
                    .map(|(id, notice)| notice.record(&workspace.id, id))
            })
            .collect()
    }
}

impl Store {
    pub fn write_notice(
        &mut self,
        label: &str,
        id: String,
        revision: u64,
        mut value: Option<Map<String, Value>>,
        owner: Option<&str>,
    ) -> Result<NoticeWrite> {
        self.catalog.window(label)?;
        let Some(workspace) = self
            .catalog
            .workspaces
            .iter()
            .find(|w| w.board.windows.contains_key(&id))
        else {
            return Ok(NoticeWrite {
                record: Notice::retired(id, revision),
                outcome: "retired",
            });
        };
        let current = workspace.notices.get(&id).cloned().unwrap_or_default();
        let outcome = if owner.is_some_and(|owner| {
            owner != workspace.id || observer(&self.catalog, owner) != Some(label)
        }) {
            "retired"
        } else if revision != current.revision {
            "conflict"
        } else {
            "saved"
        };
        if outcome != "saved" {
            return Ok(NoticeWrite {
                record: current.record(&workspace.id, &id),
                outcome,
            });
        }

        let workspace_id = workspace.id.clone();
        if let Some(state) = &mut value {
            state.remove("workspaceId");
        }
        let notice = Notice {
            revision: revision + 1,
            state: value,
        };
        let record = notice.record(&workspace_id, &id);
        self.commit(|catalog| {
            catalog
                .workspace_mut(&workspace_id)?
                .notices
                .insert(id, notice);
            Ok(())
        })?;
        Ok(NoticeWrite { record, outcome })
    }
}
