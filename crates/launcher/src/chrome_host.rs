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

use serde_json::{Value, json};

const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_NATIVE_FRAME_BYTES: usize = 1024 * 1024;
const CONNECT_FILE_HEADER: &str = "codexhost-chrome-host 1";
const DATA_DIR_ENV: &str = "CODEXHOST_DATA_DIR";
const CONNECT_FILE_ENV: &str = "CODEXHOST_CHROME_CONNECT_FILE";
const SOCKET_ENV: &str = "CODEXHOST_CHROME_SOCKET";

#[derive(Debug, Clone, PartialEq, Eq)]
enum Endpoint {
    #[cfg(unix)]
    Unix(PathBuf),
    Tcp {
        port: u16,
        token: String,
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

fn default_connect_file_path() -> Option<PathBuf> {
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
                    .join("connect.txt"),
            );
        }
    }
    if let Ok(exe_path) = env::current_exe()
        && let Some(dir) = exe_path.parent()
    {
        let sibling = dir.join("connect.txt");
        if sibling.is_file() {
            return Some(sibling);
        }
    }
    default_data_directory().map(|dir| dir.join("chrome-extension-host").join("connect.txt"))
}

fn parse_connect_file(raw: &str) -> Result<Endpoint, String> {
    let mut lines = raw.lines().map(str::trim).filter(|line| !line.is_empty());
    let Some(header) = lines.next() else {
        return Err("empty connect descriptor".into());
    };
    if header != CONNECT_FILE_HEADER {
        return Err(format!("unexpected connect descriptor header: {header}"));
    }

    let mut socket_path: Option<String> = None;
    let mut port: Option<u16> = None;
    let mut token: Option<String> = None;

    for line in lines {
        if let Some((key, value)) = line.split_once('=') {
            match key.trim() {
                "socket" => socket_path = Some(value.trim().to_string()),
                "port" => {
                    port = value
                        .trim()
                        .parse::<u16>()
                        .ok()
                        .filter(|parsed| *parsed > 0);
                }
                "token" => {
                    let trimmed = value.trim();
                    if !trimmed.is_empty() {
                        token = Some(trimmed.to_string());
                    }
                }
                _ => {}
            }
        }
    }

    #[cfg(unix)]
    if let Some(path) = socket_path.filter(|p| !p.is_empty()) {
        return Ok(Endpoint::Unix(PathBuf::from(path)));
    }
    #[cfg(not(unix))]
    let _ = socket_path;

    if let (Some(port), Some(token)) = (port, token) {
        return Ok(Endpoint::Tcp { port, token });
    }

    Err("connect descriptor did not contain a valid endpoint".into())
}

fn resolve_endpoint() -> Result<Endpoint, String> {
    #[cfg(unix)]
    if let Ok(explicit_socket) = env::var(SOCKET_ENV) {
        let trimmed = explicit_socket.trim();
        if !trimmed.is_empty() {
            return Ok(Endpoint::Unix(PathBuf::from(trimmed)));
        }
    }
    #[cfg(not(unix))]
    let _ = SOCKET_ENV;

    if let Some(connect_path) = default_connect_file_path()
        && let Ok(content) = fs::read_to_string(&connect_path)
    {
        return parse_connect_file(&content);
    }

    #[cfg(unix)]
    if let Some(data_dir) = default_data_directory() {
        let fallback_socket = data_dir.join("chrome-extension-host").join("browser.sock");
        if fallback_socket.exists() {
            return Ok(Endpoint::Unix(fallback_socket));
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

fn classify_browser_executable(path: &Path) -> &'static str {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.contains("chrome canary") || lower.contains("chrome-canary") || lower.contains("sxs") {
        "chrome-canary"
    } else if lower.contains("chrome beta") || lower.contains("chrome-beta") {
        "chrome-beta"
    } else if lower.contains("chrome dev") || lower.contains("chrome-dev") {
        "chrome-dev"
    } else if lower.contains("microsoft edge")
        || lower.contains("msedge")
        || lower.contains("microsoft-edge")
    {
        "edge"
    } else if lower.contains("brave") {
        "brave"
    } else if lower.contains("/arc.app") || lower.contains("\\arc\\") || lower.ends_with("/arc") {
        "arc"
    } else if lower.contains("/dia.app") || lower.contains("\\dia\\") || lower.ends_with("/dia") {
        "dia"
    } else if lower.contains("vivaldi") {
        "vivaldi"
    } else if lower.contains("opera") {
        "opera"
    } else if lower.contains("chromium") {
        "chromium"
    } else if lower.contains("chrome") {
        "chrome"
    } else {
        "unknown"
    }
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
        Endpoint::Unix(path) => {
            let stream = UnixStream::connect(&path)
                .map_err(|err| format!("failed to connect to {}: {err}", path.display()))?;
            let reader = stream
                .try_clone()
                .map_err(|err| format!("clone unix stream failed: {err}"))?;
            relay_streams(reader, stream, None)
        }
        Endpoint::Tcp { port, token } => {
            let stream = TcpStream::connect(("127.0.0.1", port))
                .map_err(|err| format!("failed to connect to 127.0.0.1:{port}: {err}"))?;
            let _ = stream.set_nodelay(true);
            let _ = stream.set_read_timeout(None);
            let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
            let reader = stream
                .try_clone()
                .map_err(|err| format!("clone tcp stream failed: {err}"))?;
            relay_streams(reader, stream, Some(&token))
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
    fn parses_tcp_connect_file() {
        let raw = "codexhost-chrome-host 1\nport=43210\ntoken=abcdef0123456789\n";
        let endpoint = parse_connect_file(raw).expect("should parse tcp endpoint");
        assert_eq!(
            endpoint,
            Endpoint::Tcp {
                port: 43210,
                token: "abcdef0123456789".to_string(),
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn parses_unix_connect_file() {
        let raw = "codexhost-chrome-host 1\nsocket=/tmp/codexhost-test.sock\n";
        let endpoint = parse_connect_file(raw).expect("should parse unix endpoint");
        assert_eq!(
            endpoint,
            Endpoint::Unix(PathBuf::from("/tmp/codexhost-test.sock"))
        );
    }

    #[test]
    fn rejects_invalid_connect_file_header() {
        assert!(parse_connect_file("wrong-header 1\nport=1234\ntoken=abc\n").is_err());
        assert!(parse_connect_file("").is_err());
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
