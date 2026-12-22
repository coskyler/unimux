use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, fs::File, io::Read, path::PathBuf, sync::Mutex, time::Duration};
use tauri::{ipc::Channel, Manager, State, Url, WebviewWindow};
use tokio::sync::mpsc;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};
use uuid::Uuid;

const DISCOVERY_LIMIT: u64 = 8 * 1024;
const MAX_REQUEST_BYTES: usize = 512 * 1024;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Default)]
pub struct AgentConnections(Mutex<HashMap<String, Connection>>);

struct Connection {
    label: String,
    host_id: Option<String>,
    send: mpsc::Sender<String>,
}

impl AgentConnections {
    fn register(
        &self,
        label: &str,
        host_id: Option<&str>,
        id: &str,
        send: mpsc::Sender<String>,
    ) -> Result<(), String> {
        let mut active = self
            .0
            .lock()
            .map_err(|_| "Agent connection is unavailable")?;
        active.retain(|_, channel| channel.label != label || channel.host_id.as_deref() != host_id);
        active.insert(
            id.to_owned(),
            Connection {
                label: label.to_owned(),
                host_id: host_id.map(str::to_owned),
                send,
            },
        );
        Ok(())
    }

    async fn send(&self, label: &str, connection_id: &str, frame: String) -> Result<(), String> {
        if frame.len() > MAX_REQUEST_BYTES {
            return Err("Agent request is too large".into());
        }
        let send = {
            let active = self
                .0
                .lock()
                .map_err(|_| "Agent connection is unavailable")?;
            active
                .get(connection_id)
                .filter(|connection| connection.label == label)
                .ok_or("Agent connection is unavailable")?
                .send
                .clone()
        };
        send.send(frame)
            .await
            .map_err(|_| "Agent connection closed".into())
    }

    fn remove(&self, label: &str, id: Option<&str>) {
        if let Ok(mut active) = self.0.lock() {
            active.retain(|key, channel| channel.label != label || id.is_some_and(|id| key != id));
        }
    }

    pub fn forget_window(&self, label: &str) {
        self.remove(label, None);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Discovery {
    url: String,
    token: String,
    version: u32,
    instance_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connected {
    connection_id: String,
    instance_id: String,
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentMessage {
    Frame { frame: String },
    Closed,
}

fn read_discovery(path: &std::path::Path, version: Option<u32>) -> Result<Discovery, String> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(DISCOVERY_LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|_| "Daemon is unavailable. Start it with pnpm start.")?;
    if bytes.len() as u64 > DISCOVERY_LIMIT {
        return Err("Invalid daemon discovery file".into());
    }
    let discovery: Discovery =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid daemon discovery file")?;
    if version.is_some_and(|v| v != discovery.version) {
        return Err("The app and daemon use different protocol versions. Finish active work, then restart the daemon or your computer.".into());
    }
    let port = discovery
        .url
        .strip_prefix("ws://127.0.0.1:")
        .and_then(|value| value.strip_suffix("/rpc"))
        .and_then(|value| value.parse::<u16>().ok());
    if !port.is_some_and(|port| discovery.url == format!("ws://127.0.0.1:{port}/rpc") && port != 0)
        || discovery.token.len() != 64
        || !discovery.token.bytes().all(|byte| byte.is_ascii_hexdigit())
        || Uuid::parse_str(&discovery.instance_id).is_err()
    {
        return Err("Invalid daemon discovery file".into());
    }
    Ok(discovery)
}

type AgentSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn open_socket(
    discovery: &Discovery,
    host_id: Option<&str>,
) -> Result<(String, AgentSocket), String> {
    if host_id.is_some_and(|id| Uuid::try_parse(id).is_err()) {
        return Err("Invalid host ID".into());
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_RESPONSE_BYTES))
        .max_frame_size(Some(MAX_RESPONSE_BYTES));
    let (mut socket, _) = tokio::time::timeout(
        IO_TIMEOUT,
        connect_async_with_config(&discovery.url, Some(config), true),
    )
    .await
    .map_err(|_| "Daemon connection timed out")?
    .map_err(|_| "Unable to connect to the daemon")?;

    let instance_id = tokio::time::timeout(IO_TIMEOUT, async {
        let mut hello = json!({
            "jsonrpc": "2.0", "id": 0, "method": "hello",
            "params": { "version": discovery.version, "token": discovery.token },
        });
        if let Some(host_id) = host_id {
            hello["params"]["hostId"] = json!(host_id);
        }
        socket
            .send(Message::Text(hello.to_string().into()))
            .await
            .ok()?;
        let reply = socket.next().await?.ok()?.into_text().ok()?;
        let envelope: Value = serde_json::from_str(&reply).ok()?;
        let result = &envelope["result"];
        let instance = result["instanceId"].as_str()?;
        let expected = match host_id {
            Some(host) => result["hostId"] == host && Uuid::try_parse(instance).is_ok(),
            None => instance == discovery.instance_id && result.get("hostId").is_none(),
        };
        (envelope["jsonrpc"] == "2.0"
            && envelope["id"] == 0
            && result["version"] == discovery.version
            && expected)
            .then(|| instance.to_owned())
    })
    .await
    .map_err(|_| "Daemon authentication timed out")?
    .ok_or(if host_id.is_some() {
        "Host is offline, incompatible or unavailable."
    } else {
        "Unable to authenticate with the daemon"
    })?;
    Ok((instance_id, socket))
}

async fn connect_discovered(
    daemon: &crate::daemon::Daemon,
    version: u32,
    host_id: Option<&str>,
) -> Result<(String, AgentSocket), String> {
    let discovery = read_discovery(&daemon.discovery, Some(version))?;
    open_socket(&discovery, host_id).await
}

pub async fn stop_for_update(daemon: &crate::daemon::Daemon) -> Result<(), String> {
    if !daemon.discovery.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let discovery = read_discovery(&daemon.discovery, None)?;
    let (_, mut socket) = open_socket(&discovery, None).await?;
    let request = json!({"jsonrpc":"2.0","id":1,"method":"daemon.shutdownForUpdate","params":{}});
    socket
        .send(Message::Text(request.to_string().into()))
        .await
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_secs(45), async {
        let reply = socket
            .next()
            .await
            .ok_or("Daemon disconnected before acknowledging shutdown")?
            .map_err(|e| e.to_string())?
            .into_text()
            .map_err(|e| e.to_string())?;
        let reply: Value = serde_json::from_str(&reply).map_err(|e| e.to_string())?;
        if reply["result"] != true {
            return Err("Daemon could not prepare for update".to_string());
        }
        while daemon.discovery.try_exists().map_err(|e| e.to_string())? {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Ok(())
    })
    .await
    .map_err(|_| "Timed out waiting for the daemon to finish saving")?
}

async fn connect_daemon(
    daemon: &crate::daemon::Daemon,
    version: u32,
    host_id: Option<&str>,
) -> Result<(String, AgentSocket), String> {
    // The local catalog connection owns bundled startup. A missing peer must never relaunch it.
    if host_id.is_some() || !daemon.is_packaged() {
        return connect_discovered(daemon, version, host_id).await;
    }
    let _guard = daemon.startup.lock().await;
    if let Ok(connection) = connect_discovered(daemon, version, None).await {
        return Ok(connection);
    }
    let mut child = daemon.launch()?;
    let deadline = tokio::time::Instant::now() + IO_TIMEOUT;
    let result = loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        match connect_discovered(daemon, version, None).await {
            Ok(connection) => break Ok(connection),
            Err(error) => {
                if child.try_wait().map_err(|e| e.to_string())?.is_some()
                    || tokio::time::Instant::now() >= deadline
                {
                    break Err(format!("Unable to connect to the bundled daemon: {error}"));
                }
            }
        }
    };
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    result
}

#[tauri::command]
pub async fn agent_connect(
    window: WebviewWindow,
    connections: State<'_, AgentConnections>,
    version: u32,
    host_id: Option<String>,
    messages: Channel<AgentMessage>,
) -> Result<Connected, String> {
    let daemon = window.state::<crate::daemon::Daemon>();
    let label = window.label().to_owned();
    let connection_id = Uuid::new_v4().to_string();
    let id = connection_id.clone();
    let (send, mut outbound) = mpsc::channel::<String>(32);
    // Claim before awaiting the handshake so a slower, stale connection cannot replace a retry.
    connections.register(&label, host_id.as_deref(), &id, send)?;
    let opened = connect_daemon(&daemon, version, host_id.as_deref()).await;
    if outbound.is_closed() || window.get_webview_window(&label).is_none() {
        connections.remove(&label, Some(&id));
        return Err("The desktop connection was closed".into());
    }
    let (instance_id, mut socket) =
        opened.inspect_err(|_| connections.remove(&label, Some(&id)))?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                frame = outbound.recv() => {
                    let Some(frame) = frame else { break };
                    if !matches!(tokio::time::timeout(IO_TIMEOUT, socket.send(Message::Text(frame.into()))).await, Ok(Ok(()))) {
                        break;
                    }
                }
                incoming = socket.next() => match incoming {
                    Some(Ok(Message::Text(frame))) => {
                        if messages.send(AgentMessage::Frame { frame: frame.to_string() }).is_err() { break }
                    }
                    Some(Ok(Message::Ping(_))) => {
                        if !matches!(tokio::time::timeout(IO_TIMEOUT, socket.flush()).await, Ok(Ok(()))) { break }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    _ => break,
                },
            }
        }
        app.state::<AgentConnections>().remove(&label, Some(&id));
        let _ = messages.send(AgentMessage::Closed);
    });

    Ok(Connected {
        connection_id,
        instance_id,
    })
}

#[tauri::command]
pub async fn agent_send(
    window: WebviewWindow,
    connections: State<'_, AgentConnections>,
    connection_id: String,
    frame: String,
) -> Result<(), String> {
    connections
        .send(window.label(), &connection_id, frame)
        .await
}

#[tauri::command]
pub fn agent_disconnect(
    window: WebviewWindow,
    connections: State<'_, AgentConnections>,
    connection_id: &str,
) {
    connections.remove(window.label(), Some(connection_id));
}

#[tauri::command]
pub fn agent_home_directory(window: WebviewWindow) -> Result<PathBuf, String> {
    window.path().home_dir().map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn agent_choose_attachments(window: WebviewWindow) -> Vec<PathBuf> {
    rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .pick_files()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|file| file.path().to_owned())
        .collect()
}

#[tauri::command]
pub async fn agent_open_external_link(url: String) -> Result<(), &'static str> {
    let url = external_web_url(&url)
        .ok_or("Only HTTP and HTTPS links without credentials can be opened")?;
    tauri::async_runtime::spawn_blocking(move || {
        open::that_detached(url.as_str()).map_err(|_| "Could not open link in your browser")
    })
    .await
    .map_err(|_| "Could not open link in your browser")?
}

#[tauri::command]
pub async fn agent_open_sign_in_page(url: String) -> Result<(), &'static str> {
    let url = sign_in_url(&url).ok_or("The provider returned an invalid sign-in page")?;
    let message = "Could not open the sign-in page in your browser";
    tauri::async_runtime::spawn_blocking(move || {
        open::that_detached(url.as_str()).map_err(|_| message)
    })
    .await
    .map_err(|_| message)?
}

fn external_web_url(raw: &str) -> Option<Url> {
    if raw.len() > 8192 || raw.chars().any(|c| c.is_ascii_control()) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

fn sign_in_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    let valid = url.scheme() == "https"
        && (matches!(url.host_str(), Some("auth.openai.com")) && url.path() == "/oauth/authorize"
            || matches!(
                url.host_str(),
                Some("claude.ai" | "claude.com" | "console.anthropic.com" | "platform.claude.com")
            ) && matches!(url.path(), "/oauth/authorize" | "/cai/oauth/authorize"))
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    valid.then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_credential_free_web_links_can_open() {
        for url in [
            "https://example.com/path?q=1#fragment",
            "http://localhost:1420/",
        ] {
            assert!(external_web_url(url).is_some());
        }
        for url in [
            "file:///tmp/example",
            "javascript:alert(1)",
            "data:text/html,x",
            "https://user:pass@example.com",
            "https://example.com/\nfoo",
            "/relative/path",
        ] {
            assert!(external_web_url(url).is_none());
        }
    }

    #[test]
    fn only_official_https_sign_in_pages_can_open() {
        for url in [
            "https://claude.com/cai/oauth/authorize?state=a&redirect_uri=http%3A%2F%2Flocalhost",
            "https://platform.claude.com/oauth/authorize",
            "https://auth.openai.com/oauth/authorize?state=test",
        ] {
            assert!(sign_in_url(url).is_some());
        }
        for url in [
            "http://claude.com/cai/oauth/authorize",
            "https://claude.com.invalid/cai/oauth/authorize",
            "https://user@claude.com/cai/oauth/authorize",
            "https://claude.com:444/cai/oauth/authorize",
            "https://claude.com/other",
            "https://auth.openai.com.invalid/oauth/authorize",
            "https://auth.openai.com/other",
            "file:///cai/oauth/authorize",
        ] {
            assert!(sign_in_url(url).is_none());
        }
    }

    #[test]
    fn discovery_requires_the_exact_daemon_loopback_address_and_version() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("discovery.json");
        let write = |url: &str| {
            std::fs::write(&path, json!({
                "url": url, "token": "a".repeat(64), "version": 1, "instanceId": Uuid::new_v4().to_string(),
            }).to_string()).unwrap();
        };
        write("ws://127.0.0.1:12345/rpc");
        assert!(read_discovery(&path, Some(1)).is_ok());
        assert!(read_discovery(&path, Some(2))
            .is_err_and(|message| message.contains("restart the daemon")));
        for url in [
            "ws://127.0.0.1:0/rpc",
            "ws://localhost:12345/rpc",
            "ws://127.0.0.1:12345/other",
            "ws://127.0.0.1:12345/rpc?token=secret",
        ] {
            write(url);
            assert!(read_discovery(&path, Some(1)).is_err());
        }
    }

    #[tokio::test]
    async fn channels_are_isolated_by_host_window_and_connection_generation() {
        let connections = AgentConnections::default();
        let register = |label: &str, host: Option<&str>, id: &str| {
            let (send, recv) = mpsc::channel(2);
            connections.register(label, host, id, send).unwrap();
            recv
        };
        let mut local = register("a", None, "local");
        let mut remote = register("a", Some("server"), "remote");
        let mut other = register("b", Some("server"), "other");
        connections.send("a", "local", "one".into()).await.unwrap();
        connections.send("a", "remote", "two".into()).await.unwrap();
        assert!(connections
            .send("b", "remote", "wrong".into())
            .await
            .is_err());
        assert_eq!(local.try_recv().as_deref(), Ok("one"));
        assert_eq!(remote.try_recv().as_deref(), Ok("two"));

        let mut fresh = register("a", Some("server"), "fresh");
        assert!(remote.recv().await.is_none());
        connections.remove("a", Some("remote"));
        connections.remove("b", Some("local"));
        connections
            .send("a", "fresh", "three".into())
            .await
            .unwrap();
        assert_eq!(fresh.try_recv().as_deref(), Ok("three"));
        connections.forget_window("a");
        assert!(fresh.recv().await.is_none());
        assert!(local.recv().await.is_none());
        connections.send("b", "other", "four".into()).await.unwrap();
        assert_eq!(other.try_recv().as_deref(), Ok("four"));
    }

    #[tokio::test]
    async fn peer_hello_is_bound_to_the_requested_host_and_its_own_instance() {
        let host_id = Uuid::new_v4().to_string();
        let instance = Uuid::new_v4().to_string();
        let token = "a".repeat(64);
        for target in [
            Some(host_id.clone()),
            Some(Uuid::new_v4().to_string()),
            None,
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let discovery = Discovery {
                url: format!("ws://{}/rpc", listener.local_addr().unwrap()),
                token: token.clone(),
                version: 1,
                instance_id: Uuid::new_v4().to_string(),
            };
            let accepted = target.as_deref() == Some(host_id.as_str());
            let reply = json!({"jsonrpc":"2.0", "id":0, "result":{"hostId":target, "version":1, "instanceId":instance}});
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                let request = socket.next().await.unwrap().unwrap().into_text().unwrap();
                socket
                    .send(Message::Text(reply.to_string().into()))
                    .await
                    .unwrap();
                serde_json::from_str::<Value>(&request).unwrap()
            });
            let result = open_socket(&discovery, Some(&host_id)).await;
            let request = server.await.unwrap();
            assert_eq!(
                request["params"],
                json!({"version":1, "token":token, "hostId":host_id})
            );
            if accepted {
                assert_eq!(result.unwrap().0, instance);
            } else {
                assert!(result.is_err());
            }
        }
    }

    #[tokio::test]
    async fn send_waits_for_capacity_and_reports_receiver_closure() {
        let connections = AgentConnections::default();
        let (send, mut receive) = mpsc::channel(1);
        connections.register("window", None, "id", send).unwrap();
        connections
            .send("window", "id", "first".into())
            .await
            .unwrap();
        let next = connections.send("window", "id", "second".into());
        tokio::pin!(next);
        assert!(futures_util::poll!(&mut next).is_pending());
        assert_eq!(receive.recv().await.as_deref(), Some("first"));
        next.await.unwrap();
        let last = connections.send("window", "id", "third".into());
        tokio::pin!(last);
        assert!(futures_util::poll!(&mut last).is_pending());
        receive.close();
        assert!(last.await.is_err());
        assert_eq!(receive.recv().await.as_deref(), Some("second"));
    }

    #[tokio::test]
    async fn authenticates_with_the_discovered_instance_before_forwarding_frames() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let discovery = Discovery {
            url: format!("ws://{}/rpc", listener.local_addr().unwrap()),
            token: "a".repeat(64),
            version: 1,
            instance_id: Uuid::new_v4().to_string(),
        };
        let instance = discovery.instance_id.clone();
        let token = discovery.token.clone();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let hello = socket.next().await.unwrap().unwrap().into_text().unwrap();
            let hello: Value = serde_json::from_str(&hello).unwrap();
            assert_eq!(hello["method"], "hello");
            assert_eq!(hello["params"]["token"], token);
            let reply = json!({
                "jsonrpc": "2.0", "id": 0, "result": { "version": 1, "instanceId": instance },
            });
            socket
                .send(Message::Text(reply.to_string().into()))
                .await
                .unwrap();
        });
        assert!(open_socket(&discovery, None).await.is_ok());
        server.await.unwrap();
    }
}
