//! Launch and stop the independent native desktop shell.
use std::error::Error;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use codexhost_platform::{
    ProcessIdentity, configure_detached_service_command, process_instance,
    terminate_process_identity,
};
use serde::{Deserialize, Serialize};

use crate::{DATA_DIRECTORY_ENV, LAUNCHER_EXECUTABLE_ENV};

const READY: &str = "desktop-shell-ready.json";
const STOP_GRACE: Duration = Duration::from_secs(3);
const STOP_POLL: Duration = Duration::from_millis(25);

#[derive(Deserialize, Serialize)]
struct ReadyOwner {
    pid: u32,
    started_at_micros: u64,
    executable: PathBuf,
    version: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaunchMode {
    Main,
    Onboarding,
    Tray,
}

impl LaunchMode {
    fn argument(self) -> Option<&'static str> {
        match self {
            Self::Main => None,
            Self::Onboarding => Some("--onboarding"),
            Self::Tray => Some("--tray"),
        }
    }
}

fn spawn_command(shell: &Path, data: &Path, mode: LaunchMode) -> Result<Command, Box<dyn Error>> {
    let mut command = Command::new(shell);
    if let Some(argument) = mode.argument() {
        command.arg(argument);
    }
    for (key, value) in shell_environment(data)? {
        command.env(key, value);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_detached_service_command(&mut command)?;
    Ok(command)
}

fn shell_environment(data: &Path) -> Result<Vec<(OsString, OsString)>, Box<dyn Error>> {
    let launcher_executable = std::env::current_exe()?.canonicalize()?;
    let mut environment = vec![
        (
            LAUNCHER_EXECUTABLE_ENV.into(),
            launcher_executable.clone().into_os_string(),
        ),
        (DATA_DIRECTORY_ENV.into(), data.as_os_str().to_owned()),
    ];
    if !crate::installation_layout::is_source_checkout_build(&launcher_executable) {
        environment.extend(crate::npm_update_runtime_environment(std::env::vars_os()));
    }
    if let Some(dev_web_ui) = crate::web_service::dev_web_ui_from_env() {
        environment.push((
            crate::web_service::DEV_WEB_UI_ENV.into(),
            dev_web_ui.into_os_string(),
        ));
    }
    if let Some(path) = codexhost_platform::user_shell_path() {
        environment.push(("PATH".into(), path));
    }
    Ok(environment)
}

/// The `.app` bundle that contains a macOS shell executable, if any.
#[cfg(target_os = "macos")]
fn app_bundle(shell: &Path) -> Option<&Path> {
    let macos = shell.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    (macos.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && bundle.extension()? == "app")
        .then_some(bundle)
}

/// Starts a bundled macOS shell through LaunchServices instead of as a child.
///
/// A child inherits its parent's task QoS clamp. After an update the shell is
/// started from the Updater, a descendant of the background Host service tree;
/// a background clamp there pins every shell and WebContent thread to priority
/// 4 and scrolling stutters until the user relaunches from the Dock.
/// LaunchServices gives the app its own role, as a Dock launch does.
#[cfg(target_os = "macos")]
fn launch_services_command(
    bundle: &Path,
    data: &Path,
    mode: LaunchMode,
) -> Result<Command, Box<dyn Error>> {
    let mut command = Command::new("/usr/bin/open");
    // -n keeps the old semantics of starting a new shell process, which hands off
    // to a running instance itself; -g leaves activation to the shell.
    command.args(["-n", "-g", "-a"]).arg(bundle);
    for (key, value) in shell_environment(data)? {
        let mut assignment = key;
        assignment.push("=");
        assignment.push(value);
        command.arg("--env").arg(assignment);
    }
    if let Some(argument) = mode.argument() {
        command.args(["--args", argument]);
    }
    command.stdin(Stdio::null());
    Ok(command)
}

/// The started shell: our child, or an app LaunchServices started for us.
enum StartedShell {
    Child(Child),
    #[cfg(target_os = "macos")]
    LaunchServices {
        started_after_micros: u64,
    },
}

impl StartedShell {
    fn child(&mut self) -> Option<&mut Child> {
        match self {
            Self::Child(child) => Some(child),
            #[cfg(target_os = "macos")]
            Self::LaunchServices { .. } => None,
        }
    }
}

fn start(shell: &Path, data: &Path, mode: LaunchMode) -> Result<StartedShell, Box<dyn Error>> {
    #[cfg(target_os = "macos")]
    if let Some(bundle) = app_bundle(shell) {
        let started_after_micros = now_micros();
        let output = launch_services_command(bundle, data, mode)?.output()?;
        if !output.status.success() {
            return Err(format!(
                "LaunchServices could not open the desktop shell ({}): {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            )
            .into());
        }
        return Ok(StartedShell::LaunchServices {
            started_after_micros,
        });
    }
    Ok(StartedShell::Child(
        spawn_command(shell, data, mode)?.spawn()?,
    ))
}

#[cfg(target_os = "macos")]
fn now_micros() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX)
        })
}

pub fn spawn(shell: &Path, data: &Path, onboarding: bool) -> Result<(), Box<dyn Error>> {
    let mode = if onboarding {
        LaunchMode::Onboarding
    } else {
        LaunchMode::Main
    };
    start(shell, data, mode)?;
    Ok(())
}

pub fn ensure_tray(shell: &Path, data: &Path) -> Result<(), Box<dyn Error>> {
    if running(data).unwrap_or(false) {
        return Ok(());
    }
    start(shell, data, LaunchMode::Tray)?;
    Ok(())
}

pub fn spawn_for_update(shell: &Path, data: &Path) -> Result<(), Box<dyn Error>> {
    // Keep the detached long-lived GUI shell on null stdio so it never retains
    // the Updater's desktop-shell-restart.log handle across its lifetime.
    let mut started = start(shell, data, LaunchMode::Main)?;
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        if let Some(child) = started.child()
            && let Some(status) = child.try_wait()?
        {
            return Err(format!("Desktop shell exited before it was ready with {status}").into());
        }
        if read_record(&data.join(READY))?
            .as_deref()
            .and_then(live_record)
            .is_some_and(|(owner, executable)| {
                is_started_shell(&started, shell, owner, &executable)
            })
        {
            return Ok(());
        }
        if Instant::now() >= deadline {
            if let Some(child) = started.child() {
                let _ = child.kill();
                let _ = child.wait();
            }
            #[cfg(target_os = "macos")]
            if let StartedShell::LaunchServices {
                started_after_micros,
            } = started
            {
                // A shell that holds the single-instance lock but never became ready
                // would absorb every later launch; stop the one this launch started.
                let _ = stop_launched_instance(data, shell, started_after_micros);
            }
            return Err("Desktop shell did not publish its ready record".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn is_started_shell(
    started: &StartedShell,
    shell: &Path,
    owner: ProcessIdentity,
    executable: &Path,
) -> bool {
    match started {
        StartedShell::Child(child) => {
            let _ = (shell, executable);
            owner.id == child.id()
        }
        // LaunchServices does not report the PID; a live shell from this
        // installation that started after the launch request is the new one.
        #[cfg(target_os = "macos")]
        StartedShell::LaunchServices {
            started_after_micros,
        } => owner.started_at_micros >= *started_after_micros && same_file(executable, shell),
    }
}

/// The shell writes this record when it takes the single-instance lock, before
/// it is ready.
#[cfg(target_os = "macos")]
const INSTANCE: &str = "desktop-shell-instance.json";

#[cfg(target_os = "macos")]
#[derive(Deserialize)]
struct InstanceOwner {
    pid: u32,
    started_at_micros: u64,
}

/// Stops the lock-holding shell only when it is the one this launch started:
/// live, started after the launch request, and running this shell executable.
#[cfg(target_os = "macos")]
fn stop_launched_instance(
    data: &Path,
    shell: &Path,
    started_after_micros: u64,
) -> Result<(), Box<dyn Error>> {
    let Some(bytes) = read_record(&data.join(INSTANCE))? else {
        return Ok(());
    };
    let record: InstanceOwner = serde_json::from_slice(&bytes)?;
    if record.started_at_micros < started_after_micros {
        return Ok(());
    }
    let Ok(process) = codexhost_platform::process_snapshot(record.pid) else {
        return Ok(());
    };
    if process.started_at_micros != record.started_at_micros
        || !same_file(&process.executable, shell)
    {
        return Ok(());
    }
    let Some(owner) = process_instance(record.pid, record.started_at_micros) else {
        return Ok(());
    };
    stop_instance(owner)
}

#[cfg(target_os = "macos")]
fn same_file(left: &Path, right: &Path) -> bool {
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => left == right,
    }
}

fn wait_for_exit(owner: ProcessIdentity, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while process_instance(owner.id, owner.started_at_micros).is_some() {
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(STOP_POLL);
    }
    true
}

fn stop_instance(owner: ProcessIdentity) -> Result<(), Box<dyn Error>> {
    terminate_process_identity(&owner, false)?;
    if wait_for_exit(owner, STOP_GRACE) {
        return Ok(());
    }
    // Windows uses exact-instance TerminateProcess for the first request.
    #[cfg(unix)]
    {
        terminate_process_identity(&owner, true)?;
        if wait_for_exit(owner, STOP_GRACE) {
            return Ok(());
        }
    }
    Err("Desktop shell shutdown timed out".into())
}

fn read_record(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn live_owner(bytes: &[u8]) -> Option<ProcessIdentity> {
    live_record(bytes).map(|(owner, _)| owner)
}

fn live_record(bytes: &[u8]) -> Option<(ProcessIdentity, PathBuf)> {
    let record = serde_json::from_slice::<ReadyOwner>(bytes).ok()?;
    process_instance(record.pid, record.started_at_micros).map(|owner| (owner, record.executable))
}

pub fn running(data: &Path) -> std::io::Result<bool> {
    Ok(read_record(&data.join(READY))?
        .as_deref()
        .and_then(live_owner)
        .is_some())
}

pub fn stop(data: &Path) -> Result<bool, Box<dyn Error>> {
    let path = data.join(READY);
    let Some(bytes) = read_record(&path)? else {
        return Ok(false);
    };
    let owner = live_owner(&bytes);
    if let Some(owner) = owner {
        stop_instance(owner)?;
    }
    // The shell may clean up its own record or a new launch may replace it.
    if read_record(&path)?.as_deref() == Some(&bytes)
        && let Err(error) = fs::remove_file(path)
        && error.kind() != ErrorKind::NotFound
    {
        return Err(error.into());
    }
    Ok(owner.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stop_ignores_absent_record_and_removes_a_reused_pids_record() {
        let data =
            std::env::temp_dir().join(format!("codexhost-shell-stop-{}", std::process::id()));
        fs::create_dir(&data).unwrap();
        assert!(!running(&data).unwrap());
        assert!(!stop(&data).unwrap());

        let current = codexhost_platform::process_identity(std::process::id()).unwrap();
        let fixture = json!({
            "pid": current.id,
            "started_at_micros": current.started_at_micros + 1,
            "executable": std::env::current_exe().unwrap(),
            "version": "0.24.0",
        });
        let record: ReadyOwner = serde_json::from_value(fixture.clone()).unwrap();
        assert_eq!(serde_json::to_value(&record).unwrap(), fixture);
        let path = data.join(READY);
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        assert!(!running(&data).unwrap());
        assert!(!stop(&data).unwrap());
        assert!(!path.exists());
        assert!(process_instance(current.id, current.started_at_micros).is_some());
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn stop_cleans_a_corrupt_ready_record_without_an_error() {
        let data =
            std::env::temp_dir().join(format!("codexhost-shell-corrupt-{}", std::process::id()));
        fs::create_dir(&data).unwrap();
        let path = data.join(READY);
        fs::write(&path, b"{\"pid\":").unwrap();

        assert!(!running(&data).unwrap());
        assert!(!stop(&data).unwrap());
        assert!(!path.exists());
        fs::remove_dir_all(data).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stop_waits_for_the_shell_to_exit_on_sigterm_and_cleans_its_record() {
        use std::io::{BufRead, BufReader};

        let data =
            std::env::temp_dir().join(format!("codexhost-shell-term-{}", std::process::id()));
        fs::create_dir(&data).unwrap();
        let mut shell = Command::new("sh")
            .args([
                "-c",
                "trap 'exit 0' TERM; echo ready; for n in 1 2 3 4 5; do sleep 1; done; exit 1",
            ])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = String::new();
        BufReader::new(shell.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        assert_eq!(ready, "ready\n");
        let shell_identity = codexhost_platform::process_snapshot(shell.id()).unwrap();
        let record = ReadyOwner {
            pid: shell_identity.id,
            started_at_micros: shell_identity.started_at_micros,
            executable: shell_identity.executable,
            version: "0.24.0".into(),
        };
        let path = data.join(READY);
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        assert!(running(&data).unwrap());
        let reaper = thread::spawn(move || shell.wait().unwrap());
        assert!(stop(&data).unwrap());
        assert!(reaper.join().unwrap().success());
        assert!(!running(&data).unwrap());
        assert!(!path.exists());
        fs::remove_dir_all(data).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bundled_macos_shell_launches_through_launch_services() {
        let shell = Path::new(
            "/Applications/codexhost.app/Contents/Helpers/CodexHost.app/Contents/MacOS/CodexHost",
        );
        let bundle = app_bundle(shell).expect("bundled shell");
        assert_eq!(
            bundle,
            Path::new("/Applications/codexhost.app/Contents/Helpers/CodexHost.app")
        );
        assert_eq!(
            app_bundle(Path::new("/opt/codexhost/libexec/codexhost-shell")),
            None
        );

        let command =
            launch_services_command(bundle, Path::new("/tmp/data"), LaunchMode::Onboarding)
                .unwrap();
        assert_eq!(command.get_program(), "/usr/bin/open");
        let args = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(&args[..4], ["-n", "-g", "-a", &bundle.to_string_lossy()]);
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--env", "CODEXHOST_DATA_DIR=/tmp/data"])
        );
        assert!(args.windows(2).any(|pair| {
            pair[0] == "--env" && pair[1].starts_with("CODEXHOST_LAUNCHER_EXECUTABLE=/")
        }));
        assert_eq!(&args[args.len() - 2..], ["--args", "--onboarding"]);

        let tray_command =
            launch_services_command(bundle, Path::new("/tmp/data"), LaunchMode::Tray).unwrap();
        let tray_args = tray_command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(&tray_args[tray_args.len() - 2..], ["--args", "--tray"]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launch_timeout_stops_only_the_instance_this_launch_started() {
        let data =
            std::env::temp_dir().join(format!("codexhost-shell-launched-{}", std::process::id()));
        fs::create_dir_all(&data).unwrap();
        let shell = Path::new("/bin/sleep");
        let mut process = Command::new(shell).arg("30").spawn().unwrap();
        let identity = codexhost_platform::process_identity(process.id()).unwrap();
        fs::write(
            data.join(INSTANCE),
            json!({
                "pid": identity.id,
                "started_at_micros": identity.started_at_micros,
                "port": 1,
                "nonce": "0".repeat(64),
            })
            .to_string(),
        )
        .unwrap();
        let reaper = thread::spawn(move || process.wait().unwrap());

        // Started before this launch, or a different executable: left alone.
        stop_launched_instance(&data, shell, identity.started_at_micros + 1).unwrap();
        stop_launched_instance(&data, Path::new("/bin/cat"), 0).unwrap();
        assert!(process_instance(identity.id, identity.started_at_micros).is_some());

        stop_launched_instance(&data, shell, identity.started_at_micros).unwrap();
        assert!(!reaper.join().unwrap().success());
        fs::remove_dir_all(data).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn spawn_command_injects_macos_login_shell_path_under_minimal_path() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{SystemTime, UNIX_EPOCH};

        const TEST: &str =
            "desktop_shell::tests::spawn_command_injects_macos_login_shell_path_under_minimal_path";
        const MARKER: &str = "CODEXHOST_TEST_DESKTOP_SHELL_MACOS_PATH";
        if let Some(root) = std::env::var_os(MARKER) {
            let root = PathBuf::from(root);
            let command =
                spawn_command(&root.join("codexhost-shell"), &root, LaunchMode::Main).unwrap();
            let path = command
                .get_envs()
                .find_map(|(key, value)| (key == "PATH").then_some(value))
                .flatten()
                .expect("PATH must be injected on macOS");
            assert_eq!(
                path,
                "/opt/homebrew/bin:/Users/example/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            );
            return;
        }

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "codexhost-shell-path-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let fake_shell = root.join("zsh");
        fs::write(
            &fake_shell,
            "#!/bin/sh\nprintf '\\0CODEXHOST_LOGIN_PATH_V1\\0/opt/homebrew/bin:/Users/example/.local/bin:/usr/bin\\0'\n",
        )
        .unwrap();
        fs::set_permissions(&fake_shell, fs::Permissions::from_mode(0o755)).unwrap();

        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST])
            .env(MARKER, &root)
            .env("HOME", &root)
            .env("SHELL", &fake_shell)
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .status()
            .unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(status.success());
    }

    #[test]
    fn spawn_command_passes_mode_flag_and_ensure_tray_skips_running_shell() {
        let data =
            std::env::temp_dir().join(format!("codexhost-shell-tray-mode-{}", std::process::id()));
        let _ = fs::remove_dir_all(&data);
        fs::create_dir_all(&data).unwrap();
        let missing_shell = data.join("missing-codexhost-shell");

        for (mode, expected) in [
            (LaunchMode::Main, Vec::<&str>::new()),
            (LaunchMode::Onboarding, vec!["--onboarding"]),
            (LaunchMode::Tray, vec!["--tray"]),
        ] {
            let command = spawn_command(&missing_shell, &data, mode).unwrap();
            let args = command
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            assert_eq!(args, expected);
        }

        let current = codexhost_platform::process_snapshot(std::process::id()).unwrap();
        let record = ReadyOwner {
            pid: current.id,
            started_at_micros: current.started_at_micros,
            executable: current.executable,
            version: env!("CARGO_PKG_VERSION").into(),
        };
        fs::write(data.join(READY), serde_json::to_vec(&record).unwrap()).unwrap();
        // A live ready record must short-circuit before spawning `missing_shell`.
        ensure_tray(&missing_shell, &data).unwrap();
        fs::remove_dir_all(&data).unwrap();
    }
}
