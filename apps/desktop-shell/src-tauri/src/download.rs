use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{
    AppHandle, Manager,
    webview::{DownloadEvent, Webview},
};
use url::{Host, Url, form_urlencoded};

use crate::{MAIN, Page, Shell};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const SOCKET_POLL_TIMEOUT: Duration = Duration::from_millis(500);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(35);
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(35);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
const PROGRESS_EMIT_MIN_BYTES: u64 = 256 * 1024;
const STREAM_BUFFER_BYTES: usize = 64 * 1024;
const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_ERROR_BODY_BYTES: usize = 256;
const MAX_COMPLETED_RECORDS: usize = 200;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeDownloadEvent {
    pub id: String,
    pub phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloaded_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed_bytes_per_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
}

struct ActiveDownload {
    cancel: Arc<AtomicBool>,
    stream: Arc<Mutex<Option<TcpStream>>>,
}

#[derive(Default)]
struct CompletedRegistry {
    by_id: HashMap<String, PathBuf>,
    order: VecDeque<String>,
}

impl CompletedRegistry {
    fn insert(&mut self, id: String, path: PathBuf) {
        if !self.by_id.contains_key(&id) {
            self.order.push_back(id.clone());
        }
        self.by_id.insert(id, path);
        while self.order.len() > MAX_COMPLETED_RECORDS {
            if let Some(oldest) = self.order.pop_front() {
                self.by_id.remove(&oldest);
            }
        }
    }

    fn get(&self, id: &str) -> Option<PathBuf> {
        self.by_id.get(id).cloned()
    }
}

pub(crate) struct DownloadManager {
    active: Mutex<HashMap<String, ActiveDownload>>,
    completed: Mutex<CompletedRegistry>,
    fallback_inflight: Mutex<HashMap<String, PathBuf>>,
    rename_lock: Mutex<()>,
    next_fallback_id: AtomicU64,
}

impl DownloadManager {
    pub(crate) fn new() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            completed: Mutex::new(CompletedRegistry::default()),
            fallback_inflight: Mutex::new(HashMap::new()),
            rename_lock: Mutex::new(()),
            next_fallback_id: AtomicU64::new(1),
        }
    }

    fn register_active(
        &self,
        id: &str,
    ) -> Result<(Arc<AtomicBool>, Arc<Mutex<Option<TcpStream>>>), String> {
        let mut active = self.active.lock().unwrap();
        if active.contains_key(id) {
            return Err("A download with this ID is already in progress".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let stream = Arc::new(Mutex::new(None));
        active.insert(
            id.to_owned(),
            ActiveDownload {
                cancel: cancel.clone(),
                stream: stream.clone(),
            },
        );
        Ok((cancel, stream))
    }

    pub(crate) fn has_active_downloads(&self) -> bool {
        !self.active.lock().unwrap().is_empty()
            || !self.fallback_inflight.lock().unwrap().is_empty()
    }

    fn remove_active(&self, id: &str) {
        self.active.lock().unwrap().remove(id);
    }

    pub(crate) fn cancel(&self, id: &str) -> bool {
        let entry = {
            let active = self.active.lock().unwrap();
            active
                .get(id)
                .map(|item| (item.cancel.clone(), item.stream.clone()))
        };
        let Some((cancel, stream)) = entry else {
            return false;
        };
        cancel.store(true, Ordering::SeqCst);
        if let Some(socket) = stream.lock().unwrap().as_ref() {
            let _ = socket.shutdown(Shutdown::Both);
        }
        true
    }

    pub(crate) fn record_completed(&self, id: String, path: PathBuf) {
        self.completed.lock().unwrap().insert(id, path);
    }

    pub(crate) fn completed_path(&self, id: &str) -> Option<PathBuf> {
        self.completed.lock().unwrap().get(id)
    }

    fn finalize_part_file(
        &self,
        dir: &Path,
        part_path: &Path,
        file_name: &str,
    ) -> io::Result<PathBuf> {
        let _guard = self.rename_lock.lock().unwrap();
        commit_part_file_without_overwrite(dir, part_path, file_name)
    }

    fn record_fallback_requested(&self, url: &Url, destination: PathBuf) {
        let mut map = self.fallback_inflight.lock().unwrap();
        map.insert(url.as_str().to_owned(), destination);
    }

    fn take_fallback_requested(&self, url: &Url) -> Option<PathBuf> {
        self.fallback_inflight.lock().unwrap().remove(url.as_str())
    }

    fn next_fallback_event_id(&self) -> String {
        let seq = self.next_fallback_id.fetch_add(1, Ordering::Relaxed);
        format!("webview-download-{seq}")
    }
}

/// Start a loopback-authenticated streaming workspace file download in the background.
pub(crate) fn start_workspace_download(
    app: AppHandle,
    downloads: Arc<DownloadManager>,
    login_url: Url,
    id: String,
    session_id: String,
    path: String,
    suggested_name: Option<String>,
) -> Result<(), String> {
    if id.trim().is_empty() || id.len() > 128 {
        return Err("Invalid download identifier".into());
    }
    if session_id.trim().is_empty() || path.trim().is_empty() || path.contains('\0') {
        return Err("Invalid workspace file download request".into());
    }

    let endpoint = LoopbackEndpoint::from_login_url(&login_url)?;
    let resolver = app.path();
    let home = resolver
        .home_dir()
        .map_err(|error| format!("Could not resolve home directory: {error}"))?;
    let download_dir = select_download_dir(resolver.download_dir().ok(), home);
    let fallback_name = suggested_name
        .as_deref()
        .and_then(sanitize_filename)
        .or_else(|| {
            path.replace('\\', "/")
                .rsplit('/')
                .next()
                .and_then(sanitize_filename)
        })
        .unwrap_or_else(|| "download".into());

    let (cancel, stream_slot) = downloads.register_active(&id)?;

    let worker_id = id.clone();
    let worker_downloads = downloads.clone();
    std::thread::Builder::new()
        .name(format!("codexhost-dl-{id}"))
        .spawn(move || {
            let emit = |event: NativeDownloadEvent| {
                emit_download_event(&app, &event);
            };
            let outcome = run_streaming_download(
                &endpoint,
                &download_dir,
                &worker_downloads,
                &worker_id,
                &session_id,
                &path,
                &fallback_name,
                &cancel,
                &stream_slot,
                &emit,
            );
            worker_downloads.remove_active(&worker_id);
            match outcome {
                Ok(completed) => {
                    worker_downloads
                        .record_completed(worker_id.clone(), completed.saved_path.clone());
                    emit(NativeDownloadEvent {
                        id: worker_id,
                        phase: "completed",
                        file_name: Some(completed.file_name),
                        downloaded_bytes: Some(completed.downloaded_bytes),
                        total_bytes: completed.total_bytes,
                        speed_bytes_per_sec: None,
                        saved_path: Some(completed.saved_path.to_string_lossy().into_owned()),
                        error: None,
                        http_status: None,
                    });
                }
                Err(DownloadFailure::Cancelled) => {
                    emit(NativeDownloadEvent {
                        id: worker_id,
                        phase: "cancelled",
                        file_name: Some(fallback_name),
                        downloaded_bytes: None,
                        total_bytes: None,
                        speed_bytes_per_sec: None,
                        saved_path: None,
                        error: None,
                        http_status: None,
                    });
                }
                Err(DownloadFailure::Http { status, message }) => {
                    emit(NativeDownloadEvent {
                        id: worker_id,
                        phase: "failed",
                        file_name: Some(fallback_name),
                        downloaded_bytes: None,
                        total_bytes: None,
                        speed_bytes_per_sec: None,
                        saved_path: None,
                        error: Some(message),
                        http_status: Some(status),
                    });
                }
                Err(DownloadFailure::Other(message)) => {
                    emit(NativeDownloadEvent {
                        id: worker_id,
                        phase: "failed",
                        file_name: Some(fallback_name),
                        downloaded_bytes: None,
                        total_bytes: None,
                        speed_bytes_per_sec: None,
                        saved_path: None,
                        error: Some(message),
                        http_status: None,
                    });
                }
            }
        })
        .map_err(|error| {
            downloads.remove_active(&id);
            format!("Could not start download worker: {error}")
        })?;

    Ok(())
}

/// Reveal a previously completed download in Finder / File Explorer.
pub(crate) fn reveal_completed_download(
    downloads: &DownloadManager,
    id: &str,
) -> Result<(), String> {
    let Some(path) = downloads.completed_path(id) else {
        return Err("Download path is not available".into());
    };
    if !path.is_absolute() || !path.exists() {
        return Err("Downloaded file no longer exists".into());
    }
    codexhost_platform::reveal_file(&path).map_err(|error| error.to_string())
}

#[derive(Clone, Debug)]
struct LoopbackEndpoint {
    addrs: Vec<SocketAddr>,
    host_header: String,
    token: String,
}

impl LoopbackEndpoint {
    fn from_login_url(url: &Url) -> Result<Self, String> {
        if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
            return Err("Downloads require a local loopback HTTP Web server".into());
        }
        let port = url
            .port_or_known_default()
            .filter(|port| *port != 0)
            .ok_or_else(|| "Invalid local Web server port".to_owned())?;
        let (addrs, host_header) = match url.host() {
            Some(Host::Ipv4(ip)) if ip == Ipv4Addr::LOCALHOST => (
                vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)],
                format!("127.0.0.1:{port}"),
            ),
            Some(Host::Ipv6(ip)) if ip == Ipv6Addr::LOCALHOST => (
                vec![SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)],
                format!("[::1]:{port}"),
            ),
            Some(Host::Domain("localhost")) => (
                vec![
                    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
                    SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port),
                ],
                format!("localhost:{port}"),
            ),
            _ => return Err("Downloads are restricted to the local loopback Web server".into()),
        };
        let token = url
            .query_pairs()
            .find_map(|(k, v)| (k == "token" && !v.is_empty()).then(|| v.into_owned()))
            .ok_or_else(|| "Missing local authentication token".to_owned())?;
        Ok(Self {
            addrs,
            host_header,
            token,
        })
    }

    fn connect(&self) -> io::Result<TcpStream> {
        let mut last_err = None;
        for addr in &self.addrs {
            match TcpStream::connect_timeout(addr, CONNECT_TIMEOUT) {
                Ok(stream) => return Ok(stream),
                Err(error) => last_err = Some(error),
            }
        }
        Err(last_err.unwrap_or_else(|| {
            io::Error::new(io::ErrorKind::AddrNotAvailable, "no loopback address")
        }))
    }
}

struct DownloadCompleted {
    file_name: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    saved_path: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
enum DownloadFailure {
    Cancelled,
    Http { status: u16, message: String },
    Other(String),
}

struct PartFileGuard {
    path: PathBuf,
    armed: bool,
}

impl PartFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PartFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_streaming_download<F>(
    endpoint: &LoopbackEndpoint,
    download_dir: &Path,
    downloads: &DownloadManager,
    id: &str,
    session_id: &str,
    workspace_path: &str,
    fallback_name: &str,
    cancel: &AtomicBool,
    stream_slot: &Mutex<Option<TcpStream>>,
    emit: &F,
) -> Result<DownloadCompleted, DownloadFailure>
where
    F: Fn(NativeDownloadEvent),
{
    if cancel.load(Ordering::SeqCst) {
        return Err(DownloadFailure::Cancelled);
    }

    let mut stream = endpoint.connect().map_err(|error| {
        DownloadFailure::Other(format!("Could not connect to local server: {error}"))
    })?;
    let _ = stream.set_read_timeout(Some(SOCKET_POLL_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CONNECT_TIMEOUT));
    if let Ok(cloned) = stream.try_clone() {
        *stream_slot.lock().unwrap() = Some(cloned);
    }
    if cancel.load(Ordering::SeqCst) {
        let _ = stream.shutdown(Shutdown::Both);
        return Err(DownloadFailure::Cancelled);
    }

    let query: String = form_urlencoded::Serializer::new(String::new())
        .append_pair("sessionId", session_id)
        .append_pair("path", workspace_path)
        .finish();
    let request = format!(
        "GET /api/workspace-file/download?{query} HTTP/1.1\r\n\
         Host: {}\r\n\
         Authorization: Bearer {}\r\n\
         Accept-Encoding: identity\r\n\
         Connection: close\r\n\
         User-Agent: CodexHostDesktop\r\n\r\n",
        endpoint.host_header, endpoint.token
    );
    stream
        .write_all(request.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| {
            if cancel.load(Ordering::SeqCst) {
                DownloadFailure::Cancelled
            } else {
                DownloadFailure::Other(format!("Could not send download request: {error}"))
            }
        })?;

    let mut reader = BufReader::with_capacity(STREAM_BUFFER_BYTES, stream);
    let head = read_response_head(&mut reader, cancel, HANDSHAKE_TIMEOUT)?;

    if head.status != 200 {
        let detail = read_error_snippet(&mut reader, cancel);
        let message = if detail.is_empty() {
            format!("HTTP {}", head.status)
        } else {
            detail
        };
        return Err(DownloadFailure::Http {
            status: head.status,
            message,
        });
    }

    let file_name = head
        .content_disposition
        .as_deref()
        .and_then(parse_content_disposition_filename)
        .unwrap_or_else(|| fallback_name.to_owned());

    fs::create_dir_all(download_dir).map_err(|error| {
        DownloadFailure::Other(format!("Could not access download folder: {error}"))
    })?;

    let (part_path, mut part_file) = create_part_file(download_dir, id).map_err(|error| {
        DownloadFailure::Other(format!("Could not create download file: {error}"))
    })?;
    let mut part_guard = PartFileGuard::new(part_path.clone());

    emit(NativeDownloadEvent {
        id: id.to_owned(),
        phase: "downloading",
        file_name: Some(file_name.clone()),
        downloaded_bytes: Some(0),
        total_bytes: head.content_length,
        speed_bytes_per_sec: None,
        saved_path: None,
        error: None,
        http_status: None,
    });

    let mut progress = ProgressReporter::new(id, &file_name, head.content_length);
    let downloaded_bytes = if head.chunked {
        stream_chunked_body(&mut reader, &mut part_file, cancel, |n| {
            progress.record(n, emit);
        })?
    } else {
        stream_plain_body(
            &mut reader,
            &mut part_file,
            head.content_length,
            cancel,
            |n| {
                progress.record(n, emit);
            },
        )?
    };

    if let Some(expected) = head.content_length
        && downloaded_bytes != expected
    {
        return Err(DownloadFailure::Other(format!(
            "Download ended early ({downloaded_bytes} of {expected} bytes)"
        )));
    }

    part_file.flush().map_err(|error| {
        DownloadFailure::Other(format!("Could not flush downloaded file: {error}"))
    })?;
    drop(part_file);

    let saved_path = downloads
        .finalize_part_file(download_dir, &part_path, &file_name)
        .map_err(|error| {
            DownloadFailure::Other(format!("Could not save downloaded file: {error}"))
        })?;
    part_guard.disarm();

    let final_name = saved_path
        .file_name()
        .and_then(|value| value.to_str())
        .map(str::to_owned)
        .unwrap_or(file_name);

    Ok(DownloadCompleted {
        file_name: final_name,
        downloaded_bytes,
        total_bytes: head.content_length.or(Some(downloaded_bytes)),
        saved_path,
    })
}

struct ResponseHead {
    status: u16,
    content_length: Option<u64>,
    content_disposition: Option<String>,
    chunked: bool,
}

fn read_response_head<R: BufRead>(
    reader: &mut R,
    cancel: &AtomicBool,
    timeout: Duration,
) -> Result<ResponseHead, DownloadFailure> {
    let deadline = Instant::now() + timeout;
    let status_line = read_line_with_cancel(reader, cancel, deadline, MAX_HEADER_BYTES)?;
    let status = parse_status_code(&status_line)
        .ok_or_else(|| DownloadFailure::Other("Invalid HTTP response status".into()))?;

    let mut total_header_bytes = status_line.len();
    let mut content_length = None;
    let mut content_disposition = None;
    let mut chunked = false;

    loop {
        let remaining_budget = MAX_HEADER_BYTES.saturating_sub(total_header_bytes);
        if remaining_budget == 0 {
            return Err(DownloadFailure::Other(
                "HTTP response headers too large".into(),
            ));
        }
        let line = read_line_with_cancel(reader, cancel, deadline, remaining_budget)?;
        total_header_bytes += line.len();
        if total_header_bytes > MAX_HEADER_BYTES {
            return Err(DownloadFailure::Other(
                "HTTP response headers too large".into(),
            ));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            let value = value.trim();
            if name.eq_ignore_ascii_case("content-length") {
                if let Ok(parsed) = value.parse::<u64>() {
                    content_length = Some(parsed);
                }
            } else if name.eq_ignore_ascii_case("content-disposition") {
                content_disposition = Some(value.to_owned());
            } else if name.eq_ignore_ascii_case("transfer-encoding")
                && value.to_ascii_lowercase().contains("chunked")
            {
                chunked = true;
            }
        }
    }

    Ok(ResponseHead {
        status,
        content_length,
        content_disposition,
        chunked,
    })
}

fn parse_status_code(status_line: &str) -> Option<u16> {
    let mut parts = status_line.split_whitespace();
    let version = parts.next()?;
    if !version.starts_with("HTTP/1.") {
        return None;
    }
    parts.next()?.parse::<u16>().ok()
}

fn read_line_with_cancel<R: BufRead>(
    reader: &mut R,
    cancel: &AtomicBool,
    deadline: Instant,
    max_len: usize,
) -> Result<String, DownloadFailure> {
    if max_len == 0 {
        return Err(DownloadFailure::Other("HTTP header line too long".into()));
    }
    let mut buf = Vec::new();
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(DownloadFailure::Cancelled);
        }
        if Instant::now() >= deadline {
            return Err(DownloadFailure::Other("Download timed out".into()));
        }
        let available = match reader.fill_buf() {
            Ok(slice) => slice,
            Err(error) if is_timeout_error(&error) => continue,
            Err(error) => {
                if cancel.load(Ordering::SeqCst) {
                    return Err(DownloadFailure::Cancelled);
                }
                return Err(DownloadFailure::Other(format!(
                    "Download read failed: {error}"
                )));
            }
        };
        if available.is_empty() {
            if cancel.load(Ordering::SeqCst) {
                return Err(DownloadFailure::Cancelled);
            }
            if buf.is_empty() {
                return Err(DownloadFailure::Other(
                    "Connection closed unexpectedly".into(),
                ));
            }
            break;
        }
        if let Some(newline_pos) = available.iter().position(|&byte| byte == b'\n') {
            let take = newline_pos + 1;
            if buf.len().saturating_add(take) > max_len {
                return Err(DownloadFailure::Other("HTTP header line too long".into()));
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            break;
        }
        let take = available.len();
        if buf.len().saturating_add(take) > max_len {
            return Err(DownloadFailure::Other("HTTP header line too long".into()));
        }
        buf.extend_from_slice(available);
        reader.consume(take);
    }
    String::from_utf8(buf).map_err(|_| DownloadFailure::Other("Malformed HTTP header".into()))
}

fn read_error_snippet<R: Read>(reader: &mut R, cancel: &AtomicBool) -> String {
    let mut buf = [0u8; MAX_ERROR_BODY_BYTES];
    if cancel.load(Ordering::SeqCst) {
        return String::new();
    }
    match reader.read(&mut buf) {
        Ok(n) if n > 0 => String::from_utf8_lossy(&buf[..n]).trim().to_owned(),
        _ => String::new(),
    }
}

fn stream_plain_body<R: Read, W: Write, F: FnMut(u64)>(
    reader: &mut R,
    writer: &mut W,
    expected: Option<u64>,
    cancel: &AtomicBool,
    mut on_bytes: F,
) -> Result<u64, DownloadFailure> {
    let mut buf = vec![0u8; STREAM_BUFFER_BYTES];
    let mut downloaded: u64 = 0;
    let mut last_activity = Instant::now();

    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(DownloadFailure::Cancelled);
        }
        if let Some(total) = expected
            && downloaded >= total
        {
            break;
        }
        let max_read = match expected {
            Some(total) => {
                usize::try_from((total - downloaded).min(buf.len() as u64)).unwrap_or(buf.len())
            }
            None => buf.len(),
        };
        match reader.read(&mut buf[..max_read]) {
            Ok(0) => {
                if cancel.load(Ordering::SeqCst) {
                    return Err(DownloadFailure::Cancelled);
                }
                break;
            }
            Ok(n) => {
                last_activity = Instant::now();
                writer.write_all(&buf[..n]).map_err(|error| {
                    DownloadFailure::Other(format!("Could not write file: {error}"))
                })?;
                downloaded += n as u64;
                on_bytes(n as u64);
            }
            Err(error) if is_timeout_error(&error) => {
                if last_activity.elapsed() >= STREAM_IDLE_TIMEOUT {
                    return Err(DownloadFailure::Other(
                        "Download stalled and timed out".into(),
                    ));
                }
            }
            Err(error) => {
                if cancel.load(Ordering::SeqCst) {
                    return Err(DownloadFailure::Cancelled);
                }
                return Err(DownloadFailure::Other(format!(
                    "Download interrupted: {error}"
                )));
            }
        }
    }

    Ok(downloaded)
}

fn stream_chunked_body<R: BufRead, W: Write, F: FnMut(u64)>(
    reader: &mut R,
    writer: &mut W,
    cancel: &AtomicBool,
    mut on_bytes: F,
) -> Result<u64, DownloadFailure> {
    let mut buf = vec![0u8; STREAM_BUFFER_BYTES];
    let mut downloaded: u64 = 0;

    loop {
        let size_line =
            read_line_with_cancel(reader, cancel, Instant::now() + STREAM_IDLE_TIMEOUT, 1024)?;
        if !size_line.ends_with("\r\n") {
            return Err(DownloadFailure::Other(
                "Malformed chunked download stream: missing chunk size CRLF".into(),
            ));
        }
        let hex = size_line.trim().split(';').next().unwrap_or("").trim();
        let mut remaining = u64::from_str_radix(hex, 16)
            .map_err(|_| DownloadFailure::Other("Malformed chunked download stream".into()))?;
        if remaining == 0 {
            // Drain trailer lines until blank CRLF line.
            loop {
                let trailer = read_line_with_cancel(
                    reader,
                    cancel,
                    Instant::now() + STREAM_IDLE_TIMEOUT,
                    4096,
                )?;
                if !trailer.ends_with("\r\n") {
                    return Err(DownloadFailure::Other(
                        "Malformed chunked download stream: invalid trailer terminator".into(),
                    ));
                }
                if trailer == "\r\n" {
                    break;
                }
            }
            break;
        }

        let mut last_activity = Instant::now();
        while remaining > 0 {
            if cancel.load(Ordering::SeqCst) {
                return Err(DownloadFailure::Cancelled);
            }
            let to_read = usize::try_from(remaining.min(buf.len() as u64)).unwrap_or(buf.len());
            match reader.read(&mut buf[..to_read]) {
                Ok(0) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(DownloadFailure::Cancelled);
                    }
                    return Err(DownloadFailure::Other("Download stream truncated".into()));
                }
                Ok(n) => {
                    last_activity = Instant::now();
                    writer.write_all(&buf[..n]).map_err(|error| {
                        DownloadFailure::Other(format!("Could not write file: {error}"))
                    })?;
                    remaining -= n as u64;
                    downloaded += n as u64;
                    on_bytes(n as u64);
                }
                Err(error) if is_timeout_error(&error) => {
                    if last_activity.elapsed() >= STREAM_IDLE_TIMEOUT {
                        return Err(DownloadFailure::Other(
                            "Download stalled and timed out".into(),
                        ));
                    }
                }
                Err(error) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(DownloadFailure::Cancelled);
                    }
                    return Err(DownloadFailure::Other(format!(
                        "Download interrupted: {error}"
                    )));
                }
            }
        }
        // Strictly validate the trailing CRLF after each chunk payload.
        let crlf = read_line_with_cancel(reader, cancel, Instant::now() + STREAM_IDLE_TIMEOUT, 2)?;
        if crlf != "\r\n" {
            return Err(DownloadFailure::Other(
                "Malformed chunked download stream: missing chunk terminator CRLF".into(),
            ));
        }
    }

    Ok(downloaded)
}

fn is_timeout_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
    )
}

struct ProgressReporter<'a> {
    id: &'a str,
    file_name: &'a str,
    total_bytes: Option<u64>,
    downloaded: u64,
    last_emit_at: Instant,
    last_emit_bytes: u64,
}

impl<'a> ProgressReporter<'a> {
    fn new(id: &'a str, file_name: &'a str, total_bytes: Option<u64>) -> Self {
        Self {
            id,
            file_name,
            total_bytes,
            downloaded: 0,
            last_emit_at: Instant::now(),
            last_emit_bytes: 0,
        }
    }

    fn record<F: Fn(NativeDownloadEvent)>(&mut self, delta: u64, emit: &F) {
        self.downloaded += delta;
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_emit_at);
        let bytes_since = self.downloaded.saturating_sub(self.last_emit_bytes);
        if elapsed < PROGRESS_EMIT_INTERVAL && bytes_since < PROGRESS_EMIT_MIN_BYTES {
            return;
        }
        let secs = elapsed.as_secs_f64();
        let speed = if secs > 0.0 {
            Some(bytes_since as f64 / secs)
        } else {
            None
        };
        self.last_emit_at = now;
        self.last_emit_bytes = self.downloaded;
        emit(NativeDownloadEvent {
            id: self.id.to_owned(),
            phase: "downloading",
            file_name: Some(self.file_name.to_owned()),
            downloaded_bytes: Some(self.downloaded),
            total_bytes: self.total_bytes,
            speed_bytes_per_sec: speed,
            saved_path: None,
            error: None,
            http_status: None,
        });
    }
}

fn create_part_file(dir: &Path, id: &str) -> io::Result<(PathBuf, File)> {
    let safe_id: String = id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .take(48)
        .collect();
    let prefix = if safe_id.is_empty() { "item" } else { &safe_id };
    for attempt in 0u32..1000 {
        let name = if attempt == 0 {
            format!(".codexhost-{prefix}.part")
        } else {
            format!(".codexhost-{prefix}-{attempt}.part")
        };
        let path = dir.join(name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate unique temporary download file",
    ))
}

fn should_emit_download_event(
    page: &Page,
    home_login: Option<&Url>,
    current_url: Option<&Url>,
) -> bool {
    if !matches!(page, Page::Web) {
        return false;
    }
    let (Some(home), Some(current)) = (home_login, current_url) else {
        return false;
    };
    crate::navigation::is_live_web_document(current, home)
}

fn emit_download_event(app: &AppHandle, event: &NativeDownloadEvent) {
    let Ok(json) = serde_json::to_string(event) else {
        return;
    };
    let script = format!("window.__codexhostDispatchDownloadEvent?.({json});");
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(webview) = app_handle.get_webview(MAIN) else {
            return;
        };
        let current_url = webview.url().ok();
        let allowed = app_handle.try_state::<Shell>().is_some_and(|shell| {
            let view = shell.view.lock().unwrap();
            should_emit_download_event(&view.page, view.home_login.as_ref(), current_url.as_ref())
        });
        if allowed {
            let _ = webview.eval(&script);
        }
    });
}

/// Parses a filename from an HTTP `Content-Disposition` header, preferring RFC 5987
/// `filename*=UTF-8''...` and stripping any directory traversal or control characters.
pub(crate) fn parse_content_disposition_filename(header: &str) -> Option<String> {
    let mut star_value = None;
    let mut plain_value = None;

    for part in header.split(';').skip(1) {
        let Some((raw_key, raw_val)) = part.split_once('=') else {
            continue;
        };
        let key = raw_key.trim();
        let val = raw_val.trim();
        if key.eq_ignore_ascii_case("filename*") {
            let stripped = val.trim_matches('"');
            let encoded = stripped
                .strip_prefix("UTF-8''")
                .or_else(|| stripped.strip_prefix("utf-8''"))
                .or_else(|| stripped.split_once("''").map(|(_, rest)| rest))
                .unwrap_or(stripped);
            if let Some(decoded) = decode_url_basename(encoded)
                && let Some(clean) = sanitize_filename(&decoded)
            {
                star_value = Some(clean);
            }
        } else if key.eq_ignore_ascii_case("filename") {
            let unquoted = val.trim_matches('"').replace("\\\"", "\"");
            if let Some(clean) = sanitize_filename(&unquoted) {
                plain_value = Some(clean);
            }
        }
    }

    star_value.or(plain_value)
}

fn sanitize_filename(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '\0')
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Reject traversal or directory components rather than guessing on nested paths.
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains(':') {
        return None;
    }
    validated_name(trimmed).map(str::to_owned)
}

/// Handles fallback downloads requested directly by WebView `<a download>` links
/// (for example Mermaid PNG `blob:` exports or large-file browser handoffs).
pub(crate) fn handler(webview: Webview, event: DownloadEvent<'_>) -> bool {
    let app = webview.app_handle().clone();
    match event {
        DownloadEvent::Requested { url, destination } => {
            match target_path(&webview, &url, destination) {
                Some(path) => {
                    if let Some(shell) = app.try_state::<Shell>() {
                        shell
                            .downloads
                            .record_fallback_requested(&url, path.clone());
                    }
                    *destination = path;
                    true
                }
                None => {
                    // Don't log the URL: it can carry tokens or credentials.
                    eprintln!("CodexHost: rejected download request");
                    false
                }
            }
        }
        DownloadEvent::Finished { url, path, success } => {
            if let Some(shell) = app.try_state::<Shell>() {
                let recorded = shell.downloads.take_fallback_requested(&url);
                let final_path = path.or(recorded);
                let event_id = shell.downloads.next_fallback_event_id();
                if success {
                    let file_name = final_path
                        .as_ref()
                        .and_then(|p| p.file_name())
                        .and_then(|n| n.to_str())
                        .map(str::to_owned);
                    let saved_path_str = final_path
                        .as_ref()
                        .map(|p| p.to_string_lossy().into_owned());
                    let file_size = final_path
                        .as_ref()
                        .and_then(|p| fs::metadata(p).ok())
                        .map(|m| m.len());
                    if let Some(saved) = final_path {
                        shell.downloads.record_completed(event_id.clone(), saved);
                    }
                    emit_download_event(
                        &app,
                        &NativeDownloadEvent {
                            id: event_id,
                            phase: "completed",
                            file_name,
                            downloaded_bytes: file_size,
                            total_bytes: file_size,
                            speed_bytes_per_sec: None,
                            saved_path: saved_path_str,
                            error: None,
                            http_status: None,
                        },
                    );
                } else {
                    eprintln!("CodexHost: download failed");
                    emit_download_event(
                        &app,
                        &NativeDownloadEvent {
                            id: event_id,
                            phase: "failed",
                            file_name: final_path
                                .as_ref()
                                .and_then(|p| p.file_name())
                                .and_then(|n| n.to_str())
                                .map(str::to_owned),
                            downloaded_bytes: None,
                            total_bytes: None,
                            speed_bytes_per_sec: None,
                            saved_path: None,
                            error: Some("Download failed".into()),
                            http_status: None,
                        },
                    );
                }
            } else if !success {
                eprintln!("CodexHost: download failed");
            }
            true
        }
        _ => true,
    }
}

/// Picks the user download directory (falling back to home), preferring the
/// sanitized suggested destination name and deduplicating against existing
/// files with a numeric suffix.
fn target_path(webview: &Webview, url: &Url, destination: &Path) -> Option<PathBuf> {
    let app = webview.app_handle();
    let current_url = webview.url().ok()?;
    let shell = app.state::<Shell>();
    let view = shell.view.lock().ok()?;
    if !allows_download(
        view.page_for_window(webview.label()),
        view.home_login.as_ref(),
        view.origin_for_window(webview.label()),
        &current_url,
        url,
    ) {
        return None;
    }
    drop(view);

    let resolver = app.path();
    let home = resolver.home_dir().ok()?;
    let dir = select_download_dir(resolver.download_dir().ok(), home);
    let name = download_name(destination, url)?;
    unique_path(&dir, &name)
}

/// Prefer Tauri's platform download directory when it exists or can be
/// created; otherwise keep the previous home-directory fallback.
fn select_download_dir(preferred: Option<PathBuf>, fallback: PathBuf) -> PathBuf {
    if let Some(dir) = preferred
        && (dir.is_dir() || std::fs::create_dir_all(&dir).is_ok())
    {
        return dir;
    }
    fallback
}

/// Prefers a sanitized `destination.file_name()` (Content-Disposition or
/// `<a download>`). Falls back to a decoded URL basename only when that name
/// is missing.
fn download_name(destination: &Path, url: &Url) -> Option<String> {
    match destination.file_name().and_then(|value| value.to_str()) {
        Some(name) => validated_name(name).map(str::to_owned),
        None => suggested_name(url)
            .as_deref()
            .and_then(validated_name)
            .map(str::to_owned),
    }
}

fn suggested_name(url: &Url) -> Option<String> {
    // `Url::path()` already excludes the query string, so the last path
    // segment is the bare filename (no `?`/`&` suffix handling needed).
    let raw = url
        .path()
        .rsplit('/')
        .next()
        .filter(|value| !value.is_empty())?;
    decode_url_basename(raw)
}

fn decode_url_basename(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                index += 3;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(out).ok().filter(|name| !name.is_empty())
}

/// Only accepts a plain relative filename: a single `Component::Normal`, no
/// separators, dot-segments, or Windows drive prefixes (`C:report.txt` would
/// otherwise make `dir.join()` drop the download directory).
fn validated_name(name: &str) -> Option<&str> {
    let path = Path::new(name);
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Some(name),
        _ => None,
    }
}

fn candidate_path(dir: &Path, name: &str, counter: u32) -> Option<PathBuf> {
    let stem = dir.join(name);
    let candidate = if counter == 0 {
        stem
    } else {
        let extension = stem.extension().map(|value| value.to_owned());
        let base = stem.with_extension("");
        let suffix = extension
            .as_ref()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        let dotted = if suffix.is_empty() {
            String::new()
        } else {
            format!(".{suffix}")
        };
        dir.join(format!(
            "{} ({counter}){dotted}",
            base.file_name()?.to_string_lossy()
        ))
    };
    candidate.is_absolute().then_some(candidate)
}

fn is_hard_link_unsupported(error: &io::Error) -> bool {
    if matches!(
        error.kind(),
        io::ErrorKind::Unsupported | io::ErrorKind::CrossesDevices
    ) {
        return true;
    }
    #[cfg(unix)]
    {
        if let Some(code) = error.raw_os_error() {
            // EXDEV (18), ENOSYS, EOPNOTSUPP / ENOTSUP, EPERM / EACCES on link-restricted filesystems.
            return matches!(
                code,
                libc_const::EXDEV | libc_const::EPERM | libc_const::EOPNOTSUPP | libc_const::ENOSYS
            );
        }
    }
    false
}

#[cfg(unix)]
mod libc_const {
    pub const EPERM: i32 = 1;
    pub const EXDEV: i32 = 18;
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    ))]
    pub const EOPNOTSUPP: i32 = 45;
    #[cfg(target_os = "linux")]
    pub const EOPNOTSUPP: i32 = 95;
    #[cfg(not(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "linux"
    )))]
    pub const EOPNOTSUPP: i32 = 95;
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    ))]
    pub const ENOSYS: i32 = 78;
    #[cfg(target_os = "linux")]
    pub const ENOSYS: i32 = 38;
    #[cfg(not(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "linux"
    )))]
    pub const ENOSYS: i32 = 38;
}

/// Atomically commits `part_path` into `dir` under `file_name` (or a numbered
/// `name (n).ext` suffix) without ever overwriting an existing destination file.
fn commit_part_file_without_overwrite(
    dir: &Path,
    part_path: &Path,
    file_name: &str,
) -> io::Result<PathBuf> {
    const MAX_ATTEMPTS: u32 = 10_000;
    let mut use_exclusive_copy = false;

    for counter in 0..MAX_ATTEMPTS {
        let candidate = candidate_path(dir, file_name, counter)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid download path"))?;
        if !use_exclusive_copy {
            match fs::hard_link(part_path, &candidate) {
                Ok(()) => {
                    let _ = fs::remove_file(part_path);
                    return Ok(candidate);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) if is_hard_link_unsupported(&error) => {
                    use_exclusive_copy = true;
                }
                Err(error) => return Err(error),
            }
        }
        // Fallback for filesystems without hard links (e.g. FAT32/exFAT):
        // reserve destination exclusively with `create_new(true)` so existing files are never overwritten.
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut dest) => {
                let copy_result = (|| -> io::Result<()> {
                    let mut src = File::open(part_path)?;
                    io::copy(&mut src, &mut dest)?;
                    dest.flush()
                })();
                drop(dest);
                if let Err(error) = copy_result {
                    let _ = fs::remove_file(&candidate);
                    return Err(error);
                }
                let _ = fs::remove_file(part_path);
                return Ok(candidate);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }

    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate non-conflicting download filename",
    ))
}

fn unique_path(dir: &Path, name: &str) -> Option<PathBuf> {
    let mut counter = 0u32;
    loop {
        let candidate = candidate_path(dir, name, counter)?;
        if !candidate.exists() {
            return Some(candidate);
        }
        counter = counter.checked_add(1)?;
    }
}

/// A download may write to disk only when the window is on a registered live
/// Web page (local home or active paired remote computer) and the download URL
/// belongs to that exact same origin, or an intentionally allowed same-origin
/// `blob:` / `data:` URL.
fn allows_download(
    page: &Page,
    home_login: Option<&Url>,
    active_origin: Option<&Url>,
    current_url: &Url,
    download_url: &Url,
) -> bool {
    let Some(document_origin) =
        active_download_origin(page, home_login, active_origin, current_url)
    else {
        return false;
    };
    download_url_permitted(document_origin, download_url)
}

fn active_download_origin<'a>(
    page: &Page,
    home_login: Option<&'a Url>,
    active_origin: Option<&'a Url>,
    current_url: &Url,
) -> Option<&'a Url> {
    if !matches!(page, Page::Web) {
        return None;
    }
    if let Some(active) = active_origin
        && crate::navigation::is_live_web_document(current_url, active)
    {
        return Some(active);
    }
    if let Some(home) = home_login
        && crate::navigation::is_live_web_document(current_url, home)
    {
        return Some(home);
    }
    None
}

fn download_url_permitted(login: &Url, download_url: &Url) -> bool {
    if !download_url.username().is_empty() || download_url.password().is_some() {
        return false;
    }
    match download_url.scheme() {
        "http" | "https" => crate::navigation::is_same_web_origin(download_url, login),
        "blob" => crate::navigation::is_same_web_blob(download_url, login),
        // `data:` has an opaque origin; allow only after the window itself
        // has already been confirmed as the live Web origin.
        "data" => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;

    use super::*;
    use crate::{Page, Status};

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    fn login() -> Url {
        url("http://127.0.0.1:4400/?token=fixture")
    }

    fn live_page() -> Url {
        url("http://127.0.0.1:4400/workspace")
    }

    #[test]
    fn prefers_destination_filename_over_url_basename() {
        let workspace = url("http://127.0.0.1:4400/api/workspace-file/download?id=1");
        assert_eq!(
            download_name(Path::new("/tmp/notes.pdf"), &workspace).as_deref(),
            Some("notes.pdf")
        );
        let blob = url("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        assert_eq!(
            download_name(Path::new("/tmp/screenshot.png"), &blob).as_deref(),
            Some("screenshot.png")
        );
    }

    #[test]
    fn falls_back_to_decoded_url_basename_when_destination_name_is_missing() {
        let named = url("http://127.0.0.1:4400/files/report%20final.txt");
        assert_eq!(
            download_name(Path::new(""), &named).as_deref(),
            Some("report final.txt")
        );
        assert_eq!(
            download_name(Path::new("/"), &named).as_deref(),
            Some("report final.txt")
        );
    }

    #[test]
    fn rejects_path_traversal_and_invalid_filenames() {
        assert_eq!(validated_name("report.txt"), Some("report.txt"));
        assert_eq!(validated_name("screenshot.png"), Some("screenshot.png"));
        assert_eq!(validated_name("../secret.txt"), None);
        assert_eq!(validated_name("foo/bar.txt"), None);
        assert_eq!(validated_name("/etc/passwd"), None);
        assert_eq!(validated_name("."), None);
        assert_eq!(validated_name(".."), None);
        assert_eq!(validated_name(""), None);
        #[cfg(windows)]
        {
            assert_eq!(validated_name("..\\secret.txt"), None);
            assert_eq!(validated_name("C:report.txt"), None);
        }

        let fallback = url("http://127.0.0.1:4400/files/ok.txt");
        assert_eq!(
            download_name(Path::new("../secret.txt"), &fallback).as_deref(),
            Some("secret.txt")
        );
        assert_eq!(
            download_name(
                Path::new(""),
                &url("http://127.0.0.1:4400/files/..%2fsecret.txt")
            ),
            None
        );
    }

    #[test]
    fn parses_rfc5987_content_disposition_and_rejects_traversal() {
        assert_eq!(
            parse_content_disposition_filename(
                "attachment; filename=\"download.pdf\"; filename*=UTF-8''%E6%B5%8B%E8%AF%95%20%E6%8A%A5%E5%91%8A.pdf"
            )
            .as_deref(),
            Some("测试 报告.pdf")
        );
        assert_eq!(
            parse_content_disposition_filename("attachment; filename=\"archive.tar.gz\"")
                .as_deref(),
            Some("archive.tar.gz")
        );
        assert_eq!(
            parse_content_disposition_filename(
                "attachment; filename=\"../evil.txt\"; filename*=UTF-8''..%2Fevil.txt"
            ),
            None
        );
        assert_eq!(
            parse_content_disposition_filename("attachment; filename=\"C:secret.txt\""),
            None
        );
    }

    #[test]
    fn suffixes_duplicate_filenames_in_the_download_directory() {
        let dir = tempfile::tempdir().unwrap();
        let first = unique_path(dir.path(), "report.txt").unwrap();
        assert_eq!(first, dir.path().join("report.txt"));
        std::fs::write(&first, b"one").unwrap();
        let second = unique_path(dir.path(), "report.txt").unwrap();
        assert_eq!(second, dir.path().join("report (1).txt"));
        std::fs::write(&second, b"two").unwrap();
        assert_eq!(
            unique_path(dir.path(), "report.txt").unwrap(),
            dir.path().join("report (2).txt")
        );

        let plain = unique_path(dir.path(), "notes").unwrap();
        assert_eq!(plain, dir.path().join("notes"));
        std::fs::write(&plain, b"plain").unwrap();
        assert_eq!(
            unique_path(dir.path(), "notes").unwrap(),
            dir.path().join("notes (1)")
        );

        assert_eq!(unique_path(Path::new("relative-dir"), "report.txt"), None);
    }

    #[test]
    fn allows_same_origin_http_and_same_origin_blob_or_data() {
        let login = login();
        let current = live_page();
        assert!(allows_download(
            &Page::Web,
            Some(&login),
            None,
            &current,
            &url("http://127.0.0.1:4400/api/workspace-file/download?id=1"),
        ));
        assert!(allows_download(
            &Page::Web,
            Some(&login),
            None,
            &current,
            &url("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
        ));
        assert!(allows_download(
            &Page::Web,
            Some(&login),
            None,
            &current,
            &url("data:image/png;base64,abcd"),
        ));
    }

    #[test]
    fn allows_same_origin_downloads_from_registered_remote_computer_and_blocks_cross_origin() {
        let home = login();
        for (remote_origin, current_page, same_download, same_blob) in [
            (
                "https://mac.example.com/",
                "https://mac.example.com/?session=1",
                "https://mac.example.com/api/workspace-file/download?id=1",
                "blob:https://mac.example.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            ),
            (
                "http://192.168.1.50:4400/",
                "http://192.168.1.50:4400/",
                "http://192.168.1.50:4400/api/workspace-file/download?id=2",
                "blob:http://192.168.1.50:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            ),
            (
                "http://127.0.0.1:54321/",
                "http://127.0.0.1:54321/",
                "http://127.0.0.1:54321/api/workspace-file/download?id=3",
                "blob:http://127.0.0.1:54321/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            ),
            (
                "https://app.chost.dev/",
                "https://app.chost.dev/",
                "https://app.chost.dev/api/workspace-file/download?id=4",
                "blob:https://app.chost.dev/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            ),
        ] {
            let active = url(remote_origin);
            let current = url(current_page);
            assert!(
                allows_download(
                    &Page::Web,
                    Some(&home),
                    Some(&active),
                    &current,
                    &url(same_download)
                ),
                "{remote_origin} http download"
            );
            assert!(
                allows_download(
                    &Page::Web,
                    Some(&home),
                    Some(&active),
                    &current,
                    &url(same_blob)
                ),
                "{remote_origin} blob download"
            );
            assert!(
                allows_download(
                    &Page::Web,
                    Some(&home),
                    Some(&active),
                    &current,
                    &url("data:image/png;base64,abcd")
                ),
                "{remote_origin} data download"
            );
            // Remote page must never trigger downloads from local home or third-party origins.
            assert!(
                !allows_download(
                    &Page::Web,
                    Some(&home),
                    Some(&active),
                    &current,
                    &url("http://127.0.0.1:4400/api/workspace-file/download?id=home")
                ),
                "{remote_origin} must not download from home"
            );
            assert!(
                !allows_download(
                    &Page::Web,
                    Some(&home),
                    Some(&active),
                    &current,
                    &url("https://evil.example.com/file.bin")
                ),
                "{remote_origin} must not download from third-party"
            );
            // Unregistered remote page (active_origin cleared) must be rejected.
            assert!(
                !allows_download(&Page::Web, Some(&home), None, &current, &url(same_download)),
                "{remote_origin} must require active_origin registration"
            );
        }
    }

    #[test]
    fn emits_local_download_events_only_to_the_local_home_document() {
        let home = login();
        assert!(should_emit_download_event(
            &Page::Web,
            Some(&home),
            Some(&url("http://127.0.0.1:4400/?session=1"))
        ));
        assert!(!should_emit_download_event(
            &Page::Web,
            Some(&home),
            Some(&url("http://127.0.0.1:54321/"))
        ));
        assert!(!should_emit_download_event(
            &Page::Web,
            Some(&home),
            Some(&url("https://mac.example.com/"))
        ));
        assert!(!should_emit_download_event(
            &Page::Loading(Status::Starting, None),
            Some(&home),
            Some(&url("http://127.0.0.1:4400/"))
        ));
        assert!(!should_emit_download_event(&Page::Web, Some(&home), None));
    }

    #[test]
    fn rejects_downloads_unless_the_window_is_on_the_live_web_origin() {
        let login = login();
        let current = live_page();
        let download = url("http://127.0.0.1:4400/api/workspace-file/download?id=1");
        assert!(!allows_download(
            &Page::Onboarding,
            Some(&login),
            None,
            &current,
            &download
        ));
        assert!(!allows_download(
            &Page::Dormant,
            Some(&login),
            None,
            &current,
            &download
        ));
        assert!(!allows_download(
            &Page::Loading(Status::Starting, None),
            Some(&login),
            None,
            &current,
            &download
        ));
        assert!(!allows_download(
            &Page::Web,
            None,
            None,
            &current,
            &download
        ));
        assert!(!allows_download(
            &Page::Web,
            Some(&login),
            None,
            &url("http://127.0.0.1:4401/workspace"),
            &download
        ));
        assert!(!allows_download(
            &Page::Web,
            Some(&login),
            None,
            &url("tauri://localhost/loading.html"),
            &download
        ));
        assert!(!allows_download(
            &Page::Web,
            Some(&login),
            None,
            &url("http://user@127.0.0.1:4400/workspace"),
            &download
        ));
        assert!(!allows_download(
            &Page::Web,
            Some(&login),
            None,
            &url("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
            &download
        ));
    }

    #[test]
    fn rejects_external_http_https_and_file_download_urls() {
        let login = login();
        let current = live_page();
        for download in [
            "https://example.com/malware.exe",
            "http://127.0.0.1:4401/file.bin",
            "http://localhost:4400/file.bin",
            "https://127.0.0.1:4400/file.bin",
            "file:///etc/passwd",
            "blob:https://example.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "blob:http://user@127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "http://user@127.0.0.1:4400/file.bin",
        ] {
            assert!(
                !allows_download(&Page::Web, Some(&login), None, &current, &url(download)),
                "{download}"
            );
        }
    }

    #[test]
    fn rejects_non_loopback_endpoints_for_native_streaming() {
        assert!(
            LoopbackEndpoint::from_login_url(&url("http://example.com:4400/?token=abc")).is_err()
        );
        assert!(
            LoopbackEndpoint::from_login_url(&url("https://127.0.0.1:4400/?token=abc")).is_err()
        );
        assert!(LoopbackEndpoint::from_login_url(&url("http://127.0.0.1:4400/")).is_err());
        assert!(LoopbackEndpoint::from_login_url(&url("http://127.0.0.1:4400/?token=abc")).is_ok());
    }

    #[test]
    fn uses_preferred_download_dir_when_available_and_falls_back_to_home() {
        let home = tempfile::tempdir().unwrap();
        let downloads = tempfile::tempdir().unwrap();
        assert_eq!(
            select_download_dir(Some(downloads.path().to_owned()), home.path().to_owned()),
            downloads.path()
        );
        assert_eq!(
            select_download_dir(None, home.path().to_owned()),
            home.path()
        );

        let missing = home.path().join("Downloads");
        let selected = select_download_dir(Some(missing.clone()), home.path().to_owned());
        assert_eq!(selected, missing);
        assert!(missing.is_dir());
    }

    #[test]
    fn streams_to_part_file_and_atomically_renames_with_rfc5987_name_and_dedup() {
        let payload = vec![b'x'; 300 * 1024];
        let server_payload = payload.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().unwrap();
                let mut req_buf = [0u8; 2048];
                let n = sock.read(&mut req_buf).unwrap();
                let req = String::from_utf8_lossy(&req_buf[..n]);
                assert!(req.contains("Authorization: Bearer secret-tok\r\n"));
                assert!(req.contains("sessionId=s1&path=docs%2Freport.bin"));
                let header = format!(
                    "HTTP/1.1 200 OK\r\n\
                     Content-Type: application/octet-stream\r\n\
                     Content-Disposition: attachment; filename=\"download.bin\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.bin\r\n\
                     Content-Length: {}\r\n\
                     Connection: close\r\n\r\n",
                    server_payload.len()
                );
                sock.write_all(header.as_bytes()).unwrap();
                sock.write_all(&server_payload).unwrap();
                sock.flush().unwrap();
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let downloads = DownloadManager::new();
        let endpoint = LoopbackEndpoint::from_login_url(&url(&format!(
            "http://127.0.0.1:{port}/?token=secret-tok"
        )))
        .unwrap();

        let events = Mutex::new(Vec::new());
        let cancel = AtomicBool::new(false);
        let slot = Mutex::new(None);
        let first = run_streaming_download(
            &endpoint,
            dir.path(),
            &downloads,
            "dl-1",
            "s1",
            "docs/report.bin",
            "report.bin",
            &cancel,
            &slot,
            &|ev| events.lock().unwrap().push(ev),
        )
        .unwrap();

        assert_eq!(first.file_name, "报告.bin");
        assert_eq!(first.downloaded_bytes, payload.len() as u64);
        assert_eq!(first.saved_path, dir.path().join("报告.bin"));
        assert_eq!(fs::read(&first.saved_path).unwrap(), payload);
        assert!(
            events
                .lock()
                .unwrap()
                .iter()
                .any(|ev| ev.phase == "downloading")
        );

        // Second download of the same file deduplicates to `报告 (1).bin` with zero leftover `.part`.
        let second = run_streaming_download(
            &endpoint,
            dir.path(),
            &downloads,
            "dl-2",
            "s1",
            "docs/report.bin",
            "report.bin",
            &cancel,
            &slot,
            &|_| {},
        )
        .unwrap();
        assert_eq!(second.file_name, "报告 (1).bin");
        assert_eq!(second.saved_path, dir.path().join("报告 (1).bin"));
        let entries: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(!entries.iter().any(|name| name.ends_with(".part")));

        server.join().unwrap();
    }

    #[test]
    fn http_error_returns_failure_and_writes_nothing_to_disk() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf);
            sock.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 16\r\nConnection: close\r\n\r\nfile unavailable",
            )
            .unwrap();
            sock.flush().unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let downloads = DownloadManager::new();
        let endpoint =
            LoopbackEndpoint::from_login_url(&url(&format!("http://127.0.0.1:{port}/?token=tok")))
                .unwrap();
        let cancel = AtomicBool::new(false);
        let slot = Mutex::new(None);
        let result = run_streaming_download(
            &endpoint,
            dir.path(),
            &downloads,
            "dl-err",
            "s1",
            "missing.txt",
            "missing.txt",
            &cancel,
            &slot,
            &|_| {},
        );
        assert_eq!(
            result.err(),
            Some(DownloadFailure::Http {
                status: 404,
                message: "file unavailable".into()
            })
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        server.join().unwrap();
    }

    #[test]
    fn cancellation_aborts_in_flight_stream_and_removes_part_file() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf);
            let _ = sock.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\nContent-Disposition: attachment; filename=\"slow.bin\"\r\nConnection: close\r\n\r\n",
            );
            let _ = sock.write_all(&vec![1u8; 16 * 1024]);
            let _ = sock.flush();
            // Hold connection open briefly until client cancels.
            std::thread::sleep(Duration::from_secs(2));
        });

        let dir = tempfile::tempdir().unwrap();
        let downloads = Arc::new(DownloadManager::new());
        let endpoint =
            LoopbackEndpoint::from_login_url(&url(&format!("http://127.0.0.1:{port}/?token=tok")))
                .unwrap();
        let (cancel, slot) = downloads.register_active("dl-cancel").unwrap();
        assert!(downloads.has_active_downloads());
        let cancel_trigger = downloads.clone();
        let canceller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(80));
            assert!(cancel_trigger.cancel("dl-cancel"));
        });

        let result = run_streaming_download(
            &endpoint,
            dir.path(),
            &downloads,
            "dl-cancel",
            "s1",
            "slow.bin",
            "slow.bin",
            &cancel,
            &slot,
            &|_| {},
        );
        downloads.remove_active("dl-cancel");
        assert!(!downloads.has_active_downloads());
        canceller.join().unwrap();
        assert_eq!(result.err(), Some(DownloadFailure::Cancelled));
        // Zero leftover `.part` or final files on disk.
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        let _ = server.join();
    }

    #[test]
    fn commit_part_file_never_overwrites_existing_destinations() {
        let dir = tempfile::tempdir().unwrap();
        let existing_0 = dir.path().join("report.txt");
        let existing_1 = dir.path().join("report (1).txt");
        fs::write(&existing_0, b"original-0").unwrap();
        fs::write(&existing_1, b"original-1").unwrap();

        let (part_path, mut part_file) = create_part_file(dir.path(), "dl-commit").unwrap();
        part_file.write_all(b"new-content").unwrap();
        drop(part_file);

        let committed =
            commit_part_file_without_overwrite(dir.path(), &part_path, "report.txt").unwrap();
        assert_eq!(committed, dir.path().join("report (2).txt"));
        assert_eq!(fs::read(&existing_0).unwrap(), b"original-0");
        assert_eq!(fs::read(&existing_1).unwrap(), b"original-1");
        assert_eq!(fs::read(&committed).unwrap(), b"new-content");
        assert!(!part_path.exists());
    }

    #[test]
    fn read_line_with_cancel_rejects_unbounded_no_newline_stream_immediately() {
        struct InfiniteNoNewlineReader {
            reads: usize,
        }
        impl Read for InfiniteNoNewlineReader {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.reads += 1;
                assert!(
                    self.reads <= 4,
                    "read_line_with_cancel must abort once max_len is exceeded"
                );
                let fill = buf.len().min(64);
                buf[..fill].fill(b'A');
                Ok(fill)
            }
        }

        let mut reader = BufReader::with_capacity(64, InfiniteNoNewlineReader { reads: 0 });
        let cancel = AtomicBool::new(false);
        let err = read_line_with_cancel(
            &mut reader,
            &cancel,
            Instant::now() + Duration::from_secs(5),
            100,
        )
        .unwrap_err();
        assert_eq!(
            err,
            DownloadFailure::Other("HTTP header line too long".into())
        );
    }

    #[test]
    fn stream_chunked_body_validates_strict_crlf_terminators() {
        let cancel = AtomicBool::new(false);

        let valid = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        let mut reader = BufReader::new(&valid[..]);
        let mut out = Vec::new();
        let written = stream_chunked_body(&mut reader, &mut out, &cancel, |_| {}).unwrap();
        assert_eq!(written, 11);
        assert_eq!(out, b"hello world");

        let bad_terminator = b"5\r\nhelloXX0\r\n\r\n";
        let mut bad_reader = BufReader::new(&bad_terminator[..]);
        let mut bad_out = Vec::new();
        let err = stream_chunked_body(&mut bad_reader, &mut bad_out, &cancel, |_| {}).unwrap_err();
        assert!(matches!(err, DownloadFailure::Other(_)));

        let lf_only = b"5\r\nhello\n0\r\n\r\n";
        let mut lf_reader = BufReader::new(&lf_only[..]);
        let mut lf_out = Vec::new();
        let lf_err = stream_chunked_body(&mut lf_reader, &mut lf_out, &cancel, |_| {}).unwrap_err();
        assert!(matches!(lf_err, DownloadFailure::Other(_)));
    }

    #[test]
    fn allows_download_uses_session_window_origin_independently_of_main_window() {
        let local = url("http://127.0.0.1:4400/?token=local");
        let remote = url("https://remote.example.test:4443/?session=thread-1");
        let remote_file = url("https://remote.example.test:4443/api/workspace-file/download?id=1");
        let foreign_file = url("https://other.example.test:4443/api/workspace-file/download?id=1");

        // Remote secondary window keeps its own registered origin even when main switched home.
        assert!(allows_download(
            &Page::Web,
            Some(&local),
            Some(&remote),
            &remote,
            &remote_file,
        ));
        assert!(!allows_download(
            &Page::Web,
            Some(&local),
            Some(&remote),
            &remote,
            &foreign_file,
        ));
        // If only main's active_origin (None) were passed, remote download would be rejected.
        assert!(!allows_download(
            &Page::Web,
            Some(&local),
            None,
            &remote,
            &remote_file,
        ));
    }
}
