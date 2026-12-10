use std::{
    env,
    path::PathBuf,
    process::{Child, Command, Stdio},
};
use tauri::{AppHandle, Manager};

pub struct Daemon {
    pub discovery: PathBuf,
    runtime: Option<PathBuf>,
    pub startup: tokio::sync::Mutex<()>,
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

impl Daemon {
    pub fn resolve(app: &AppHandle) -> tauri::Result<Self> {
        let id = &app.config().identifier;
        let official = id != "app.unimux.desktop";
        let home = app.path().home_dir()?;
        #[cfg(windows)]
        let root = env_path("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData/Local"));
        #[cfg(not(windows))]
        let root = env_path("XDG_STATE_HOME").unwrap_or_else(|| home.join(".local/state"));
        let directory = if official {
            root.join(id)
        } else {
            env_path("UNIMUX_DATA_DIR").unwrap_or_else(|| root.join("unimux"))
        };
        Ok(Self {
            discovery: directory.join("discovery.json"),
            runtime: if official {
                Some(app.path().resource_dir()?.join("runtime"))
            } else {
                None
            },
            startup: Default::default(),
        })
    }

    pub fn is_packaged(&self) -> bool {
        self.runtime.is_some()
    }

    pub fn launch(&self) -> Result<Child, String> {
        let runtime = self.runtime.as_ref().ok_or("No bundled daemon")?;
        let bin = runtime.join("bin");
        let mut command = Command::new(bin.join(if cfg!(windows) { "node.exe" } else { "node" }));
        command
            .arg(runtime.join("dist/src/main.js"))
            .current_dir(runtime)
            .env_remove("UNIMUX_PORT")
            .env_remove("UNIMUX_DATA_DIR")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        command
            .spawn()
            .map_err(|error| format!("Unable to start the bundled daemon: {error}"))
    }
}
