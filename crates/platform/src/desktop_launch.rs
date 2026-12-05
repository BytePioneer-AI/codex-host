use std::ffi::OsString;
#[cfg(target_os = "macos")]
use std::os::unix::process::CommandExt;
use std::path::Path;
#[cfg(not(target_os = "windows"))]
use std::process::Child;
use std::process::{Command, Stdio};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::thread;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use super::DesktopIdentity;
#[cfg(target_os = "macos")]
use super::process::desktop_root_snapshots_for_installation;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use super::process::{ObservedProcessTree, ProcessSnapshot, desktop_process_tree};
#[cfg(target_os = "linux")]
use super::process::{
    descendant_snapshots, desktop_root_snapshots, process_snapshot, same_process_instance,
    signal_processes_exact,
};
use super::{
    CODEX_CLI_PATH_ENV, DesktopInstallation, DesktopLaunchMode, PlatformError,
    STOCK_CODEX_PATH_ENV, canonical_existing_file,
};

#[cfg(target_os = "windows")]
pub type DesktopProcess = super::windows_desktop::WindowsDesktopProcess;
#[cfg(not(target_os = "windows"))]
pub type DesktopProcess = Child;

const CODEXHOST_RELEASES_LATEST_URL: &str =
    "https://github.com/BytePioneer-AI/codex-host/releases/latest";
const REMOTE_SSH_MANAGED_ENV: &str = "CODEXHOST_REMOTE_SSH_MANAGED";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const DESKTOP_PRELAUNCH_EXIT_GRACE: Duration = Duration::from_secs(2);
const REMOTE_PROFILE_ONLY_ENVIRONMENT: [&str; 3] = [
    "CODEX_INSTALL_DIR",
    "CODEXHOST_DATA_DIR",
    REMOTE_SSH_MANAGED_ENV,
];

fn remove_codexhost_environment(command: &mut Command, names: impl IntoIterator<Item = OsString>) {
    for name in names {
        if name == super::CODEX_DESKTOP_MANAGED_ENV
            || name == super::CODEX_SERVICE_OWNER_ENV
            || name == CODEX_CLI_PATH_ENV
            || (cfg!(target_os = "windows") && name == "CODEX_NODE_REPL_PATH")
            || name.to_string_lossy().starts_with("CODEXHOST_")
        {
            command.env_remove(name);
        }
    }
}

fn managed_desktop_environment(
    installation: &DesktopInstallation,
    shim_path: &Path,
    additional_environment: &[(OsString, OsString)],
) -> Result<Vec<(OsString, OsString)>, PlatformError> {
    let shim_path = canonical_existing_file(shim_path)?;
    let mut environment = vec![
        (
            OsString::from(CODEX_CLI_PATH_ENV),
            shim_path.as_os_str().to_owned(),
        ),
        (
            OsString::from(STOCK_CODEX_PATH_ENV),
            installation.executable_codex_cli.as_os_str().to_owned(),
        ),
    ];
    environment.extend_from_slice(additional_environment);
    #[cfg(target_os = "windows")]
    if let Some(runtime) =
        managed_node_repl_override(&shim_path, std::env::var_os("CODEX_NODE_REPL_PATH"))
    {
        environment.push((OsString::from("CODEX_NODE_REPL_PATH"), runtime));
    }
    Ok(environment)
}

#[cfg(target_os = "windows")]
fn managed_node_repl_override(shim: &Path, existing: Option<OsString>) -> Option<OsString> {
    const WRAPPER: &str = "codexhost-node-repl.exe";
    if existing.as_ref().is_some_and(|value| {
        !Path::new(value)
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(WRAPPER))
    }) {
        // AppX activation does not inherit the launcher's process environment.
        // Forward custom values (including empty ones), not just non-overrides.
        return existing;
    }
    canonical_existing_file(&shim.with_file_name(WRAPPER))
        .ok()
        .map(|path| path.into_os_string())
}

#[cfg(all(test, target_os = "windows"))]
mod node_repl_override_tests {
    use super::*;

    #[test]
    fn appx_environment_preserves_explicit_node_repl_override() {
        const CHILD: &str = "CODEXHOST_TEST_APPX_NODE_REPL_ENV";
        if std::env::var_os(CHILD).is_none() {
            // Isolate process environment from parallel tests; never mutate the
            // environment of the multi-threaded test runner.
            for value in ["C:/custom tools/工具/node_repl.exe", ""] {
                let mut command = Command::new(std::env::current_exe().unwrap());
                command
                    .args([
                        "--exact",
                        "desktop_launch::node_repl_override_tests::appx_environment_preserves_explicit_node_repl_override",
                        "--nocapture",
                    ])
                    .env(CHILD, "1")
                    .env("CODEX_NODE_REPL_PATH", value);
                super::super::configure_background_command(&mut command);
                let output = command.output().expect("run isolated environment test");
                assert!(
                    output.status.success(),
                    "AppX override {value:?} was not preserved: {}{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr),
                );
            }
            return;
        }

        let directory =
            std::env::temp_dir().join(format!("codexhost-appx-node-env-{}", std::process::id()));
        std::fs::create_dir(&directory).expect("isolated AppX fixture");
        let shim = directory.join("codexhost-shim.exe");
        std::fs::write(&shim, b"fixture").unwrap();
        std::fs::write(directory.join("codexhost-node-repl.exe"), b"fixture").unwrap();
        let installation = DesktopInstallation {
            identity: DesktopIdentity::WindowsPackage {
                package_name: "fixture".into(),
                package_family_name: "fixture".into(),
                appx_activation: Some(super::super::WindowsAppxActivationIdentity {
                    package_full_name: "fixture".into(),
                    app_user_model_id: "fixture!App".into(),
                }),
            },
            version: "1.0.0".into(),
            build: "1".into(),
            asar_integrity: String::new(),
            install_root: directory.clone(),
            desktop_launcher: directory.join("Desktop.exe"),
            desktop_executable: directory.join("Desktop.exe"),
            packaged_codex_cli: directory.join("codex.exe"),
            executable_codex_cli: directory.join("codex.exe"),
        };
        let environment = managed_desktop_environment(&installation, &shim, &[]).unwrap();
        let block = super::super::windows_desktop::windows_environment_block(&environment)
            .expect("serialize the environment passed to AppX");
        std::fs::remove_dir_all(&directory).unwrap();
        let decoded = String::from_utf16(&block).unwrap();
        let actual = decoded
            .split('\0')
            .filter(|entry| entry.starts_with("CODEX_NODE_REPL_PATH="))
            .collect::<Vec<_>>();
        let expected = format!(
            "CODEX_NODE_REPL_PATH={}",
            std::env::var("CODEX_NODE_REPL_PATH").unwrap()
        );
        assert_eq!(actual, [expected.as_str()]);
    }

    #[test]
    fn uses_packaged_wrapper_and_preserves_user_override() {
        let directory =
            std::env::temp_dir().join(format!("codexhost-tool-override-{}", std::process::id()));
        std::fs::create_dir(&directory).expect("isolated launcher fixture");
        let shim = directory.join("codexhost-shim.exe");
        let wrapper = directory.join("codexhost-node-repl.exe");
        assert!(managed_node_repl_override(&shim, None).is_none());
        std::fs::write(&wrapper, b"fixture").unwrap();
        let expected = Some(canonical_existing_file(&wrapper).unwrap().into_os_string());
        assert_eq!(managed_node_repl_override(&shim, None), expected);
        assert_eq!(
            managed_node_repl_override(
                &shim,
                Some("C:/old/libexec/codexhost-node-repl.exe".into())
            ),
            expected
        );
        assert_eq!(
            managed_node_repl_override(&shim, Some("C:/custom/node_repl.exe".into())),
            Some("C:/custom/node_repl.exe".into())
        );
        assert_eq!(
            managed_node_repl_override(&shim, Some(OsString::new())),
            Some(OsString::new())
        );
        std::fs::remove_dir_all(directory).unwrap();
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
fn configure_managed_desktop_environment(
    command: &mut Command,
    inherited: impl IntoIterator<Item = (OsString, OsString)>,
    managed: &[(OsString, OsString)],
) {
    configure_managed_desktop_environment_with_removals(command, inherited, managed, &[]);
}

fn configure_managed_desktop_environment_with_removals(
    command: &mut Command,
    inherited: impl IntoIterator<Item = (OsString, OsString)>,
    managed: &[(OsString, OsString)],
    removed: &[&str],
) {
    // Desktop is a local GUI session, even when launched over SSH. Otherwise its
    // child shells can reapply the remote bootstrap and overwrite the Host paths.
    // Keep SSH_AUTH_SOCK so Git and other tools can still use the user's agent.
    for name in ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"] {
        command.env_remove(name);
    }
    let inherited = inherited.into_iter().collect::<Vec<_>>();
    let inherited_remote_profile = inherited
        .iter()
        .any(|(name, value)| name == REMOTE_SSH_MANAGED_ENV && value == std::ffi::OsStr::new("1"));
    if inherited_remote_profile {
        for name in REMOTE_PROFILE_ONLY_ENVIRONMENT {
            command.env_remove(name);
        }
    }
    for &name in removed {
        command.env_remove(name);
    }
    for (name, _) in &inherited {
        if removed
            .iter()
            .any(|candidate| name.to_string_lossy().eq_ignore_ascii_case(candidate))
        {
            command.env_remove(name);
        }
    }
    for (name, value) in managed {
        command.env(name, value);
    }
}

fn stock_desktop_command(installation: &DesktopInstallation) -> Result<Command, PlatformError> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/open");
        command.arg("-n").arg(&installation.install_root);
        command
    };

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let mut command = Command::new(&installation.desktop_launcher);

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    return Err(PlatformError::Unsupported(
        "stock Desktop launch currently supports Windows, macOS, and Linux only",
    ));

    remove_codexhost_environment(&mut command, std::env::vars_os().map(|(name, _)| name));
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok(command)
}

#[cfg(not(target_os = "windows"))]
pub fn launch_stock_desktop(
    installation: &DesktopInstallation,
) -> Result<DesktopProcess, PlatformError> {
    stock_desktop_command(installation)?
        .spawn()
        .map_err(PlatformError::Io)
}

#[cfg(target_os = "windows")]
pub fn launch_stock_desktop(
    installation: &DesktopInstallation,
) -> Result<DesktopProcess, PlatformError> {
    let DesktopIdentity::WindowsPackage {
        appx_activation, ..
    } = &installation.identity
    else {
        return Err(PlatformError::Invalid(
            "Windows Codex Desktop has no package identity".into(),
        ));
    };
    match appx_activation {
        Some(appx_activation) => super::windows_desktop::activate_stock_desktop(
            &appx_activation.package_full_name,
            &appx_activation.app_user_model_id,
        ),
        None => {
            let child = stock_desktop_command(installation)?
                .spawn()
                .map_err(PlatformError::Io)?;
            Ok(super::windows_desktop::WindowsDesktopProcess::from_child(
                child,
            ))
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn external_url_command(url: &str) -> Command {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/open");
        command.arg(url);
        command
    };

    #[cfg(target_os = "linux")]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(url);
        command
    };

    configure_external_command(&mut command);
    command
}

#[cfg(target_os = "windows")]
pub fn open_external_url(url: &str) -> Result<(), PlatformError> {
    super::windows_ui::open_external_url(url).map_err(PlatformError::Io)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn open_external_url(url: &str) -> Result<(), PlatformError> {
    if !external_url_command(url).spawn()?.wait()?.success() {
        return Err(PlatformError::Invalid(
            "the operating-system URL opener exited unsuccessfully".into(),
        ));
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn open_external_url(_url: &str) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(
        "opening an external URL is supported on Windows, macOS, and Linux only",
    ))
}

/// Open the containing folder on the serving desktop.
#[cfg(target_os = "macos")]
pub fn reveal_file(path: &Path) -> Result<(), PlatformError> {
    let mut command = Command::new("/usr/bin/open");
    command.arg("-R").arg(path);
    configure_external_command(&mut command);
    if !command.status()?.success() {
        return Err(PlatformError::Invalid(
            "Finder could not reveal the file".into(),
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub fn reveal_file(path: &Path) -> Result<(), PlatformError> {
    super::windows_ui::reveal_file(path).map_err(PlatformError::Io)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn reveal_file(path: &Path) -> Result<(), PlatformError> {
    let folder = path.parent().and_then(Path::to_str).ok_or_else(|| {
        PlatformError::Invalid("revealing a file requires a valid parent folder".into())
    })?;
    open_external_url(folder)
}

pub fn open_latest_codexhost_release() -> Result<(), PlatformError> {
    open_external_url(CODEXHOST_RELEASES_LATEST_URL)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn configure_external_command(command: &mut Command) {
    remove_codexhost_environment(command, std::env::vars_os().map(|(name, _)| name));
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    super::configure_background_command(command);
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
fn desktop_launch_command(
    installation: &DesktopInstallation,
    shim_path: &Path,
    mode: DesktopLaunchMode,
    additional_arguments: &[OsString],
    additional_environment: &[(OsString, OsString)],
) -> Result<Command, PlatformError> {
    desktop_launch_command_with_removed_environment(
        installation,
        shim_path,
        mode,
        additional_arguments,
        additional_environment,
        &[],
    )
}

fn desktop_launch_command_with_removed_environment(
    installation: &DesktopInstallation,
    shim_path: &Path,
    mode: DesktopLaunchMode,
    additional_arguments: &[OsString],
    additional_environment: &[(OsString, OsString)],
    removed_environment: &[&str],
) -> Result<Command, PlatformError> {
    let environment = managed_desktop_environment(installation, shim_path, additional_environment)?;

    #[cfg(target_os = "macos")]
    let mut command = match mode {
        DesktopLaunchMode::LaunchServices => {
            let mut command = Command::new("/usr/bin/open");
            command.arg("-n").arg("-W");
            for (key, value) in &environment {
                let key = key.to_str().ok_or_else(|| {
                    PlatformError::Invalid("LaunchServices environment key is not UTF-8".into())
                })?;
                let value = value.to_str().ok_or_else(|| {
                    PlatformError::Invalid(format!(
                        "LaunchServices environment value for {key} is not UTF-8"
                    ))
                })?;
                command.arg("--env").arg(format!("{key}={value}"));
            }
            command.arg(&installation.install_root);
            if !additional_arguments.is_empty() {
                command.arg("--args").args(additional_arguments);
            }
            command
        }
        DesktopLaunchMode::DirectExecutable => {
            let mut command = Command::new(&installation.desktop_executable);
            command.args(additional_arguments).process_group(0);
            command
        }
    };

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let mut command = {
        let program = match mode {
            DesktopLaunchMode::LaunchServices => {
                return Err(PlatformError::Unsupported(
                    "LaunchServices is available on macOS only",
                ));
            }
            #[cfg(target_os = "linux")]
            DesktopLaunchMode::DirectExecutable => &installation.desktop_executable,
            #[cfg(target_os = "windows")]
            DesktopLaunchMode::DirectExecutable => &installation.desktop_launcher,
            #[cfg(target_os = "windows")]
            DesktopLaunchMode::WindowsDirect => &installation.desktop_executable,
        };
        let mut command = Command::new(program);
        command.args(additional_arguments);
        #[cfg(target_os = "linux")]
        super::background::start_in_new_session(&mut command);
        command
    };

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    return Err(PlatformError::Unsupported(
        "managed Desktop launch currently supports Windows, macOS, and Linux only",
    ));

    configure_managed_desktop_environment_with_removals(
        &mut command,
        std::env::vars_os(),
        &environment,
        removed_environment,
    );

    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok(command)
}

#[cfg(not(target_os = "windows"))]
pub fn launch_desktop(
    installation: &DesktopInstallation,
    shim_path: &Path,
    mode: DesktopLaunchMode,
    additional_arguments: &[OsString],
    additional_environment: &[(OsString, OsString)],
) -> Result<DesktopProcess, PlatformError> {
    launch_desktop_with_removed_environment(
        installation,
        shim_path,
        mode,
        additional_arguments,
        additional_environment,
        &[],
    )
}

#[cfg(not(target_os = "windows"))]
pub fn launch_desktop_with_removed_environment(
    installation: &DesktopInstallation,
    shim_path: &Path,
    mode: DesktopLaunchMode,
    additional_arguments: &[OsString],
    additional_environment: &[(OsString, OsString)],
    removed_environment: &[&str],
) -> Result<DesktopProcess, PlatformError> {
    desktop_launch_command_with_removed_environment(
        installation,
        shim_path,
        mode,
        additional_arguments,
        additional_environment,
        removed_environment,
    )?
    .spawn()
    .map_err(PlatformError::Io)
}

#[cfg(target_os = "windows")]
pub fn launch_desktop(
    installation: &DesktopInstallation,
    shim_path: &Path,
    mode: DesktopLaunchMode,
    additional_arguments: &[OsString],
    additional_environment: &[(OsString, OsString)],
) -> Result<DesktopProcess, PlatformError> {
    launch_desktop_with_removed_environment(
        installation,
        shim_path,
        mode,
        additional_arguments,
        additional_environment,
        &[],
    )
}

#[cfg(target_os = "windows")]
pub fn launch_desktop_with_removed_environment(
    installation: &DesktopInstallation,
    shim_path: &Path,
    mode: DesktopLaunchMode,
    additional_arguments: &[OsString],
    additional_environment: &[(OsString, OsString)],
    removed_environment: &[&str],
) -> Result<DesktopProcess, PlatformError> {
    if mode == DesktopLaunchMode::WindowsDirect {
        if !matches!(
            &installation.identity,
            DesktopIdentity::WindowsPackage {
                appx_activation: Some(_),
                ..
            }
        ) {
            return Err(PlatformError::Invalid(
                "--windows-direct requires a registered Codex Desktop Store installation".into(),
            ));
        }
        let mut command = desktop_launch_command_with_removed_environment(
            installation,
            shim_path,
            mode,
            additional_arguments,
            additional_environment,
            removed_environment,
        )?;
        super::process::require_no_running_store_desktop(installation)?;
        return Ok(DesktopProcess::from_child(command.spawn()?));
    }
    if mode != DesktopLaunchMode::DirectExecutable {
        return Err(PlatformError::Unsupported(
            "Windows packaged Desktop requires AppX activation",
        ));
    }
    let DesktopIdentity::WindowsPackage {
        appx_activation, ..
    } = &installation.identity
    else {
        return Err(PlatformError::Invalid(
            "Windows Codex Desktop has no package identity".into(),
        ));
    };
    match appx_activation {
        Some(appx_activation) => {
            let environment =
                managed_desktop_environment(installation, shim_path, additional_environment)?;
            super::windows_desktop::activate_packaged_desktop(
                &appx_activation.package_full_name,
                &appx_activation.app_user_model_id,
                additional_arguments,
                &environment,
            )
        }
        None => {
            let child = desktop_launch_command_with_removed_environment(
                installation,
                shim_path,
                mode,
                additional_arguments,
                additional_environment,
                removed_environment,
            )?
            .spawn()
            .map_err(PlatformError::Io)?;
            Ok(super::windows_desktop::WindowsDesktopProcess::from_child(
                child,
            ))
        }
    }
}

#[cfg(target_os = "linux")]
fn remember_processes(known: &mut Vec<ProcessSnapshot>, processes: &[ProcessSnapshot]) {
    for process in processes {
        if let Some(existing) = known.iter_mut().find(|existing| existing.id == process.id) {
            *existing = process.clone();
        } else {
            known.push(process.clone());
        }
    }
}

#[cfg(target_os = "linux")]
fn cleanup_failed_desktop_launch(
    launch_process: &mut Child,
    observed_members: &[ProcessSnapshot],
) -> Result<(), PlatformError> {
    signal_processes_exact(observed_members, nix::sys::signal::Signal::SIGKILL)?;
    let _ = launch_process.wait();
    Ok(())
}

#[cfg(target_os = "linux")]
fn cleanup_failed_desktop_launch_preserving_conflict(
    launch_process: &mut Child,
    observed_members: &[ProcessSnapshot],
    conflict: PlatformError,
) -> PlatformError {
    match cleanup_failed_desktop_launch(launch_process, observed_members) {
        Ok(()) => conflict,
        Err(cleanup_error) => PlatformError::Invalid(format!(
            "{conflict}; additionally failed to clean up this launch: {cleanup_error}"
        )),
    }
}

#[cfg(all(test, target_os = "linux"))]
thread_local! {
    static STARTUP_POLLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static ROLLBACK_FIXTURE_READY: std::cell::RefCell<Option<std::path::PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(target_os = "linux")]
fn rollback_desktop_launch(
    launch_process: &mut Child,
    last_confirmed: &[(ProcessSnapshot, u64)],
    tree: &mut ObservedProcessTree,
    conflict: PlatformError,
) -> PlatformError {
    let observation = match tree.observe() {
        Ok(confirmed) => {
            return cleanup_failed_desktop_launch_preserving_conflict(
                launch_process,
                &confirmed,
                conflict,
            );
        }
        Err(error) => error,
    };
    use super::process_termination::signal_verified_linux_instance;
    use nix::sys::signal::Signal;
    let mut failure = None;
    for (member, inode) in last_confirmed {
        if member.id == launch_process.id()
            || tree.is_transferred(member.id)
            || tree.is_last_pending(member.id)
        {
            continue;
        }
        let expected_group = (member.process_group_id == tree.process_group_id()
            && member.started_at_micros >= tree.root.started_at_micros)
            .then(|| tree.process_group_id());
        if let Err(error) = signal_verified_linux_instance(
            member,
            *inode,
            expected_group,
            tree.desktop_instance_id(),
            Signal::SIGKILL,
        ) {
            failure.get_or_insert(error);
        }
    }
    // An unreaped direct child cannot have its PID reused. Keep the handle
    // until the kernel confirms exit, even when the tree cannot be classified.
    let cleanup = launch_process.try_wait().and_then(|status| match status {
        Some(_) => Ok(()),
        None => launch_process
            .kill()
            .and_then(|()| launch_process.wait().map(drop)),
    });
    let detail = match cleanup {
        Ok(()) => "launcher reaped".to_owned(),
        Err(error) => format!("launcher cleanup failed: {error}"),
    };
    let detail = match failure {
        Some(error) => format!("{detail}; helper cleanup failed: {error}"),
        None => detail,
    };
    PlatformError::Invalid(format!(
        "{conflict}; incomplete Desktop rollback ({detail}): {observation}"
    ))
}

#[cfg(target_os = "linux")]
fn initial_known_launch_members(
    root: &ProcessSnapshot,
    launcher_instance: &ProcessSnapshot,
    launcher_process_group_id: u32,
    observed_members: &[ProcessSnapshot],
) -> Vec<ProcessSnapshot> {
    observed_members
        .iter()
        .filter(|process| {
            same_process_instance(process, root)
                || (process.process_group_id == launcher_process_group_id
                    && process.started_at_micros >= launcher_instance.started_at_micros)
        })
        .cloned()
        .collect()
}

#[cfg(target_os = "linux")]
fn is_managed_desktop_root(
    launcher_instance: &ProcessSnapshot,
    launcher_process_group_id: u32,
    observed_descendants: &[ProcessSnapshot],
    root: &ProcessSnapshot,
) -> bool {
    root.process_group_id == launcher_process_group_id
        && root.started_at_micros >= launcher_instance.started_at_micros
        // An exec preserves PID/start time but replaces the executable, while
        // a forking wrapper produces a descendant. Exact instance identity is
        // essential: a same-PID process after reuse is never owned.
        && (same_process_instance(root, launcher_instance)
            || observed_descendants
                .iter()
                .any(|descendant| same_process_instance(root, descendant)))
}

/// Select the Desktop root that can be attributed to this exact Launcher
/// instance. `roots` are only the matching Desktop executable roots; a root
/// from another process group or another launcher lineage is a conflict, never
/// a candidate for managed cleanup.
#[cfg(target_os = "linux")]
fn select_managed_desktop_root(
    launcher_instance: &ProcessSnapshot,
    launcher_process_group_id: u32,
    observed_descendants: &[ProcessSnapshot],
    roots: &[ProcessSnapshot],
) -> Result<Option<ProcessSnapshot>, PlatformError> {
    let managed = roots
        .iter()
        .filter(|root| {
            is_managed_desktop_root(
                launcher_instance,
                launcher_process_group_id,
                observed_descendants,
                root,
            )
        })
        .cloned()
        .collect::<Vec<_>>();
    if managed.len() > 1 {
        return Err(PlatformError::Invalid(format!(
            "managed Desktop launch created multiple root processes: {}",
            managed
                .iter()
                .map(|process| process.id.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        )));
    }
    if roots.len() > managed.len() {
        return Err(PlatformError::UnmanagedDesktopConflict);
    }
    Ok(managed.into_iter().next())
}

#[cfg(target_os = "macos")]
fn cleanup_failed_desktop_launch(launch_process: &mut Child, mode: DesktopLaunchMode) {
    if mode == DesktopLaunchMode::DirectExecutable {
        use nix::sys::signal::{Signal, killpg};
        use nix::unistd::Pid;

        if let Ok(process_group) = i32::try_from(launch_process.id()) {
            let _ = killpg(Pid::from_raw(process_group), Signal::SIGKILL);
        }
    }
    let _ = launch_process.kill();
    let _ = launch_process.wait();
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub struct DesktopSession {
    launch_process: Child,
    tree: ObservedProcessTree,
    armed: bool,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl DesktopSession {
    #[must_use]
    pub fn root_snapshot(&self) -> &ProcessSnapshot {
        &self.tree.root
    }

    pub fn observe(&mut self) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        let _ = self.launch_process.try_wait()?;
        self.tree.observe()
    }

    pub fn is_running(&mut self) -> Result<bool, PlatformError> {
        self.tree.root_is_current()
    }

    pub fn terminate(&mut self) -> Result<(), PlatformError> {
        self.tree.signal_exact(nix::sys::signal::Signal::SIGTERM)
    }

    pub fn force_terminate(&mut self) -> Result<(), PlatformError> {
        self.tree.signal_exact(nix::sys::signal::Signal::SIGKILL)
    }

    #[cfg(target_os = "linux")]
    #[must_use]
    pub fn cleanup_skipped_pending_count(&self) -> usize {
        self.tree.cleanup_skipped_pending_count()
    }

    pub fn cleanup_escaped(&mut self, grace: Duration) -> Result<Vec<u32>, PlatformError> {
        let escaped = self.tree.escaped()?;
        #[cfg(target_os = "linux")]
        if self.cleanup_skipped_pending_count() != 0 {
            eprintln!(
                "warn codexhost desktop cleanup skipped_pending={}",
                self.cleanup_skipped_pending_count()
            );
        }
        if escaped.is_empty() {
            return Ok(Vec::new());
        }
        let process_ids = escaped.iter().map(|process| process.id).collect::<Vec<_>>();
        self.tree
            .signal_processes(&escaped, nix::sys::signal::Signal::SIGTERM)?;
        let started = Instant::now();
        let still_live = loop {
            let still_live = self
                .tree
                .escaped()?
                .into_iter()
                .filter(|process| process_ids.contains(&process.id))
                .collect::<Vec<_>>();
            if still_live.is_empty() {
                return Ok(process_ids);
            }
            if started.elapsed() >= grace {
                break still_live;
            }
            thread::sleep(Duration::from_millis(20));
        };
        self.tree
            .signal_processes(&still_live, nix::sys::signal::Signal::SIGKILL)?;
        let forced_at = Instant::now();
        loop {
            let still_live = self
                .tree
                .escaped()?
                .into_iter()
                .filter(|process| process_ids.contains(&process.id))
                .collect::<Vec<_>>();
            if still_live.is_empty() {
                return Ok(process_ids);
            }
            if forced_at.elapsed() >= grace {
                return Err(PlatformError::Invalid(format!(
                    "escaped Desktop descendants remained after forced termination: {}",
                    still_live
                        .iter()
                        .map(|process| process.id.to_string())
                        .collect::<Vec<_>>()
                        .join(",")
                )));
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    pub fn wait_for_exit(&mut self, timeout: Duration) -> Result<bool, PlatformError> {
        let started = Instant::now();
        loop {
            if self.observe()?.is_empty() {
                self.armed = false;
                return Ok(true);
            }
            if started.elapsed() >= timeout {
                return Ok(false);
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn shutdown(&mut self, grace: Duration) -> Result<(), PlatformError> {
        self.terminate()?;
        if !self.wait_for_exit(grace)? {
            self.force_terminate()?;
            if !self.wait_for_exit(grace)? {
                return Err(PlatformError::Invalid(
                    "Desktop process tree did not exit after forced termination".into(),
                ));
            }
        }
        Ok(())
    }

    pub fn disarm_cleanup(&mut self) {
        self.armed = false;
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl Drop for DesktopSession {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.force_terminate();
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn launch_desktop_session(
    installation: &DesktopInstallation,
    shim_path: &Path,
    mode: DesktopLaunchMode,
    additional_arguments: &[OsString],
    additional_environment: &[(OsString, OsString)],
    start_timeout: Duration,
) -> Result<DesktopSession, PlatformError> {
    launch_desktop_session_with_removed_environment(
        installation,
        shim_path,
        mode,
        additional_arguments,
        additional_environment,
        start_timeout,
        &[],
    )
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn wait_for_desktop_prelaunch_exit(
    installation: &DesktopInstallation,
    grace: Duration,
) -> Result<(), PlatformError> {
    // A Desktop that is finishing an external shutdown (e.g. the user just
    // quit it) can still look alive for a moment. Wait a short grace window
    // for it to exit on its own before refusing, so a legitimate restart is
    // not blocked by a stale, terminating process (issue #1576).
    let precheck_started = Instant::now();
    loop {
        if desktop_process_tree(installation)?.is_empty() {
            return Ok(());
        }
        if precheck_started.elapsed() >= grace {
            return Err(PlatformError::Invalid(
                "Codex Desktop is already running; refusing to reuse or terminate it".into(),
            ));
        }
        thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn launch_desktop_session_with_removed_environment(
    installation: &DesktopInstallation,
    shim_path: &Path,
    mode: DesktopLaunchMode,
    additional_arguments: &[OsString],
    additional_environment: &[(OsString, OsString)],
    start_timeout: Duration,
    removed_environment: &[&str],
) -> Result<DesktopSession, PlatformError> {
    // The grace window never outlives the launch budget: if the start timeout
    // is shorter than the prelaunch grace, waiting that long would just
    // convert a "refuse" into a guaranteed timeout later.
    let grace = DESKTOP_PRELAUNCH_EXIT_GRACE.min(start_timeout);
    wait_for_desktop_prelaunch_exit(installation, grace)?;
    #[cfg(target_os = "linux")]
    {
        let mut desktop_instance_nonce = [0; 16];
        std::io::Read::read_exact(
            &mut std::fs::File::open("/dev/urandom")?,
            &mut desktop_instance_nonce,
        )?;
        let desktop_instance_id = format!(
            "desktop-{}-{:032x}",
            std::process::id(),
            u128::from_ne_bytes(desktop_instance_nonce)
        );
        let mut launch_process = desktop_launch_command_with_removed_environment(
            installation,
            shim_path,
            mode,
            additional_arguments,
            additional_environment,
            removed_environment,
        )?
        .env_remove(super::CODEX_SERVICE_OWNER_ENV)
        .env(super::CODEX_DESKTOP_MANAGED_ENV, &desktop_instance_id)
        .spawn()?;
        let launcher_instance = match process_snapshot(launch_process.id()) {
            Ok(launcher) => launcher,
            Err(error) => {
                let _ = launch_process.kill();
                let _ = launch_process.wait();
                return Err(error);
            }
        };
        let launcher_process_group_id = launcher_instance.process_group_id;
        if mode != DesktopLaunchMode::DirectExecutable {
            let _ = cleanup_failed_desktop_launch(
                &mut launch_process,
                std::slice::from_ref(&launcher_instance),
            );
            return Err(PlatformError::Unsupported(
                "managed Linux Desktop launch requires direct-executable mode",
            ));
        }
        if launcher_process_group_id != launcher_instance.id {
            let _ = cleanup_failed_desktop_launch(
                &mut launch_process,
                std::slice::from_ref(&launcher_instance),
            );
            return Err(PlatformError::Invalid(format!(
                "Desktop launcher PID {} did not become process-group leader",
                launcher_instance.id
            )));
        }

        let spawner_executable = process_snapshot(std::process::id())?.executable;
        // The child may still expose this process before exec, or may already
        // be the Desktop executable. Managed Linux launch no longer goes
        // through the official wrapper or its interpreter.
        if launcher_instance.executable != installation.desktop_executable
            && launcher_instance.executable != spawner_executable
        {
            let _ = cleanup_failed_desktop_launch(
                &mut launch_process,
                std::slice::from_ref(&launcher_instance),
            );
            return Err(PlatformError::Invalid(format!(
                "Desktop launcher PID {} did not retain a Desktop executable identity",
                launcher_instance.id
            )));
        }

        let mut last_confirmed = Vec::new();
        let mut launch_tree =
            ObservedProcessTree::new_following_root_exec(launcher_instance.clone());
        launch_tree.set_desktop_instance_id(desktop_instance_id.clone());
        #[cfg(test)]
        let force_rollback = if let Some(ready) = ROLLBACK_FIXTURE_READY.with_borrow(Clone::clone) {
            // Observing the compatibility mirror alone starts the v1 ambiguity window.
            // This fixture exercises rollback after the service has finished registering.
            let deadline = Instant::now() + start_timeout;
            while !ready.exists() {
                if Instant::now() >= deadline {
                    return Err(rollback_desktop_launch(
                        &mut launch_process,
                        &last_confirmed,
                        &mut launch_tree,
                        PlatformError::NotFound("rollback fixture did not become ready".into()),
                    ));
                }
                thread::sleep(Duration::from_millis(10));
            }
            true
        } else {
            false
        };
        let started = Instant::now();
        let mut observed_descendants = Vec::new();
        loop {
            #[cfg(test)]
            STARTUP_POLLS.with(|count| count.set(count.get() + 1));
            let (owned, snapshots) = match launch_tree.observe_with_all_snapshots() {
                Ok((Ok(owned), snapshots)) => (owned, snapshots),
                Ok((Err(error), _)) | Err(error) => {
                    return Err(rollback_desktop_launch(
                        &mut launch_process,
                        &last_confirmed,
                        &mut launch_tree,
                        error,
                    ));
                }
            };
            last_confirmed = owned
                .iter()
                .filter_map(|p| {
                    launch_tree
                        .known_instance_inode(p.id, p.started_at_micros)
                        .map(|inode| (p.clone(), inode))
                })
                .collect();
            let launcher_live = snapshots
                .iter()
                .find(|process| process.id == launcher_instance.id);
            if let Some(current) = launcher_live {
                if !same_process_instance(&launcher_instance, current) {
                    return Err(rollback_desktop_launch(
                        &mut launch_process,
                        &last_confirmed,
                        &mut launch_tree,
                        PlatformError::Invalid(format!(
                            "Desktop launcher PID {} was reused before ownership was established",
                            launcher_instance.id
                        )),
                    ));
                }
                remember_processes(
                    &mut observed_descendants,
                    &descendant_snapshots(&[launcher_instance.id], &snapshots),
                );
            } else if observed_descendants.is_empty() {
                return Err(rollback_desktop_launch(
                    &mut launch_process,
                    &last_confirmed,
                    &mut launch_tree,
                    PlatformError::NotFound(format!(
                        "Desktop launcher PID {} exited before creating an identifiable App process",
                        launcher_instance.id
                    )),
                ));
            }

            let roots = desktop_root_snapshots(&installation.desktop_executable, &snapshots);
            let managed_root = select_managed_desktop_root(
                &launcher_instance,
                launcher_process_group_id,
                &observed_descendants,
                &roots,
            );
            let before_timeout = started.elapsed() < start_timeout;
            #[cfg(test)]
            let before_timeout =
                before_timeout && !(force_rollback && STARTUP_POLLS.with(|polls| polls.get() > 1));
            match managed_root {
                Ok(Some(root)) => {
                    if !owned.iter().any(|p| same_process_instance(p, &root)) {
                        return Err(rollback_desktop_launch(
                            &mut launch_process,
                            &last_confirmed,
                            &mut launch_tree,
                            PlatformError::Invalid(format!(
                                "could not confirm ownership of Desktop root PID {}",
                                root.id
                            )),
                        ));
                    }
                    let initial_known = initial_known_launch_members(
                        &root,
                        &launcher_instance,
                        launcher_process_group_id,
                        &owned,
                    );
                    let mut tree = ObservedProcessTree::new_with_owned_processes(
                        root,
                        Some(launcher_process_group_id),
                        Some(launcher_instance.started_at_micros),
                        initial_known,
                    );
                    tree.set_desktop_instance_id(desktop_instance_id);
                    tree.take_service_observations_from(&mut launch_tree);
                    if let Err(error) = tree.observe() {
                        launch_tree.take_service_observations_from(&mut tree);
                        return Err(rollback_desktop_launch(
                            &mut launch_process,
                            &last_confirmed,
                            &mut launch_tree,
                            error,
                        ));
                    }
                    return Ok(DesktopSession {
                        launch_process,
                        tree,
                        armed: true,
                    });
                }
                Ok(None) if before_timeout => {
                    thread::sleep(Duration::from_millis(50));
                }
                Ok(None) => {
                    return Err(rollback_desktop_launch(
                        &mut launch_process,
                        &last_confirmed,
                        &mut launch_tree,
                        PlatformError::NotFound(
                            "Desktop launch did not create an identifiable App process before timeout"
                                .into(),
                        ),
                    ));
                }
                Err(error) => {
                    return Err(rollback_desktop_launch(
                        &mut launch_process,
                        &last_confirmed,
                        &mut launch_tree,
                        error,
                    ));
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let mut launch_process = desktop_launch_command_with_removed_environment(
            installation,
            shim_path,
            mode,
            additional_arguments,
            additional_environment,
            removed_environment,
        )?
        .spawn()?;
        let started = Instant::now();
        loop {
            let roots = desktop_root_snapshots_for_installation(installation)?;
            match roots.as_slice() {
                [root] => {
                    if mode == DesktopLaunchMode::DirectExecutable
                        && root.process_group_id != root.id
                    {
                        cleanup_failed_desktop_launch(&mut launch_process, mode);
                        return Err(PlatformError::Invalid(format!(
                            "Desktop root PID {} did not become process-group leader",
                            root.id
                        )));
                    }
                    return Ok(DesktopSession {
                        launch_process,
                        tree: ObservedProcessTree::new(root.clone()),
                        armed: true,
                    });
                }
                [] if started.elapsed() < start_timeout => {
                    if let Some(status) = launch_process.try_wait()?
                        && !status.success()
                    {
                        return Err(PlatformError::Invalid(format!(
                            "Desktop launch process exited before creating the App instance: {status}"
                        )));
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                [] => {
                    cleanup_failed_desktop_launch(&mut launch_process, mode);
                    return Err(PlatformError::NotFound(
                        "Desktop launch did not create an identifiable App process before timeout"
                            .into(),
                    ));
                }
                _ => {
                    cleanup_failed_desktop_launch(&mut launch_process, mode);
                    return Err(PlatformError::Invalid(format!(
                        "Desktop launch created multiple root processes: {}",
                        roots
                            .iter()
                            .map(|process| process.id.to_string())
                            .collect::<Vec<_>>()
                            .join(", ")
                    )));
                }
            }
        }
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use std::ffi::OsString;
    use std::fs;
    use std::io::{BufRead, BufReader};
    #[cfg(target_os = "linux")]
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    #[cfg(target_os = "linux")]
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    #[cfg(target_os = "linux")]
    use std::thread;
    use std::time::{Duration, Instant};

    #[cfg(target_os = "macos")]
    use super::desktop_launch_command;
    #[cfg(target_os = "linux")]
    use super::desktop_process_tree;
    #[cfg(target_os = "linux")]
    use super::wait_for_desktop_prelaunch_exit;
    use super::{
        CODEXHOST_RELEASES_LATEST_URL, DesktopSession, configure_managed_desktop_environment,
        external_url_command, remove_codexhost_environment,
    };
    #[cfg(target_os = "linux")]
    use super::{
        STARTUP_POLLS, desktop_launch_command, is_managed_desktop_root, launch_desktop_session,
        rollback_desktop_launch, select_managed_desktop_root, stock_desktop_command,
    };
    use crate::process::{
        ObservedProcessTree, ProcessSnapshot, process_snapshot, same_process_instance,
        unix_process_snapshot,
    };
    use crate::process_exists;
    use crate::temporary_directory;
    #[cfg(target_os = "macos")]
    use crate::{DesktopIdentity, DesktopInstallation, DesktopLaunchMode};
    #[cfg(target_os = "linux")]
    use crate::{DesktopIdentity, DesktopInstallation, DesktopLaunchMode, PlatformError};

    #[cfg(target_os = "linux")]
    fn linux_installation() -> DesktopInstallation {
        DesktopInstallation {
            identity: DesktopIdentity::LinuxPackage {
                package_name: "chatgpt".into(),
                brand: "chatgpt".into(),
                flavor: "prod".into(),
            },
            version: "26.803.81509".into(),
            build: "26.803.81509".into(),
            asar_integrity: format!("sha256:{}", "0".repeat(64)),
            install_root: "/usr/lib/chatgpt".into(),
            desktop_launcher: "/usr/bin/chatgpt".into(),
            desktop_executable: "/usr/lib/chatgpt/ChatGPT".into(),
            packaged_codex_cli: "/usr/lib/chatgpt/resources/codex".into(),
            executable_codex_cli: "/usr/lib/chatgpt/resources/codex".into(),
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn session_cleanup_keeps_previously_transferred_adopted_worker() {
        use std::os::unix::fs::PermissionsExt;
        const ROLE: &str = "CODEXHOST_TEST_SESSION_TRANSFER";
        const TEST: &str =
            "desktop_launch::tests::session_cleanup_keeps_previously_transferred_adopted_worker";
        if std::env::var_os(ROLE).is_none() {
            crate::linux_process_observation::tests::run_with_writable_home(
                "codexhost-session-ledger-XXXXXX",
                |home| {
                    Command::new(std::env::current_exe().unwrap())
                        .args(["--exact", TEST])
                        .env(ROLE, "1")
                        .env("HOME", home)
                        .process_group(0)
                        .output()
                        .unwrap()
                },
            );
            return;
        }
        use std::io::Write;
        nix::sys::prctl::set_child_subreaper(true).unwrap();
        let root = process_snapshot(std::process::id()).unwrap();
        let mut service = Command::new("/bin/sh");
        service
            .args(["-c", "sleep 10 & printf '%s\\n' \"$!\"; read -r release"])
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut service = service.spawn().unwrap();
        let leader = process_snapshot(service.id()).unwrap();
        let path = std::path::PathBuf::from(std::env::var_os("HOME").unwrap())
            .join(".codexhost/independent-processes");
        fs::create_dir_all(&path).unwrap();
        let record = path.join(format!("{}-{}.json", leader.id, leader.started_at_micros));
        fs::write(&record, serde_json::to_vec(&serde_json::json!({"pid": leader.id, "started_at_micros": leader.started_at_micros,"executable": leader.executable})).unwrap()).unwrap();
        fs::set_permissions(&record, fs::Permissions::from_mode(0o600)).unwrap();
        let mut line = String::new();
        BufReader::new(service.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let worker = line.trim().parse::<i32>().unwrap();
        let worker_pid = nix::unistd::Pid::from_raw(worker);
        let launch_process = Command::new("/bin/true").spawn().unwrap();
        let mut session = DesktopSession {
            launch_process,
            tree: ObservedProcessTree::new(root),
            armed: false,
        };
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            assert!(
                !session
                    .observe()
                    .unwrap()
                    .iter()
                    .any(|p| p.id == worker as u32)
            );
            service
                .stdin
                .as_mut()
                .unwrap()
                .write_all(b"release\n")
                .unwrap();
            assert!(service.wait().unwrap().success());
            assert_eq!(
                process_snapshot(worker as u32).unwrap().parent_id,
                std::process::id()
            );
            for _ in 0..2 {
                assert!(
                    !session
                        .observe()
                        .unwrap()
                        .iter()
                        .any(|p| p.id == worker as u32)
                );
            }
            assert!(
                path.join(format!(
                    ".v1-exit.{}-{}",
                    leader.id, leader.started_at_micros
                ))
                .is_file()
            );
            // Fixed legacy records may still be within birth grace; ensure the
            // file is absent so cleanup_escaped exercises the ledger-only path.
            match fs::remove_file(&record) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => panic!("unexpected error removing stale legacy record: {error}"),
            }
            assert!(
                session
                    .cleanup_escaped(Duration::from_secs(1))
                    .unwrap()
                    .is_empty()
            );
            assert_eq!(session.cleanup_skipped_pending_count(), 0);
            assert!(process_snapshot(worker as u32).is_ok());
        }));
        let _ = nix::sys::signal::kill(worker_pid, nix::sys::signal::Signal::SIGKILL);
        let _ = service.kill();
        let _ = service.wait();
        let _ = nix::sys::wait::waitpid(worker_pid, None);
        let _ = session.launch_process.wait();
        outcome.unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn escaped_cleanup_spares_service_worker_adopted_by_rediscovered_helper() {
        use nix::sys::{
            signal::{Signal, kill},
            wait::{WaitStatus, waitpid},
        };
        use nix::unistd::Pid;
        use std::io::Write;
        const TEST: &str = "desktop_launch::tests::escaped_cleanup_spares_service_worker_adopted_by_rediscovered_helper";
        const ROLE: &str = "CODEXHOST_TEST_ESCAPED_ADOPTION";
        const DESKTOP: &str = "escaped-adoption-fixture";
        let command = |role: &str| {
            let mut c = Command::new(std::env::current_exe().unwrap());
            c.args(["--exact", TEST, "--nocapture"]).env(ROLE, role);
            c
        };
        fn pid_line(reader: &mut impl BufRead, prefix: &str) -> u32 {
            loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                if let Some(pid) = line.trim().strip_prefix(prefix) {
                    break pid.parse::<u32>().unwrap();
                }
            }
        }
        match std::env::var(ROLE).as_deref() {
            Ok("supervisor") => {
                let registration = crate::register_independent_service().unwrap();
                let mut c = Command::new("/bin/sleep");
                c.arg("20")
                    .process_group(0)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                registration.configure_managed_child_command(&mut c);
                let worker = c.spawn().unwrap();
                println!("worker {}", worker.id());
                std::mem::forget(registration); // Simulate exit before binding.
                std::mem::forget(worker); // Reaped by the outside observer after adoption.
            }
            Ok("helper") => {
                nix::sys::prctl::set_child_subreaper(true).unwrap();
                let mut c = command("supervisor");
                crate::configure_detached_service_command(&mut c).unwrap();
                let output = c.stdout(Stdio::piped()).output().unwrap();
                assert!(output.status.success());
                let worker = pid_line(&mut BufReader::new(output.stdout.as_slice()), "worker ");
                assert_eq!(
                    process_snapshot(worker).unwrap().parent_id,
                    std::process::id()
                );
                println!("worker {worker}");
                let mut release = String::new();
                std::io::stdin().read_line(&mut release).unwrap();
            }
            Ok("spawner") => {
                let process = command("helper")
                    .process_group(0)
                    .env(crate::CODEX_DESKTOP_MANAGED_ENV, DESKTOP)
                    .stdin(Stdio::inherit())
                    .spawn()
                    .unwrap();
                println!("helper {}", process.id());
                std::mem::forget(process); // The outer subreaper adopts it.
            }
            Ok("observer") => {
                nix::sys::prctl::set_child_subreaper(true).unwrap();
                let desktop = Command::new("/bin/sleep")
                    .arg("20")
                    .process_group(0)
                    .stdout(Stdio::null())
                    .spawn()
                    .unwrap();
                let root = process_snapshot(desktop.id()).unwrap();
                let mut branch = command("spawner")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap();
                let mut hold = branch.stdin.take().unwrap();
                let mut output = BufReader::new(branch.stdout.take().unwrap());
                let helper = pid_line(&mut output, "helper ");
                let worker = pid_line(&mut output, "worker ");
                assert!(branch.wait().unwrap().success());
                assert_eq!(
                    process_snapshot(helper).unwrap().parent_id,
                    std::process::id()
                );
                let mut tree = ObservedProcessTree::new(root);
                tree.set_desktop_instance_id(DESKTOP.into());
                let mut session = DesktopSession {
                    launch_process: desktop,
                    tree,
                    armed: false,
                };
                let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let cleaned = session.cleanup_escaped(Duration::from_secs(2)).unwrap();
                    assert!(cleaned.contains(&helper));
                    assert!(!cleaned.contains(&worker));
                    assert!(matches!(
                        waitpid(Pid::from_raw(helper.try_into().unwrap()), None).unwrap(),
                        WaitStatus::Signaled(_, Signal::SIGTERM, _)
                    ));
                    assert!(process_snapshot(worker).is_ok());
                    assert!(!session.tree.test_is_transferred(worker));
                }));
                let _ = hold.write_all(b"done\n");
                drop(hold);
                let _ = session.launch_process.kill();
                let _ = session.launch_process.wait();
                for pid in [helper, worker] {
                    let pid = Pid::from_raw(pid.try_into().unwrap());
                    let _ = kill(pid, Signal::SIGKILL);
                    let _ = waitpid(pid, None);
                }
                outcome.unwrap();
            }
            _ => crate::linux_process_observation::tests::run_with_writable_home(
                "codexhost-escaped-adoption-XXXXXX",
                |home| command("observer").env("HOME", home).output().unwrap(),
            ),
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn failed_rollback_observation_reaps_the_launcher_and_reports_partial_cleanup() {
        use nix::errno::Errno;
        use nix::sys::wait::{WaitPidFlag, waitpid};
        use nix::unistd::Pid;
        let mut launcher = Command::new("/bin/sleep").arg("10").spawn().unwrap();
        let mut root = process_snapshot(launcher.id()).unwrap();
        root.started_at_micros += 1;
        let mut tree = ObservedProcessTree::new(root);
        let error = super::rollback_desktop_launch(
            &mut launcher,
            &[],
            &mut tree,
            PlatformError::Invalid("launch conflict".into()),
        );
        assert!(
            error
                .to_string()
                .contains("launch conflict; incomplete Desktop rollback")
        );
        assert_eq!(
            waitpid(
                Pid::from_raw(launcher.id().try_into().unwrap()),
                Some(WaitPidFlag::WNOHANG)
            ),
            Err(Errno::ECHILD)
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn failed_desktop_launch_rollback_re_verifies_prior_confirmed_helper_when_final_observe_fails()
    {
        use nix::sys::signal::Signal;
        use nix::sys::wait::{WaitPidFlag, WaitStatus, waitpid};
        use nix::unistd::Pid;
        use std::os::unix::process::CommandExt;
        const TEST: &str = "desktop_launch::tests::failed_desktop_launch_rollback_re_verifies_prior_confirmed_helper_when_final_observe_fails";
        const ROLE: &str = "CODEXHOST_TEST_ROLLBACK_OBSERVE_ERROR";
        const DESKTOP: &str = "desktop-rollback";
        match std::env::var(ROLE).as_deref() {
            Ok("service") => {
                let _registration = crate::register_independent_service().unwrap();
                println!("ready");
                std::thread::park_timeout(Duration::from_secs(10));
            }
            Ok("launcher") => {
                let worker = |service: bool| {
                    let mut cmd = Command::new("/bin/sleep");
                    cmd.arg("10").process_group(0).stdout(Stdio::null());
                    if service {
                        cmd.env(crate::CODEX_SERVICE_OWNER_ENV, "unbound");
                    }
                    cmd.spawn().unwrap()
                };
                let helper = worker(false);
                let pending = worker(true);
                let mut cmd = Command::new(std::env::current_exe().unwrap());
                cmd.args(["--exact", TEST, "--nocapture"])
                    .env(ROLE, "service");
                crate::configure_detached_service_command(&mut cmd).unwrap();
                let mut service = cmd
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap();
                assert!(
                    BufReader::new(service.stdout.take().unwrap())
                        .lines()
                        .any(|line| line.unwrap() == "ready")
                );
                println!("children {} {} {}", helper.id(), pending.id(), service.id());
                let _ = std::io::stdin().read_line(&mut String::new());
                drop((helper, pending, service));
            }
            Ok("observer") => {
                use nix::sys::signal::kill;
                nix::sys::prctl::set_child_subreaper(true).unwrap();
                let mut launcher = Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", TEST, "--nocapture"])
                    .env(ROLE, "launcher")
                    .env(crate::CODEX_DESKTOP_MANAGED_ENV, DESKTOP)
                    .env_remove(crate::CODEX_SERVICE_OWNER_ENV)
                    .process_group(0)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap();
                let ids = BufReader::new(launcher.stdout.take().unwrap())
                    .lines()
                    .find_map(|line| line.unwrap().strip_prefix("children ").map(str::to_owned))
                    .unwrap();
                let ids: Vec<u32> = ids
                    .split_whitespace()
                    .map(|id| id.parse().unwrap())
                    .collect();
                let [helper, pending, service] = ids[..] else {
                    panic!("missing rollback workers");
                };
                let mut unrelated = Command::new("/bin/sleep")
                    .arg("10")
                    .process_group(0)
                    .env(crate::CODEX_DESKTOP_MANAGED_ENV, DESKTOP)
                    .env_remove(crate::CODEX_SERVICE_OWNER_ENV)
                    .spawn()
                    .unwrap();
                let mut moved_group = Command::new("/bin/sleep")
                    .arg("10")
                    .process_group(0)
                    .env_remove(crate::CODEX_DESKTOP_MANAGED_ENV)
                    .env_remove(crate::CODEX_SERVICE_OWNER_ENV)
                    .spawn()
                    .unwrap();
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let root = process_snapshot(launcher.id()).unwrap();
                    let mut tree = ObservedProcessTree::new(root.clone());
                    tree.set_desktop_instance_id(DESKTOP.into());
                    let prior = tree.observe().unwrap();
                    assert!(prior.iter().any(|p| p.id == helper));
                    assert!(tree.is_transferred(service));
                    assert!(tree.is_last_pending(pending));
                    let mut last_confirmed: Vec<_> = prior
                        .into_iter()
                        .filter(|p| p.id != unrelated.id())
                        .map(|p| {
                            let inode = tree
                                .known_instance_inode(p.id, p.started_at_micros)
                                .unwrap();
                            (p, inode)
                        })
                        .collect();
                    let stat_inode = |pid| {
                        use std::os::unix::fs::MetadataExt;
                        std::fs::metadata(format!("/proc/{pid}/stat"))
                            .unwrap()
                            .ino()
                    };
                    let reused = process_snapshot(unrelated.id()).unwrap();
                    let wrong_inode = stat_inode(reused.id) ^ 1;
                    last_confirmed.push((reused, wrong_inode));
                    tree.root.executable = "/fixture/force-observe-error".into();
                    let observation = tree.observe().unwrap_err();
                    let stale_group_snapshot = |pid| {
                        let mut p = process_snapshot(pid).unwrap();
                        assert_ne!(p.process_group_id, root.process_group_id);
                        p.process_group_id = root.process_group_id;
                        p
                    };
                    let moved = stale_group_snapshot(moved_group.id());
                    let inode = stat_inode(moved.id);
                    last_confirmed.push((moved, inode));
                    for pid in [pending, service] {
                        last_confirmed.push((process_snapshot(pid).unwrap(), stat_inode(pid)));
                    }
                    let error = rollback_desktop_launch(
                        &mut launcher,
                        &last_confirmed,
                        &mut tree,
                        PlatformError::NotFound("test rollback".into()),
                    );
                    assert!(
                        error
                            .to_string()
                            .contains("test rollback; incomplete Desktop rollback")
                    );
                    assert!(error.to_string().contains(&observation.to_string()));
                    assert!(!launcher.wait().unwrap().success());
                    let helper = Pid::from_raw(helper as i32);
                    assert_eq!(
                        waitpid(helper, None).unwrap(),
                        WaitStatus::Signaled(helper, Signal::SIGKILL, false)
                    );
                    assert!(process_snapshot(pending).is_ok());
                    assert!(process_snapshot(service).is_ok());
                    assert!(unrelated.try_wait().unwrap().is_none());
                    assert!(moved_group.try_wait().unwrap().is_none());
                }));
                for child in [&mut unrelated, &mut moved_group] {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                let _ = launcher.kill();
                let _ = launcher.wait();
                for id in ids {
                    let pid = Pid::from_raw(id as i32);
                    if matches!(
                        waitpid(pid, Some(WaitPidFlag::WNOHANG)),
                        Ok(WaitStatus::StillAlive)
                    ) {
                        let _ = kill(pid, Signal::SIGKILL);
                        let _ = waitpid(pid, None);
                    }
                }
                result.unwrap();
            }
            _ => {
                crate::linux_process_observation::tests::run_with_writable_home(
                    "codexhost-rollback-observe-error-XXXXXX",
                    |home| {
                        Command::new(std::env::current_exe().unwrap())
                            .args(["--exact", TEST, "--nocapture"])
                            .env("HOME", home)
                            .env(ROLE, "observer")
                            .output()
                            .unwrap()
                    },
                );
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn failed_launch_rollback_cleans_only_confirmed_cross_group_helper() {
        use nix::sys::{
            signal::{Signal, kill},
            wait::waitpid,
        };
        use nix::unistd::Pid;
        const TEST: &str = "desktop_launch::tests::failed_launch_rollback_cleans_only_confirmed_cross_group_helper";
        const ROLE: &str = "CODEXHOST_TEST_FAILED_ROLLBACK";
        const PID_FILE: &str = "CODEXHOST_TEST_FAILED_ROLLBACK_PIDS";
        let command = |role: &str| {
            let mut c = Command::new(std::env::current_exe().unwrap());
            c.args(["--exact", TEST, "--nocapture"]).env(ROLE, role);
            c
        };
        match std::env::var(ROLE).as_deref() {
            Ok("service") => {
                let _registered = crate::register_independent_service().unwrap();
                println!("ready");
                std::thread::park_timeout(Duration::from_secs(20));
            }
            Ok("launcher") => {
                let worker = |desktop: bool| {
                    let mut c = Command::new("/bin/sleep");
                    c.arg("20").process_group(0).stdout(Stdio::null());
                    if !desktop {
                        c.env_remove(crate::CODEX_DESKTOP_MANAGED_ENV);
                        c.env(crate::CODEX_SERVICE_OWNER_ENV, "unbound");
                    }
                    c.spawn().unwrap()
                };
                let helper = worker(true);
                let pending = worker(false);
                let mut c = command("service");
                crate::configure_detached_service_command(&mut c).unwrap();
                let mut service = c
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap();
                assert!(
                    BufReader::new(service.stdout.take().unwrap())
                        .lines()
                        .any(|line| line.unwrap() == "ready")
                );
                let ready = std::path::PathBuf::from(std::env::var_os(PID_FILE).unwrap());
                let staging = ready.with_extension("tmp");
                fs::write(
                    &staging,
                    format!("{} {} {}", helper.id(), pending.id(), service.id()),
                )
                .unwrap();
                fs::rename(staging, ready).unwrap();
                std::thread::park_timeout(Duration::from_secs(20));
                drop((helper, pending, service)); // Outer subreaper reaps them.
            }
            Ok("observer") => {
                nix::sys::prctl::set_child_subreaper(true).unwrap();
                let fixture = temporary_directory("codexhost-rollback-executable");
                let image = fixture.join("ChatGPT");
                std::os::unix::fs::symlink(std::env::current_exe().unwrap(), &image).unwrap();
                let mut installation = linux_installation();
                installation.desktop_executable = image;
                installation.install_root = fixture.clone();
                let pid_file = fixture.join("children");
                // The observer is a dedicated subreaper subprocess. Also reap
                // partial fixtures when registration or startup fails early.
                struct ReapFixture;
                impl Drop for ReapFixture {
                    fn drop(&mut self) {
                        for child in crate::process_snapshots().unwrap_or_default() {
                            if child.parent_id == std::process::id() {
                                let pid = Pid::from_raw(child.id.try_into().unwrap());
                                let _ = kill(pid, Signal::SIGKILL);
                                let _ = waitpid(pid, None);
                            }
                        }
                    }
                }
                let _reap = ReapFixture;
                super::super::process::take_proc_enumerations();
                STARTUP_POLLS.with(|count| count.set(0));
                super::ROLLBACK_FIXTURE_READY
                    .with_borrow_mut(|ready| *ready = Some(pid_file.clone()));
                let failure = launch_desktop_session(
                    &installation,
                    Path::new("/bin/true"),
                    DesktopLaunchMode::DirectExecutable,
                    &["--exact".into(), TEST.into(), "--nocapture".into()],
                    &[
                        (ROLE.into(), "launcher".into()),
                        (PID_FILE.into(), pid_file.clone().into_os_string()),
                    ],
                    Duration::from_secs(15),
                );
                super::ROLLBACK_FIXTURE_READY.with_borrow_mut(|ready| *ready = None);
                let polls = STARTUP_POLLS.with(|count| count.replace(0));
                let enumerations = super::super::process::take_proc_enumerations();
                let error = failure.err().expect("expected Desktop launch to time out");
                assert!(
                    matches!(&error, PlatformError::NotFound(message) if message.contains("before timeout")),
                    "{error}"
                );
                assert!(polls > 1);
                // One preflight, each startup poll, one rollback scan, and exact cleanup.
                assert_eq!(enumerations, polls + 3);
                let pids: Vec<u32> = fs::read_to_string(&pid_file)
                    .unwrap()
                    .split_whitespace()
                    .map(|pid| pid.parse().unwrap())
                    .collect();
                let [helper, pending, service] = pids[..] else {
                    panic!("expected three children")
                };
                let helper_pid = Pid::from_raw(helper.try_into().unwrap());
                let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let deadline = Instant::now() + Duration::from_secs(2);
                    loop {
                        use nix::sys::wait::{WaitPidFlag, WaitStatus};
                        match waitpid(helper_pid, Some(WaitPidFlag::WNOHANG)).unwrap() {
                            WaitStatus::Signaled(_, Signal::SIGKILL, _) => break,
                            WaitStatus::StillAlive if Instant::now() < deadline => {
                                std::thread::yield_now()
                            }
                            status => panic!("unexpected rollback helper status: {status:?}"),
                        }
                    }
                    assert!(process_snapshot(pending).is_ok());
                    assert!(process_snapshot(service).is_ok());
                }));
                for pid in [helper, pending, service] {
                    let pid = Pid::from_raw(pid.try_into().unwrap());
                    if matches!(
                        waitpid(pid, Some(nix::sys::wait::WaitPidFlag::WNOHANG)),
                        Ok(nix::sys::wait::WaitStatus::StillAlive)
                    ) {
                        let _ = kill(pid, Signal::SIGKILL);
                        let _ = waitpid(pid, None);
                    }
                }
                fs::remove_dir_all(fixture).unwrap();
                outcome.unwrap();
            }
            _ => crate::linux_process_observation::tests::run_with_writable_home(
                "codexhost-startup-rollback-XXXXXX",
                |home| command("observer").env("HOME", home).output().unwrap(),
            ),
        }
    }

    fn spawned_sleep_snapshot(process_id: u32) -> ProcessSnapshot {
        let expected_executable = std::fs::canonicalize("/bin/sleep").expect("canonical sleep");
        let started = Instant::now();
        loop {
            let snapshot = unix_process_snapshot(process_id).expect("snapshot spawned sleep");
            if snapshot.executable == expected_executable {
                return snapshot;
            }
            assert!(
                started.elapsed() < Duration::from_secs(2),
                "spawned sleep did not exec before supervision"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[cfg(target_os = "linux")]
    fn snapshot(
        id: u32,
        parent_id: u32,
        process_group_id: u32,
        executable: &str,
        started_at_micros: u64,
    ) -> ProcessSnapshot {
        ProcessSnapshot {
            id,
            parent_id,
            process_group_id,
            executable: executable.into(),
            started_at_micros,
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_managed_launches_the_desktop_executable_without_the_official_launcher() {
        let installation = linux_installation();
        let stock = stock_desktop_command(&installation).expect("stock Desktop command");
        assert_eq!(stock.get_program(), installation.desktop_launcher);
        let managed = desktop_launch_command(
            &installation,
            Path::new("/usr/bin/true"),
            DesktopLaunchMode::DirectExecutable,
            &[],
            &[],
        )
        .expect("managed Desktop command");
        assert_eq!(managed.get_program(), installation.desktop_executable);
        assert_ne!(
            installation.desktop_launcher,
            installation.desktop_executable
        );
    }

    #[cfg(target_os = "linux")]
    fn copy_fake_desktop_executable(directory: &Path) -> PathBuf {
        let desktop = directory.join("ChatGPT");
        fs::copy("/bin/sleep", &desktop).expect("copy fake Desktop");
        fs::set_permissions(&desktop, fs::Permissions::from_mode(0o755))
            .expect("make fake Desktop executable");
        let desktop = desktop.canonicalize().expect("canonical fake Desktop");
        // Under parallel test threads on Linux, a sibling fork() during fs::copy
        // can briefly keep the writable fd open until execve(), causing ETXTBSY.
        // Drain that window once so subsequent spawns of this binary never race.
        for attempt in 0..50 {
            match Command::new(&desktop)
                .arg("0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
            {
                Ok(status) if status.success() => return desktop,
                Ok(status) => panic!("probe fake Desktop exited with {status}"),
                Err(error)
                    if error.kind() == std::io::ErrorKind::ExecutableFileBusy && attempt < 49 =>
                {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("probe fake Desktop: {error}"),
            }
        }
        unreachable!("probe loop returns or panics");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn prelaunch_precheck_waits_for_a_terminating_desktop_to_exit() {
        let directory = temporary_directory("codexhost-precheck-grace");
        let desktop = copy_fake_desktop_executable(&directory);
        let mut installation = linux_installation();
        installation.install_root = directory.clone();
        installation.desktop_launcher = desktop.clone();
        installation.desktop_executable = desktop.clone();
        installation.packaged_codex_cli = "/bin/true".into();
        installation.executable_codex_cli = "/bin/true".into();

        // A stale Desktop instance that is finishing its shutdown: it matches
        // the precheck scan but exits well inside the grace window.
        let mut exiting = Command::new(&desktop)
            .arg("0.5")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn terminating fake Desktop");

        // The fake process must actually be observed alive before the launch
        // precheck runs; otherwise this test proves nothing about the grace
        // wait (a process that already exited passes trivially).
        let observed = desktop_process_tree(&installation).expect("scan fake Desktop");
        assert!(
            !observed.is_empty(),
            "terminating fake Desktop must be visible to the precheck scan"
        );

        // Reap the fake Desktop from a background thread while the main
        // thread enters the launch path concurrently, so the precheck genuinely
        // observes a live process that exits inside the grace window.
        let reaper = thread::spawn(move || exiting.wait().expect("reap fake Desktop"));

        let mut session = launch_desktop_session(
            &installation,
            Path::new("/bin/true"),
            DesktopLaunchMode::DirectExecutable,
            &[OsString::from("30")],
            &[],
            Duration::from_secs(2),
        )
        .expect("launch proceeds once the terminating Desktop exits");
        reaper.join().expect("reaper thread");
        session
            .shutdown(Duration::from_secs(2))
            .expect("stop fake Desktop");
        fs::remove_dir_all(directory).expect("remove precheck fixture");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn prelaunch_precheck_refuses_a_desktop_alive_past_the_grace_window() {
        let directory = temporary_directory("codexhost-precheck-refuse");
        let desktop = copy_fake_desktop_executable(&directory);
        let mut installation = linux_installation();
        installation.install_root = directory.clone();
        installation.desktop_launcher = desktop.clone();
        installation.desktop_executable = desktop.clone();
        installation.packaged_codex_cli = "/bin/true".into();
        installation.executable_codex_cli = "/bin/true".into();

        let mut alive = Command::new(&desktop)
            .arg("10")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn surviving fake Desktop");
        assert!(
            !desktop_process_tree(&installation)
                .expect("scan fake Desktop")
                .is_empty(),
            "surviving fake Desktop must be visible to the precheck scan"
        );

        let result = wait_for_desktop_prelaunch_exit(&installation, Duration::from_millis(200));
        assert!(result.is_err(), "a Desktop alive past the grace is refused");
        let _ = alive.kill();
        let _ = alive.wait();
        fs::remove_dir_all(directory).expect("remove precheck fixture");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn managed_launch_supervises_the_desktop_executable_directly() {
        let directory = temporary_directory("codexhost-direct-desktop");
        let desktop = copy_fake_desktop_executable(&directory);
        let launcher = directory.join("codex-launcher");
        fs::write(&launcher, b"#!/bin/sh\nexit 1\n").expect("write unused official launcher");
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755))
            .expect("make unused launcher executable");
        let mut installation = linux_installation();
        installation.install_root = directory.clone();
        installation.desktop_launcher = launcher;
        installation.desktop_executable = desktop.clone();
        installation.packaged_codex_cli = "/bin/true".into();
        installation.executable_codex_cli = "/bin/true".into();

        let mut session = launch_desktop_session(
            &installation,
            Path::new("/bin/true"),
            DesktopLaunchMode::DirectExecutable,
            &[OsString::from("30")],
            &[],
            Duration::from_secs(2),
        )
        .expect("launch Desktop executable directly");
        assert_eq!(session.root_snapshot().executable, desktop);
        // A background process group that keeps the invoking terminal can be
        // stopped by job control (issue #167); the Desktop must lead its own
        // session, which also keeps PGID == PID for group-based ownership.
        let root = nix::unistd::Pid::from_raw(
            i32::try_from(session.root_snapshot().id).expect("Desktop PID fits i32"),
        );
        assert_eq!(
            nix::unistd::getsid(Some(root)).expect("read Desktop session"),
            root
        );
        assert_eq!(
            session.root_snapshot().process_group_id,
            session.root_snapshot().id
        );
        session
            .shutdown(Duration::from_secs(2))
            .expect("stop fake Desktop");
        fs::remove_dir_all(directory).expect("remove direct Desktop fixture");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launch_ownership_does_not_pretrust_cross_group_members() {
        use crate::linux_process_observation::{ProcInodes, ProcessImage, resolve_tree_candidates};
        use crate::unix_process_observation::ProcessIdentity;

        let root = snapshot(10, 1, 10, "/fixture/root", 100);
        let worker = snapshot(11, 10, 11, "/fixture/worker", 101);
        let members = [root.clone(), worker.clone()];
        let initial_known = super::initial_known_launch_members(&root, &root, 10, &members);
        assert_eq!(initial_known.as_slice(), std::slice::from_ref(&root));
        let mut tree = super::ObservedProcessTree::new_with_owned_processes(
            root.clone(),
            Some(10),
            Some(100),
            initial_known,
        );
        tree.set_desktop_instance_id("startup".into());
        let samples = members.iter().map(|p| {
            Ok((
                ProcessIdentity {
                    id: p.id,
                    parent_id: p.parent_id,
                    process_group_id: p.process_group_id,
                    started_at_micros: p.started_at_micros,
                },
                ProcInodes {
                    own: u64::from(p.id),
                    parent: Some(u64::from(p.parent_id)),
                    parent_confirmed: true,
                    session: Some(p.id),
                },
                p.executable.clone(),
            ))
        });
        let mut scan = resolve_tree_candidates(
            samples,
            &root,
            [root.id],
            Some((10, 100)),
            |_| Ok(None),
            |_, image, _| Ok(ProcessImage::Live(image)),
        )
        .unwrap();
        scan.set_unknown_schema_fixture("/fixture/future.json".into(), 99);
        scan.set_ownership_markers(worker.id, Some("startup"), None);
        assert_eq!(tree.observe_linux_scan(scan).unwrap(), [root]);
        assert_eq!(tree.cleanup_skipped_pending_count(), 1);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launch_ownership_rejects_an_independent_root_after_precheck() {
        let launcher = snapshot(10, 1, 10, "/usr/lib/chatgpt/codex-launcher", 100);
        let independent = snapshot(20, 1, 20, "/usr/lib/chatgpt/ChatGPT", 101);
        assert!(!is_managed_desktop_root(&launcher, 10, &[], &independent));
        assert!(matches!(
            select_managed_desktop_root(&launcher, 10, &[], &[independent]),
            Err(PlatformError::UnmanagedDesktopConflict)
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launch_ownership_rejects_a_managed_and_independent_root_together() {
        let launcher = snapshot(10, 1, 10, "/usr/lib/chatgpt/codex-launcher", 100);
        let managed = snapshot(11, 10, 10, "/usr/lib/chatgpt/ChatGPT", 101);
        let independent = snapshot(20, 1, 20, "/usr/lib/chatgpt/ChatGPT", 102);
        assert!(matches!(
            select_managed_desktop_root(
                &launcher,
                10,
                &[managed],
                &[
                    snapshot(11, 10, 10, "/usr/lib/chatgpt/ChatGPT", 101,),
                    independent
                ]
            ),
            Err(PlatformError::UnmanagedDesktopConflict)
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launch_ownership_accepts_the_wrapper_exec_path() {
        let launcher = snapshot(10, 1, 10, "/usr/lib/chatgpt/codex-launcher", 100);
        let execed = snapshot(10, 1, 10, "/usr/lib/chatgpt/ChatGPT", 100);
        assert!(is_managed_desktop_root(&launcher, 10, &[], &execed));
        assert_eq!(
            select_managed_desktop_root(&launcher, 10, &[], std::slice::from_ref(&execed))
                .expect("selection"),
            Some(execed)
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launch_ownership_accepts_only_an_exact_launcher_descendant_in_its_group() {
        let launcher = snapshot(10, 1, 10, "/usr/lib/chatgpt/codex-launcher", 100);
        let managed = snapshot(11, 10, 10, "/usr/lib/chatgpt/ChatGPT", 101);
        let wrong_group = snapshot(12, 10, 12, "/usr/lib/chatgpt/ChatGPT", 102);
        let unrelated = snapshot(13, 1, 10, "/usr/lib/chatgpt/ChatGPT", 103);
        assert!(is_managed_desktop_root(
            &launcher,
            10,
            std::slice::from_ref(&managed),
            &managed,
        ));
        assert!(!is_managed_desktop_root(
            &launcher,
            10,
            &[managed.clone(), wrong_group.clone()],
            &wrong_group,
        ));
        assert!(!is_managed_desktop_root(
            &launcher,
            10,
            &[managed],
            &unrelated
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launcher_identity_reuse_cannot_be_used_for_cleanup() {
        let launcher = snapshot(10, 1, 10, "/usr/lib/chatgpt/codex-launcher", 100);
        let reused = snapshot(10, 1, 10, "/usr/lib/chatgpt/ChatGPT", 101);
        assert!(!is_managed_desktop_root(&launcher, 10, &[], &reused));
        assert!(matches!(
            select_managed_desktop_root(&launcher, 10, &[], &[reused]),
            Err(PlatformError::UnmanagedDesktopConflict)
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cleanup_failure_does_not_hide_an_unmanaged_desktop_conflict() {
        let launcher = snapshot(10, 1, 10, "/usr/lib/chatgpt/codex-launcher", 100);
        let result = super::cleanup_failed_desktop_launch_preserving_conflict(
            &mut Command::new("/bin/true")
                .spawn()
                .expect("spawn cleanup fixture"),
            std::slice::from_ref(&launcher),
            PlatformError::UnmanagedDesktopConflict,
        );
        assert!(match result {
            PlatformError::UnmanagedDesktopConflict => true,
            PlatformError::Invalid(message) => message.contains("outside codexhost"),
            _ => false,
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn observed_session_cleanup_does_not_signal_an_unrelated_group() {
        let mut own_command = Command::new("/bin/sleep");
        own_command
            .arg("30")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut own = own_command.spawn().expect("spawn owned fixture");
        let own_snapshot = spawned_sleep_snapshot(own.id());

        let mut independent_command = Command::new("/bin/sleep");
        independent_command
            .arg("30")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut independent = independent_command
            .spawn()
            .expect("spawn independent fixture");
        let independent_snapshot = spawned_sleep_snapshot(independent.id());

        super::cleanup_failed_desktop_launch(&mut own, std::slice::from_ref(&own_snapshot))
            .expect("clean owned fixture");
        let started = Instant::now();
        while own.try_wait().expect("wait owned fixture").is_none() {
            assert!(started.elapsed() < Duration::from_secs(2));
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(process_exists(independent_snapshot.id));
        independent.kill().expect("stop independent fixture");
        let _ = independent.wait().expect("reap independent fixture");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launch_services_forwards_only_the_ephemeral_inspector_argument() {
        let directory = temporary_directory("codexhost-desktop-launch-args");
        let shim = directory.join("codexhost-shim");
        fs::write(&shim, b"shim").expect("write fake Shim");
        let installation = DesktopInstallation {
            #[cfg(target_os = "macos")]
            identity: DesktopIdentity::MacOsBundle {
                bundle_identifier: "com.openai.codex".into(),
            },
            #[cfg(target_os = "linux")]
            identity: DesktopIdentity::LinuxPackage {
                package_name: "chatgpt".into(),
                brand: "chatgpt".into(),
                flavor: "prod".into(),
            },
            version: "1.0.0".into(),
            build: "100".into(),
            asar_integrity: format!("sha256:{}", "0".repeat(64)),
            install_root: "/Applications/ChatGPT.app".into(),
            desktop_launcher: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT".into(),
            desktop_executable: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT".into(),
            packaged_codex_cli: "/Applications/ChatGPT.app/Contents/Resources/codex".into(),
            executable_codex_cli: "/Applications/ChatGPT.app/Contents/Resources/codex".into(),
        };
        let command = desktop_launch_command(
            &installation,
            &shim,
            DesktopLaunchMode::LaunchServices,
            &[OsString::from("--inspect=127.0.0.1:43123")],
            &[],
        )
        .expect("LaunchServices command");
        let arguments = command
            .get_args()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert!(
            arguments
                .windows(2)
                .any(|pair| pair == ["--args", "--inspect=127.0.0.1:43123"])
        );
        assert!(
            !arguments
                .iter()
                .any(|argument| argument.contains("remote-debugging"))
        );
        fs::remove_dir_all(directory).expect("remove launch fixture");
    }

    #[test]
    fn latest_release_uses_only_the_fixed_github_url() {
        let command = external_url_command(CODEXHOST_RELEASES_LATEST_URL);
        #[cfg(target_os = "macos")]
        assert_eq!(command.get_program(), "/usr/bin/open");
        #[cfg(target_os = "linux")]
        assert_eq!(command.get_program(), "xdg-open");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [CODEXHOST_RELEASES_LATEST_URL]
        );
    }

    #[test]
    fn stock_launch_removes_all_codexhost_environment() {
        let mut command = Command::new("/usr/bin/true");
        remove_codexhost_environment(
            &mut command,
            [
                OsString::from("CODEX_CLI_PATH"),
                OsString::from("CODEXHOST_HOST_RUNTIME_PATH"),
                OsString::from("UNRELATED"),
            ],
        );
        let environment = command.get_envs().collect::<Vec<_>>();
        assert!(environment.contains(&(std::ffi::OsStr::new("CODEX_CLI_PATH"), None)));
        assert!(
            environment.contains(&(std::ffi::OsStr::new("CODEXHOST_HOST_RUNTIME_PATH"), None,))
        );
        assert!(!environment.iter().any(|(name, _)| *name == "UNRELATED"));
    }

    #[test]
    fn managed_launch_replaces_remote_profile_bootstrap_environment() {
        let mut command = Command::new("/usr/bin/true");
        configure_managed_desktop_environment(
            &mut command,
            [
                (
                    OsString::from("CODEX_INSTALL_DIR"),
                    OsString::from("/remote/bin"),
                ),
                (
                    OsString::from("CODEXHOST_DATA_DIR"),
                    OsString::from("/remote/data"),
                ),
                (
                    OsString::from("CODEXHOST_HOST_RUNTIME_PATH"),
                    OsString::from("/remote/runtime/app/host-runtime.mjs"),
                ),
                (
                    OsString::from("CODEXHOST_REMOTE_SSH_MANAGED"),
                    OsString::from("1"),
                ),
                (
                    OsString::from("CODEXHOST_NPM_PACKAGE_ROOT"),
                    OsString::from("/global/npm"),
                ),
            ],
            &[
                (
                    OsString::from("CODEXHOST_HOST_RUNTIME_PATH"),
                    OsString::from("/global/npm/app/host-runtime.mjs"),
                ),
                (
                    OsString::from("CODEXHOST_DATA_DIR"),
                    OsString::from("/home/codex/.codexhost"),
                ),
            ],
        );

        let environment = command.get_envs().collect::<Vec<_>>();
        assert!(environment.contains(&(
            std::ffi::OsStr::new("CODEXHOST_HOST_RUNTIME_PATH"),
            Some(std::ffi::OsStr::new("/global/npm/app/host-runtime.mjs")),
        )));
        assert!(environment.contains(&(
            std::ffi::OsStr::new("CODEXHOST_DATA_DIR"),
            Some(std::ffi::OsStr::new("/home/codex/.codexhost")),
        )));
        for name in ["CODEX_INSTALL_DIR", "CODEXHOST_REMOTE_SSH_MANAGED"] {
            assert!(environment.contains(&(std::ffi::OsStr::new(name), None)));
        }
        assert!(
            !environment
                .iter()
                .any(|(name, _)| *name == "CODEXHOST_NPM_PACKAGE_ROOT")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn managed_launch_child_observes_local_environment_under_a_remote_profile() {
        let inherited = [
            (
                OsString::from("CODEX_INSTALL_DIR"),
                OsString::from("/remote/bin"),
            ),
            (
                OsString::from("CODEXHOST_DATA_DIR"),
                OsString::from("/remote/data"),
            ),
            (
                OsString::from("CODEXHOST_HOST_RUNTIME_PATH"),
                OsString::from("/remote/runtime/app/host-runtime.mjs"),
            ),
            (
                OsString::from("CODEXHOST_REMOTE_SSH_MANAGED"),
                OsString::from("1"),
            ),
        ];
        let mut command = Command::new("/usr/bin/env");
        command.envs(inherited.clone());
        configure_managed_desktop_environment(
            &mut command,
            inherited,
            &[
                (
                    OsString::from("CODEXHOST_DATA_DIR"),
                    OsString::from("/home/codex/.codexhost"),
                ),
                (
                    OsString::from("CODEXHOST_HOST_RUNTIME_PATH"),
                    OsString::from("/local/npm/app/host-runtime.mjs"),
                ),
            ],
        );

        let output = command.output().expect("read managed child environment");
        assert!(output.status.success());
        let environment = String::from_utf8(output.stdout).expect("UTF-8 environment");
        assert!(environment.contains("CODEXHOST_DATA_DIR=/home/codex/.codexhost\n"));
        assert!(
            environment.contains("CODEXHOST_HOST_RUNTIME_PATH=/local/npm/app/host-runtime.mjs\n")
        );
        assert!(!environment.contains("CODEXHOST_REMOTE_SSH_MANAGED="));
        assert!(!environment.contains("CODEX_INSTALL_DIR="));
        assert!(!environment.contains("/remote/data"));
        assert!(!environment.contains("/remote/runtime"));
    }

    #[test]
    fn managed_launch_does_not_reactivate_remote_profile_in_child_shell() {
        for runtime in [
            "/source/packages/host-runtime/dist/main.js",
            "/local/app/host-runtime.mjs",
        ] {
            for ssh_marker in ["SSH_CONNECTION", "SSH_CLIENT"] {
                let inherited = [
                    (
                        OsString::from(ssh_marker),
                        OsString::from("synthetic-ssh-session"),
                    ),
                    (OsString::from("SSH_TTY"), OsString::from("/dev/ttys001")),
                    (
                        OsString::from("SSH_AUTH_SOCK"),
                        OsString::from("/local/agent.sock"),
                    ),
                ];
                let mut command = Command::new("/bin/sh");
                command.env_clear().envs(inherited.clone());
                configure_managed_desktop_environment(
                    &mut command,
                    inherited,
                    &[
                        (
                            OsString::from("CODEXHOST_HOST_RUNTIME_PATH"),
                            OsString::from(runtime),
                        ),
                        (
                            OsString::from("CODEXHOST_HOST_NODE_PATH"),
                            OsString::from("/local/selected-node"),
                        ),
                        (
                            OsString::from("CODEXHOST_NPM_NODE_PATH"),
                            OsString::from("/local/npm-node"),
                        ),
                    ],
                );
                // Match the remote bootstrap guard evaluated by Desktop's child shell.
                command.args([
                    "-c",
                    r#"
                    if [ -n "${SSH_CONNECTION:-}" ] || [ -n "${SSH_CLIENT:-}" ]; then
                        export CODEXHOST_HOST_RUNTIME_PATH=/remote/app/host-runtime.mjs
                        export CODEXHOST_HOST_NODE_PATH=/remote/node
                        export CODEXHOST_REMOTE_SSH_MANAGED=1
                    fi
                    printf '%s\n' "$CODEXHOST_HOST_RUNTIME_PATH" "$CODEXHOST_HOST_NODE_PATH" "$CODEXHOST_NPM_NODE_PATH" "${CODEXHOST_REMOTE_SSH_MANAGED:-}" "${SSH_TTY:-}" "$SSH_AUTH_SOCK"
                "#,
                ]);
                let output = command.output().expect("run managed child shell");
                assert!(output.status.success());
                assert_eq!(
                    String::from_utf8(output.stdout).expect("UTF-8 environment"),
                    format!(
                        "{runtime}\n/local/selected-node\n/local/npm-node\n\n\n/local/agent.sock\n"
                    ),
                    "remote profile reactivated through {ssh_marker}",
                );
            }
        }
    }

    #[test]
    fn outer_session_does_not_own_a_launcher_child() {
        let mut desktop_command = Command::new("/bin/sleep");
        desktop_command
            .arg("60")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let desktop = desktop_command.spawn().expect("spawn fake Desktop root");
        let desktop_snapshot = spawned_sleep_snapshot(desktop.id());
        let mut session = DesktopSession {
            launch_process: desktop,
            tree: ObservedProcessTree::new(desktop_snapshot),
            armed: true,
        };

        let mut updater_command = Command::new("/bin/sleep");
        updater_command
            .arg("60")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut updater = updater_command.spawn().expect("spawn Launcher child");
        assert!(
            session
                .observe()
                .expect("observe Desktop tree")
                .iter()
                .all(|process| process.id != updater.id())
        );

        session
            .shutdown(Duration::from_secs(2))
            .expect("stop Desktop tree");
        assert!(process_exists(updater.id()));
        updater.kill().expect("stop Launcher child");
        let _ = updater.wait().expect("reap Launcher child");
    }

    #[test]
    fn outer_session_cleans_a_cli_after_the_fake_shim_is_killed() {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", "sleep 60 & echo $!; wait"])
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut root = command.spawn().expect("spawn fake supervised root");
        let mut output = BufReader::new(root.stdout.take().expect("fake root stdout"));
        let mut child_line = String::new();
        output
            .read_line(&mut child_line)
            .expect("read fake child PID");
        let child_id = child_line.trim().parse::<u32>().expect("fake child PID");
        let root_snapshot = unix_process_snapshot(root.id()).expect("snapshot ready fake root");
        let mut session = DesktopSession {
            launch_process: root,
            tree: ObservedProcessTree::new(root_snapshot),
            armed: true,
        };
        let observed = session.observe().expect("observe fake process tree");
        let child_snapshot = observed
            .iter()
            .find(|process| process.id == child_id)
            .cloned()
            .expect("observe fake child");

        session.launch_process.kill().expect("kill fake root");
        let _ = session.launch_process.wait().expect("reap fake root");
        let cleaned = session
            .cleanup_escaped(Duration::from_secs(2))
            .expect("clean fake escaped child");
        assert!(cleaned.contains(&child_id));
        assert!(
            !process_snapshot(child_id)
                .is_ok_and(|current| same_process_instance(&child_snapshot, &current))
        );
        session.disarm_cleanup();
    }

    #[test]
    fn managed_launch_removes_requested_environment_variables_case_insensitively() {
        const CHILD: &str = "CODEXHOST_TEST_MANAGED_DESKTOP_REMOVED_ENV";
        const NPM_KEYS: [&str; 4] = [
            "CODEXHOST_NPM_NODE_PATH",
            "CODEXHOST_NPM_CLI_PATH",
            "CODEXHOST_NPM_LAUNCHER_PATH",
            "CODEXHOST_NPM_PACKAGE_ROOT",
        ];
        if std::env::var_os(CHILD).is_none() {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "desktop_launch::tests::managed_launch_removes_requested_environment_variables_case_insensitively",
                ])
                .env(CHILD, "1")
                .env("CODEXHOST_NPM_NODE_PATH", "/inherited/node")
                .env("CODEXHOST_NPM_CLI_PATH", "/inherited/npm-cli.js")
                .env("CODEXHOST_NPM_LAUNCHER_PATH", "/inherited/codexhost.js")
                .env("CODEXHOST_NPM_PACKAGE_ROOT", "/inherited/package");
            let output = command.output().expect("run isolated environment test");
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }

        let directory = temporary_directory("codexhost-desktop-removed-env");
        let shim = directory.join("codexhost-shim");
        fs::write(&shim, b"shim").expect("write fake Shim");
        let env_bin = std::path::PathBuf::from("/usr/bin/env");
        let installation = DesktopInstallation {
            #[cfg(target_os = "macos")]
            identity: DesktopIdentity::MacOsBundle {
                bundle_identifier: "com.openai.codex".into(),
            },
            #[cfg(target_os = "linux")]
            identity: DesktopIdentity::LinuxPackage {
                package_name: "chatgpt".into(),
                brand: "chatgpt".into(),
                flavor: "prod".into(),
            },
            version: "1.0.0".into(),
            build: "100".into(),
            asar_integrity: format!("sha256:{}", "0".repeat(64)),
            install_root: directory.clone(),
            desktop_launcher: env_bin.clone(),
            desktop_executable: env_bin.clone(),
            packaged_codex_cli: env_bin.clone(),
            executable_codex_cli: env_bin,
        };

        let mut source_command = super::desktop_launch_command_with_removed_environment(
            &installation,
            &shim,
            DesktopLaunchMode::DirectExecutable,
            &[],
            &[],
            &NPM_KEYS,
        )
        .expect("source-mode managed command");
        for key in NPM_KEYS {
            assert!(
                source_command
                    .get_envs()
                    .any(|(name, value)| name == key && value.is_none()),
                "source Desktop command must explicitly remove {key}"
            );
        }
        source_command.stdout(Stdio::piped());
        let output = source_command.output().expect("spawn direct env command");
        assert!(output.status.success());
        let child_env = String::from_utf8(output.stdout).expect("UTF-8 environment");
        for key in NPM_KEYS {
            assert!(
                !child_env.contains(&format!("{key}=")),
                "source Desktop child inherited {key}"
            );
        }

        #[cfg(target_os = "macos")]
        {
            let launch_services_command = super::desktop_launch_command_with_removed_environment(
                &installation,
                &shim,
                DesktopLaunchMode::LaunchServices,
                &[],
                &[],
                &NPM_KEYS,
            )
            .expect("source LaunchServices command");
            for key in NPM_KEYS {
                assert!(
                    launch_services_command
                        .get_envs()
                        .any(|(name, value)| name == key && value.is_none()),
                    "LaunchServices command must explicitly remove {key}"
                );
            }
            assert!(
                !launch_services_command
                    .get_args()
                    .any(|arg| arg.to_string_lossy().contains("CODEXHOST_NPM_"))
            );
        }

        let forwarded = NPM_KEYS
            .iter()
            .map(|key| {
                (
                    OsString::from(*key),
                    OsString::from(format!("/installed/{key}")),
                )
            })
            .collect::<Vec<_>>();
        let mut installed_command = super::desktop_launch_command_with_removed_environment(
            &installation,
            &shim,
            DesktopLaunchMode::DirectExecutable,
            &[],
            &forwarded,
            &[],
        )
        .expect("installed-mode managed command");
        for (key, value) in &forwarded {
            assert!(
                installed_command
                    .get_envs()
                    .any(|(name, candidate)| name == key.as_os_str()
                        && candidate == Some(value.as_os_str())),
                "installed Desktop command must forward {key:?}"
            );
        }
        installed_command.stdout(Stdio::piped());
        let output = installed_command
            .output()
            .expect("spawn installed direct env command");
        assert!(output.status.success());
        let child_env = String::from_utf8(output.stdout).expect("UTF-8 environment");
        for (key, value) in &forwarded {
            assert!(
                child_env.contains(&format!(
                    "{}={}\n",
                    key.to_string_lossy(),
                    value.to_string_lossy()
                )),
                "installed Desktop child missed forwarded {key:?}"
            );
        }

        fs::remove_dir_all(directory).expect("remove launch fixture");
    }
}

#[cfg(test)]
mod environment_removal_tests {
    use std::ffi::OsString;
    use std::process::Command;

    use super::configure_managed_desktop_environment_with_removals;

    #[test]
    fn removes_requested_inherited_variables_case_insensitively() {
        const NPM_KEYS: [&str; 4] = [
            "CODEXHOST_NPM_NODE_PATH",
            "CODEXHOST_NPM_CLI_PATH",
            "CODEXHOST_NPM_LAUNCHER_PATH",
            "CODEXHOST_NPM_PACKAGE_ROOT",
        ];
        let inherited = [
            (
                OsString::from("codexhost_npm_node_path"),
                OsString::from("/inherited/mixed"),
            ),
            (
                OsString::from("CODEXHOST_NPM_PACKAGE_ROOT"),
                OsString::from("/inherited/package"),
            ),
            (OsString::from("UNRELATED_ENV"), OsString::from("keep")),
        ];
        let mut command = Command::new("codexhost-test-unused");
        configure_managed_desktop_environment_with_removals(
            &mut command,
            inherited,
            &[(
                OsString::from("CODEXHOST_HOST_RUNTIME_PATH"),
                OsString::from("/source/host-runtime.js"),
            )],
            &NPM_KEYS,
        );
        let envs = command.get_envs().collect::<Vec<_>>();
        for key in [
            "codexhost_npm_node_path",
            "CODEXHOST_NPM_NODE_PATH",
            "CODEXHOST_NPM_CLI_PATH",
            "CODEXHOST_NPM_LAUNCHER_PATH",
            "CODEXHOST_NPM_PACKAGE_ROOT",
        ] {
            assert!(
                envs.iter().any(|(name, value)| {
                    value.is_none()
                        && if cfg!(windows) {
                            name.to_string_lossy().eq_ignore_ascii_case(key)
                        } else {
                            *name == key
                        }
                }),
                "expected {key} to be removed"
            );
        }
        assert!(envs.iter().any(|(name, value)| {
            *name == "CODEXHOST_HOST_RUNTIME_PATH"
                && *value == Some(std::ffi::OsStr::new("/source/host-runtime.js"))
        }));
        assert!(!envs.iter().any(|(name, _)| *name == "UNRELATED_ENV"));
    }
}
