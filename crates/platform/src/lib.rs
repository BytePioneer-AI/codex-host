#![deny(unsafe_code)]

use std::error::Error;
use std::fmt::{self, Display, Formatter};
use std::io;
use std::path::{Path, PathBuf};

mod app_proxy;
mod autostart;
#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod background;
#[cfg(not(target_os = "windows"))]
mod background;
pub use autostart::{
    AutostartCommand, AutostartStatus, autostart_status, disable_autostart, enable_autostart,
    refresh_autostart,
};
#[cfg(windows)]
#[allow(unsafe_code)]
mod computer_files;
#[allow(unsafe_code)]
mod computer_move;
mod desktop_launch;
mod desktop_screenshot;
mod file_applications;
mod png;
#[cfg(any(target_os = "windows", test))]
mod windows_command_line;
#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod windows_file_applications;
pub use computer_move::computer_files;
pub use desktop_screenshot::{
    DesktopDisplay, DesktopScreenshotCommand, DesktopScreenshotError, LimitedDesktopImage,
    MAX_DESKTOP_SCREENSHOT_BYTES, check_desktop_screenshot_dimensions, normalize_display_name,
    parse_desktop_display_id, parse_desktop_screenshot_args, select_desktop_index,
    select_primary_desktop_index, serialize_desktop_displays, sort_desktop_displays,
};
mod independent_service;
mod installation;
#[cfg(target_os = "linux")]
mod linux_installation;
#[cfg(target_os = "linux")]
mod linux_process_events;
#[cfg(target_os = "linux")]
mod linux_process_observation;
#[cfg(target_os = "linux")]
mod linux_process_stat;
#[cfg(target_os = "macos")]
mod macos_aqua_process;
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
mod macos_disclaim;
#[cfg(target_os = "macos")]
mod macos_launchd_process;
mod macos_native_harness_broker;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod unix_process_observation;
#[cfg(target_os = "macos")]
pub use macos_aqua_process::{
    AQUA_SPAWN_ARGUMENT, run_aqua_spawn_helper, spawn_in_desktop_session,
};
#[cfg(target_os = "macos")]
pub use macos_disclaim::{exec_disclaimed_absolute, responsible_pid};
#[cfg(target_os = "macos")]
pub use macos_launchd_process::{
    DETACHED_GUI_SPAWN_ARGUMENT, DetachedLaunchdProcess, DetachedLaunchdSpawn, format_launchd_exit,
    run_detached_gui_spawn_helper, spawn_detached_in_gui_session,
};
#[cfg(target_os = "macos")]
mod macos_process_events;
#[cfg(target_os = "macos")]
mod macos_process_observation;
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
mod macos_recorded_executable;
mod macos_shell_path;
mod process;
mod process_chain;
mod process_identity;
#[cfg(any(target_os = "windows", test))]
mod process_store_desktop;
pub use independent_service::{
    IndependentServiceRegistration, ProcessInstance, UnregisterOutcome,
    register_independent_service,
};
#[cfg(target_os = "windows")]
pub use process_identity::observe_expected_process_snapshot;
pub use process_identity::{
    ProcessIdentity, ProcessIdentityExpectation, observe_expected_process_identity,
    observe_process_identity, process_identity, process_instance,
};
mod desktop_shell_runtime;
mod process_supervision;
mod process_termination;
mod process_tree;
mod system_fonts;
pub use desktop_shell_runtime::{
    DesktopShellRuntimeManifest, RUNTIME_CACHE_DIR_ENV, RUNTIME_INSTALL_LOCK_FILE,
    RUNTIME_MANIFEST_RELATIVE, RUNTIME_READY_FILE, current_runtime_target, runtime_cache_root,
};
pub use process_tree::{process_tree, terminate_process_tree};
pub use system_fonts::{list_system_font_families, normalize_font_families};
mod proxy_environment;
#[cfg(target_os = "macos")]
mod system_proxy;
#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod windows_desktop;
#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod windows_installer;
#[cfg(all(not(target_os = "windows"), test))]
mod windows_installer;
#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod windows_process;
#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod windows_proxy;
mod windows_shortcut_path;
#[cfg(all(target_os = "windows", feature = "windows-task-dialog"))]
#[allow(unsafe_code)]
mod windows_task_dialog;
#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod windows_ui;

pub use background::{configure_detached_service_command, detach_from_terminal};
pub use desktop_launch::{
    DesktopProcess, allow_set_foreground_any, launch_desktop,
    launch_desktop_with_removed_environment, launch_stock_desktop, open_external_url,
    open_latest_codexhost_release, reveal_file,
};
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub use desktop_launch::{
    DesktopSession, launch_desktop_session, launch_desktop_session_with_removed_environment,
};
pub use file_applications::{FileApplication, file_applications, open_file_with_application};
#[cfg(not(target_os = "linux"))]
pub use installation::discover_codex_desktop;
#[cfg(any(target_os = "windows", target_os = "macos"))]
pub use installation::discover_codex_desktop_from_root;
#[cfg(any(target_os = "windows", target_os = "macos"))]
pub use installation::discover_desktop_managed_codex_cli;
#[cfg(target_os = "windows")]
pub use installation::discover_registered_codex_desktop;
#[cfg(target_os = "linux")]
pub use linux_installation::{discover_codex_desktop, discover_desktop_managed_codex_cli};
pub use macos_native_harness_broker::{
    NATIVE_HARNESS_BROKER_LABEL, NativeHarnessBrokerCommand, NativeHarnessBrokerInstallStep,
    NativeHarnessBrokerLaunchAgentPlan, NativeHarnessBrokerLaunchctlPlan,
    NativeHarnessBrokerObservedState, NativeHarnessBrokerPaths, native_harness_broker_label,
    plan_native_harness_broker_install, plan_native_harness_broker_launch_agent,
    plan_native_harness_broker_launch_agent_with_environment, plan_native_harness_broker_launchctl,
};
#[cfg(target_os = "macos")]
pub use macos_native_harness_broker::{
    NativeHarnessBrokerInstallOutcome, NativeHarnessBrokerStatus, inspect_native_harness_broker,
    install_native_harness_broker, prepare_native_harness_broker, stop_native_harness_broker,
    uninstall_native_harness_broker,
};
#[cfg(target_os = "macos")]
pub use macos_recorded_executable::process_recorded_executable_path;
pub use macos_shell_path::user_shell_path;
#[cfg(target_os = "macos")]
pub use process::force_stop_desktop;
pub use process::{
    ProcessSnapshot, desktop_process_ids_for_installation,
    desktop_root_process_ids_for_installation, parent_process_id, process_executable_path,
    process_exists, process_snapshot, process_snapshot_with_recorded_executable,
    terminate_process_by_id,
};
#[cfg(target_os = "windows")]
pub use process::{desktop_process_ids, desktop_root_process_ids, process_started_at_micros};
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub use process::{
    desktop_process_tree, desktop_root_snapshots_for_installation, process_snapshots,
};
pub use process_chain::{
    HostChainObservation, descendant_executable_pair_exists, observe_host_chain,
};
pub use process_supervision::{ChildProcessGuard, SupervisedChild, spawn_supervised};
pub use process_termination::{
    terminate_process_group_instance, terminate_process_identity, terminate_process_instance,
};
#[cfg(target_os = "windows")]
pub use proxy_environment::desktop_helper_proxy_environment;
pub use proxy_environment::{proxy_environment, proxy_environment_for, remove_applied_app_proxy};
#[cfg(target_os = "macos")]
pub use system_proxy::{SystemProxySettings, system_proxy_settings};
#[cfg(target_os = "windows")]
pub use windows_desktop::{resume_packaged_application, taskbar_shortcut::WindowsTaskbarShortcut};
#[cfg(target_os = "windows")]
pub use windows_installer::shutdown_processes_for_executables;
#[cfg(target_os = "windows")]
pub use windows_shortcut_path::{
    is_npm_platform_package_path, windows_shortcut_working_directory,
    windows_working_directory_matches,
};
#[cfg(all(target_os = "windows", feature = "windows-task-dialog"))]
pub use windows_task_dialog::{RunningDesktopChoice, prompt_running_desktop};
#[cfg(target_os = "windows")]
pub use windows_ui::{hide_console_window, show_error_dialog};

pub const CRATE_NAME: &str = "codexhost-platform";
#[cfg(target_os = "windows")]
pub const APPX_RESUME_ARGUMENT: &str = "--codexhost-resume-appx-thread";
pub const CODEX_DESKTOP_MANAGED_ENV: &str = "CODEX_DESKTOP_MANAGED";
pub const CODEX_SERVICE_OWNER_ENV: &str = "CODEX_SERVICE_OWNER";
pub const CODEX_CLI_PATH_ENV: &str = "CODEX_CLI_PATH";
pub const STOCK_CODEX_PATH_ENV: &str = "CODEXHOST_STOCK_CODEX_PATH";
pub const PROBE_PACKAGE_NAME_ENV: &str = "CODEXHOST_PROBE_PACKAGE_NAME";
pub const PROBE_PACKAGE_FAMILY_ENV: &str = "CODEXHOST_PROBE_PACKAGE_FAMILY";
pub const PROBE_PACKAGE_FULL_NAME_ENV: &str = "CODEXHOST_PROBE_PACKAGE_FULL_NAME";
pub const PROBE_APP_USER_MODEL_ID_ENV: &str = "CODEXHOST_PROBE_APP_USER_MODEL_ID";
pub const PROBE_DESKTOP_VERSION_ENV: &str = "CODEXHOST_PROBE_DESKTOP_VERSION";
pub const PROBE_INSTALL_ROOT_ENV: &str = "CODEXHOST_PROBE_INSTALL_ROOT";
/// Points at a portable/unpacked Codex Desktop installation root.
///
/// Unlike the `CODEXHOST_PROBE_*` Gate A overrides, which must be supplied as a
/// complete set, this one stands alone: it names either the package directory
/// that holds `app/ChatGPT.exe` or the `app` directory that directly holds
/// `ChatGPT.exe`, so installations with no registered AppX package can still
/// be discovered.
pub const CUSTOM_INSTALL_ROOT_ENV: &str = "CODEXHOST_INSTALL_ROOT";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopLaunchMode {
    LaunchServices,
    DirectExecutable,
    /// Spawn the registered Store executable instead of activating its AUMID.
    #[cfg(target_os = "windows")]
    WindowsDirect,
}

impl DesktopLaunchMode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LaunchServices => "launch-services",
            Self::DirectExecutable => "direct-executable",
            #[cfg(target_os = "windows")]
            Self::WindowsDirect => "windows-direct",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsAppxActivationIdentity {
    pub package_full_name: String,
    pub app_user_model_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DesktopIdentity {
    WindowsPackage {
        package_name: String,
        package_family_name: String,
        appx_activation: Option<WindowsAppxActivationIdentity>,
    },
    MacOsBundle {
        bundle_identifier: String,
    },
    LinuxPackage {
        package_name: String,
        brand: String,
        flavor: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopInstallation {
    pub identity: DesktopIdentity,
    pub version: String,
    pub build: String,
    pub asar_integrity: String,
    pub install_root: PathBuf,
    pub desktop_launcher: PathBuf,
    pub desktop_executable: PathBuf,
    pub packaged_codex_cli: PathBuf,
    pub executable_codex_cli: PathBuf,
}

impl DesktopInstallation {
    /// Both Owl layouts need a shorter AppX debugging lifetime than Electron.
    #[must_use]
    pub fn is_windows_store_owl(&self) -> bool {
        matches!(
            self.identity,
            DesktopIdentity::WindowsPackage {
                appx_activation: Some(_),
                ..
            }
        ) && (self
            .install_root
            .join("app/resources/owl-electron-app.json")
            .is_file()
            || self
                .install_root
                .join("app/owl-shell-runtime.json")
                .is_file())
    }
}

#[derive(Debug)]
pub enum PlatformError {
    Unsupported(&'static str),
    NotFound(String),
    UnmanagedDesktopConflict,
    /// Windows rejected packaged activation before returning a Desktop PID.
    AppxActivation(String),
    Invalid(String),
    ProcessInspection {
        process_id: u32,
        operation: &'static str,
        source: io::Error,
    },
    Io(io::Error),
}

impl Display for PlatformError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported(message) => write!(formatter, "{message}"),
            Self::NotFound(message) => write!(formatter, "{message}"),
            Self::UnmanagedDesktopConflict => formatter.write_str(
                "Codex Desktop is already running outside codexhost; completely quit it before starting codexhost",
            ),
            Self::AppxActivation(message) | Self::Invalid(message) => write!(formatter, "{message}"),
            Self::ProcessInspection {
                process_id,
                operation,
                source,
            } => write!(
                formatter,
                "{operation} while inspecting PID {process_id}: {source}"
            ),
            Self::Io(error) => Display::fmt(error, formatter),
        }
    }
}

impl Error for PlatformError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::ProcessInspection { source, .. } | Self::Io(source) => Some(source),
            _ => None,
        }
    }
}

impl From<io::Error> for PlatformError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

#[cfg(target_os = "windows")]
pub fn configure_background_command(command: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(target_os = "windows"))]
pub fn configure_background_command(_command: &mut std::process::Command) {}

pub fn atomic_replace_file(source: &Path, target: &Path) -> Result<(), PlatformError> {
    #[cfg(target_os = "windows")]
    {
        windows_process::atomic_replace_file(source, target)?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::fs::rename(source, target)?;
    }
    Ok(())
}

pub fn canonical_existing_file(path: &Path) -> Result<PathBuf, PlatformError> {
    if !path.is_file() {
        return Err(PlatformError::NotFound(format!(
            "executable path '{}' does not exist or is not a file",
            path.display()
        )));
    }
    path.canonicalize().map_err(PlatformError::Io)
}

/// Strips the Linux `/proc/<pid>/exe` `" (deleted)"` suffix when no literal
/// filesystem entry exists at `observed`, preventing a file or symlink named
/// `... (deleted)` from masquerading as an unlinked binary.
#[cfg(unix)]
pub fn strip_deleted_linux_executable(observed: &Path) -> Option<PathBuf> {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    let original = observed
        .as_os_str()
        .as_bytes()
        .strip_suffix(b" (deleted)")?;
    matches!(
        std::fs::symlink_metadata(observed),
        Err(error) if error.kind() == io::ErrorKind::NotFound
    )
    .then(|| PathBuf::from(OsStr::from_bytes(original)))
}

fn canonical_executable_paths_equal(left: &Path, right: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        let normalize = |path: &Path| path.to_string_lossy().replace('/', "\\").to_lowercase();
        normalize(left) == normalize(right)
    }
    #[cfg(not(target_os = "windows"))]
    {
        left == right
    }
}

/// Canonicalizes an executable path observed from the OS (for example
/// `std::env::current_exe()` or `/proc/<pid>/exe`). On Linux, when an in-place
/// package upgrade unlinks a running binary, `/proc/<pid>/exe` reports
/// `<path> (deleted)`; when no literal entry exists at that path, resolves the
/// original path instead.
pub fn canonicalize_observed_executable(path: &Path) -> io::Result<PathBuf> {
    canonicalize_observed_executable_with(path, cfg!(target_os = "linux"))
}

#[doc(hidden)]
pub fn canonicalize_observed_executable_with(
    path: &Path,
    allow_linux_deleted_suffix: bool,
) -> io::Result<PathBuf> {
    let error = match path.canonicalize() {
        Ok(canonical) => return Ok(canonical),
        Err(error) => error,
    };
    #[cfg(unix)]
    if allow_linux_deleted_suffix
        && error.kind() == io::ErrorKind::NotFound
        && let Some(original) = strip_deleted_linux_executable(path)
    {
        return original.canonicalize();
    }
    #[cfg(not(unix))]
    let _ = allow_linux_deleted_suffix;
    Err(error)
}

/// Checks whether an OS-observed executable path (`observed`) refers to the
/// same binary as `expected` (which must exist on disk).
pub fn same_observed_executable(expected: &Path, observed: &Path) -> io::Result<bool> {
    same_observed_executable_with(expected, observed, cfg!(target_os = "linux"))
}

#[doc(hidden)]
pub fn same_observed_executable_with(
    expected: &Path,
    observed: &Path,
    allow_linux_deleted_suffix: bool,
) -> io::Result<bool> {
    let canonical_expected = expected.canonicalize()?;
    let canonical_observed =
        match canonicalize_observed_executable_with(observed, allow_linux_deleted_suffix) {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        };
    Ok(canonical_executable_paths_equal(
        &canonical_expected,
        &canonical_observed,
    ))
}

const WINDOWS_MAX_PATH: usize = 260;

fn is_windows_verbatim_unc_prefix(slice: &[u16]) -> bool {
    slice.len() == 4
        && u8::try_from(slice[0]).is_ok_and(|byte| byte.eq_ignore_ascii_case(&b'U'))
        && u8::try_from(slice[1]).is_ok_and(|byte| byte.eq_ignore_ascii_case(&b'N'))
        && u8::try_from(slice[2]).is_ok_and(|byte| byte.eq_ignore_ascii_case(&b'C'))
        && slice[3] == b'\\' as u16
}

fn strip_windows_verbatim_prefix_wide(value: &[u16]) -> Option<Vec<u16>> {
    const SEPARATOR: u16 = b'\\' as u16;
    const SLASH: u16 = b'/' as u16;
    const DOT: u16 = b'.' as u16;
    const SPACE: u16 = b' ' as u16;

    let verbatim = [SEPARATOR, SEPARATOR, b'?' as u16, SEPARATOR];
    if !value.starts_with(&verbatim) || value.contains(&SLASH) {
        return None;
    }

    let (normalized, relative_body, min_segments) =
        if value.get(4..8).is_some_and(is_windows_verbatim_unc_prefix) {
            let rest = &value[8..];
            let normalized = [SEPARATOR, SEPARATOR]
                .into_iter()
                .chain(rest.iter().copied())
                .collect::<Vec<_>>();
            (normalized, rest, 2usize)
        } else if value
            .get(4)
            .is_some_and(|unit| u8::try_from(*unit).is_ok_and(|byte| byte.is_ascii_alphabetic()))
            && value.get(5) == Some(&(b':' as u16))
            && value.get(6) == Some(&SEPARATOR)
        {
            (value[4..].to_vec(), &value[7..], 0usize)
        } else {
            return None;
        };

    if normalized.len() >= WINDOWS_MAX_PATH || relative_body.first() == Some(&SEPARATOR) {
        return None;
    }

    let trimmed = relative_body
        .strip_suffix(&[SEPARATOR])
        .unwrap_or(relative_body);
    let mut segment_count = 0usize;
    if !trimmed.is_empty() {
        for segment in trimmed.split(|unit| *unit == SEPARATOR) {
            if segment.is_empty() || matches!(segment.last(), Some(&DOT | &SPACE)) {
                return None;
            }
            segment_count += 1;
        }
    }
    if segment_count < min_segments {
        return None;
    }

    Some(normalized)
}

#[doc(hidden)]
pub fn strip_windows_verbatim_prefix_str(value: &str) -> String {
    let wide = value.encode_utf16().collect::<Vec<_>>();
    match strip_windows_verbatim_prefix_wide(&wide) {
        Some(normalized) => String::from_utf16(&normalized).unwrap_or_else(|_| value.to_owned()),
        None => value.to_owned(),
    }
}

#[cfg(target_os = "windows")]
pub fn node_entrypoint_path(path: &Path) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    let value = path.as_os_str().encode_wide().collect::<Vec<_>>();
    match strip_windows_verbatim_prefix_wide(&value) {
        Some(normalized) => PathBuf::from(OsString::from_wide(&normalized)),
        None => path.to_path_buf(),
    }
}

#[cfg(not(target_os = "windows"))]
pub fn node_entrypoint_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

fn comparable_path(path: &Path) -> Result<String, PlatformError> {
    let canonical = canonical_existing_file(path)?;
    let value = canonical.to_string_lossy().replace('/', "\\");
    Ok(if cfg!(target_os = "windows") {
        value.to_lowercase()
    } else {
        value
    })
}

pub fn validate_proxy_target(shim: &Path, target: &Path) -> Result<PathBuf, PlatformError> {
    let shim_identity = comparable_path(shim)?;
    let target_identity = comparable_path(target)?;
    if shim_identity == target_identity {
        return Err(PlatformError::Invalid(format!(
            "official Codex CLI resolves to the Shim itself: {}",
            target.display()
        )));
    }
    canonical_existing_file(target)
}

#[cfg(test)]
fn temporary_directory(prefix: &str) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time")
        .as_nanos();
    let directory = std::env::temp_dir().join(format!(
        "{prefix}-{}-{}-{unique}",
        std::process::id(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir(&directory).expect("create unique temp directory");
    directory
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::{CRATE_NAME, PlatformError, temporary_directory, validate_proxy_target};

    fn temporary_file(name: &str) -> std::path::PathBuf {
        let path = temporary_directory("codexhost-platform").join(name);
        fs::write(&path, b"test").expect("create temp file");
        path
    }

    #[test]
    fn exposes_the_platform_crate_identity() {
        assert_eq!(CRATE_NAME, "codexhost-platform");
    }

    #[test]
    fn rejects_proxy_recursion() {
        let shim = temporary_file("shim.exe");
        let error = validate_proxy_target(&shim, &shim).expect_err("same path must fail");
        assert!(matches!(error, PlatformError::Invalid(_)));
    }

    #[test]
    fn accepts_distinct_existing_target() {
        let shim = temporary_file("shim.exe");
        let target = shim.parent().expect("parent").join("codex.exe");
        fs::write(&target, b"target").expect("create target");
        assert_eq!(
            validate_proxy_target(&shim, &target).expect("distinct target"),
            target.canonicalize().expect("canonical target")
        );
    }

    #[test]
    fn rejects_missing_target() {
        let shim = temporary_file("shim.exe");
        let target = shim.parent().expect("parent").join("missing.exe");
        assert!(matches!(
            validate_proxy_target(&shim, &target),
            Err(PlatformError::NotFound(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn matches_unlinked_linux_executable_and_rejects_spoofs() {
        use std::os::unix::fs::symlink;
        use std::path::PathBuf;

        use super::{
            canonicalize_observed_executable_with, same_observed_executable_with,
            strip_deleted_linux_executable,
        };

        let directory = temporary_directory("codexhost-deleted-exe");
        let expected = directory.join("codexhost");
        fs::write(&expected, b"new").expect("create expected binary");
        let expected_canonical = expected.canonicalize().expect("canonical expected binary");
        let alias = directory.join("codexhost-link");
        symlink(&expected, &alias).expect("create symlink alias");

        let deleted = PathBuf::from(format!("{} (deleted)", expected.display()));
        assert_eq!(
            strip_deleted_linux_executable(&deleted).as_deref(),
            Some(expected.as_path())
        );
        assert_eq!(
            canonicalize_observed_executable_with(&deleted, true).expect("resolve deleted binary"),
            expected_canonical
        );
        assert!(same_observed_executable_with(&expected, &deleted, true).unwrap());
        assert!(same_observed_executable_with(&alias, &deleted, true).unwrap());
        assert!(!same_observed_executable_with(&expected, &deleted, false).unwrap());

        let other_deleted = directory.join("other-codexhost (deleted)");
        assert!(!same_observed_executable_with(&expected, &other_deleted, true).unwrap());

        // A dangling symlink named "... (deleted)" must not masquerade as an unlinked binary.
        symlink(directory.join("missing"), &deleted).expect("create dangling spoof symlink");
        assert_eq!(strip_deleted_linux_executable(&deleted), None);
        assert!(!same_observed_executable_with(&expected, &deleted, true).unwrap());
        fs::remove_file(&deleted).expect("remove dangling spoof symlink");

        // A literal file named "... (deleted)" must not masquerade as an unlinked binary.
        fs::write(&deleted, b"spoof").expect("create spoof file");
        assert_eq!(strip_deleted_linux_executable(&deleted), None);
        assert!(!same_observed_executable_with(&expected, &deleted, true).unwrap());

        fs::remove_dir_all(&directory).expect("remove deleted executable test dir");
    }

    #[test]
    fn strips_safe_windows_verbatim_prefixes_and_preserves_verbatim_only_paths() {
        use super::strip_windows_verbatim_prefix_str;

        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\D:\workspace\host-runtime.js"),
            r"D:\workspace\host-runtime.js",
        );
        assert_eq!(strip_windows_verbatim_prefix_str(r"\\?\c:\"), r"c:\",);
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\D:\Programs\codexhost\"),
            r"D:\Programs\codexhost\",
        );
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\UNC\server\share\host-runtime.js"),
            r"\\server\share\host-runtime.js",
        );
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\unc\server\share"),
            r"\\server\share",
        );
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"D:\workspace\host-runtime.js"),
            r"D:\workspace\host-runtime.js",
        );

        let max_safe_stripped_len = 259usize;
        let max_safe = format!(r"\\?\D:\{}", "a".repeat(max_safe_stripped_len - 3));
        assert_eq!(
            strip_windows_verbatim_prefix_str(&max_safe),
            format!(r"D:\{}", "a".repeat(max_safe_stripped_len - 3)),
        );
        let over_max_path = format!(r"\\?\D:\{}", "a".repeat(260 - 3));
        assert_eq!(
            strip_windows_verbatim_prefix_str(&over_max_path),
            over_max_path,
        );

        for preserved in [
            r"\\?\UNC\",
            r"\\?\UNC\server",
            r"\\?\UNC\server\",
            r"\\?\UNC\\share\codexhost",
            r"\\?\C:relative",
            r"\\?\C:\\",
            r"\\?\C:\foo\\bar",
            r"\\?\C:\foo\.\bar",
            r"\\?\C:\foo\..\bar",
            r"\\?\C:\foo.\bar",
            r"\\?\C:\foo \bar",
            r"\\?\C:\foo.",
            r"\\?\C:\foo ",
            r"\\?\C:\foo/bar",
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\codexhost",
        ] {
            assert_eq!(
                strip_windows_verbatim_prefix_str(preserved),
                preserved,
                "verbatim-only or malformed path must be preserved: {preserved}",
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn normalizes_verbatim_node_entrypoint_paths() {
        use std::path::Path;

        use super::node_entrypoint_path;

        assert_eq!(
            node_entrypoint_path(Path::new(r"\\?\D:\workspace\host-runtime.js")),
            Path::new(r"D:\workspace\host-runtime.js"),
        );
        assert_eq!(
            node_entrypoint_path(Path::new(r"\\?\UNC\server\share\host-runtime.js")),
            Path::new(r"\\server\share\host-runtime.js"),
        );
        assert_eq!(
            node_entrypoint_path(Path::new(r"D:\workspace\host-runtime.js")),
            Path::new(r"D:\workspace\host-runtime.js"),
        );
        assert_eq!(
            node_entrypoint_path(Path::new(r"\\?\D:\workspace \host-runtime.js")),
            Path::new(r"\\?\D:\workspace \host-runtime.js"),
        );
    }
}
