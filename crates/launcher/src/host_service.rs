//! Native lifecycle for the independent Host. TypeScript owns protocol and Harness semantics.
use std::env;
use std::error::Error;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use codexhost_platform::{
    PlatformError, configure_background_command, configure_detached_service_command,
    node_entrypoint_path, process_identity, spawn_supervised, terminate_process_identity,
};
use fs2::FileExt;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
struct ReadyOwner {
    pid: u32,
    started_at_micros: u64,
    executable: PathBuf,
    #[serde(default)]
    runtime: PathBuf,
    #[serde(default)]
    version: Option<String>,
}
pub(crate) fn owner_snapshot(data: &Path) -> Option<codexhost_platform::ProcessIdentity> {
    let record = fs::read(data.join("shared-host-ready.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<ReadyOwner>(&bytes).ok())?;
    codexhost_platform::process_instance(record.pid, record.started_at_micros)
}
fn owner_ready(data: &Path) -> bool {
    owner_snapshot(data).is_some()
}

pub(super) fn current_runtime(data: &Path) -> Option<(PathBuf, Option<String>)> {
    owner_snapshot(data)?;
    let record: ReadyOwner =
        serde_json::from_slice(&fs::read(data.join("shared-host-ready.json")).ok()?).ok()?;
    Some((record.runtime, record.version))
}
fn publish_ready(data: &Path, pid: u32, runtime: &Path) -> Result<(), Box<dyn Error>> {
    let live = codexhost_platform::process_snapshot(pid)?;
    let bytes = serde_json::to_vec(&ReadyOwner {
        pid,
        started_at_micros: live.started_at_micros,
        executable: live.executable,
        runtime: runtime.to_owned(),
        version: Some(env!("CARGO_PKG_VERSION").into()),
    })?;
    let temporary = data.join(format!("shared-host-ready-{}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    drop(file);
    codexhost_platform::atomic_replace_file(&temporary, &data.join("shared-host-ready.json"))?;
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct CleanupErrorRecord {
    pid: u32,
    started_at_micros: u64,
    message: String,
}

const CLEANUP_ERROR_FILE: &str = "shared-host-cleanup-error.json";

fn publish_cleanup_error(data: &Path, pid: u32, started_at_micros: u64, message: &str) {
    let Ok(bytes) = serde_json::to_string(&CleanupErrorRecord {
        pid,
        started_at_micros,
        message: message.to_owned(),
    }) else {
        return;
    };
    let _ = publish_status(&data.join(CLEANUP_ERROR_FILE), &bytes);
}

fn take_cleanup_error(
    data: &Path,
    supervisor: Option<&codexhost_platform::ProcessIdentity>,
) -> Option<String> {
    let supervisor = supervisor?;
    let file = data.join(CLEANUP_ERROR_FILE);
    let record: CleanupErrorRecord = serde_json::from_slice(&fs::read(&file).ok()?).ok()?;
    if record.pid != supervisor.id || record.started_at_micros != supervisor.started_at_micros {
        return None;
    }
    let _ = fs::remove_file(file);
    Some(record.message)
}

fn remove_ready(data: &Path, pid: u32) {
    let file = data.join("shared-host-ready.json");
    if fs::read(&file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<ReadyOwner>(&bytes).ok())
        .is_some_and(|record| record.pid == pid)
    {
        let _ = fs::remove_file(file);
    }
}

struct Options {
    node: PathBuf,
    runtime: PathBuf,
    data: PathBuf,
    ready: Option<PathBuf>,
    reason: Option<String>,
    extras: Vec<String>,
}

fn options(arguments: &[String]) -> Result<Options, Box<dyn Error>> {
    let mut node = None;
    let mut runtime = None;
    let mut data = None;
    let mut ready = None;
    let mut reason = None;
    let mut extras = Vec::new();
    for pair in arguments.chunks(2) {
        if pair.len() != 2 {
            return Err("Host option requires a value".into());
        }
        if pair[0] == "--reason" {
            if pair[1].is_empty() {
                return Err("--reason requires a non-empty value".into());
            }
            reason = Some(pair[1].clone());
            continue;
        }
        if pair[0] == "--codex-home-source" {
            if !matches!(
                pair[1].as_str(),
                "cli" | "environment" | "isolated" | "shared"
            ) {
                return Err(
                    "--codex-home-source must be cli, environment, isolated, or shared".into(),
                );
            }
            extras.extend_from_slice(pair);
            continue;
        }
        let value = PathBuf::from(&pair[1]);
        if !value.is_absolute() {
            return Err("Host paths must be absolute".into());
        }
        match pair[0].as_str() {
            "--node" => node = Some(value),
            "--host-runtime" => runtime = Some(value),
            "--data" => data = Some(value),
            "--ready-file" => ready = Some(value),
            "--plugins" | "--codex-home" | "--stock-codex" => extras.extend_from_slice(pair),
            _ => return Err("Unknown Host option".into()),
        }
    }
    let options = Options {
        node: node.ok_or("--node is required")?,
        runtime: runtime.ok_or("--host-runtime is required")?,
        data: data.ok_or("--data is required")?,
        ready,
        reason,
        extras,
    };
    if !options.node.is_file() || !options.runtime.is_file() {
        return Err("Host runtime or Node executable is missing".into());
    }
    Ok(options)
}

pub(super) fn clean(command: &mut Command) {
    // Drop matching Windows fallbacks with their markers. The supervisor will
    // read system settings again, while explicit or changed values survive.
    #[cfg(windows)]
    for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
        use sha2::{Digest, Sha256};
        if let (Ok(value), Ok(marker)) =
            (env::var(key), env::var(format!("CODEXHOST_SYSTEM_{key}")))
            && !value.is_empty()
            && format!("{:x}", Sha256::digest(value)) == marker
        {
            command.env_remove(key);
        }
    }
    command
        .env_remove(codexhost_platform::CODEX_DESKTOP_MANAGED_ENV)
        .env_remove(codexhost_platform::CODEX_SERVICE_OWNER_ENV);
    let source = crate::installation_layout::current_executable_is_source_checkout_build();
    for (key, _) in env::vars_os() {
        let upper = key.to_string_lossy().to_ascii_uppercase();
        if !source
            && crate::NPM_UPDATE_RUNTIME_ENV.contains(&upper.as_str())
            && env::var_os(&key).is_some_and(|value| Path::new(&value).is_absolute())
        {
            continue;
        }
        if upper == "CODEXHOST_WEB_SERVICE"
            || upper == "CODEXHOST_TRACE_SESSION_LIST"
            || upper == "CODEXHOST_EXTERNAL_CLIENT_PORT"
            || upper == "CODEXHOST_CLAUDE_CODE_ENTRYPOINT"
            || upper == "CODEXHOST_ARTIFACTS_SHARE_API_URL"
        {
            continue;
        }
        if upper == crate::codex_isolation::MANAGED_CODEX_HOME_SOURCE_ENV
            && matches!(env::var(&key).ok().as_deref(), Some("isolated" | "shared"))
        {
            continue;
        }
        if upper.starts_with("CODEXHOST_") || upper == "NODE_OPTIONS" || upper == "NODE_PATH" {
            command.env_remove(key);
        }
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
}

// Readers must never see the empty/truncated intermediate file of fs::write.
pub(super) fn publish_status(file: &Path, message: &str) -> Result<(), Box<dyn Error>> {
    let temporary = file.with_extension(format!("{}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> Result<(), Box<dyn Error>> {
        let mut handle = options.open(&temporary)?;
        handle.write_all(message.as_bytes())?;
        handle.sync_all()?;
        drop(handle);
        codexhost_platform::atomic_replace_file(&temporary, file)?;
        Ok(())
    })();
    let _ = fs::remove_file(temporary);
    result
}

pub(super) fn readiness(file: &Path) -> Option<Result<(), Box<dyn Error>>> {
    fs::read_to_string(file).ok().map(|status| {
        if status == "ready\n" {
            Ok(())
        } else {
            Err(status.into())
        }
    })
}

fn extra_option_value<'a>(extras: &'a [String], flag: &str) -> Option<&'a str> {
    extras
        .chunks(2)
        .find(|pair| pair.len() == 2 && pair[0] == flag)
        .map(|pair| pair[1].as_str())
}

fn ensure(arguments: &[String], options: Options) -> Result<(), Box<dyn Error>> {
    let inherited_source = env::var_os(crate::codex_isolation::MANAGED_CODEX_HOME_SOURCE_ENV);
    let removed = if inherited_source.is_some() {
        crate::codex_isolation::inherited_path_removals(
            Some(&options.data),
            crate::startup_record::home_directory().as_deref(),
            &env::vars_os().collect::<Vec<_>>(),
        )?
    } else {
        Vec::new()
    };
    if owner_ready(&options.data) {
        let requested_home = extra_option_value(&options.extras, "--codex-home")
            .map(PathBuf::from)
            .or_else(|| {
                env::var_os("CODEX_HOME")
                    .filter(|_| !removed.contains(&"CODEX_HOME"))
                    .map(PathBuf::from)
                    .filter(|path| !path.as_os_str().is_empty())
            });
        let isolated = extra_option_value(&options.extras, "--codex-home-source")
            == Some("isolated")
            || (requested_home.is_none()
                && removed.contains(&"CODEX_HOME")
                && inherited_source.as_deref() == Some(std::ffi::OsStr::new("isolated")));
        return crate::codex_isolation::verify_running_host_codex_home(
            &options.data,
            requested_home.as_deref(),
            isolated,
        );
    }
    crate::service_update::ensure_start_allowed(&options.data)?;
    let launches = options.data.join("service-launches");
    fs::create_dir_all(&launches)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&launches, fs::Permissions::from_mode(0o700))?;
    }
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let ready = launches.join(format!("{}-{nonce}.ready", std::process::id()));
    let current_exe = node_entrypoint_path(&env::current_exe()?);
    let mut command = Command::new(&current_exe);
    #[cfg(target_os = "macos")]
    if crate::is_update_recovery_disclaim_active() {
        command
            .arg("internal")
            .arg("exec-disclaimed")
            .arg("--")
            .arg(&current_exe);
    }
    command
        .current_dir(&options.data)
        .arg("host")
        .arg("serve")
        .args(arguments)
        .arg("--ready-file")
        .arg(&ready);
    clean(&mut command);
    for key in removed {
        command.env_remove(key);
    }
    // The supervisor starts the Updater, which must rediscover the portable Desktop.
    let desktop_root_env = codexhost_platform::CUSTOM_INSTALL_ROOT_ENV;
    if let Some(root) = env::var_os(desktop_root_env).filter(|root| Path::new(root).is_absolute()) {
        command.env(desktop_root_env, root);
    }
    configure_detached_service_command(&mut command)?;
    let mut supervisor = command.spawn()?;
    let started = Instant::now();
    let result = loop {
        if let Some(result) = readiness(&ready) {
            break result;
        }
        if let Some(status) = supervisor.try_wait()? {
            break readiness(&ready).unwrap_or_else(|| {
                Err(format!("Shared Host supervisor exited before readiness: {status}").into())
            });
        }
        if started.elapsed() > Duration::from_secs(40) {
            // A timeout must not terminate a background service that may own running work.
            break Err("Shared Host readiness timed out; startup outcome is unknown".into());
        }
        thread::sleep(Duration::from_millis(25));
    };
    let _ = fs::remove_file(ready);
    result
}

fn serve_command(options: &Options, node_ready: &Path) -> Result<Command, Box<dyn Error>> {
    let node = node_entrypoint_path(&options.node);
    let runtime = node_entrypoint_path(&options.runtime);
    let data = node_entrypoint_path(&options.data);
    let launcher_executable = node_entrypoint_path(&env::current_exe()?);
    let descriptor_path =
        node_entrypoint_path(&crate::runtime_instance::default_descriptor_path()?);
    let mut command = Command::new(&node);
    clean(&mut command);
    command
        .current_dir(&data)
        .args(crate::NODE_RUNTIME_ARGS)
        .arg(&runtime)
        .arg("--codexhost-shared-host")
        .arg("--data")
        .arg(&data)
        .arg("--ready-file")
        .arg(node_ready)
        .args(&options.extras)
        .env("CODEXHOST_DATA_DIR", &data)
        .env("CODEXHOST_HOST_RUNTIME_PATH", &runtime)
        .env("CODEXHOST_CLI_NODE_PATH", &node)
        .env("CODEXHOST_HOST_NODE_PATH", &node)
        .env("CODEXHOST_LAUNCHER_EXECUTABLE", &launcher_executable)
        .env("CODEXHOST_LAUNCHER_PID", std::process::id().to_string())
        .env("CODEXHOST_RUNTIME_DESCRIPTOR_PATH", &descriptor_path)
        .env("CODEXHOST_UPDATE_SERVICE", "1")
        // Host-side fetch (for example voice transcription) follows the system proxy.
        .envs(codexhost_platform::proxy_environment());
    #[cfg(target_os = "macos")]
    command.env(crate::LAUNCHER_EXEC_DISCLAIMED_ENV, "1");
    let installed = crate::installation_layout::InstalledResources::from_current_executable()?;
    // Only a shell with built-in code can be started from this path alone.
    if let Some(shell) = installed
        .desktop_shell
        .filter(|_| installed.desktop_shell_app_dir.is_none())
    {
        command.env("CODEXHOST_DESKTOP_SHELL_PATH", node_entrypoint_path(&shell));
    }
    if let Some(path) = codexhost_platform::user_shell_path() {
        command.env("PATH", path);
    }
    configure_background_command(&mut command);
    Ok(command)
}

fn serve(mut options: Options) -> Result<(), Box<dyn Error>> {
    let ready = options
        .ready
        .as_ref()
        .ok_or("Internal Host startup requires --ready-file")?;
    fs::create_dir_all(&options.data)?;
    if owner_ready(&options.data) {
        return publish_status(ready, "ready\n");
    }
    if !options.extras.iter().any(|value| value == "--stock-codex")
        && let Ok(installation) = codexhost_platform::discover_codex_desktop()
    {
        options.extras.push("--stock-codex".into());
        options.extras.push(
            installation
                .executable_codex_cli
                .to_string_lossy()
                .into_owned(),
        );
    }
    let independent = codexhost_platform::register_independent_service()?;
    let node_ready = ready.with_extension("node");
    let mut command = serve_command(&options, &node_ready)?;
    independent.configure_managed_child_command(&mut command);
    let mut child = spawn_supervised(&mut command)?;
    child.bind_to_service(&independent)?;
    let result = (|| -> Result<(), Box<dyn Error>> {
        let mut published = false;
        let mut started_update = None;
        while child.try_wait()?.is_none() {
            if !published && let Some(result) = readiness(&node_ready) {
                match result {
                    Ok(()) => {
                        publish_ready(&options.data, child.id(), &options.runtime)?;
                        publish_status(ready, "ready\n")?;
                    }
                    Err(error) => {
                        publish_status(ready, &error.to_string())?;
                    }
                }
                published = true;
                let _ = fs::remove_file(&node_ready);
            }
            // Retain exact descendant identities before a root crash reparents them.
            child.retain_descendants()?;
            if published
                && let Err(error) = crate::active_update::start_pending_service_update(
                    &mut started_update,
                    &options.data,
                )
            {
                eprintln!("codexhost update handoff: {error}");
            }
            thread::sleep(Duration::from_millis(100));
        }
        if !published && let Ok(message) = fs::read_to_string(&node_ready) {
            publish_status(ready, &message)?;
        }
        Ok(())
    })();
    let _ = fs::remove_file(&node_ready);
    let _ = child.terminate();
    // Finish normal process-tree cleanup within a bounded window so the supervisor never hangs indefinitely.
    let started = Instant::now();
    let cleanup_result = wait_for_tree_cleanup_bounded(
        &mut child,
        SHUTDOWN_TREE_CLEANUP_MAX_WAIT,
        SHUTDOWN_TREE_CLEANUP_TIMEOUT,
        |child, timeout| {
            child
                .wait_for_tree_exit(timeout)
                .map(|_| ())
                .map_err(|error| error.to_string())
        },
        |child| {
            let _ = child.force_terminate();
        },
        || started.elapsed(),
        thread::sleep,
    );
    if let Err(error) = &cleanup_result
        && let Ok(identity) = process_identity(std::process::id())
    {
        publish_cleanup_error(
            &options.data,
            identity.id,
            identity.started_at_micros,
            &error.to_string(),
        );
    }
    remove_ready(&options.data, child.id());
    result.and(cleanup_result)
}

pub(super) const SHUTDOWN_ESCALATION_DELAY: Duration = Duration::from_secs(8);
pub(super) const SHUTDOWN_TREE_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
pub(super) const SHUTDOWN_TREE_CLEANUP_MAX_WAIT: Duration = Duration::from_secs(10);
// Cover the escalation delay, bounded supervisor tree cleanup window, and polling/termination overhead.
pub(super) const SHUTDOWN_STOP_TIMEOUT: Duration = Duration::from_secs(20);

fn wait_for_tree_cleanup_bounded<T, W, F>(
    target: &mut T,
    max_wait: Duration,
    step_timeout: Duration,
    mut wait_once: W,
    mut force_terminate: F,
    elapsed: impl Fn() -> Duration,
    sleep: impl Fn(Duration),
) -> Result<(), Box<dyn Error>>
where
    W: FnMut(&mut T, Duration) -> Result<(), String>,
    F: FnMut(&mut T),
{
    loop {
        let remaining = max_wait.saturating_sub(elapsed());
        let step = remaining.min(step_timeout);
        match wait_once(target, step) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if elapsed() >= max_wait {
                    eprintln!(
                        "codexhost host supervisor: process-tree cleanup timed out after {}ms ({error}); continuing shutdown",
                        max_wait.as_millis()
                    );
                    return Err(format!(
                        "Shared Host process-tree cleanup timed out after {}ms: {error}",
                        max_wait.as_millis()
                    )
                    .into());
                }
                force_terminate(target);
                let remaining_after_force = max_wait.saturating_sub(elapsed());
                if remaining_after_force.is_zero() {
                    continue;
                }
                sleep(Duration::from_millis(100).min(remaining_after_force));
            }
        }
    }
}

// The supervisor exits after cleaning its managed children. This wait is only
// for normal shutdown; it is not a startup lock or a crash-recovery proof.
pub(super) fn wait_for_shutdown(
    owner: Option<&codexhost_platform::ProcessIdentity>,
    supervisor: Option<&codexhost_platform::ProcessIdentity>,
    timeout: Duration,
) -> Result<(), Box<dyn Error>> {
    let Some(target) = supervisor.or(owner) else {
        return Ok(());
    };
    let started = Instant::now();
    let mut escalated = false;
    loop {
        match codexhost_platform::observe_process_identity(target.id) {
            Ok(Some(current)) if current.started_at_micros == target.started_at_micros => {}
            Ok(_) => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        if started.elapsed() >= timeout {
            return Err("Service shutdown timed out".into());
        }
        // A stalled Node may retain native children. Let its supervisor finish
        // cleanup after terminating the owner captured before the stop request.
        if !escalated && started.elapsed() >= SHUTDOWN_ESCALATION_DELAY {
            if let Some(owner) = owner {
                match terminate_process_identity(owner, true) {
                    Ok(()) => {}
                    Err(error @ PlatformError::Invalid(_)) => {
                        // Recheck after rejection: the captured owner may have exited or its PID
                        // changed identity before signal delivery. Neither ends the supervisor wait.
                        match process_identity(owner.id) {
                            Ok(current) if current.started_at_micros != owner.started_at_micros => {
                            }
                            Err(PlatformError::NotFound(_)) => {}
                            Ok(_) => return Err(error.into()),
                            Err(error) => return Err(error.into()),
                        }
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            escalated = true;
        }
        thread::sleep(Duration::from_millis(25));
    }
}

fn stop_command(options: &Options) -> Command {
    let mut command = Command::new(&options.node);
    clean(&mut command);
    command
        .arg(node_entrypoint_path(&options.runtime))
        .arg("--codexhost-shared-host")
        .arg("--data")
        .arg(&options.data)
        .arg("--stop");
    if let Some(reason) = &options.reason {
        command.arg("--reason").arg(reason);
    }
    command
}

fn stop(options: &Options) -> Result<(), Box<dyn Error>> {
    let owner = owner_snapshot(&options.data);
    let supervisor = owner
        .as_ref()
        .filter(|owner| owner.parent_id > 1)
        .and_then(|owner| codexhost_platform::process_identity(owner.parent_id).ok());
    let mut command = stop_command(options);
    let status = command
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()?;
    if status.success() {
        wait_for_shutdown(owner.as_ref(), supervisor.as_ref(), SHUTDOWN_STOP_TIMEOUT)?;
        if let Some(error) = take_cleanup_error(&options.data, supervisor.as_ref()) {
            return Err(error.into());
        }
        Ok(())
    } else {
        Err("Shared Host shutdown was not confirmed".into())
    }
}

// Keep the file in place: unlinking a locked file would let another caller lock a
// different inode. The OS releases the lock when the maintenance process exits.
pub(super) fn lifecycle_lock(data: &Path, name: &str) -> Result<fs::File, Box<dyn Error>> {
    fs::create_dir_all(data)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(data.join(name))?;
    let started = Instant::now();
    loop {
        match file.try_lock_exclusive() {
            Ok(()) => return Ok(file),
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    || error.raw_os_error() == Some(33) =>
            {
                if started.elapsed() > Duration::from_secs(40) {
                    return Err("Service lifecycle is busy; no action was taken".into());
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

pub fn run(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let action = arguments.first().map(String::as_str).unwrap_or("");
    if arguments.is_empty() {
        return Err(
            "usage: codexhost host <ensure|restart|stop> --node <file> --host-runtime <file> --data <directory>"
                .into(),
        );
    }
    let options = options(&arguments[1..])?;
    if action != "stop" && options.reason.is_some() {
        return Err("--reason is only valid for host stop".into());
    }
    // The detached supervisor must not inherit or reacquire the caller's lock:
    // ensure/restart retain it until that supervisor has published readiness.
    let _guard = match action {
        "ensure" | "stop" | "restart" | "restart-existing" => {
            Some(lifecycle_lock(&options.data, "shared-host-lifecycle.lock")?)
        }
        _ => None,
    };
    match action {
        "ensure" => ensure(&arguments[1..], options),
        "serve" => serve(options),
        "stop" => stop(&options),
        "restart" | "restart-existing" => {
            if action == "restart-existing" {
                let Some((runtime, _)) = current_runtime(&options.data) else {
                    return Ok(());
                };
                if runtime != options.runtime {
                    return Err("The Shared Host belongs to another codexhost installation; restart it from that installation".into());
                }
            }
            crate::service_update::ensure_start_allowed(&options.data)?;
            stop(&options)?;
            let data = options.data.clone();
            let runtime = options.runtime.clone();
            ensure(&arguments[1..], options)?;
            let owner: ReadyOwner = serde_json::from_slice(&fs::read(data.join("shared-host-ready.json"))?)?;
            if owner.runtime != runtime || !owner_ready(&data) {
                return Err("Shared Host restart did not activate the requested runtime".into());
            }
            Ok(())
        }
        _ => Err(
            "usage: codexhost host <ensure|restart|stop> --node <file> --host-runtime <file> --data <directory>"
                .into(),
        ),
    }
}

#[cfg(test)]
#[path = "host_service_tests.rs"]
mod tests;
