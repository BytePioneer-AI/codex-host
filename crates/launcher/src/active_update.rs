use std::fs;
use std::fs::OpenOptions;
use std::io;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use codexhost_platform::{atomic_replace_file, same_observed_executable_with};
use serde::{Deserialize, Serialize};
use std::thread;
use std::time::{Duration, Instant};

const ACTIVE_UPDATE_LOCK_FILE: &str = "active-update-v1.lock";
const STATUS_FILE: &str = "status-v1.json";
const REQUEST_FILE: &str = "request-v1.json";
const UPDATER_LOG_FILE: &str = "updater.log";
#[cfg(target_os = "macos")]
const UPDATER_LAUNCHD_LABEL_PREFIX: &str = "ai.bytepioneer.codexhost.updater";
#[cfg(not(target_os = "windows"))]
const UPDATER_FILE: &str = "codexhost-updater";
#[cfg(target_os = "windows")]
const UPDATER_FILE: &str = "codexhost-updater.exe";
const MAX_STATE_FILE_BYTES: u64 = 4 * 1024;
#[cfg(target_os = "windows")]
const UPDATER_READY_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(not(target_os = "windows"))]
const UPDATER_READY_TIMEOUT: Duration = Duration::from_secs(10);
const UPDATER_READY_POLL: Duration = Duration::from_millis(20);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActiveUpdateLock {
    owner_pid: u32,
    status_path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateStatusProbe {
    schema_version: u8,
    phase: String,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Deserialize)]
struct UpdateRequestProbe {
    schema_version: u8,
    wait_pid: u32,
    wait_executable: PathBuf,
    status_path: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
struct PendingUpdate {
    lock_path: PathBuf,
    status_path: PathBuf,
    helper_path: PathBuf,
    request_path: PathBuf,
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn read_bounded_regular_file(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(invalid(format!(
            "update state is not a regular file: {}",
            path.display()
        )));
    }
    if metadata.len() > MAX_STATE_FILE_BYTES {
        return Err(invalid(format!(
            "update state exceeds its size limit: {}",
            path.display()
        )));
    }
    fs::read(path).map(Some)
}

fn pending_update_at(
    state_directory: &Path,
    launcher_pid: u32,
    launcher_executable: &Path,
) -> io::Result<Option<(String, PendingUpdate)>> {
    pending_update_at_with(
        state_directory,
        launcher_pid,
        launcher_executable,
        cfg!(target_os = "linux"),
    )
}

fn pending_update_at_with(
    state_directory: &Path,
    launcher_pid: u32,
    launcher_executable: &Path,
    allow_linux_deleted_suffix: bool,
) -> io::Result<Option<(String, PendingUpdate)>> {
    let Some(lock_bytes) =
        read_bounded_regular_file(&state_directory.join(ACTIVE_UPDATE_LOCK_FILE))?
    else {
        return Ok(None);
    };
    let lock = serde_json::from_slice::<ActiveUpdateLock>(&lock_bytes)
        .map_err(|error| invalid(format!("invalid active update lock: {error}")))?;
    if lock.owner_pid == 0 || !lock.status_path.is_absolute() {
        return Err(invalid("active update lock identity is invalid"));
    }
    if lock.status_path.file_name().and_then(|name| name.to_str()) != Some(STATUS_FILE) {
        return Err(invalid("active update status has an unexpected file name"));
    }

    let Some(status_bytes) = read_bounded_regular_file(&lock.status_path)? else {
        return Err(invalid("active update status is missing"));
    };
    let status = serde_json::from_slice::<UpdateStatusProbe>(&status_bytes)
        .map_err(|error| invalid(format!("invalid active update status: {error}")))?;
    if status.schema_version != 1 {
        return Err(invalid("active update status schema is unsupported"));
    }
    match status.phase.as_str() {
        "prepared" | "waiting-for-exit" => {}
        "downloading" | "installing" | "restarting" | "succeeded" | "failed" => return Ok(None),
        _ => return Err(invalid("active update status phase is invalid")),
    }

    let canonical_state = state_directory.canonicalize()?;
    let canonical_status = lock.status_path.canonicalize()?;
    let operation_directory = canonical_status
        .parent()
        .ok_or_else(|| invalid("active update status has no operation directory"))?;
    if operation_directory.parent() != Some(canonical_state.as_path())
        || !operation_directory
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("update-"))
    {
        return Err(invalid(
            "active update status is outside the update state directory",
        ));
    }

    let request_path = operation_directory.join(REQUEST_FILE);
    let Some(request_bytes) = read_bounded_regular_file(&request_path)? else {
        return Ok(None);
    };
    let request = serde_json::from_slice::<UpdateRequestProbe>(&request_bytes)
        .map_err(|error| invalid(format!("invalid active update request: {error}")))?;
    if request.schema_version != 1
        || request.wait_pid == 0
        || request.status_path.canonicalize()? != canonical_status
    {
        return Err(invalid("active update request identity is invalid"));
    }
    if request.wait_pid != launcher_pid
        || !same_observed_executable_with(
            &request.wait_executable,
            launcher_executable,
            allow_linux_deleted_suffix,
        )?
    {
        return Ok(None);
    }

    let helper_path = operation_directory.join(UPDATER_FILE);
    let helper_metadata = fs::symlink_metadata(&helper_path)?;
    if !helper_metadata.is_file() || helper_metadata.file_type().is_symlink() {
        return Err(invalid("active update Helper is not a regular file"));
    }
    Ok(Some((
        status.phase,
        PendingUpdate {
            lock_path: state_directory.join(ACTIVE_UPDATE_LOCK_FILE),
            status_path: canonical_status,
            helper_path: helper_path.canonicalize()?,
            request_path: request_path.canonicalize()?,
        },
    )))
}

fn pending_startable_update_at(
    state_directory: &Path,
    launcher_pid: u32,
    launcher_executable: &Path,
) -> io::Result<Option<PendingUpdate>> {
    match pending_update_at(state_directory, launcher_pid, launcher_executable)? {
        Some((phase, pending)) if phase == "prepared" => Ok(Some(pending)),
        _ => Ok(None),
    }
}

fn waiting_for_launcher_exit_at(
    state_directory: &Path,
    launcher_pid: u32,
    launcher_executable: &Path,
) -> io::Result<bool> {
    Ok(matches!(
        pending_update_at(state_directory, launcher_pid, launcher_executable)?,
        Some((phase, _)) if phase == "waiting-for-exit"
    ))
}

#[cfg(target_os = "linux")]
pub(super) fn update_state_directory() -> io::Result<PathBuf> {
    // Match the Host Runtime's persistent update directory on Linux.
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .map(|home| home.join(".codexhost").join("updates"))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "HOME must be set to an absolute path",
            )
        })
}

#[cfg(not(target_os = "linux"))]
pub(super) fn update_state_directory() -> io::Result<PathBuf> {
    let descriptor = crate::runtime_instance::default_descriptor_path()?;
    descriptor
        .parent()
        .ok_or_else(|| invalid("runtime descriptor has no state directory"))
        .map(|parent| parent.join("updates"))
}

pub(crate) fn update_waiting_for_launcher_exit() -> io::Result<bool> {
    waiting_for_launcher_exit_at(
        &update_state_directory()?,
        std::process::id(),
        &std::env::current_exe()?,
    )
}

fn read_update_status(status_path: &Path) -> io::Result<Option<UpdateStatusProbe>> {
    let Some(status_bytes) = read_bounded_regular_file(status_path)? else {
        return Ok(None);
    };
    let status = serde_json::from_slice::<UpdateStatusProbe>(&status_bytes)
        .map_err(|error| invalid(format!("invalid active update status: {error}")))?;
    if status.schema_version != 1 {
        return Err(invalid("active update status schema is unsupported"));
    }
    Ok(Some(status))
}

fn evaluate_updater_status(status: Option<UpdateStatusProbe>, service: bool) -> io::Result<bool> {
    let Some(status) = status else {
        return Ok(false);
    };
    match status.phase.as_str() {
        "waiting-for-exit" => Ok(true),
        "installing" | "restarting" | "succeeded" if service => Ok(true),
        "prepared" => Ok(false),
        "failed" => {
            let message = status
                .error
                .as_deref()
                .map(str::trim)
                .filter(|message| !message.is_empty())
                .unwrap_or("background Updater failed before waiting for Launcher exit");
            Err(invalid(message))
        }
        phase => Err(invalid(format!(
            "background Updater reported unexpected phase {phase} before waiting for Launcher exit"
        ))),
    }
}

enum SpawnedUpdater {
    Direct(Child),
    #[cfg(target_os = "macos")]
    Launchd(codexhost_platform::DetachedLaunchdProcess),
}

impl SpawnedUpdater {
    fn pid(&self) -> u32 {
        match self {
            Self::Direct(child) => child.id(),
            #[cfg(target_os = "macos")]
            Self::Launchd(process) => process.pid(),
        }
    }

    fn try_exit_status(&mut self) -> io::Result<Option<String>> {
        match self {
            Self::Direct(child) => Ok(child.try_wait()?.map(|status| status.to_string())),
            #[cfg(target_os = "macos")]
            Self::Launchd(process) => process
                .try_exit_status()
                .map_err(|error| io::Error::other(error.to_string())),
        }
    }

    fn terminate(&mut self) {
        match self {
            Self::Direct(child) => {
                let _ = child.kill();
                let _ = child.wait();
            }
            #[cfg(target_os = "macos")]
            Self::Launchd(process) => {
                process.terminate_and_unload();
            }
        }
    }
}

fn wait_for_updater_ready(
    updater: &mut SpawnedUpdater,
    status_path: &Path,
    service: bool,
) -> io::Result<()> {
    let started = Instant::now();
    loop {
        if evaluate_updater_status(read_update_status(status_path)?, service)? {
            return Ok(());
        }
        if let Some(status) = updater.try_exit_status()? {
            if evaluate_updater_status(read_update_status(status_path)?, service)? {
                return Ok(());
            }
            return Err(invalid(format!(
                "background Updater exited before waiting for Launcher exit: {status}"
            )));
        }
        if started.elapsed() >= UPDATER_READY_TIMEOUT {
            return Err(invalid(
                "background Updater did not reach waiting-for-exit before the startup timeout",
            ));
        }
        thread::sleep(UPDATER_READY_POLL);
    }
}

fn transfer_lock_to_updater(pending: &PendingUpdate, updater_pid: u32) -> io::Result<()> {
    let parent = pending
        .lock_path
        .parent()
        .ok_or_else(|| invalid("active update lock has no parent directory"))?;
    let temporary = parent.join(format!(
        ".{ACTIVE_UPDATE_LOCK_FILE}.{}.tmp",
        std::process::id()
    ));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        serde_json::to_writer(
            &mut file,
            &ActiveUpdateLock {
                owner_pid: updater_pid,
                status_path: pending.status_path.clone(),
            },
        )?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        atomic_replace_file(&temporary, &pending.lock_path).map_err(io::Error::other)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// The Updater must outlive this Launcher, its terminal, and the Desktop process
/// tree it stops. Reusing `configure_detached_service_command` keeps it in its
/// own session on Unix and breaks away from breakaway-capable Jobs without a
/// console window or inherited parent stdio handles on Windows.
fn detach_updater(command: &mut Command) -> io::Result<()> {
    codexhost_platform::configure_detached_service_command(command)
        .map_err(|error| io::Error::other(error.to_string()))
}

fn updater_log_path(status_path: &Path) -> PathBuf {
    status_path.with_file_name(UPDATER_LOG_FILE)
}

fn open_updater_log(path: &Path) -> io::Result<fs::File> {
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn configure_updater_stdio(command: &mut Command, status_path: &Path) {
    command.stdin(Stdio::null());
    let opened = open_updater_log(&updater_log_path(status_path))
        .and_then(|stderr| stderr.try_clone().map(|stdout| (stdout, stderr)));
    match opened {
        Ok((stdout, stderr)) => {
            command
                .stdout(Stdio::from(stdout))
                .stderr(Stdio::from(stderr));
        }
        Err(_) => {
            command.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
}

#[cfg(target_os = "macos")]
fn evaluate_early_exited_updater_status(
    status: Option<UpdateStatusProbe>,
    service: bool,
    summary: &str,
) -> io::Result<()> {
    if let Some(status) = status {
        match status.phase.as_str() {
            "succeeded" if service => return Ok(()),
            "failed" => {
                let message = status
                    .error
                    .as_deref()
                    .map(str::trim)
                    .filter(|message| !message.is_empty())
                    .unwrap_or("background Updater failed before waiting for Launcher exit");
                return Err(invalid(message));
            }
            _ => {}
        }
    }
    Err(invalid(format!(
        "background Updater exited before waiting for Launcher exit: {summary}"
    )))
}

fn spawn_detached_updater(
    command: &mut Command,
    status_path: &Path,
    service: bool,
) -> io::Result<Option<SpawnedUpdater>> {
    #[cfg(target_os = "macos")]
    {
        let helper = std::env::current_exe()?;
        spawn_detached_updater_with_helper(&helper, command, status_path, service)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = service;
        detach_updater(command)?;
        configure_updater_stdio(command, status_path);
        Ok(Some(SpawnedUpdater::Direct(command.spawn()?)))
    }
}

#[cfg(target_os = "macos")]
fn spawn_detached_updater_with_helper(
    helper: &Path,
    command: &mut Command,
    status_path: &Path,
    service: bool,
) -> io::Result<Option<SpawnedUpdater>> {
    let log_path = updater_log_path(status_path);
    match codexhost_platform::spawn_detached_in_gui_session(
        helper,
        command,
        Some(&log_path),
        UPDATER_LAUNCHD_LABEL_PREFIX,
    ) {
        Ok(codexhost_platform::DetachedLaunchdSpawn::Running(process)) => {
            return Ok(Some(SpawnedUpdater::Launchd(process)));
        }
        Ok(codexhost_platform::DetachedLaunchdSpawn::Exited {
            exit_code,
            exit_reason,
        }) => {
            let summary =
                codexhost_platform::format_launchd_exit(exit_code, exit_reason.as_deref());
            evaluate_early_exited_updater_status(
                read_update_status(status_path)?,
                service,
                &summary,
            )?;
            return Ok(None);
        }
        Err(codexhost_platform::PlatformError::Unsupported(_)) => {
            // Headless / non-GUI macOS session: fall back to setsid() detachment.
        }
        Err(error) => return Err(io::Error::other(error.to_string())),
    }
    detach_updater(command)?;
    configure_updater_stdio(command, status_path);
    Ok(Some(SpawnedUpdater::Direct(command.spawn()?)))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(crate) fn start_pending_update(started_request: &mut Option<PathBuf>) -> io::Result<()> {
    start_pending_update_for(started_request, None)
}

pub(crate) fn start_pending_service_update(
    started_request: &mut Option<PathBuf>,
    data: &Path,
) -> io::Result<()> {
    start_pending_update_for(started_request, Some(data))
}

fn start_pending_update_for(
    started_request: &mut Option<PathBuf>,
    service_data: Option<&Path>,
) -> io::Result<()> {
    if started_request.is_some() && service_data.is_none() {
        return Ok(());
    }
    let Some(pending) = pending_startable_update_at(
        &update_state_directory()?,
        std::process::id(),
        &std::env::current_exe()?,
    )?
    else {
        return Ok(());
    };
    if started_request.as_ref() == Some(&pending.request_path) {
        return Ok(());
    }
    let start = || -> io::Result<()> {
        if let Some(data) = service_data {
            crate::service_update::prepare_request(&pending.request_path, data)?;
        }
        let mut command = Command::new(&pending.helper_path);
        command
            .arg("apply")
            .arg("--request")
            .arg(&pending.request_path)
            // npm downloads the update package and needs the same proxy as the Host.
            .envs(codexhost_platform::proxy_environment());
        let Some(mut updater) =
            spawn_detached_updater(&mut command, &pending.status_path, service_data.is_some())?
        else {
            return Ok(());
        };
        if let Err(error) = transfer_lock_to_updater(&pending, updater.pid()) {
            updater.terminate();
            return Err(error);
        }
        // Keep the old Launcher alive until the Updater has taken its wait position.
        if let Err(error) =
            wait_for_updater_ready(&mut updater, &pending.status_path, service_data.is_some())
        {
            updater.terminate();
            return Err(error);
        }
        Ok(())
    };
    match start() {
        Ok(()) => {
            *started_request = Some(pending.request_path);
            Ok(())
        }
        Err(error) => {
            crate::service_update::record_failure(&pending.status_path, &error)?;
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::json;

    #[cfg(target_os = "macos")]
    use super::atomic_replace_file;
    #[cfg(unix)]
    use super::detach_updater;
    #[cfg(target_os = "macos")]
    use super::spawn_detached_updater_with_helper;
    use super::{ACTIVE_UPDATE_LOCK_FILE, PendingUpdate, waiting_for_launcher_exit_at};
    #[cfg(unix)]
    use super::{
        STATUS_FILE, SpawnedUpdater, UPDATER_LOG_FILE, configure_updater_stdio,
        wait_for_updater_ready,
    };
    use super::{pending_startable_update_at, pending_update_at, transfer_lock_to_updater};

    fn fixture_directory(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("codexhost-{label}-{}-{unique}", std::process::id()));
        fs::create_dir(&path).expect("create active update fixture");
        path
    }

    fn write_pending_update(root: &Path, launcher: &Path, launcher_pid: u32) -> PendingUpdate {
        let operation = root.join("update-1.2.3-fixture");
        fs::create_dir_all(&operation).expect("create update operation fixture");
        let helper_path = operation.join(super::UPDATER_FILE);
        fs::write(&helper_path, b"helper").expect("write Helper fixture");
        let status_path = operation.join("status-v1.json");
        fs::write(
            &status_path,
            format!(
                "{}\n",
                json!({
                    "schemaVersion": 1,
                    "version": "1.2.3",
                    "installation": "macos-dmg",
                    "phase": "prepared",
                    "updatedAt": 1,
                })
            ),
        )
        .expect("write update status fixture");
        let request_path = operation.join("request-v1.json");
        fs::write(
            &request_path,
            format!(
                "{}\n",
                json!({
                    "schema_version": 1,
                    "version": "1.2.3",
                    "wait_pid": launcher_pid,
                    "wait_executable": launcher,
                    "status_path": status_path,
                    "installation": { "kind": "macos-dmg" },
                })
            ),
        )
        .expect("write update request fixture");
        fs::write(
            root.join(ACTIVE_UPDATE_LOCK_FILE),
            format!("{}\n", json!({ "ownerPid": 42, "statusPath": status_path })),
        )
        .expect("write active update lock fixture");
        PendingUpdate {
            lock_path: root.join(ACTIVE_UPDATE_LOCK_FILE),
            status_path: status_path
                .canonicalize()
                .expect("canonical status fixture"),
            helper_path: helper_path
                .canonicalize()
                .expect("canonical Helper fixture"),
            request_path: request_path
                .canonicalize()
                .expect("canonical request fixture"),
        }
    }

    #[test]
    fn uses_extended_ready_timeout_on_windows() {
        let expected = if cfg!(target_os = "windows") {
            std::time::Duration::from_secs(30)
        } else {
            std::time::Duration::from_secs(10)
        };
        assert_eq!(super::UPDATER_READY_TIMEOUT, expected);
    }

    #[test]
    fn resolves_only_a_request_for_the_current_launcher() {
        let fixture = fixture_directory("pending-update");
        let root = fixture.join("updates");
        fs::create_dir(&root).expect("create update root");
        let launcher = fixture.join("codexhost");
        fs::write(&launcher, b"launcher").expect("write Launcher fixture");
        let expected = write_pending_update(&root, &launcher, 42);

        assert_eq!(
            pending_startable_update_at(&root, 42, &launcher).expect("resolve pending update"),
            Some(expected)
        );
        assert!(pending_update_at(&root, 43, &launcher).unwrap().is_none());
        fs::remove_dir_all(fixture).expect("remove pending update fixture");
    }

    #[cfg(unix)]
    #[test]
    fn matches_linux_replaced_deleted_launcher_executable_without_allowing_spoof() {
        use std::os::unix::fs::symlink;

        use super::pending_update_at_with;

        let fixture = fixture_directory("deleted-launcher");
        let root = fixture.join("updates");
        fs::create_dir(&root).expect("create update root");
        let launcher = fixture.join("codexhost");
        fs::write(&launcher, b"launcher").expect("write Launcher fixture");
        let expected = write_pending_update(&root, &launcher, 42);
        let deleted = PathBuf::from(format!("{} (deleted)", launcher.display()));

        assert_eq!(
            pending_update_at_with(&root, 42, &deleted, true)
                .expect("deleted Linux launcher executable must match"),
            Some(("prepared".to_owned(), expected))
        );
        assert_eq!(
            pending_update_at_with(&root, 42, &deleted, false)
                .expect("non-Linux mode must not strip deleted suffix"),
            None
        );

        #[cfg(target_os = "linux")]
        assert!(
            pending_startable_update_at(&root, 42, &deleted)
                .expect("Linux production path must match deleted launcher")
                .is_some()
        );

        let other_deleted = fixture.join("other-codexhost (deleted)");
        assert_eq!(
            pending_update_at_with(&root, 42, &other_deleted, true)
                .expect("different deleted binary must not match"),
            None
        );

        // Dangling symlink spoof must not match.
        symlink(fixture.join("missing"), &deleted).expect("create dangling spoof symlink");
        assert_eq!(
            pending_update_at_with(&root, 42, &deleted, true)
                .expect("dangling spoof symlink must not match"),
            None
        );
        fs::remove_file(&deleted).expect("remove dangling spoof symlink");

        // Literal file named "... (deleted)" must not match.
        fs::write(&deleted, b"spoof").expect("create spoof file");
        assert_eq!(
            pending_update_at_with(&root, 42, &deleted, true)
                .expect("literal deleted-named file must not match"),
            None
        );
        fs::remove_file(&deleted).expect("remove spoof file");

        // Also works in waiting-for-exit phase.
        let status_path = root.join("update-1.2.3-fixture/status-v1.json");
        fs::write(
            &status_path,
            format!(
                "{}\n",
                json!({
                    "schemaVersion": 1,
                    "version": "1.2.3",
                    "installation": "npm",
                    "phase": "waiting-for-exit",
                    "updatedAt": 2,
                })
            ),
        )
        .expect("write waiting-for-exit status fixture");
        let waiting = pending_update_at_with(&root, 42, &deleted, true)
            .expect("waiting-for-exit should match deleted launcher");
        assert_eq!(
            waiting.as_ref().map(|(phase, _)| phase.as_str()),
            Some("waiting-for-exit")
        );

        fs::remove_dir_all(fixture).expect("remove deleted launcher fixture");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn waits_for_the_updater_ready_handshake_before_returning() {
        let fixture = fixture_directory("updater-ready");
        let status_path = fixture.join(STATUS_FILE);
        fs::write(
            &status_path,
            format!(
                "{}\n",
                json!({
                    "schemaVersion": 1,
                    "version": "1.2.3",
                    "installation": "macos-dmg",
                    "phase": "prepared",
                    "updatedAt": 1,
                })
            ),
        )
        .expect("write prepared status fixture");
        let child = std::process::Command::new("/bin/sleep")
            .arg("2")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn updater fixture");
        let ready_status_path = status_path.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            let temporary_status_path = ready_status_path
                .with_file_name(format!(".{STATUS_FILE}.{}.tmp", std::process::id()));
            fs::write(
                &temporary_status_path,
                format!(
                    "{}\n",
                    json!({
                        "schemaVersion": 1,
                        "version": "1.2.3",
                        "installation": "macos-dmg",
                        "phase": "waiting-for-exit",
                        "updatedAt": 2,
                    })
                ),
            )
            .expect("write waiting status fixture");
            atomic_replace_file(&temporary_status_path, &ready_status_path)
                .expect("publish waiting status fixture");
        });
        let mut updater = SpawnedUpdater::Direct(child);
        let started = std::time::Instant::now();
        wait_for_updater_ready(&mut updater, &status_path, false)
            .expect("wait for updater readiness");
        assert!(started.elapsed() >= std::time::Duration::from_millis(40));
        writer.join().expect("join status writer");
        updater.terminate();
        fs::remove_dir_all(fixture).expect("remove updater ready fixture");
    }

    #[test]
    fn transfers_the_active_lock_to_the_updater_process() {
        let fixture = fixture_directory("update-owner");
        let root = fixture.join("updates");
        fs::create_dir(&root).expect("create update root");
        let launcher = fixture.join("codexhost");
        fs::write(&launcher, b"launcher").expect("write Launcher fixture");
        let pending = write_pending_update(&root, &launcher, 42);

        transfer_lock_to_updater(&pending, 99).expect("transfer update lock");
        let lock = serde_json::from_slice::<serde_json::Value>(
            &fs::read(root.join(ACTIVE_UPDATE_LOCK_FILE)).expect("read transferred lock"),
        )
        .expect("parse transferred lock");
        assert_eq!(lock["ownerPid"], 99);
        assert_eq!(lock["statusPath"].as_str(), pending.status_path.to_str());
        fs::remove_dir_all(fixture).expect("remove transferred lock fixture");
    }

    #[test]
    fn waits_until_the_final_request_exists() {
        let fixture = fixture_directory("incomplete-update");
        let root = fixture.join("updates");
        fs::create_dir(&root).expect("create update root");
        let launcher = fixture.join("codexhost");
        fs::write(&launcher, b"launcher").expect("write Launcher fixture");
        let expected = write_pending_update(&root, &launcher, 42);
        fs::remove_file(expected.request_path).expect("remove incomplete request");

        assert_eq!(
            pending_startable_update_at(&root, 42, &launcher).expect("ignore incomplete update"),
            None
        );
        fs::remove_dir_all(fixture).expect("remove incomplete update fixture");
    }

    #[test]
    fn treats_waiting_for_exit_as_a_managed_desktop_stop() {
        let fixture = fixture_directory("waiting-update");
        let root = fixture.join("updates");
        fs::create_dir(&root).expect("create update root");
        let launcher = fixture.join("codexhost");
        fs::write(&launcher, b"launcher").expect("write Launcher fixture");
        let pending = write_pending_update(&root, &launcher, 42);
        fs::write(
            &pending.status_path,
            format!(
                "{}\n",
                json!({
                    "schemaVersion": 1,
                    "version": "1.2.3",
                    "installation": "macos-dmg",
                    "phase": "waiting-for-exit",
                    "updatedAt": 2,
                })
            ),
        )
        .expect("write waiting status fixture");

        assert_eq!(
            pending_startable_update_at(&root, 42, &launcher).expect("do not restart Helper"),
            None
        );
        assert!(waiting_for_launcher_exit_at(&root, 42, &launcher).expect("detect waiting update"));
        assert!(!waiting_for_launcher_exit_at(&root, 43, &launcher).unwrap());
        fs::remove_dir_all(fixture).expect("remove waiting update fixture");
    }

    #[cfg(unix)]
    #[test]
    fn preserves_preflight_failure_error_written_by_updater() {
        let fixture = fixture_directory("updater-preflight-error");
        let status_path = fixture.join(STATUS_FILE);
        let original_error = "npm uses a different global installation than /opt/custom/codexhost; update manually with the npm that installed codexhost";
        fs::write(
            &status_path,
            format!(
                "{}\n",
                json!({
                    "schemaVersion": 1,
                    "version": "1.2.3",
                    "installation": "npm",
                    "phase": "prepared",
                    "updatedAt": 1,
                })
            ),
        )
        .expect("write prepared status fixture");
        let script = format!(
            "tmp=\"{}.tmp\"\nprintf '%s\\n' '{}' > \"$tmp\"\nmv \"$tmp\" \"{}\"\nexit 1\n",
            status_path.display(),
            json!({
                "schemaVersion": 1,
                "version": "1.2.3",
                "installation": "npm",
                "phase": "failed",
                "updatedAt": 2,
                "error": original_error,
            }),
            status_path.display(),
        );
        let child = std::process::Command::new("/bin/sh")
            .args(["-c", &script])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn failing updater fixture");

        let mut updater = SpawnedUpdater::Direct(child);
        let error = wait_for_updater_ready(&mut updater, &status_path, true)
            .expect_err("preflight failure must error");
        updater.terminate();
        assert_eq!(error.to_string(), original_error);

        crate::service_update::record_failure(
            &status_path,
            &std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "background Updater failed before waiting for Launcher exit",
            ),
        )
        .expect("record failure should preserve existing updater error");
        let status: serde_json::Value =
            serde_json::from_slice(&fs::read(&status_path).expect("read status"))
                .expect("parse status");
        assert_eq!(status["phase"], "failed");
        assert_eq!(status["error"], original_error);
        assert_eq!(status["updatedAt"], 2);
        fs::remove_dir_all(fixture).expect("remove preflight error fixture");
    }

    #[cfg(unix)]
    #[test]
    fn redirects_updater_stdio_to_updater_log_and_falls_back_when_unopenable() {
        let fixture = fixture_directory("updater-log");
        let status_path = fixture.join(STATUS_FILE);
        let log_path = fixture.join(UPDATER_LOG_FILE);

        let mut command = std::process::Command::new("/bin/sh");
        command.args(["-c", "echo stdout-line; echo stderr-line >&2"]);
        configure_updater_stdio(&mut command, &status_path);
        let status = command.status().expect("spawn logged updater fixture");
        assert!(status.success());

        let log = fs::read_to_string(&log_path).expect("read updater.log");
        assert!(log.contains("stdout-line"), "missing stdout in log: {log}");
        assert!(log.contains("stderr-line"), "missing stderr in log: {log}");

        // Replace updater.log with a directory so opening it fails and triggers null fallback.
        fs::remove_file(&log_path).expect("remove log file");
        fs::create_dir(&log_path).expect("create blocking directory at log path");
        let mut fallback = std::process::Command::new("/bin/sh");
        fallback.args(["-c", "echo ignored-stdout; echo ignored-stderr >&2"]);
        configure_updater_stdio(&mut fallback, &status_path);
        let status = fallback
            .status()
            .expect("spawn updater fixture with null stdio fallback");
        assert!(status.success());

        fs::remove_dir_all(fixture).expect("remove updater log fixture");
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn detach_updater_starts_a_new_session_and_strips_managed_environment() {
        const TEST_NAME: &str = "active_update::tests::detach_updater_starts_a_new_session_and_strips_managed_environment";
        const HELPER_ENV: &str = "CODEXHOST_TEST_DETACH_UPDATER_HELPER";

        if let Some(output_path) = std::env::var_os(HELPER_ENV) {
            let pid = std::process::id();
            let sid = rustix::process::getsid(None)
                .expect("read session id")
                .as_raw_nonzero()
                .get() as u32;
            let managed_present =
                std::env::var_os(codexhost_platform::CODEX_DESKTOP_MANAGED_ENV).is_some();
            let owner_present =
                std::env::var_os(codexhost_platform::CODEX_SERVICE_OWNER_ENV).is_some();
            fs::write(
                output_path,
                format!("{pid}|{sid}|{managed_present}|{owner_present}\n"),
            )
            .expect("write detach helper report");
            return;
        }

        let fixture = fixture_directory("detach-updater");
        let report_path = fixture.join("report.txt");
        let mut command =
            std::process::Command::new(std::env::current_exe().expect("current test executable"));
        command
            .args(["--exact", TEST_NAME])
            .env(HELPER_ENV, &report_path)
            .env(codexhost_platform::CODEX_DESKTOP_MANAGED_ENV, "1")
            .env(codexhost_platform::CODEX_SERVICE_OWNER_ENV, "launcher");
        detach_updater(&mut command).expect("configure detached updater");
        let status = command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .expect("spawn detached updater helper");
        assert!(status.success());

        let report = fs::read_to_string(&report_path).expect("read detach report");
        let parts = report.trim().split('|').collect::<Vec<_>>();
        assert_eq!(parts.len(), 4, "unexpected report: {report}");
        assert_eq!(
            parts[0], parts[1],
            "child must be its own session leader (setsid): {report}"
        );
        assert_eq!(parts[2], "false", "CODEX_DESKTOP_MANAGED must be removed");
        assert_eq!(parts[3], "false", "CODEX_SERVICE_OWNER must be removed");

        fs::remove_dir_all(fixture).expect("remove detach updater fixture");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_spawn_detached_updater_preserves_preflight_failure_and_logs() {
        use std::os::unix::fs::PermissionsExt;

        const TEST_NAME: &str = "active_update::tests::macos_spawn_detached_updater_preserves_preflight_failure_and_logs";
        const HELPER_SOCKET_ENV: &str = "CODEXHOST_TEST_ACTIVE_UPDATE_HELPER_SOCKET";

        if let Some(socket) = std::env::var_os(HELPER_SOCKET_ENV) {
            codexhost_platform::run_detached_gui_spawn_helper(Path::new(&socket))
                .expect("run detached GUI spawn helper");
            return;
        }

        let fixture = fixture_directory("macos-launchd-updater");
        let helper = fixture.join("helper-wrapper.sh");
        let current_exe = std::env::current_exe().expect("current test executable");
        fs::write(
            &helper,
            format!(
                "#!/bin/sh\nset -eu\n[ \"$1\" = '{}' ]\nexport {HELPER_SOCKET_ENV}=\"$2\"\nexec '{}' --exact '{TEST_NAME}'\n",
                codexhost_platform::DETACHED_GUI_SPAWN_ARGUMENT,
                current_exe.display(),
            ),
        )
        .expect("write helper wrapper");
        fs::set_permissions(&helper, fs::Permissions::from_mode(0o755))
            .expect("chmod helper wrapper");

        let status_path = fixture.join(STATUS_FILE);
        let log_path = fixture.join(UPDATER_LOG_FILE);
        let original_error = "macOS application directory is not writable (/Applications): EACCES";
        fs::write(
            &status_path,
            format!(
                "{}\n",
                json!({
                    "schemaVersion": 1,
                    "version": "1.2.3",
                    "installation": "macos-dmg",
                    "phase": "prepared",
                    "updatedAt": 1,
                })
            ),
        )
        .expect("write prepared status fixture");
        let script = format!(
            "echo 'codexhost updater: preflight probe'; \
             tmp=\"{}.tmp\"; \
             printf '%s\\n' '{}' > \"$tmp\"; \
             mv \"$tmp\" \"{}\"; \
             exit 1",
            status_path.display(),
            json!({
                "schemaVersion": 1,
                "version": "1.2.3",
                "installation": "macos-dmg",
                "phase": "failed",
                "updatedAt": 2,
                "error": original_error,
            }),
            status_path.display(),
        );
        let mut command = std::process::Command::new("/bin/sh");
        command.args(["-c", &script]);

        let error =
            match spawn_detached_updater_with_helper(&helper, &mut command, &status_path, true) {
                Ok(Some(mut updater)) => {
                    let err = wait_for_updater_ready(&mut updater, &status_path, true)
                        .expect_err("preflight failure must surface");
                    updater.terminate();
                    err
                }
                Ok(None) => panic!("preflight failure must not report readiness"),
                Err(err) => err,
            };
        assert_eq!(error.to_string(), original_error);

        let log = fs::read_to_string(&log_path).expect("read updater.log");
        assert!(
            log.contains("codexhost updater: preflight probe"),
            "missing updater output in log: {log}"
        );
        fs::remove_dir_all(fixture).expect("remove macOS detached updater fixture");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn early_exited_launchd_updater_rejects_nonterminal_phases() {
        for phase in ["prepared", "waiting-for-exit", "installing", "restarting"] {
            let probe = super::UpdateStatusProbe {
                schema_version: 1,
                phase: phase.to_owned(),
                error: None,
            };
            let error =
                super::evaluate_early_exited_updater_status(Some(probe), true, "exit status: 143")
                    .expect_err("exited updater with nonterminal phase must fail");
            assert!(
                error.to_string().contains("exit status: 143"),
                "unexpected error for {phase}: {error}"
            );
        }
        let succeeded = super::UpdateStatusProbe {
            schema_version: 1,
            phase: "succeeded".to_owned(),
            error: None,
        };
        super::evaluate_early_exited_updater_status(Some(succeeded), true, "exit status: 0")
            .expect("service update with confirmed succeeded terminal phase should succeed");
    }
}
