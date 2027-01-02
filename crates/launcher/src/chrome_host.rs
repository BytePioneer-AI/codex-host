#![forbid(unsafe_code)]

//! Chrome Native Messaging bridge binary (`codexhost-chrome-host`).
//!
//! Spawned by Chromium-based browsers over stdin/stdout with 4-byte little-endian
//! length-prefixed JSON frames (max 1 MiB). Connects to the local CodexHost Web Server
//! extension IPC endpoint (Unix domain socket on Unix, loopback TCP + auth token on Windows)
//! and relays frames bidirectionally.

use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::TcpStream;
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_NATIVE_FRAME_BYTES: usize = 1024 * 1024;
const ENDPOINT_FILE: &str = "endpoint.json";
const DATA_DIR_ENV: &str = "CODEXHOST_DATA_DIR";
const CONNECT_FILE_ENV: &str = "CODEXHOST_CHROME_CONNECT_FILE";
const SOCKET_ENV: &str = "CODEXHOST_CHROME_SOCKET";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EndpointFile {
    schema_version: u32,
    pid: u32,
    #[serde(flatten)]
    endpoint: Endpoint,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "transport", rename_all = "lowercase")]
enum Endpoint {
    #[cfg(unix)]
    Unix {
        #[serde(rename = "socketPath")]
        path: PathBuf,
    },
    Tcp {
        host: String,
        port: u16,
        secret: String,
    },
}

fn default_data_directory() -> Option<PathBuf> {
    if let Ok(explicit) = env::var(DATA_DIR_ENV) {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = env::var("USERPROFILE")
            && !profile.trim().is_empty()
        {
            return Some(PathBuf::from(profile).join(".codexhost"));
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        env::var("HOME")
            .ok()
            .filter(|home| !home.trim().is_empty())
            .map(|home| PathBuf::from(home).join(".codexhost"))
    }
}

fn default_endpoint_file_path() -> Option<PathBuf> {
    if let Ok(explicit) = env::var(CONNECT_FILE_ENV) {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Ok(explicit_data) = env::var(DATA_DIR_ENV) {
        let trimmed = explicit_data.trim();
        if !trimmed.is_empty() {
            return Some(
                PathBuf::from(trimmed)
                    .join("chrome-extension-host")
                    .join(ENDPOINT_FILE),
            );
        }
    }
    if let Ok(exe_path) = env::current_exe()
        && let Some(dir) = exe_path.parent()
    {
        let sibling = dir.join(ENDPOINT_FILE);
        if sibling.is_file() {
            return Some(sibling);
        }
    }
    default_data_directory().map(|dir| dir.join("chrome-extension-host").join(ENDPOINT_FILE))
}

fn parse_endpoint_file(raw: &str) -> Result<Endpoint, String> {
    let file: EndpointFile =
        serde_json::from_str(raw).map_err(|_| "Invalid Chrome bridge endpoint descriptor")?;
    if file.schema_version != 1 || file.pid == 0 {
        return Err("Invalid Chrome bridge endpoint version or pid".into());
    }
    match &file.endpoint {
        #[cfg(unix)]
        Endpoint::Unix { path } if !path.as_os_str().is_empty() => Ok(file.endpoint),
        Endpoint::Tcp { host, port, secret }
            if host == "127.0.0.1" && *port > 0 && !secret.trim().is_empty() =>
        {
            Ok(file.endpoint)
        }
        _ => Err("Invalid Chrome bridge endpoint address or secret".into()),
    }
}

fn resolve_endpoint() -> Result<Endpoint, String> {
    #[cfg(unix)]
    if let Ok(explicit_socket) = env::var(SOCKET_ENV) {
        let trimmed = explicit_socket.trim();
        if !trimmed.is_empty() {
            return Ok(Endpoint::Unix {
                path: trimmed.into(),
            });
        }
    }
    #[cfg(not(unix))]
    let _ = SOCKET_ENV;

    if let Some(path) = default_endpoint_file_path()
        && let Ok(content) = fs::read_to_string(path)
    {
        return parse_endpoint_file(&content);
    }

    #[cfg(unix)]
    if let Some(data_dir) = default_data_directory() {
        let fallback_socket = data_dir.join("chrome-extension-host").join("browser.sock");
        if fallback_socket.exists() {
            return Ok(Endpoint::Unix {
                path: fallback_socket,
            });
        }
    }

    Err("CodexHost browser service is not running".into())
}

fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 {
        return Ok(Some(Vec::new()));
    }
    if len > MAX_NATIVE_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame exceeds 1 MiB Native Messaging limit ({len} bytes)"),
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

fn write_frame<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_NATIVE_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "outbound frame exceeds 1 MiB Native Messaging limit ({} bytes)",
                payload.len()
            ),
        ));
    }
    let len = (payload.len() as u32).to_le_bytes();
    writer.write_all(&len)?;
    writer.write_all(payload)?;
    writer.flush()
}

fn write_json_frame<W: Write>(writer: &mut W, value: &Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(value)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.to_string()))?;
    write_frame(writer, &bytes)
}

const BROWSER_MATCHERS: &[(&str, &[&str])] = &[
    ("chrome-canary", &["chrome canary", "chrome-canary", "sxs"]),
    ("chrome-beta", &["chrome beta", "chrome-beta"]),
    ("chrome-dev", &["chrome dev", "chrome-dev"]),
    ("edge", &["microsoft edge", "msedge", "microsoft-edge"]),
    ("brave", &["brave"]),
    ("arc", &["/arc.app", "\\arc\\"]),
    ("dia", &["/dia.app", "\\dia\\"]),
    ("vivaldi", &["vivaldi"]),
    ("opera", &["opera"]),
    ("chromium", &["chromium"]),
    ("chrome", &["chrome"]),
];

fn classify_browser_executable(path: &Path) -> &'static str {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    let executable = lower.rsplit(['/', '\\']).next();
    if executable == Some("ego.exe") {
        return "ego-lite";
    }
    for &(id, patterns) in BROWSER_MATCHERS {
        if executable == Some(id) || patterns.iter().any(|pattern| lower.contains(pattern)) {
            return id;
        }
    }
    "unknown"
}

fn detect_host_browser_id() -> &'static str {
    let mut pid = std::process::id();
    for _ in 0..4 {
        let Ok(Some(parent)) = codexhost_platform::parent_process_id(pid) else {
            break;
        };
        if parent == 0 || parent == pid {
            break;
        }
        if let Ok(snapshot) = codexhost_platform::process_snapshot(parent) {
            let detected = classify_browser_executable(&snapshot.executable);
            if detected != "unknown" {
                return detected;
            }
        }
        pid = parent;
    }
    "unknown"
}

fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

fn send_host_offline(reason: &str) {
    let mut stdout = io::stdout().lock();
    let payload = notification(
        "host.offline",
        json!({
            "hostVersion": HOST_VERSION,
            "hostPid": std::process::id(),
            "reason": reason,
        }),
    );
    let _ = write_json_frame(&mut stdout, &payload);
}

fn relay_streams_with_readers<R, W, S, F>(
    mut ipc_reader: R,
    mut ipc_writer: W,
    mut browser_reader: S,
    auth_token: Option<&str>,
    on_ipc_closed: F,
) -> Result<(), String>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
    S: Read,
    F: FnOnce() + Send + 'static,
{
    if let Some(token) = auth_token {
        write_json_frame(
            &mut ipc_writer,
            &notification("host.authenticate", json!({ "token": token })),
        )
        .map_err(|err| format!("auth handshake failed: {err}"))?;
    }

    let browser_id = detect_host_browser_id();
    write_json_frame(
        &mut ipc_writer,
        &notification(
            "host.identify",
            json!({
                "hostVersion": HOST_VERSION,
                "hostBrowserId": browser_id,
                "hostPid": std::process::id(),
            }),
        ),
    )
    .map_err(|err| format!("host.identify failed: {err}"))?;

    let browser_closed = Arc::new(AtomicBool::new(false));
    let browser_closed_for_ipc = Arc::clone(&browser_closed);

    // Reader thread: CodexHost IPC -> Chrome stdout
    let ipc_to_browser = thread::Builder::new()
        .name("ipc-to-browser".into())
        .spawn(move || {
            let mut stdout = io::stdout().lock();
            while let Ok(Some(frame)) = read_frame(&mut ipc_reader) {
                if frame.is_empty() {
                    continue;
                }
                if write_frame(&mut stdout, &frame).is_err() {
                    break;
                }
            }
            drop(stdout);
            if !browser_closed_for_ipc.load(Ordering::Acquire) {
                on_ipc_closed();
            }
        })
        .map_err(|err| format!("failed to spawn relay thread: {err}"))?;

    // Main thread: Chrome stdin -> CodexHost IPC
    while let Ok(Some(frame)) = read_frame(&mut browser_reader) {
        if frame.is_empty() {
            continue;
        }
        if write_frame(&mut ipc_writer, &frame).is_err() {
            break;
        }
    }

    browser_closed.store(true, Ordering::Release);
    drop(ipc_writer);
    let _ = ipc_to_browser.join();
    Ok(())
}

fn relay_streams<R, W>(ipc_reader: R, ipc_writer: W, auth_token: Option<&str>) -> Result<(), String>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    let stdin = io::stdin().lock();
    relay_streams_with_readers(ipc_reader, ipc_writer, stdin, auth_token, || {
        send_host_offline("CodexHost browser service disconnected");
        std::process::exit(0);
    })
}

fn run() -> Result<(), String> {
    let endpoint = resolve_endpoint()?;
    match endpoint {
        #[cfg(unix)]
        Endpoint::Unix { path } => {
            let stream = UnixStream::connect(&path)
                .map_err(|err| format!("failed to connect to {}: {err}", path.display()))?;
            let reader = stream
                .try_clone()
                .map_err(|err| format!("clone unix stream failed: {err}"))?;
            relay_streams(reader, stream, None)
        }
        Endpoint::Tcp { port, secret, .. } => {
            let stream = TcpStream::connect(("127.0.0.1", port))
                .map_err(|err| format!("failed to connect to 127.0.0.1:{port}: {err}"))?;
            let _ = stream.set_nodelay(true);
            let _ = stream.set_read_timeout(None);
            let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
            let reader = stream
                .try_clone()
                .map_err(|err| format!("clone tcp stream failed: {err}"))?;
            relay_streams(reader, stream, Some(&secret))
        }
    }
}

fn main() {
    if let Err(reason) = run() {
        send_host_offline(&reason);
    }
}

#[cfg(test)]
mod chrome_host_tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn parses_tcp_endpoint() {
        let raw = r#"{"schemaVersion":1,"pid":42,"transport":"tcp","host":"127.0.0.1","port":43210,"secret":"abcdef0123456789"}"#;
        let endpoint = parse_endpoint_file(raw).expect("should parse tcp endpoint");
        assert_eq!(
            endpoint,
            Endpoint::Tcp {
                port: 43210,
                host: "127.0.0.1".into(),
                secret: "abcdef0123456789".into(),
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn parses_unix_endpoint() {
        let raw =
            r#"{"schemaVersion":1,"pid":42,"transport":"unix","socketPath":"/tmp/test=a.sock"}"#;
        assert_eq!(
            parse_endpoint_file(raw).unwrap(),
            Endpoint::Unix {
                path: "/tmp/test=a.sock".into()
            }
        );
    }

    #[test]
    fn rejects_invalid_endpoint() {
        assert!(parse_endpoint_file("").is_err());
        for (field, value) in [
            ("schemaVersion", json!(2)),
            ("host", json!("192.0.2.1")),
            ("port", json!(0)),
            ("port", json!(65536)),
            ("secret", json!("")),
            ("transport", json!("unknown")),
        ] {
            let mut file = json!({"schemaVersion":1,"pid":42,"transport":"tcp",
                "host":"127.0.0.1","port":1234,"secret":"abcd"});
            file[field] = value;
            assert!(parse_endpoint_file(&file.to_string()).is_err(), "{field}");
        }
    }

    #[test]
    fn round_trips_native_length_prefixed_frames() {
        let mut wire = Vec::new();
        let offline = notification("host.offline", json!({ "reason": "closed" }));
        write_json_frame(&mut wire, &offline).expect("write should succeed");
        let mut cursor = Cursor::new(wire);
        let decoded = read_frame(&mut cursor)
            .expect("read should succeed")
            .expect("frame should exist");
        assert_eq!(
            serde_json::from_slice::<Value>(&decoded).unwrap(),
            json!({
                "jsonrpc": "2.0", "method": "host.offline", "params": { "reason": "closed" }
            })
        );
        assert_eq!(
            read_frame(&mut cursor).expect("eof should return none"),
            None
        );
    }

    #[test]
    fn rejects_frames_exceeding_one_mib() {
        let mut wire = Vec::new();
        wire.extend_from_slice(&((MAX_NATIVE_FRAME_BYTES as u32) + 1).to_le_bytes());
        let mut cursor = Cursor::new(wire);
        assert!(read_frame(&mut cursor).is_err());
    }

    #[test]
    fn notifies_when_ipc_closes_while_browser_stream_stays_open() {
        use std::sync::mpsc;

        struct BlockingReader {
            release: mpsc::Receiver<()>,
        }
        impl Read for BlockingReader {
            fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
                let _ = self.release.recv();
                Ok(0)
            }
        }

        let (closed_tx, closed_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let ipc_reader = Cursor::new(Vec::<u8>::new());
        let ipc_writer = Vec::<u8>::new();
        let browser_reader = BlockingReader {
            release: release_rx,
        };

        let handle = thread::spawn(move || {
            relay_streams_with_readers(ipc_reader, ipc_writer, browser_reader, None, move || {
                let _ = closed_tx.send(());
            })
        });

        closed_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("IPC EOF must notify disconnect even while stdin is still open");
        let _ = release_tx.send(());
        handle
            .join()
            .expect("relay thread should join")
            .expect("relay should succeed");
    }

    #[test]
    fn classifies_common_chromium_browsers() {
        assert_eq!(
            classify_browser_executable(Path::new(r"C:\Citro Labs\ego lite\Application\Ego.EXE")),
            "ego-lite"
        );
        assert_eq!(
            classify_browser_executable(Path::new(r"C:\ego lite\Application\ego-browser.exe")),
            "unknown"
        );
        assert_eq!(
            classify_browser_executable(Path::new(
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            )),
            "chrome"
        );
        assert_eq!(
            classify_browser_executable(Path::new(
                "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"
            )),
            "chrome-canary"
        );
        assert_eq!(
            classify_browser_executable(Path::new("/Applications/Arc.app/Contents/MacOS/Arc")),
            "arc"
        );
        assert_eq!(
            classify_browser_executable(Path::new("/Applications/Dia.app/Contents/MacOS/Dia")),
            "dia"
        );
        assert_eq!(
            classify_browser_executable(Path::new(
                "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
            )),
            "edge"
        );
        assert_eq!(
            classify_browser_executable(Path::new("/usr/bin/brave-browser")),
            "brave"
        );
    }
}
