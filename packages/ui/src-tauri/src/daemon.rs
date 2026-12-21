use std::{
    env,
    path::{Path, PathBuf},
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
        launch_runtime(self.runtime.as_deref().ok_or("No bundled daemon")?)
    }
}

#[cfg(windows)]
pub fn launch_at_login() -> Result<(), String> {
    let desktop = env::current_exe().map_err(|error| error.to_string())?;
    let runtime = desktop
        .parent()
        .ok_or("No installation directory")?
        .join("runtime");
    launch_runtime(&runtime).map(|_| ())
}

fn launch_runtime(runtime: &Path) -> Result<Child, String> {
    daemon_command(runtime)
        .spawn()
        .map_err(|error| format!("Unable to start the bundled daemon: {error}"))
}

fn daemon_command(runtime: &Path) -> Command {
    let bin = runtime.join("bin");
    let mut command = Command::new(bin.join(if cfg!(windows) { "node.exe" } else { "node" }));
    command
        .arg(runtime.join("dist/src/main.js"))
        .current_dir(runtime)
        .env_remove("UNIMUX_PORT")
        .env_remove("UNIMUX_ORIGIN")
        .env_remove("UNIMUX_DATA_DIR")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        command.env_remove("UNIMUX_DESKTOP_EXE");
        if let Ok(desktop) = env::current_exe() {
            command.env("UNIMUX_DESKTOP_EXE", desktop);
        }
    }
    command
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn the_background_and_interactive_launches_use_the_same_packaged_profile() {
        let runtime = PathBuf::from("Apps & More").join("runtime");
        let command = daemon_command(&runtime);
        let node = if cfg!(windows) { "node.exe" } else { "node" };
        assert_eq!(command.get_program(), runtime.join("bin").join(node));
        assert_eq!(command.get_current_dir(), Some(runtime.as_path()));
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            vec![runtime.join("dist/src/main.js")]
        );
        for name in ["UNIMUX_DATA_DIR", "UNIMUX_PORT", "UNIMUX_ORIGIN"] {
            assert!(command
                .get_envs()
                .any(|entry| entry == (OsStr::new(name), None)));
        }
        #[cfg(windows)]
        assert!(command.get_envs().any(|(name, value)| {
            name == "UNIMUX_DESKTOP_EXE" && value == Some(env::current_exe().unwrap().as_os_str())
        }));
    }
}
