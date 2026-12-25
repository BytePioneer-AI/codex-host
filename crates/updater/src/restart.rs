//! Restore the requested interface and verify the services belonging to this installation.
use std::error::Error;
use std::fs;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use codexhost_platform::{
    DesktopShellRuntimeManifest, ProcessIdentity, RUNTIME_MANIFEST_RELATIVE,
    configure_background_command, configure_detached_service_command, process_identity,
    process_snapshot, runtime_cache_root,
};
use serde::{Deserialize, de::DeserializeOwned};

use crate::request::{Installation, RestartTarget, UpdateRequest};

const RELAUNCH_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_DESCRIPTOR_BYTES: u64 = 16 * 1024;
const SHELL_READY_TIMEOUT: Duration = Duration::from_secs(46);
/// The relaunched Launcher first downloads a runtime version that is not cached.
const SHELL_RUNTIME_INSTALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopDescriptor {
    schema_version: u8,
    launcher_pid: u32,
    control_port: u16,
    nonce: String,
}

#[derive(Deserialize)]
struct ServiceOwner {
    pid: u32,
    started_at_micros: u64,
    executable: PathBuf,
    runtime: PathBuf,
    version: String,
}

#[derive(Deserialize)]
struct WebOwner {
    #[serde(flatten)]
    owner: ServiceOwner,
    web_pid: u32,
    address: String,
}

fn read_descriptor<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, Box<dyn Error>> {
    match fs::symlink_metadata(path) {
        Ok(metadata)
            if metadata.is_file()
                && !metadata.file_type().is_symlink()
                && metadata.len() <= MAX_DESCRIPTOR_BYTES =>
        {
            Ok(Some(serde_json::from_slice(&fs::read(path)?)?))
        }
        Ok(_) => Err(format!(
            "service descriptor is not a bounded regular file: {}",
            path.display()
        )
        .into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn matches_owner(
    owner: &ServiceOwner,
    expected_runtime: &Path,
    expected_version: Option<&str>,
    live: Option<&ProcessIdentity>,
) -> bool {
    same_path(&owner.runtime, expected_runtime)
        && !owner.version.is_empty()
        && expected_version.is_none_or(|version| owner.version == version)
        && live.is_some_and(|live| {
            live.id == owner.pid && live.started_at_micros == owner.started_at_micros
        })
}

fn same_path(left: &Path, right: &Path) -> bool {
    crate::same_executable(
        &left.canonicalize().unwrap_or_else(|_| left.to_path_buf()),
        &right.canonicalize().unwrap_or_else(|_| right.to_path_buf()),
    )
}

fn connects(address: SocketAddr) -> bool {
    TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok()
}

fn verify_available_services(request: &UpdateRequest) -> Result<(), Box<dyn Error>> {
    let data = request
        .data_directory
        .clone()
        .or_else(|| std::env::var_os("CODEXHOST_DATA_DIR").map(PathBuf::from))
        .or_else(|| {
            std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(|home| PathBuf::from(home).join(".codexhost"))
        });
    if let Some(data) = data {
        let app = request.installation.resources_root().join("app");
        for (file, runtime) in [
            ("shared-host-ready.json", "host-runtime.mjs"),
            ("web-service-ready.json", "web-server.mjs"),
        ] {
            if let Some(owner) = read_descriptor::<ServiceOwner>(&data.join(file))?
                && matches_owner(
                    &owner,
                    &owner.runtime,
                    None,
                    process_identity(owner.pid).ok().as_ref(),
                )
                && !same_path(&owner.runtime, &app.join(runtime))
            {
                return Err(
                    "another installation owns the running services; recovery was not started"
                        .into(),
                );
            }
        }
    }
    if let Some(descriptor) =
        read_descriptor::<DesktopDescriptor>(&request.runtime_descriptor_path)?
        && let Ok(live) = process_snapshot(descriptor.launcher_pid)
        && !same_path(&live.executable, &request.installation.launcher_path())
    {
        return Err(
            "another installation owns the running Desktop; recovery was not started".into(),
        );
    }
    Ok(())
}

fn web_listening(address: &str) -> bool {
    address
        .strip_prefix("http://")
        .and_then(|address| address.trim_end_matches('/').to_socket_addrs().ok())
        .is_some_and(|addresses| addresses.into_iter().any(connects))
}

fn services_pending(
    request: &UpdateRequest,
    expected_version: Option<&str>,
    require_web: bool,
    snapshot: impl Fn(u32) -> Option<ProcessIdentity>,
    listening: impl Fn(&str) -> bool,
) -> Result<Option<&'static str>, Box<dyn Error>> {
    let Some(data) = &request.data_directory else {
        return Ok(None);
    };
    let app = request.installation.resources_root().join("app");
    let Some(host) = read_descriptor::<ServiceOwner>(&data.join("shared-host-ready.json"))? else {
        return Ok(Some("Shared Host ready record missing"));
    };
    if !matches_owner(
        &host,
        &app.join("host-runtime.mjs"),
        expected_version,
        snapshot(host.pid).as_ref(),
    ) {
        return Ok(Some("Shared Host owner or version did not match"));
    }
    if !require_web {
        return Ok(None);
    }
    let Some(web) = read_descriptor::<WebOwner>(&data.join("web-service-ready.json"))? else {
        return Ok(Some("Web ready record missing"));
    };
    if !(matches_owner(
        &web.owner,
        &app.join("web-server.mjs"),
        expected_version,
        snapshot(web.owner.pid).as_ref(),
    ) && same_path(&web.owner.executable, &request.installation.launcher_path())
        && web.owner.version == host.version
        && snapshot(web.web_pid).is_some_and(|child| child.parent_id == web.owner.pid))
    {
        return Ok(Some("Web owner, child or version did not match"));
    }
    Ok((!listening(&web.address)).then_some("Web port is not listening"))
}

#[cfg(test)]
fn services_ready(
    request: &UpdateRequest,
    expected_version: Option<&str>,
    require_web: bool,
    snapshot: impl Fn(u32) -> Option<ProcessIdentity>,
    listening: impl Fn(&str) -> bool,
) -> Result<bool, Box<dyn Error>> {
    Ok(services_pending(request, expected_version, require_web, snapshot, listening)?.is_none())
}

fn desktop_ready(request: &UpdateRequest) -> Result<bool, Box<dyn Error>> {
    let Some(descriptor) = read_descriptor::<DesktopDescriptor>(&request.runtime_descriptor_path)?
    else {
        return Ok(false);
    };
    if descriptor.schema_version != 1
        || descriptor.launcher_pid == 0
        || descriptor.control_port == 0
        || descriptor.nonce.len() != 32
        || !descriptor
            .nonce
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err("runtime descriptor is invalid".into());
    }
    let Some(launcher) = process_snapshot(descriptor.launcher_pid).ok() else {
        return Ok(false);
    };
    if descriptor.launcher_pid == request.wait_pid {
        return Ok(false);
    }
    // Legacy requests predate service ownership records and retain their existing probe.
    if request.data_directory.is_none() {
        return Ok(true);
    }
    Ok(
        same_path(&launcher.executable, &request.installation.launcher_path())
            && connects(SocketAddr::from(([127, 0, 0, 1], descriptor.control_port))),
    )
}

// An explicit --node overrides Host Node selection, which prefers Desktop's Node on macOS.
fn pass_npm_node(command: &mut Command, request: &UpdateRequest) {
    if let Installation::Npm(npm) = &request.installation {
        command.arg("--node").arg(&npm.node_path);
    }
}

fn apply_restart_environment(command: &mut Command, request: &UpdateRequest) {
    if let Some(data) = &request.data_directory {
        command.env("CODEXHOST_DATA_DIR", data);
    }
    if let Installation::Npm(npm) = &request.installation {
        command
            .env(
                "CODEXHOST_NPM_NODE_PATH",
                crate::npm::ordinary_npm_path(&npm.node_path).as_os_str(),
            )
            .env(
                "CODEXHOST_NPM_CLI_PATH",
                crate::npm::ordinary_npm_path(&npm.npm_cli_path).as_os_str(),
            )
            .env(
                "CODEXHOST_NPM_LAUNCHER_PATH",
                crate::npm::ordinary_npm_path(&npm.npm_launcher_path).as_os_str(),
            )
            .env(
                "CODEXHOST_NPM_PACKAGE_ROOT",
                crate::npm::ordinary_npm_path(&npm.npm_package_root).as_os_str(),
            );
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
}

fn command(request: &UpdateRequest) -> Command {
    let mut command = if request.restart_target == RestartTarget::Web {
        let mut command = Command::new(request.installation.launcher_path());
        command.args(["web", "--background", "--update-recovery"]);
        pass_npm_node(&mut command, request);
        command.arg("--data").arg(
            request
                .data_directory
                .as_ref()
                .expect("validated Web data directory"),
        );
        command
    } else if request.data_directory.is_some() {
        let mut command = Command::new(request.installation.launcher_path());
        command.args(["launch", "--update-recovery"]);
        pass_npm_node(&mut command, request);
        command
    } else {
        match &request.installation {
            Installation::Npm(npm) => {
                let mut command = Command::new(&npm.node_path);
                command.arg(&npm.npm_launcher_path);
                command
            }
            Installation::WindowsInstaller(windows) => {
                Command::new(windows.install_root.join("bin/codexhost-start.exe"))
            }
            Installation::MacosDmg(macos) => {
                let mut command = Command::new("/usr/bin/open");
                command.arg(&macos.app_path);
                command
            }
            Installation::LinuxArchive(_) => Command::new(request.installation.launcher_path()),
        }
    };
    apply_restart_environment(&mut command, request);
    configure_background_command(&mut command);
    command
}

fn desktop_shell_command(request: &UpdateRequest) -> Command {
    let mut command = Command::new(request.installation.launcher_path());
    command.arg("app");
    apply_restart_environment(&mut command, request);
    command
}

const SHELL_READY: &str = "desktop-shell-ready.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ShellInstance {
    pid: u32,
    started_at_micros: u64,
}

#[derive(Deserialize)]
struct ShellOwner {
    pid: u32,
    started_at_micros: u64,
    executable: PathBuf,
    version: String,
}

impl ShellOwner {
    fn instance(&self) -> ShellInstance {
        ShellInstance {
            pid: self.pid,
            started_at_micros: self.started_at_micros,
        }
    }
}

fn is_new_shell_ready(
    owner: &ShellOwner,
    previous_shell: Option<ShellInstance>,
    expected_version: Option<&str>,
    recovery_exited: bool,
) -> bool {
    (Some(owner.instance()) != previous_shell || recovery_exited)
        && expected_version.is_none_or(|version| owner.version == version)
}

fn shell_owner(request: &UpdateRequest) -> Result<Option<ShellOwner>, Box<dyn Error>> {
    let Some(data) = &request.data_directory else {
        return Ok(None);
    };
    let Some(owner) = read_descriptor::<ShellOwner>(&data.join(SHELL_READY))? else {
        return Ok(None);
    };
    let candidates = shell_candidates(request);
    Ok(process_snapshot(owner.pid).ok().and_then(|live| {
        (live.started_at_micros == owner.started_at_micros
            && same_path(&live.executable, &owner.executable)
            && candidates
                .iter()
                .any(|path| same_path(path, &owner.executable)))
        .then_some(owner)
    }))
}

pub(crate) fn current_desktop_shell(
    request: &UpdateRequest,
) -> Result<Option<ShellInstance>, Box<dyn Error>> {
    Ok(shell_owner(request)?.map(|owner| owner.instance()))
}

/// Executables a ready desktop shell of this installation may run from.
fn shell_candidates(request: &UpdateRequest) -> Vec<PathBuf> {
    let root = request.installation.resources_root();
    let shell_name = format!("codexhost-shell{}", std::env::consts::EXE_SUFFIX);
    let mut candidates = vec![
        root.join("libexec/codexhost-shell").join(&shell_name),
        root.join("libexec").join(&shell_name),
        root.join("bin").join(&shell_name),
        root.join("libexec/CodexHost.app/Contents/MacOS/CodexHost"),
        root.join("../Helpers/CodexHost.app/Contents/MacOS/CodexHost"),
    ];
    if let Some((manifest, version_directory)) = npm_runtime(request) {
        candidates.push(version_directory.join(&manifest.executable_relative_path));
    }
    candidates
}

/// The shared-cache runtime an npm package declares, with its version
/// directory. Packages that keep the runtime version reuse the same directory.
fn npm_runtime(request: &UpdateRequest) -> Option<(DesktopShellRuntimeManifest, PathBuf)> {
    if !matches!(request.installation, Installation::Npm(_)) {
        return None;
    }
    let data = request.data_directory.as_ref()?;
    let manifest = DesktopShellRuntimeManifest::read(
        &request
            .installation
            .resources_root()
            .join(RUNTIME_MANIFEST_RELATIVE),
    )
    .ok()?;
    let version_directory = manifest.cache_directory(&runtime_cache_root(data));
    Some((manifest, version_directory))
}

fn shell_ready_timeout(request: &UpdateRequest) -> Duration {
    match npm_runtime(request) {
        Some((manifest, directory)) if manifest.ready_executable(&directory).is_none() => {
            SHELL_RUNTIME_INSTALL_TIMEOUT
        }
        _ => SHELL_READY_TIMEOUT,
    }
}

pub(crate) fn relaunch_desktop_shell(
    request: &UpdateRequest,
    expected_version: Option<&str>,
    previous_shell: Option<ShellInstance>,
    recovery: bool,
) -> Result<(), Box<dyn Error>> {
    let mut command = desktop_shell_command(request);
    // A rollback may restore a Launcher that predates the supervised app entrypoint.
    if !recovery {
        command.arg("--update-recovery");
    }
    configure_detached_service_command(&mut command)?;
    let log = crate::diagnostics::capture(
        &mut command,
        &request.status_path,
        "desktop-shell-restart.log",
        recovery,
    )?;
    let mut child = command.spawn().map_err(|error| {
        format!(
            "Could not start Desktop Shell launcher {}: {error}{}",
            request.installation.launcher_path().display(),
            crate::diagnostics::log_details(&log, false)
        )
    })?;
    let deadline = Instant::now() + shell_ready_timeout(request);
    loop {
        if let Some(status) = child.try_wait()?
            && !status.success()
        {
            return Err(format!(
                "Desktop Shell restart exited with {status}{}",
                crate::diagnostics::log_details(&log, false)
            )
            .into());
        }
        if let Some(owner) = shell_owner(request)?
            && is_new_shell_ready(
                &owner,
                previous_shell,
                expected_version,
                recovery && child.try_wait()?.is_some(),
            )
        {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!("Desktop Shell did not publish a new ready record for the expected installation and version{}", crate::diagnostics::log_details(&log, false)).into());
        }
        thread::sleep(Duration::from_millis(100));
    }
}

pub(crate) fn restore(
    request: &UpdateRequest,
    expected_version: Option<&str>,
) -> Result<(), Box<dyn Error>> {
    verify_available_services(request)?;
    let mut command = command(request);
    let executable = PathBuf::from(command.get_program());
    let log = crate::diagnostics::capture(
        &mut command,
        &request.status_path,
        "restart-service.log",
        true,
    )?;
    let mut child = command.spawn().map_err(|error| {
        format!(
            "Could not start service executable {}: {error}{}",
            executable.display(),
            crate::diagnostics::log_details(&log, false)
        )
    })?;
    let require_web = request.restart_target == RestartTarget::Web
        || std::env::var_os("CODEXHOST_WEB_SERVICE").as_deref() != Some(std::ffi::OsStr::new("0"));
    let started = Instant::now();
    while started.elapsed() < RELAUNCH_TIMEOUT {
        if let Some(status) = child.try_wait()?
            && !status.success()
        {
            return Err(format!(
                "codexhost restart exited with {status}{}",
                crate::diagnostics::log_details(&log, false)
            )
            .into());
        }
        if (request.restart_target == RestartTarget::Web || desktop_ready(request)?)
            && services_pending(
                request,
                expected_version,
                require_web,
                |pid| process_identity(pid).ok(),
                web_listening,
            )?
            .is_none()
        {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
    let pending = services_pending(
        request,
        expected_version,
        require_web,
        |pid| process_identity(pid).ok(),
        web_listening,
    )?;
    let waiting = pending.unwrap_or("Codex Desktop launcher or control port not ready");
    Err(format!(
        "codexhost services did not become ready after restart ({waiting}){}",
        crate::diagnostics::log_details(&log, false)
    )
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_stale_or_wrong_installation_service_owners() {
        let runtime = PathBuf::from("/fixture/app/host-runtime.mjs");
        let owner = ServiceOwner {
            pid: 42,
            started_at_micros: 10,
            executable: PathBuf::from("/fixture/node"),
            runtime: runtime.clone(),
            version: "1.2.3".into(),
        };
        let mut live = ProcessIdentity {
            id: 42,
            parent_id: 1,
            started_at_micros: 10,
        };
        assert!(matches_owner(&owner, &runtime, Some("1.2.3"), Some(&live)));
        assert!(!matches_owner(&owner, &runtime, Some("1.2.4"), Some(&live)));
        assert!(!matches_owner(
            &owner,
            Path::new("/other/app/host-runtime.mjs"),
            None,
            Some(&live)
        ));
        assert!(matches_owner(&owner, &runtime, None, Some(&live)));
        live.started_at_micros = 11;
        assert!(!matches_owner(&owner, &runtime, None, Some(&live)));
        assert!(!matches_owner(&owner, &runtime, None, None));
    }

    #[test]
    fn restart_commands_preserve_target_environment_and_legacy_entrypoint() {
        let root = std::env::temp_dir().join("codexhost-restart-command");
        let mut request: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version": 1, "version": "1.2.3", "wait_pid": 1,
            "wait_executable": root.join("node"), "runtime_descriptor_path": root.join("desktop.json"),
            "status_path": root.join("status.json"), "restart_target": "web", "data_directory": root.join("data"),
            "installation": {"kind":"npm", "node_path":root.join("node"), "npm_cli_path":root.join("npm.js"), "npm_launcher_path":root.join("wrapper.js"), "npm_package_root":root.join("package")}
        })).unwrap();
        let command = command(&request);
        assert_eq!(command.get_program(), request.installation.launcher_path());
        let args = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(&args[..2], ["web", "--background"]);
        assert_eq!(args[2], "--update-recovery");
        assert_eq!(
            &args[args.len() - 2..],
            [
                "--data".to_owned(),
                root.join("data").to_string_lossy().into_owned()
            ]
        );
        assert!(
            command
                .get_envs()
                .any(|(key, value)| key == "CODEXHOST_DATA_DIR"
                    && value == Some(root.join("data").as_os_str()))
        );
        for key in [
            "CODEXHOST_NPM_NODE_PATH",
            "CODEXHOST_NPM_CLI_PATH",
            "CODEXHOST_NPM_LAUNCHER_PATH",
            "CODEXHOST_NPM_PACKAGE_ROOT",
        ] {
            assert!(
                command
                    .get_envs()
                    .any(|(name, value)| name == key && value.is_some())
            );
        }
        request.restart_target = RestartTarget::Desktop;
        let desktop = super::command(&request);
        assert_eq!(desktop.get_program(), request.installation.launcher_path());
        assert_eq!(
            desktop.get_args().collect::<Vec<_>>(),
            [
                std::ffi::OsStr::new("launch"),
                std::ffi::OsStr::new("--update-recovery"),
                std::ffi::OsStr::new("--node"),
                root.join("node").as_os_str(),
            ]
        );
        let packaged: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version": 1, "version": "1.2.3", "wait_pid": 1,
            "wait_executable": root.join("node"), "runtime_descriptor_path": root.join("desktop.json"),
            "status_path": root.join("status.json"), "data_directory": root.join("data"),
            "installation": {"kind":"macos-dmg", "dmg_path":root.join("a.dmg"), "artifact_sha256":"0".repeat(64), "app_path":root.join("codexhost.app")}
        })).unwrap();
        assert_eq!(
            super::command(&packaged).get_args().collect::<Vec<_>>(),
            ["launch", "--update-recovery"]
        );
        request.data_directory = None;
        let legacy = super::command(&request);
        assert_eq!(legacy.get_program(), root.join("node"));
        assert_eq!(
            legacy.get_args().collect::<Vec<_>>(),
            [root.join("wrapper.js").as_os_str()]
        );
    }

    #[test]
    #[cfg(windows)]
    fn npm_restart_environment_uses_ordinary_windows_paths() {
        let request: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version": 1, "version": "1.2.3", "wait_pid": 1,
            "wait_executable": r"C:\test\node.exe",
            "runtime_descriptor_path": r"C:\test\desktop.json",
            "status_path": r"C:\test\status.json",
            "installation": {
                "kind": "npm",
                "node_path": r"\\?\C:\test\node.exe",
                "npm_cli_path": r"\\?\C:\test\npm-cli.js",
                "npm_launcher_path": r"\\?\UNC\server\share\bin\codexhost.js",
                "npm_package_root": r"\\?\UNC\server\share\cli-win32-x64",
            },
        }))
        .unwrap();
        let command = desktop_shell_command(&request);
        let env: std::collections::HashMap<_, _> = command.get_envs().collect();
        for (name, expected) in [
            ("CODEXHOST_NPM_NODE_PATH", r"C:\test\node.exe"),
            ("CODEXHOST_NPM_CLI_PATH", r"C:\test\npm-cli.js"),
            (
                "CODEXHOST_NPM_LAUNCHER_PATH",
                r"\\server\share\bin\codexhost.js",
            ),
            (
                "CODEXHOST_NPM_PACKAGE_ROOT",
                r"\\server\share\cli-win32-x64",
            ),
        ] {
            assert_eq!(
                env.get(std::ffi::OsStr::new(name)),
                Some(&Some(std::ffi::OsStr::new(expected)))
            );
        }
    }

    #[test]
    fn desktop_shell_command_launches_app_with_data_and_npm_environment() {
        let root = std::env::temp_dir().join("codexhost-shell-relaunch-command");
        let npm_request: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version": 1, "version": "1.2.3", "wait_pid": 1,
            "wait_executable": root.join("node"), "runtime_descriptor_path": root.join("desktop.json"),
            "status_path": root.join("status.json"), "restart_target": "web",
            "restart_desktop_shell": true, "data_directory": root.join("data"),
            "installation": {"kind":"npm", "node_path":root.join("node"), "npm_cli_path":root.join("npm.js"), "npm_launcher_path":root.join("wrapper.js"), "npm_package_root":root.join("package")}
        })).unwrap();
        let command = desktop_shell_command(&npm_request);
        assert_eq!(
            command.get_program(),
            npm_request.installation.launcher_path()
        );
        assert_eq!(command.get_args().collect::<Vec<_>>(), ["app"]);
        assert!(
            command
                .get_envs()
                .any(|(key, value)| key == "CODEXHOST_DATA_DIR"
                    && value == Some(root.join("data").as_os_str()))
        );
        for key in [
            "CODEXHOST_NPM_NODE_PATH",
            "CODEXHOST_NPM_CLI_PATH",
            "CODEXHOST_NPM_LAUNCHER_PATH",
            "CODEXHOST_NPM_PACKAGE_ROOT",
        ] {
            assert!(
                command
                    .get_envs()
                    .any(|(name, value)| name == key && value.is_some()),
                "missing {key}"
            );
        }

        let packaged: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version": 1, "version": "1.2.3", "wait_pid": 1,
            "wait_executable": root.join("node"), "runtime_descriptor_path": root.join("desktop.json"),
            "status_path": root.join("status.json"), "restart_target": "web",
            "restart_desktop_shell": true, "data_directory": root.join("data"),
            "installation": {"kind":"macos-dmg", "dmg_path":root.join("a.dmg"), "artifact_sha256":"0".repeat(64), "app_path":root.join("codexhost.app")}
        })).unwrap();
        let command = desktop_shell_command(&packaged);
        assert_eq!(command.get_program(), packaged.installation.launcher_path());
        assert_eq!(command.get_args().collect::<Vec<_>>(), ["app"]);
        assert!(
            command
                .get_envs()
                .any(|(key, value)| key == "CODEXHOST_DATA_DIR"
                    && value == Some(root.join("data").as_os_str()))
        );
        assert!(
            command
                .get_envs()
                .all(|(key, _)| key != "CODEXHOST_NPM_NODE_PATH")
        );
    }

    #[test]
    fn web_readiness_requires_both_live_services_at_the_target_version() {
        let root = std::env::temp_dir().join(format!("codexhost-ready-{}", std::process::id()));
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        let request: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version": 1, "version": "1.2.3", "wait_pid": 1,
            "wait_executable": root.join("node"), "runtime_descriptor_path": root.join("desktop.json"),
            "status_path": root.join("status.json"), "restart_target": "web", "data_directory": data,
            "installation": {"kind":"npm", "node_path":root.join("node"), "npm_cli_path":root.join("npm.js"), "npm_launcher_path":root.join("wrapper.js"), "npm_package_root":root.join("package")}
        })).unwrap();
        let launcher = request.installation.launcher_path();
        let app = request.installation.resources_root().join("app");
        let snapshot = |pid| {
            Some(ProcessIdentity {
                id: pid,
                parent_id: if pid == 43 { 42 } else { 1 },
                started_at_micros: 100,
            })
        };
        fs::write(data.join("shared-host-ready.json"), serde_json::to_vec(&serde_json::json!({
            "pid":41, "started_at_micros":100, "executable":root.join("node"), "runtime":app.join("host-runtime.mjs"), "version":"1.2.2"
        })).unwrap()).unwrap();
        let mut web = serde_json::json!({
            "pid":42, "started_at_micros":100, "executable":launcher, "runtime":app.join("web-server.mjs"), "version":"1.2.2",
            "web_pid":43, "address":"http://127.0.0.1:4321/"
        });
        assert!(services_ready(&request, Some("1.2.2"), false, snapshot, |_| true).unwrap());
        assert!(!services_ready(&request, None, true, snapshot, |_| true).unwrap());
        fs::write(
            data.join("web-service-ready.json"),
            serde_json::to_vec(&web).unwrap(),
        )
        .unwrap();
        assert!(!services_ready(&request, Some("1.2.3"), true, snapshot, |_| true).unwrap());
        assert!(services_ready(&request, Some("1.2.2"), true, snapshot, |_| true).unwrap());
        assert!(services_ready(&request, None, true, snapshot, |_| true).unwrap());
        assert!(!services_ready(&request, None, true, snapshot, |_| false).unwrap());
        assert!(
            !services_ready(
                &request,
                None,
                true,
                |pid| (pid != 43).then(|| snapshot(pid).unwrap()),
                |_| true
            )
            .unwrap()
        );
        web["started_at_micros"] = 101.into();
        fs::write(
            data.join("web-service-ready.json"),
            serde_json::to_vec(&web).unwrap(),
        )
        .unwrap();
        assert!(!services_ready(&request, None, true, snapshot, |_| true).unwrap());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovery_refuses_live_services_from_another_installation() {
        let root =
            std::env::temp_dir().join(format!("codexhost-recovery-owner-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let live = process_snapshot(std::process::id()).unwrap();
        let request: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version":1, "version":"1.2.3", "wait_pid":1,
            "wait_executable":live.executable, "runtime_descriptor_path":root.join("desktop.json"),
            "status_path":root.join("status.json"), "restart_target":"web", "data_directory":root,
            "installation":{"kind":"npm", "node_path":live.executable, "npm_cli_path":root.join("npm.js"), "npm_launcher_path":root.join("wrapper.js"), "npm_package_root":root.join("package")}
        })).unwrap();
        let mut owner = serde_json::json!({
            "pid":live.id, "started_at_micros":live.started_at_micros, "executable":root.join("deleted-package/node"),
            "runtime":root.join("other/app/host-runtime.mjs"), "version":"1.2.2"
        });
        fs::write(
            root.join("shared-host-ready.json"),
            serde_json::to_vec(&owner).unwrap(),
        )
        .unwrap();
        assert!(
            verify_available_services(&request)
                .unwrap_err()
                .to_string()
                .contains("another installation")
        );
        owner["runtime"] = serde_json::to_value(
            request
                .installation
                .resources_root()
                .join("app/host-runtime.mjs"),
        )
        .unwrap();
        fs::write(
            root.join("shared-host-ready.json"),
            serde_json::to_vec(&owner).unwrap(),
        )
        .unwrap();
        verify_available_services(&request).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn npm_relaunch_accepts_the_cached_runtime_and_waits_for_a_new_runtime_version() {
        use std::os::unix::fs::PermissionsExt;

        const MARKER: &str = "CODEXHOST_TEST_NPM_RUNTIME_ISOLATED";
        const TEST: &str = "restart::tests::npm_relaunch_accepts_the_cached_runtime_and_waits_for_a_new_runtime_version";
        if std::env::var_os(MARKER).is_none() {
            let status = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST])
                .env(MARKER, "1")
                .env_remove(codexhost_platform::RUNTIME_CACHE_DIR_ENV)
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        let root = std::env::temp_dir().join(format!(
            "codexhost-npm-shell-runtime-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let data = root.join("data");
        let package = root.join("package");
        fs::create_dir_all(package.join("app")).unwrap();
        fs::create_dir_all(&data).unwrap();
        let target = codexhost_platform::current_runtime_target().unwrap();
        let manifest = serde_json::json!({
            "schemaVersion": 1, "runtimeVersion": "45.8.2-1", "electronVersion": "45.8.2",
            "target": target, "assetName": "r.tar.gz", "archiveFormat": "tar.gz",
            "executableRelativePath": "shell/codexhost-shell", "size": 1,
            "sha256": "ab".repeat(32), "mirrors": {"github": "https://example.invalid/r"}
        });
        fs::write(
            package.join("app/desktop-shell-runtime.json"),
            manifest.to_string(),
        )
        .unwrap();
        let request: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version": 1, "version": "1.2.3", "wait_pid": 1,
            "wait_executable": root.join("node"), "runtime_descriptor_path": root.join("desktop.json"),
            "status_path": root.join("status.json"), "restart_target": "web",
            "restart_desktop_shell": true, "data_directory": data,
            "installation": {"kind":"npm", "node_path":root.join("node"), "npm_cli_path":root.join("npm.js"), "npm_launcher_path":root.join("wrapper.js"), "npm_package_root":package}
        }))
        .unwrap();
        assert_eq!(shell_ready_timeout(&request), SHELL_RUNTIME_INSTALL_TIMEOUT);
        let version = data.join(format!("runtime/electron-45.8.2-1-{target}"));
        let executable = version.join("shell/codexhost-shell");
        assert!(shell_candidates(&request).contains(&executable));

        let bundle_dir = executable.parent().unwrap();
        fs::create_dir_all(bundle_dir.join("resources/app")).unwrap();
        fs::write(&executable, "#!/bin/sh\n").unwrap();
        fs::write(
            bundle_dir.join("resources/app/bootstrap.cjs"),
            "module.exports = {};",
        )
        .unwrap();
        fs::write(
            bundle_dir.join("resources/app/package.json"),
            "{\"main\":\"bootstrap.cjs\"}",
        )
        .unwrap();
        fs::write(bundle_dir.join("resources.pak"), "pak").unwrap();
        fs::write(bundle_dir.join("icudtl.dat"), "icu").unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(
            version.join(".runtime-ready.json"),
            serde_json::json!({
                "schemaVersion": 1, "runtimeVersion": "45.8.2-1", "electronVersion": "45.8.2",
                "target": target, "sha256": "ab".repeat(32),
                "executableRelativePath": "shell/codexhost-shell", "installedAt": "2026-12-23T16:00:00Z"
            })
            .to_string(),
        )
        .unwrap();
        // The upgrade keeps the runtime version: the cached runtime is reused.
        assert_eq!(shell_ready_timeout(&request), SHELL_READY_TIMEOUT);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn windows_installer_shell_candidates_accept_both_electron_directory_and_legacy_file() {
        let root = PathBuf::from("/fixture/codexhost-win");
        let request: UpdateRequest = serde_json::from_value(serde_json::json!({
            "schema_version": 1,
            "version": "1.2.3",
            "wait_pid": 1,
            "wait_executable": root.join("bin/codexhost.exe"),
            "runtime_descriptor_path": root.join("desktop.json"),
            "status_path": root.join("status.json"),
            "restart_target": "web",
            "restart_desktop_shell": true,
            "installation": {
                "kind": "windows-installer",
                "install_root": root,
                "installer_path": root.join("installer.exe"),
                "artifact_sha256": "ab".repeat(32)
            }
        }))
        .unwrap();
        let shell_name = format!("codexhost-shell{}", std::env::consts::EXE_SUFFIX);
        let candidates = shell_candidates(&request);
        assert!(candidates.contains(&root.join("libexec/codexhost-shell").join(&shell_name)));
        assert!(candidates.contains(&root.join("libexec").join(&shell_name)));
        assert_eq!(shell_ready_timeout(&request), SHELL_READY_TIMEOUT);
    }

    #[test]
    fn desktop_shell_readiness_distinguishes_reused_pids_by_start_time() {
        let previous = Some(ShellInstance {
            pid: 4200,
            started_at_micros: 1_000,
        });
        let same_instance = ShellOwner {
            pid: 4200,
            started_at_micros: 1_000,
            executable: PathBuf::from("/fixture/bin/codexhost-shell"),
            version: "1.2.3".into(),
        };
        let reused_pid = ShellOwner {
            pid: 4200,
            started_at_micros: 2_000,
            executable: PathBuf::from("/fixture/bin/codexhost-shell"),
            version: "1.2.3".into(),
        };
        assert!(!is_new_shell_ready(
            &same_instance,
            previous,
            Some("1.2.3"),
            false
        ));
        assert!(is_new_shell_ready(
            &reused_pid,
            previous,
            Some("1.2.3"),
            false
        ));
        assert!(!is_new_shell_ready(
            &reused_pid,
            previous,
            Some("1.2.4"),
            false
        ));
        assert!(is_new_shell_ready(
            &same_instance,
            previous,
            Some("1.2.3"),
            true
        ));
    }
}
