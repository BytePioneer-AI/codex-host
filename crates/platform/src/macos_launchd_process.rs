//! One-shot detached launchd execution in the current user's macOS Aqua GUI session.
//!
//! Spawning a long-lived process directly as a `launchctl bootstrap gui/{uid}` job
//! from inside a macOS application coalition (for example `Host` started by
//! `CodexHost.app`) still causes `launchd` to attribute that job to the caller's
//! coalition. When the application later exits (such as `stop-for-update` stopping
//! the Desktop Shell), `loginwindow` removes every attributed `launchd` job for
//! that coalition and sends `SIGTERM` to its main PID.
//!
//! Instead, this module bootstraps a short-lived native trampoline helper under
//! `launchd` with `AbandonProcessGroup = true`. The helper runs in a fresh
//! `launchd`-owned coalition, receives the target command over an owner-private
//! Unix socket (avoiding storing caller arguments or environment in a plist),
//! spawns the target in a new POSIX session (`setsid()`), reports its identity,
//! and exits immediately. Before returning, the caller waits for the trampoline
//! to exit and calls `launchctl bootout`, leaving no attributed `launchd` job and
//! a detached target process (`ppid = 1`, `pgid = pid`) in the fresh coalition.
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::macos_native_harness_broker::xml_text;
use crate::{
    CODEX_DESKTOP_MANAGED_ENV, CODEX_SERVICE_OWNER_ENV, PlatformError, ProcessSnapshot,
    configure_detached_service_command, process_identity, process_snapshot,
    terminate_process_instance,
};

pub const DETACHED_GUI_SPAWN_ARGUMENT: &str = "--codexhost-detached-gui-spawn";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
const STARTUP_POLL: Duration = Duration::from_millis(20);
const TERMINATE_GRACE: Duration = Duration::from_secs(2);
const HELPER_UNLOAD_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_LABEL_PREFIX_LEN: usize = 128;
const MAX_REQUEST_BYTES: u64 = 8 * 1024 * 1024;
const MAX_REPLY_BYTES: u64 = 4096;

/// Non-secret baseline variables copied from the caller when not overridden on `Command`.
/// Avoids passing unrelated caller environment secrets to the detached process.
const INHERITED_ENV_ALLOWLIST: &[&str] = &[
    "HOME",
    "TMPDIR",
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "CODEXHOST_DATA_DIR",
    "CODEXHOST_WEB_SERVICE",
    "CODEXHOST_INSTALL_ROOT",
    "CODEXHOST_LAUNCHER_EXECUTABLE",
    "NPM_CONFIG_PREFIX",
    "npm_config_prefix",
    "NPM_CONFIG_CACHE",
    "npm_config_cache",
    "NPM_CONFIG_REGISTRY",
    "npm_config_registry",
    "NPM_CONFIG_@CODEXHOST:REGISTRY",
    "npm_config_@codexhost:registry",
    "NPM_CONFIG_USERCONFIG",
    "npm_config_userconfig",
    "NPM_CONFIG_GLOBALCONFIG",
    "npm_config_globalconfig",
];

const STRIPPED_ENV: &[&str] = &[CODEX_DESKTOP_MANAGED_ENV, CODEX_SERVICE_OWNER_ENV];

#[derive(Serialize, Deserialize)]
struct Request {
    program: Vec<u8>,
    arguments: Vec<Vec<u8>>,
    environment: Vec<(Vec<u8>, Vec<u8>)>,
    directory: Option<Vec<u8>>,
    stdio_log: Option<Vec<u8>>,
}

#[derive(Serialize, Deserialize)]
enum Reply {
    Started {
        pid: u32,
        started_at_micros: u64,
    },
    Exited {
        exit_code: Option<i32>,
        signal: Option<i32>,
    },
    Failed(String),
}

/// A one-shot process detached into a fresh `launchd` coalition in the current
/// user's GUI session. Its trampoline `launchd` job has already been unloaded.
#[derive(Debug)]
pub struct DetachedLaunchdProcess {
    target: String,
    snapshot: ProcessSnapshot,
}

impl DetachedLaunchdProcess {
    #[must_use]
    pub fn pid(&self) -> u32 {
        self.snapshot.id
    }

    #[must_use]
    pub fn snapshot(&self) -> &ProcessSnapshot {
        &self.snapshot
    }

    #[must_use]
    pub fn target(&self) -> &str {
        &self.target
    }

    /// Returns `Ok(None)` while the original process instance is still alive, or
    /// `Ok(Some(summary))` once it has exited.
    pub fn try_exit_status(&self) -> Result<Option<String>, PlatformError> {
        match process_snapshot(self.snapshot.id) {
            Ok(current) if current.started_at_micros == self.snapshot.started_at_micros => Ok(None),
            Ok(_) | Err(PlatformError::NotFound(_)) => Ok(Some(format_launchd_exit(None, None))),
            Err(error) => Err(error),
        }
    }

    /// Terminate the detached process instance.
    pub fn terminate_and_unload(&self) {
        let _ = terminate_process_instance(&self.snapshot, false);
        let deadline = Instant::now() + TERMINATE_GRACE;
        while Instant::now() < deadline {
            match process_snapshot(self.snapshot.id) {
                Ok(current) if current.started_at_micros == self.snapshot.started_at_micros => {
                    thread::sleep(STARTUP_POLL);
                }
                _ => break,
            }
        }
        if let Ok(current) = process_snapshot(self.snapshot.id)
            && current.started_at_micros == self.snapshot.started_at_micros
        {
            let _ = terminate_process_instance(&self.snapshot, true);
        }
    }
}

/// Result of launching a one-shot detached process through macOS `launchd`.
#[derive(Debug)]
pub enum DetachedLaunchdSpawn {
    Running(DetachedLaunchdProcess),
    /// The target ran and exited before startup observation completed.
    /// Its trampoline `launchd` job has already been unloaded.
    Exited {
        exit_code: Option<i32>,
        exit_reason: Option<String>,
    },
}

#[derive(Debug, Default, PartialEq, Eq)]
struct LaunchctlJobObservation {
    pid: Option<u32>,
    runs: Option<u64>,
    state_running: bool,
    state_not_running: bool,
    last_exit_code: Option<i32>,
    last_exit_reason: Option<String>,
}

struct Handoff {
    directory: PathBuf,
    target: String,
    bootstrapped: bool,
}

impl Drop for Handoff {
    fn drop(&mut self) {
        if self.bootstrapped {
            // Wait for the short-lived trampoline helper to exit cleanly (or finish
            // stopping an unacknowledged child) before unloading its launchd job.
            let deadline = Instant::now() + HELPER_UNLOAD_TIMEOUT;
            while Instant::now() < deadline {
                let running = query_launchctl_job(&self.target).is_ok_and(|observation| {
                    observation.pid.is_some() || observation.state_running
                });
                if !running {
                    break;
                }
                thread::sleep(STARTUP_POLL);
            }
            // The trampoline abandons its process group; unloading it removes the
            // attributed launchd job without touching the detached target process.
            bootout_target(&self.target);
        }
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn invalid(message: impl Into<String>) -> PlatformError {
    PlatformError::Invalid(message.into())
}

fn is_valid_xml_text(value: &str) -> bool {
    value
        .chars()
        .all(|ch| matches!(ch, '\t' | '\n' | '\r') || ch >= '\u{20}')
}

fn write_frame(mut stream: &UnixStream, value: &[u8]) -> Result<(), PlatformError> {
    let length =
        u32::try_from(value.len()).map_err(|_| invalid("detached launchd frame exceeds 4 GiB"))?;
    stream.write_all(&length.to_be_bytes())?;
    stream.write_all(value)?;
    Ok(())
}

fn read_frame(mut stream: &UnixStream, maximum: u64) -> Result<Vec<u8>, PlatformError> {
    let mut size = [0_u8; 4];
    stream.read_exact(&mut size)?;
    let size = u32::from_be_bytes(size) as u64;
    if size > maximum {
        return Err(invalid("detached launchd frame is too large"));
    }
    let mut value = vec![0; size as usize];
    stream.read_exact(&mut value)?;
    Ok(value)
}

fn validate_label_prefix(prefix: &str) -> Result<(), PlatformError> {
    if prefix.is_empty()
        || prefix.len() > MAX_LABEL_PREFIX_LEN
        || !prefix.as_bytes()[0].is_ascii_lowercase()
        || prefix.ends_with('.')
        || !prefix.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'-')
        })
    {
        return Err(invalid(format!(
            "invalid macOS launchd label prefix: {prefix}"
        )));
    }
    Ok(())
}

/// Returns the current user's UID when an active macOS Aqua GUI session is available,
/// or `PlatformError::Unsupported` when running headless / as root / outside a GUI login.
fn gui_session_uid() -> Result<u32, PlatformError> {
    let uid = nix::unistd::Uid::effective().as_raw();
    if uid == 0 {
        return Err(PlatformError::Unsupported(
            "macOS launchd GUI handoff is unavailable for root",
        ));
    }
    let console_uid = fs::metadata("/dev/console")
        .map(|metadata| metadata.uid())
        .ok();
    if console_uid != Some(uid) {
        return Err(PlatformError::Unsupported(
            "no logged-in macOS GUI console session for the current user",
        ));
    }
    let available = Command::new("/bin/launchctl")
        .args(["print", &format!("gui/{uid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    if !available {
        return Err(PlatformError::Unsupported(
            "the current user's macOS launchd GUI domain is unavailable",
        ));
    }
    Ok(uid)
}

fn open_stdio_log(stdio_log: Option<&Path>) -> Option<(File, File)> {
    let path = stdio_log?;
    if !path.is_absolute() {
        return None;
    }
    if let Ok(metadata) = fs::symlink_metadata(path)
        && (!metadata.is_file() || metadata.file_type().is_symlink())
    {
        return None;
    }
    let stderr = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)
        .ok()?;
    let stdout = stderr.try_clone().ok()?;
    Some((stdout, stderr))
}

fn collect_environment(command: &Command) -> Vec<(Vec<u8>, Vec<u8>)> {
    let mut env: BTreeMap<Vec<u8>, Vec<u8>> = BTreeMap::new();
    for &key in INHERITED_ENV_ALLOWLIST {
        if let Some(value) = std::env::var_os(key) {
            env.insert(key.as_bytes().to_vec(), value.as_bytes().to_vec());
        }
    }
    for (key, value) in command.get_envs() {
        let key_bytes = key.as_bytes();
        if STRIPPED_ENV
            .iter()
            .any(|stripped| stripped.as_bytes() == key_bytes)
        {
            env.remove(key_bytes);
            continue;
        }
        match value {
            Some(value) => {
                env.insert(key_bytes.to_vec(), value.as_bytes().to_vec());
            }
            None => {
                env.remove(key_bytes);
            }
        }
    }
    for &stripped in STRIPPED_ENV {
        env.remove(stripped.as_bytes());
    }
    env.into_iter().collect()
}

fn build_plist(label: &str, helper: &Path, socket: &Path) -> Result<String, PlatformError> {
    let helper = helper
        .to_str()
        .filter(|value| is_valid_xml_text(value))
        .ok_or_else(|| invalid("launchd helper path must be valid UTF-8"))?;
    let socket = socket
        .to_str()
        .filter(|value| is_valid_xml_text(value))
        .ok_or_else(|| invalid("launchd socket path must be valid UTF-8"))?;
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<plist version=\"1.0\"><dict>\n\
<key>Label</key><string>{}</string>\n\
<key>ProgramArguments</key><array>\
<string>{}</string>\
<string>{DETACHED_GUI_SPAWN_ARGUMENT}</string>\
<string>{}</string>\
</array>\n\
<key>LimitLoadToSessionType</key><string>Aqua</string>\n\
<key>RunAtLoad</key><true/>\n\
<key>KeepAlive</key><false/>\n\
<key>AbandonProcessGroup</key><true/>\n\
<key>StandardOutPath</key><string>/dev/null</string>\n\
<key>StandardErrorPath</key><string>/dev/null</string>\n\
</dict></plist>\n",
        xml_text(label),
        xml_text(helper),
        xml_text(socket),
    ))
}

fn parse_launchctl_print(stdout: &str) -> LaunchctlJobObservation {
    let mut observation = LaunchctlJobObservation::default();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(raw) = trimmed.strip_prefix("pid = ")
            && let Ok(pid) = raw.trim().parse::<u32>()
            && pid > 0
        {
            observation.pid = Some(pid);
        } else if let Some(raw) = trimmed.strip_prefix("runs = ")
            && let Ok(runs) = raw.trim().parse::<u64>()
        {
            observation.runs = Some(runs);
        } else if trimmed == "state = running" {
            observation.state_running = true;
        } else if trimmed == "state = not running" {
            observation.state_not_running = true;
        } else if let Some(raw) = trimmed.strip_prefix("last exit code = ")
            && let Ok(code) = raw.trim().parse::<i32>()
        {
            observation.last_exit_code = Some(code);
        } else if let Some(raw) = trimmed.strip_prefix("last exit reason = ") {
            let reason = raw.trim();
            if !reason.is_empty() {
                observation.last_exit_reason = Some(reason.to_owned());
            }
        }
    }
    observation
}

fn query_launchctl_job(target: &str) -> Result<LaunchctlJobObservation, PlatformError> {
    let output = Command::new("/bin/launchctl")
        .args(["print", target])
        .stdin(Stdio::null())
        .output()?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(invalid(if detail.is_empty() {
            format!("launchctl print {target} failed with {}", output.status)
        } else {
            format!("launchctl print {target} failed: {detail}")
        }));
    }
    Ok(parse_launchctl_print(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

fn bootout_target(target: &str) {
    let _ = Command::new("/bin/launchctl")
        .args(["bootout", target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub fn format_launchd_exit(exit_code: Option<i32>, exit_reason: Option<&str>) -> String {
    match (exit_code, exit_reason) {
        (Some(code), Some(reason)) => format!("exit status: {code} ({reason})"),
        (Some(code), None) => format!("exit status: {code}"),
        (None, Some(reason)) => format!("exited ({reason})"),
        (None, None) => "exited".to_owned(),
    }
}

fn random_nonce() -> Result<String, PlatformError> {
    let mut random = [0_u8; 8];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn format_early_exit(exit_code: Option<i32>, signal: Option<i32>) -> (Option<i32>, Option<String>) {
    match (exit_code, signal) {
        (Some(code), _) => (Some(code), Some("exited".to_owned())),
        (None, Some(sig)) => (None, Some(format!("signal {sig}"))),
        (None, None) => (None, Some("exited".to_owned())),
    }
}

/// Spawn `command` detached in a fresh `launchd` coalition in the current user's
/// macOS Aqua GUI session, redirecting stdout and stderr to `stdio_log` (or
/// `/dev/null` when absent or unopenable).
///
/// `helper` must invoke [`run_detached_gui_spawn_helper`] when started with
/// `[DETACHED_GUI_SPAWN_ARGUMENT, <socket>]`.
///
/// Returns `Err(PlatformError::Unsupported(_))` when no macOS GUI session is active,
/// allowing callers to fall back to `setsid()`.
pub fn spawn_detached_in_gui_session(
    helper: &Path,
    command: &Command,
    stdio_log: Option<&Path>,
    label_prefix: &str,
) -> Result<DetachedLaunchdSpawn, PlatformError> {
    validate_label_prefix(label_prefix)?;
    let uid = gui_session_uid()?;
    let helper = helper.canonicalize()?;
    let program = Path::new(command.get_program()).canonicalize()?;
    let request = Request {
        program: program.as_os_str().as_bytes().to_vec(),
        arguments: command
            .get_args()
            .map(|arg| arg.as_bytes().to_vec())
            .collect(),
        environment: collect_environment(command),
        directory: command
            .get_current_dir()
            .map(|dir| dir.as_os_str().as_bytes().to_vec()),
        stdio_log: stdio_log.map(|path| path.as_os_str().as_bytes().to_vec()),
    };
    let encoded = serde_json::to_vec(&request).map_err(|error| invalid(error.to_string()))?;
    if encoded.len() as u64 > MAX_REQUEST_BYTES {
        return Err(invalid("detached launchd request is too large"));
    }

    let nonce = random_nonce()?;
    let label = format!("{label_prefix}.{nonce}");
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{label}");
    let directory = std::env::temp_dir().join(format!("ch-ld-{nonce}"));
    DirBuilder::new().mode(0o700).create(&directory)?;
    let mut handoff = Handoff {
        directory,
        target: target.clone(),
        bootstrapped: false,
    };

    let socket = handoff.directory.join("ipc");
    let listener = UnixListener::bind(&socket)?;
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;

    let plist_path = handoff.directory.join("launch.plist");
    let xml = build_plist(&label, &helper, &socket)?;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&plist_path)?
        .write_all(xml.as_bytes())?;

    let mut bootstrap = Command::new("/bin/launchctl")
        .args(["bootstrap", &domain])
        .arg(&plist_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    handoff.bootstrapped = true;

    let deadline = Instant::now() + STARTUP_TIMEOUT;
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(error) => return Err(error.into()),
        }
        if let Some(status) = bootstrap.try_wait()?
            && !status.success()
        {
            handoff.bootstrapped = false;
            return Err(invalid(format!(
                "launchctl bootstrap {domain} failed with {status}"
            )));
        }
        if let Ok(observation) = query_launchctl_job(&handoff.target)
            && observation.runs.is_some_and(|runs| runs > 0)
            && observation.state_not_running
        {
            if let Ok((stream, _)) = listener.accept() {
                break stream;
            }
            let summary = format_launchd_exit(
                observation.last_exit_code,
                observation.last_exit_reason.as_deref(),
            );
            return Err(invalid(format!(
                "macOS launchd detached helper exited before connecting: {summary}"
            )));
        }
        if Instant::now() >= deadline {
            let _ = bootstrap.kill();
            let _ = bootstrap.wait();
            return Err(invalid(
                "macOS launchd detached helper did not connect before timeout",
            ));
        }
        thread::sleep(STARTUP_POLL);
    };

    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(STARTUP_TIMEOUT))?;
    stream.set_write_timeout(Some(STARTUP_TIMEOUT))?;
    write_frame(&stream, &encoded)?;
    let reply: Reply = serde_json::from_slice(&read_frame(&stream, MAX_REPLY_BYTES)?)
        .map_err(|error| invalid(format!("detached launchd launch failed: {error}")))?;

    match reply {
        Reply::Failed(message) => Err(invalid(format!(
            "detached launchd launch failed: {message}"
        ))),
        Reply::Exited { exit_code, signal } => {
            let _ = (&stream).write_all(&[1]);
            let mut finished = [0];
            let _ = (&stream).read(&mut finished);
            drop(stream);
            drop(listener);
            drop(handoff);
            let _ = bootstrap.wait();
            let (exit_code, exit_reason) = format_early_exit(exit_code, signal);
            Ok(DetachedLaunchdSpawn::Exited {
                exit_code,
                exit_reason,
            })
        }
        Reply::Started {
            pid,
            started_at_micros,
        } => {
            let snapshot = match process_snapshot(pid) {
                Ok(snapshot) => {
                    if snapshot.started_at_micros != started_at_micros {
                        return Err(invalid(
                            "detached launchd process identity changed during startup",
                        ));
                    }
                    Some(snapshot)
                }
                Err(PlatformError::NotFound(_)) => None,
                Err(error) => match process_identity(pid) {
                    Ok(identity) if identity.started_at_micros == started_at_micros => None,
                    Err(PlatformError::NotFound(_)) => None,
                    _ => return Err(error),
                },
            };
            (&stream).write_all(&[1])?;
            let mut finished = [0];
            if (&stream).read(&mut finished)? != 0 {
                return Err(invalid(
                    "unexpected data after detached launchd launch acknowledgement",
                ));
            }
            drop(stream);
            drop(listener);
            drop(handoff);
            let _ = bootstrap.wait();

            if let Some(snapshot) = snapshot {
                return Ok(DetachedLaunchdSpawn::Running(DetachedLaunchdProcess {
                    target,
                    snapshot,
                }));
            }
            if let Ok(snapshot) = process_snapshot(pid)
                && snapshot.started_at_micros == started_at_micros
            {
                return Ok(DetachedLaunchdSpawn::Running(DetachedLaunchdProcess {
                    target,
                    snapshot,
                }));
            }
            Ok(DetachedLaunchdSpawn::Exited {
                exit_code: None,
                exit_reason: Some("exited during startup".to_owned()),
            })
        }
    }
}

/// Internal native trampoline helper entry point; the private socket conveys one command.
pub fn run_detached_gui_spawn_helper(socket: &Path) -> Result<(), PlatformError> {
    let uid = gui_session_uid()?;
    let directory = socket
        .parent()
        .ok_or_else(|| invalid("detached launchd handoff directory is missing"))?;
    let metadata = fs::symlink_metadata(directory)?;
    let endpoint = fs::symlink_metadata(socket)?;
    if !metadata.is_dir()
        || metadata.uid() != uid
        || metadata.mode() & 0o077 != 0
        || !endpoint.file_type().is_socket()
        || endpoint.uid() != uid
        || endpoint.mode() & 0o077 != 0
    {
        return Err(invalid(
            "detached launchd handoff must use a current-user private directory and socket",
        ));
    }
    let stream = UnixStream::connect(socket)?;
    stream.set_read_timeout(Some(STARTUP_TIMEOUT))?;
    stream.set_write_timeout(Some(STARTUP_TIMEOUT))?;

    let launched = (|| {
        let encoded = read_frame(&stream, MAX_REQUEST_BYTES)?;
        let request: Request = serde_json::from_slice(&encoded)
            .map_err(|_| invalid("invalid detached launchd request"))?;
        let mut command = Command::new(OsString::from_vec(request.program));
        command
            .args(request.arguments.into_iter().map(OsString::from_vec))
            .env_clear()
            .envs(
                request
                    .environment
                    .into_iter()
                    .map(|(key, value)| (OsString::from_vec(key), OsString::from_vec(value))),
            )
            .stdin(Stdio::null());
        if let Some(directory) = request.directory {
            command.current_dir(OsString::from_vec(directory));
        }
        let stdio_path = request
            .stdio_log
            .map(|bytes| PathBuf::from(OsString::from_vec(bytes)));
        match open_stdio_log(stdio_path.as_deref()) {
            Some((stdout, stderr)) => {
                command
                    .stdout(Stdio::from(stdout))
                    .stderr(Stdio::from(stderr));
            }
            None => {
                command.stdout(Stdio::null()).stderr(Stdio::null());
            }
        }
        configure_detached_service_command(&mut command)?;
        command.spawn().map_err(PlatformError::from)
    })();

    let mut child = match launched {
        Ok(child) => child,
        Err(error) => {
            let reply = Reply::Failed(error.to_string().chars().take(600).collect());
            if let Ok(encoded) = serde_json::to_vec(&reply) {
                let _ = write_frame(&stream, &encoded);
            }
            return Err(error);
        }
    };

    let mut early_exit = false;
    let reply = (|| {
        if let Some(status) = child.try_wait()? {
            early_exit = true;
            let reply = Reply::Exited {
                exit_code: status.code(),
                signal: status.signal(),
            };
            let encoded = serde_json::to_vec(&reply).map_err(|error| invalid(error.to_string()))?;
            write_frame(&stream, &encoded)?;
            let mut acknowledged = [0];
            let _ = (&stream).read_exact(&mut acknowledged);
            return Ok::<_, PlatformError>(());
        }
        let snapshot = match process_snapshot(child.id()) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                if let Some(status) = child.try_wait()? {
                    early_exit = true;
                    let reply = Reply::Exited {
                        exit_code: status.code(),
                        signal: status.signal(),
                    };
                    let encoded =
                        serde_json::to_vec(&reply).map_err(|err| invalid(err.to_string()))?;
                    write_frame(&stream, &encoded)?;
                    let mut acknowledged = [0];
                    let _ = (&stream).read_exact(&mut acknowledged);
                    return Ok(());
                }
                let failed = Reply::Failed(error.to_string().chars().take(600).collect());
                if let Ok(encoded) = serde_json::to_vec(&failed) {
                    let _ = write_frame(&stream, &encoded);
                }
                return Err(error);
            }
        };
        let reply = Reply::Started {
            pid: snapshot.id,
            started_at_micros: snapshot.started_at_micros,
        };
        let encoded = serde_json::to_vec(&reply).map_err(|error| invalid(error.to_string()))?;
        write_frame(&stream, &encoded)?;
        let mut acknowledged = [0];
        (&stream).read_exact(&mut acknowledged)?;
        if acknowledged != [1] {
            return Err(invalid("detached launchd launch was not acknowledged"));
        }
        Ok(())
    })();

    if reply.is_err() && !early_exit {
        if let Ok(snapshot) = process_snapshot(child.id()) {
            let _ = terminate_process_instance(&snapshot, false);
        }
        let deadline = Instant::now() + TERMINATE_GRACE;
        while child.try_wait()?.is_none() && Instant::now() < deadline {
            thread::sleep(STARTUP_POLL);
        }
        if child.try_wait()?.is_none() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    reply
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temporary_directory;

    const HELPER_SOCKET_ENV: &str = "CODEXHOST_TEST_DETACHED_GUI_SPAWN_SOCKET";

    fn create_test_helper_wrapper(dir: &Path, test_name: &str) -> PathBuf {
        let exe = std::env::current_exe().expect("current test executable");
        let wrapper = dir.join("helper-wrapper.sh");
        let script = format!(
            "#!/bin/sh\nset -eu\n[ \"$1\" = '{DETACHED_GUI_SPAWN_ARGUMENT}' ]\nexport {HELPER_SOCKET_ENV}=\"$2\"\nexec '{}' --exact '{test_name}'\n",
            exe.display(),
        );
        fs::write(&wrapper, script).expect("write helper wrapper");
        fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755))
            .expect("chmod helper wrapper");
        wrapper
    }

    #[test]
    fn plist_only_contains_trampoline_helper_socket_and_abandon_process_group() {
        let xml = build_plist(
            "ai.bytepioneer.codexhost.updater.deadbeef",
            Path::new("/Applications/codexhost & co/codexhost"),
            Path::new("/tmp/ch-ld & dir/ipc"),
        )
        .expect("build plist");
        let value = plist::Value::from_reader_xml(xml.as_bytes()).expect("valid plist XML");
        let dict = value.as_dictionary().expect("root dictionary");
        assert!(dict.get("EnvironmentVariables").is_none());
        assert_eq!(
            dict.get("LimitLoadToSessionType")
                .and_then(plist::Value::as_string),
            Some("Aqua")
        );
        assert_eq!(
            dict.get("RunAtLoad").and_then(plist::Value::as_boolean),
            Some(true)
        );
        assert_eq!(
            dict.get("KeepAlive").and_then(plist::Value::as_boolean),
            Some(false)
        );
        assert_eq!(
            dict.get("AbandonProcessGroup")
                .and_then(plist::Value::as_boolean),
            Some(true)
        );
        assert_eq!(
            dict.get("StandardOutPath")
                .and_then(plist::Value::as_string),
            Some("/dev/null")
        );
        assert_eq!(
            dict.get("StandardErrorPath")
                .and_then(plist::Value::as_string),
            Some("/dev/null")
        );
        let args = dict
            .get("ProgramArguments")
            .and_then(plist::Value::as_array)
            .expect("ProgramArguments")
            .iter()
            .filter_map(plist::Value::as_string)
            .collect::<Vec<_>>();
        assert_eq!(
            args,
            [
                "/Applications/codexhost & co/codexhost",
                DETACHED_GUI_SPAWN_ARGUMENT,
                "/tmp/ch-ld & dir/ipc",
            ]
        );
    }

    #[test]
    fn collect_environment_strips_managed_vars_and_keeps_explicit_overrides() {
        let mut command = Command::new("/usr/bin/true");
        command
            .env(CODEX_DESKTOP_MANAGED_ENV, "1")
            .env(CODEX_SERVICE_OWNER_ENV, "launcher")
            .env("HTTPS_PROXY", "http://127.0.0.1:8080")
            .env_remove("PATH");
        let env = collect_environment(&command);
        assert!(
            !env.iter()
                .any(|(key, _)| key.as_slice() == CODEX_DESKTOP_MANAGED_ENV.as_bytes())
        );
        assert!(
            !env.iter()
                .any(|(key, _)| key.as_slice() == CODEX_SERVICE_OWNER_ENV.as_bytes())
        );
        assert!(!env.iter().any(|(key, _)| key.as_slice() == b"PATH"));
        assert!(env.contains(&(b"HTTPS_PROXY".to_vec(), b"http://127.0.0.1:8080".to_vec())));
    }

    #[test]
    fn handoff_frames_are_bounded_and_preserve_non_utf8_bytes() {
        let (mut writer, reader) = UnixStream::pair().unwrap();
        writer.write_all(&u32::MAX.to_be_bytes()).unwrap();
        assert!(
            read_frame(&reader, MAX_REQUEST_BYTES)
                .unwrap_err()
                .to_string()
                .contains("too large")
        );

        let request = Request {
            program: b"/updater".to_vec(),
            arguments: vec![vec![0xff, b' ']],
            environment: vec![(b"VALUE".to_vec(), vec![0xfe])],
            directory: Some(b"/workspace".to_vec()),
            stdio_log: Some(b"/tmp/updater.log".to_vec()),
        };
        let (writer, reader) = UnixStream::pair().unwrap();
        write_frame(&writer, &serde_json::to_vec(&request).unwrap()).unwrap();
        let decoded: Request =
            serde_json::from_slice(&read_frame(&reader, MAX_REQUEST_BYTES).unwrap()).unwrap();
        assert_eq!(decoded.arguments, request.arguments);
        assert_eq!(decoded.environment, request.environment);
        assert_eq!(decoded.stdio_log, request.stdio_log);
    }

    #[test]
    fn parses_launchctl_print_running_and_exited_observations() {
        let xpcproxy = "\
\tstate = xpcproxy
\truns = 1
\tpid = 42423
\tlast exit code = (never exited)
";
        assert_eq!(
            parse_launchctl_print(xpcproxy),
            LaunchctlJobObservation {
                pid: Some(42423),
                runs: Some(1),
                state_running: false,
                state_not_running: false,
                last_exit_code: None,
                last_exit_reason: None,
            }
        );

        let running = "\
\tstate = running
\truns = 1
\tpid = 42424
\tlast exit code = (never exited)
";
        assert_eq!(
            parse_launchctl_print(running),
            LaunchctlJobObservation {
                pid: Some(42424),
                runs: Some(1),
                state_running: true,
                state_not_running: false,
                last_exit_code: None,
                last_exit_reason: None,
            }
        );

        let exited = "\
\tstate = not running
\truns = 1
\tlast exit code = 1
\tlast exit reason = exited
";
        assert_eq!(
            parse_launchctl_print(exited),
            LaunchctlJobObservation {
                pid: None,
                runs: Some(1),
                state_running: false,
                state_not_running: true,
                last_exit_code: Some(1),
                last_exit_reason: Some("exited".to_owned()),
            }
        );
    }

    #[test]
    fn open_stdio_log_creates_0600_log_and_rejects_unopenable_or_symlink_paths() {
        let dir = temporary_directory("codexhost-launchd-stdio");
        let log_path = dir.join("updater.log");
        assert!(open_stdio_log(Some(&log_path)).is_some());
        let mode = fs::metadata(&log_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let symlink_path = dir.join("symlink.log");
        std::os::unix::fs::symlink(&log_path, &symlink_path).unwrap();
        assert!(open_stdio_log(Some(&symlink_path)).is_none());

        let blocked = dir.join("blocked-dir");
        fs::create_dir(&blocked).unwrap();
        assert!(open_stdio_log(Some(&blocked)).is_none());
        assert!(open_stdio_log(Some(Path::new("relative.log"))).is_none());
        assert!(open_stdio_log(None).is_none());

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn spawns_detached_process_in_gui_session_and_unloads_trampoline_job() {
        const TEST_NAME: &str = "macos_launchd_process::tests::spawns_detached_process_in_gui_session_and_unloads_trampoline_job";

        if let Some(socket) = std::env::var_os(HELPER_SOCKET_ENV) {
            run_detached_gui_spawn_helper(Path::new(&socket))
                .expect("run detached GUI spawn helper");
            return;
        }
        if matches!(gui_session_uid(), Err(PlatformError::Unsupported(_))) {
            return;
        }

        let dir = temporary_directory("codexhost-launchd-spawn");
        let helper = create_test_helper_wrapper(&dir, TEST_NAME);
        let log_path = dir.join("updater.log");
        let ready_path = dir.join("ready.txt");
        let script = format!(
            "sleep 0.1; \
             echo \"stdout-ok pid=$$ ppid=$(ps -o ppid= -p $$ | tr -d ' ') pgid=$(ps -o pgid= -p $$ | tr -d ' ')\"; \
             echo \"stderr-ok managed=${{{CODEX_DESKTOP_MANAGED_ENV}:-unset}} proxy=${{HTTPS_PROXY:-unset}}\" >&2; \
             printf 'ready\\n' > '{}'; \
             sleep 15",
            ready_path.display()
        );
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", &script])
            .env(CODEX_DESKTOP_MANAGED_ENV, "1")
            .env(CODEX_SERVICE_OWNER_ENV, "launcher")
            .env("HTTPS_PROXY", "http://127.0.0.1:7890");

        let spawned = spawn_detached_in_gui_session(
            &helper,
            &command,
            Some(&log_path),
            "ai.bytepioneer.codexhost.test-detached",
        )
        .expect("spawn detached launchd process");
        let process = match spawned {
            DetachedLaunchdSpawn::Running(process) => process,
            DetachedLaunchdSpawn::Exited {
                exit_code,
                exit_reason,
            } => panic!(
                "expected running detached process, got early exit: {}",
                format_launchd_exit(exit_code, exit_reason.as_deref())
            ),
        };

        // The trampoline launchd job must already be unloaded when spawn returns,
        // so loginwindow cannot attribute it to the calling application's coalition.
        assert!(
            query_launchctl_job(process.target()).is_err(),
            "trampoline launchd job {} must be unloaded before spawn returns",
            process.target()
        );

        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready_path.is_file() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        let ready = ready_path.is_file();
        let log = fs::read_to_string(&log_path).unwrap_or_default();
        let expected_pid = process.pid();
        assert_eq!(process.try_exit_status().unwrap(), None);
        process.terminate_and_unload();
        assert!(process.try_exit_status().unwrap().is_some());
        let _ = fs::remove_dir_all(&dir);

        assert!(ready, "detached launchd process did not run; log: {log}");
        assert!(
            log.contains(&format!(
                "stdout-ok pid={expected_pid} ppid=1 pgid={expected_pid}"
            )),
            "detached process must be reparented to launchd (ppid=1) and own its process group (pgid=pid): {log}"
        );
        assert!(
            log.contains("stderr-ok managed=unset proxy=http://127.0.0.1:7890"),
            "detached process must strip managed env and preserve proxy env: {log}"
        );
    }

    #[test]
    fn reports_early_exit_status_and_unloads_trampoline_job() {
        const TEST_NAME: &str =
            "macos_launchd_process::tests::reports_early_exit_status_and_unloads_trampoline_job";

        if let Some(socket) = std::env::var_os(HELPER_SOCKET_ENV) {
            run_detached_gui_spawn_helper(Path::new(&socket))
                .expect("run detached GUI spawn helper");
            return;
        }
        if matches!(gui_session_uid(), Err(PlatformError::Unsupported(_))) {
            return;
        }

        let dir = temporary_directory("codexhost-launchd-early-exit");
        let helper = create_test_helper_wrapper(&dir, TEST_NAME);
        let log_path = dir.join("updater.log");
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "echo early-exit-log >&2; exit 42"]);

        let label_prefix = "ai.bytepioneer.codexhost.test-early-exit";
        let spawned =
            spawn_detached_in_gui_session(&helper, &command, Some(&log_path), label_prefix)
                .expect("spawn early-exiting detached process");
        match spawned {
            DetachedLaunchdSpawn::Exited { exit_code, .. } => {
                if let Some(code) = exit_code {
                    assert_eq!(code, 42);
                }
            }
            DetachedLaunchdSpawn::Running(process) => {
                let deadline = Instant::now() + Duration::from_secs(5);
                while process.try_exit_status().unwrap().is_none() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(20));
                }
                assert!(process.try_exit_status().unwrap().is_some());
                assert!(query_launchctl_job(process.target()).is_err());
            }
        }

        let uid = gui_session_uid().unwrap();
        let domain = Command::new("/bin/launchctl")
            .args(["print", &format!("gui/{uid}")])
            .output()
            .unwrap();
        assert!(domain.status.success());
        let listing = String::from_utf8_lossy(&domain.stdout);
        assert!(
            !listing.contains(label_prefix),
            "trampoline launchd job must not remain loaded after early exit"
        );
        let log = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            log.contains("early-exit-log"),
            "early-exiting process output must reach updater.log: {log}"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
