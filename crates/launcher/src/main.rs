#![forbid(unsafe_code)]

mod active_update;
mod autostart;
mod cli_help;
mod compatibility;
mod console;
mod desktop_attachment;
#[cfg(unix)]
mod desktop_lifecycle;
#[cfg(unix)]
mod desktop_lifecycle_storage;
mod desktop_path_overrides;
#[cfg(any(target_os = "windows", test))]
mod desktop_proxy;
mod desktop_shell;
mod host_service;
mod installation_layout;
mod launch_preferences;
mod loopback_http;
#[cfg(any(target_os = "macos", test))]
mod macos_desktop_screenshot;
mod native_harness_broker;
mod runtime_instance;
#[cfg(unix)]
mod secure_storage;
mod service_update;
mod services;
mod shortcut;
mod ssh_askpass;
mod ssh_handshake;
mod startup_record;
mod system_proxy_environment;
mod web_service;

use std::env;
use std::error::Error;
use std::ffi::{OsStr, OsString};
#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::fmt::{self, Display, Formatter};
use std::io::{IsTerminal, Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
#[cfg(target_os = "windows")]
use std::process::ExitStatus;
use std::process::{Command, ExitCode, Stdio};
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{OnceLock, mpsc};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(any(target_os = "macos", target_os = "windows"))]
use active_update::start_pending_update;
use active_update::update_waiting_for_launcher_exit;
#[cfg(target_os = "windows")]
use codexhost_platform::{
    APPX_RESUME_ARGUMENT, DesktopProcess, launch_desktop_with_removed_environment,
    resume_packaged_application,
};
use codexhost_platform::{
    DesktopIdentity, DesktopInstallation, DesktopLaunchMode, SupervisedChild,
    canonical_existing_file, configure_background_command,
    desktop_root_process_ids_for_installation, discover_codex_desktop, node_entrypoint_path,
    spawn_supervised,
};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use codexhost_platform::{DesktopSession, launch_desktop_session_with_removed_environment};
#[cfg(target_os = "windows")]
use codexhost_platform::{
    RunningDesktopChoice, hide_console_window, process_executable_path, process_exists,
    prompt_running_desktop, show_error_dialog, terminate_process_by_id,
};
use compatibility::{MAX_CONTROLLER_READINESS_LINE_BYTES, parse_controller_readiness_line};
#[cfg(target_os = "windows")]
use desktop_attachment::{
    HostChainWaitOutcome, endpoint_ready, publish_runtime_descriptor, stop_stale_launcher,
    wait_for_host_chain_outcome,
};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use desktop_attachment::{HostChainWaitOutcome, wait_for_host_chain_outcome};
use desktop_attachment::{
    LauncherOwnership, RuntimeControl, acquire_launcher_ownership, allocate_runtime_control,
};
#[cfg(unix)]
use desktop_lifecycle::Lifecycle;
use installation_layout::{
    InstalledResources, inherited_npm_node, is_source_checkout_build, resolve_executable_on_path,
};
use launch_preferences::{Preferences, Surface};
use native_harness_broker::run_native_harness_broker_cli;
use runtime_instance::default_descriptor_path;
#[cfg(target_os = "windows")]
use runtime_instance::{
    StartupObservation, StartupState, classify_startup, read_descriptor, remove_matching_descriptor,
};
use startup_record::StartupOutcome;

const HOST_NODE_PATH_ENV: &str = "CODEXHOST_HOST_NODE_PATH";
const HOST_RUNTIME_PATH_ENV: &str = "CODEXHOST_HOST_RUNTIME_PATH";
const DATA_DIRECTORY_ENV: &str = "CODEXHOST_DATA_DIR";
const REMOTE_SSH_MANAGED_ENV: &str = "CODEXHOST_REMOTE_SSH_MANAGED";
const PI_COMMAND_ENV: &str = "CODEXHOST_PI_COMMAND";
const LAUNCHER_PID_ENV: &str = "CODEXHOST_LAUNCHER_PID";
const LAUNCHER_EXECUTABLE_ENV: &str = "CODEXHOST_LAUNCHER_EXECUTABLE";
#[cfg(any(target_os = "macos", test))]
pub(crate) const LAUNCHER_EXEC_DISCLAIMED_ENV: &str = "CODEXHOST_LAUNCHER_EXEC_DISCLAIMED";
#[cfg(any(target_os = "macos", test))]
const UPDATE_RECOVERY_DISCLAIMED_SUBCOMMAND: &str = "update-recovery-disclaimed";
#[cfg(target_os = "macos")]
static UPDATE_RECOVERY_DISCLAIM_ACTIVE: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
pub(crate) fn is_update_recovery_disclaim_active() -> bool {
    UPDATE_RECOVERY_DISCLAIM_ACTIVE.load(Ordering::Relaxed)
}
const RUNTIME_DESCRIPTOR_PATH_ENV: &str = "CODEXHOST_RUNTIME_DESCRIPTOR_PATH";
const CONTROL_PORT_ENV: &str = "CODEXHOST_CONTROL_PORT";
const CONTROL_NONCE_ENV: &str = "CODEXHOST_CONTROL_NONCE";
const NPM_NODE_PATH_ENV: &str = "CODEXHOST_NPM_NODE_PATH";
const NPM_CLI_PATH_ENV: &str = "CODEXHOST_NPM_CLI_PATH";
const NPM_LAUNCHER_PATH_ENV: &str = "CODEXHOST_NPM_LAUNCHER_PATH";
const NPM_PACKAGE_ROOT_ENV: &str = "CODEXHOST_NPM_PACKAGE_ROOT";
const CODEXHOST_CLI_PATH_ENV: &str = "CODEXHOST_CLI_PATH";
/// Node used by the delegation CLI when the installation has no bundled Node
/// (npm packages rely on the user's Node). Only this launcher reads it.
const CODEXHOST_CLI_NODE_PATH_ENV: &str = "CODEXHOST_CLI_NODE_PATH";
const NPM_UPDATE_RUNTIME_ENV: [&str; 4] = [
    NPM_NODE_PATH_ENV,
    NPM_CLI_PATH_ENV,
    NPM_LAUNCHER_PATH_ENV,
    NPM_PACKAGE_ROOT_ENV,
];
const START_MENU_ARGUMENT: &str = "--start-menu";
/// Node.js runtime flags for long-lived and networked services started by the Launcher.
/// Every Node version supported by codexhost (`>=22.19.0 <23.0.0 || >=24.0.0`, including
/// the bundled Node 24 runtime) supports `--use-system-ca` (added in Node 22.15.0 / 23.9.0 / 24.0.0).
pub(crate) const NODE_RUNTIME_ARGS: [&str; 2] =
    ["--disable-warning=UNDICI-EHPA", "--use-system-ca"];
const READY_LINE: &str = "ready";
const STARTUP_TRACE_ENV: &str = "CODEXHOST_STARTUP_TRACE";
const CONTROLLER_STOP_GRACE: Duration = Duration::from_secs(1);
#[cfg(any(target_os = "macos", target_os = "linux"))]
const DESKTOP_TREE_REFRESH_INTERVAL: Duration = Duration::from_millis(500);
#[cfg(any(target_os = "windows", target_os = "linux"))]
const UNMANAGED_DESKTOP_MESSAGE: &str = "Codex Desktop is already running outside codexhost; completely quit it before starting codexhost";

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn desktop_tree_refresh_due(last_refresh: Instant, now: Instant) -> bool {
    now.saturating_duration_since(last_refresh) >= DESKTOP_TREE_REFRESH_INTERVAL
}

fn managed_desktop_data_directory(
    data_directory: Option<OsString>,
    remote_ssh_managed: Option<OsString>,
) -> Option<OsString> {
    if remote_ssh_managed.as_deref() == Some(std::ffi::OsStr::new("1")) {
        None
    } else {
        data_directory
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
#[derive(Debug)]
struct UnmanagedDesktopConflict;

#[cfg(any(target_os = "windows", target_os = "linux"))]
impl Display for UnmanagedDesktopConflict {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter.write_str(UNMANAGED_DESKTOP_MESSAGE)
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
impl Error for UnmanagedDesktopConflict {}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug)]
struct TransientAppxStartupError(String);

#[cfg(any(target_os = "windows", test))]
impl std::fmt::Display for TransientAppxStartupError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

#[cfg(any(target_os = "windows", test))]
impl Error for TransientAppxStartupError {}

#[cfg(target_os = "windows")]
fn appx_startup_failure_hint() -> String {
    let diagnostics = startup_record::default_record_path().map_or_else(
        || r"%USERPROFILE%\.codexhost\diagnostics\launcher-startup-v1.json".to_owned(),
        |path| path.display().to_string(),
    );
    format!(
        "Codex Desktop packaged (AppX) activation keeps failing after a retry. Try running `codexhost launch --windows-direct` to bypass AppX activation, make sure Codex Desktop is not started with administrator privileges, and inspect {diagnostics} for details."
    )
}

#[cfg(target_os = "windows")]
fn finalize_appx_startup_error(message: &str) -> String {
    format!("{message}\n{}", appx_startup_failure_hint())
}

#[cfg(target_os = "windows")]
fn finalize_startup_error(error: Box<dyn Error>, windows_direct: bool) -> Box<dyn Error> {
    if !windows_direct && error.downcast_ref::<TransientAppxStartupError>().is_some() {
        finalize_appx_startup_error(&error.to_string()).into()
    } else {
        error
    }
}

#[cfg(target_os = "windows")]
fn host_chain_startup_error(retryable_appx: bool, message: String) -> Box<dyn Error> {
    if retryable_appx {
        Box::new(TransientAppxStartupError(message))
    } else {
        message.into()
    }
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowsLaunchAttempt {
    Portable,
    Appx,
    OwlAppx,
    RetryAppx,
    WindowsDirect,
}

#[cfg(any(target_os = "windows", test))]
impl WindowsLaunchAttempt {
    fn new(windows_direct: bool, installation: &DesktopInstallation) -> Self {
        if windows_direct {
            return Self::WindowsDirect;
        }
        if !matches!(
            installation.identity,
            DesktopIdentity::WindowsPackage {
                appx_activation: Some(_),
                ..
            }
        ) {
            return Self::Portable;
        }
        if installation.is_windows_store_owl() {
            Self::OwlAppx
        } else {
            Self::Appx
        }
    }

    fn after_failure(self, error: &(dyn Error + 'static)) -> Option<Self> {
        let host_failed = error.is::<TransientAppxStartupError>();
        let activation_failed = matches!(
            error.downcast_ref::<codexhost_platform::PlatformError>(),
            Some(codexhost_platform::PlatformError::AppxActivation(_))
        );
        match self {
            Self::Appx if host_failed => Some(Self::RetryAppx),
            Self::RetryAppx if host_failed => Some(Self::WindowsDirect),
            // A second Owl cold start could repeat the full Host timeout.
            Self::OwlAppx if host_failed || activation_failed => Some(Self::WindowsDirect),
            _ => None,
        }
    }

    fn should_reclassify_conflict(
        self,
        explicit_direct: bool,
        interactive: bool,
        current_installation_running: bool,
    ) -> bool {
        // An older Store version cannot be handled by the current installation's prompt.
        let checks_all_versions = matches!(self, Self::WindowsDirect | Self::OwlAppx);
        !explicit_direct && interactive && (!checks_all_versions || current_installation_running)
    }
}

const USAGE: &str = "usage:
  codexhost
  codexhost --help
  codexhost --version
  codexhost inspect [--json] [--custom-install <absolute-directory>]
  codexhost app [--onboarding]
  codexhost launch-prefs get --json
  codexhost launch-prefs set --surface <native-shell|codex-desktop> [--onboarding-completed true|false]
  codexhost web [--background] [--connect-devices] [--host <address>] [--port <port>] [--public-url <url>] [--trusted-proxy <addresses>] [--relay <control-host>]
  codexhost web pair [--lang <zh|en>] [--relay <control-host> | --lan | --public-url <url> [--trusted-proxy <addresses>]] [--json] [--yes] [--non-interactive]
  codexhost web ssh-handshake [--data <dir>] [--json]
  codexhost stop
  codexhost status
  codexhost autostart on|off|status
  codexhost shortcut install|remove|status [--json]
  codexhost shortcut install|remove --windows-taskbar
  codexhost console
  codexhost update
  codexhost launch [--windows-direct] [--shim <absolute-file>] [--node <absolute-file>] [--host-runtime <absolute-file>] [--desktop-controller <absolute-file>] [--renderer <absolute-file>] [--pi <absolute-file>] [--custom-install <absolute-directory>]
  codexhost desktop-screenshot [--list-displays | --display <id>]
  codexhost broker install|status|stop|uninstall
  codexhost delegate --help
  codexhost host info|list ...
  codexhost project list ...
  codexhost harness list|inspect ...
  codexhost delegate start ...
  codexhost thread send|cancel|read|wait|answer|watch|watches|list|file ...
  codexhost thread export <thread> (rarely needed)
  codexhost group list|read|post|member ...
  codexhost schedule list|get|runs|create|update|pause|resume|delete|run|reset-binding ...
  codexhost role list|check ...
  codexhost client add|list|set|remove ...
  codexhost events ...";

fn usage() {
    eprintln!("{USAGE}");
}

const LOOPBACK_URL_MAX_BYTES: u64 = 4096;

fn validate_loopback_root_url(value: &str) -> Result<(), &'static str> {
    let authority_and_path = value
        .strip_prefix("http://")
        .or_else(|| value.strip_prefix("https://"))
        .ok_or("native URL must use HTTP or HTTPS")?;
    let (authority, path) = authority_and_path
        .split_once('/')
        .ok_or("native URL must include a root path")?;
    if authority.contains('@') || path.contains('#') || !(path.is_empty() || path.starts_with('?'))
    {
        return Err("native URL must be an uncredentialed loopback root");
    }
    let loopback = authority
        .parse::<SocketAddr>()
        .map(|address| address.port() != 0 && address.ip().is_loopback())
        .unwrap_or_else(|_| {
            authority.rsplit_once(':').is_some_and(|(host, port)| {
                host.eq_ignore_ascii_case("localhost")
                    && port.parse::<u16>().is_ok_and(|port| port != 0)
            })
        });
    if !loopback {
        return Err("native URL must target a loopback authority with an explicit port");
    }
    Ok(())
}

fn read_bounded_loopback_url(reader: impl Read) -> Result<String, Box<dyn Error>> {
    let mut bytes = Vec::new();
    reader
        .take(LOOPBACK_URL_MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LOOPBACK_URL_MAX_BYTES {
        return Err("native URL exceeds its byte limit".into());
    }
    let value = String::from_utf8(bytes)?;
    if value.is_empty() || value.contains('\r') || value.contains('\n') {
        return Err("native URL must be one non-empty line".into());
    }
    Ok(value)
}

fn delegation_cli_command(
    node: &Path,
    host_runtime: &Path,
    executable: &Path,
    arguments: &[String],
) -> Command {
    let mut command = Command::new(node);
    command
        .arg(node_entrypoint_path(host_runtime))
        .arg("--codexhost-delegation-cli")
        .args(arguments)
        .env(CODEXHOST_CLI_PATH_ENV, executable);
    command
}

fn run_delegation_cli(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let executable = env::current_exe()?.canonicalize()?;
    let resources = InstalledResources::from_executable(&executable)?;
    let node = delegation_node(&resources.node, env::var_os(CODEXHOST_CLI_NODE_PATH_ENV))?;
    let status =
        delegation_cli_command(&node, &resources.host_runtime, &executable, arguments).status()?;
    if status.success() {
        Ok(())
    } else {
        std::process::exit(status.code().unwrap_or(1));
    }
}

/// Prefer the bundled Node; npm installations have none and use the Host's.
/// A relative bundled path (source checkout) is resolved by the OS as before.
fn delegation_node(bundled: &Path, host_node: Option<OsString>) -> Result<PathBuf, String> {
    if !bundled.is_absolute() || bundled.is_file() {
        return Ok(bundled.to_path_buf());
    }
    match host_node.map(PathBuf::from) {
        Some(node) if node.is_absolute() => Ok(node),
        _ => Err(format!(
            "codexhost delegation cannot find Node: {} does not exist and {CODEXHOST_CLI_NODE_PATH_ENV} is not an absolute path. Run this command inside a codexhost-managed session; if a shell environment policy filters variables, keep {CODEXHOST_CLI_NODE_PATH_ENV}.",
            bundled.display()
        )),
    }
}

pub(crate) fn startup_trace(stage: &str) {
    startup_record::stage(stage);
    if env::var_os(STARTUP_TRACE_ENV).as_deref() != Some(std::ffi::OsStr::new("1")) {
        return;
    }
    static STARTED: OnceLock<Instant> = OnceLock::new();
    let elapsed = STARTED.get_or_init(Instant::now).elapsed().as_millis();
    eprintln!("[codexhost startup +{elapsed}ms] launcher: {stage}");
}

/// Emits the exact startup-success signal consumed by the npm/dev wrappers so
/// they can return immediately instead of holding the terminal open.
fn emit_ready_line(output: &mut impl Write) -> std::io::Result<()> {
    writeln!(output, "{READY_LINE}")?;
    output.flush()
}

/// Signals startup success to the invoking parent, then detaches from the
/// controlling terminal so this Launcher keeps supervising the Desktop after
/// the command returns. Startup failures must not reach this point: they exit
/// non-zero on stderr exactly like before.
fn notify_ready_and_detach() -> Result<(), Box<dyn Error>> {
    startup_trace("publishing ready");
    startup_record::finish(StartupOutcome::Ready, None);
    console::show_for_launch(None);
    emit_ready_line(&mut std::io::stdout())?;
    codexhost_platform::detach_from_terminal()?;
    Ok(())
}

fn print_installation(installation: &DesktopInstallation, process_ids: &[u32]) {
    match &installation.identity {
        DesktopIdentity::WindowsPackage {
            package_name,
            package_family_name,
            ..
        } => {
            println!("platform=windows");
            println!("package_name={package_name}");
            println!("package_family_name={package_family_name}");
        }
        DesktopIdentity::MacOsBundle { bundle_identifier } => {
            println!("platform=macos");
            println!("bundle_identifier={bundle_identifier}");
        }
        DesktopIdentity::LinuxPackage {
            package_name,
            brand,
            flavor,
        } => {
            println!("platform=linux");
            println!("package_name={package_name}");
            println!("package_brand={brand}");
            println!("package_flavor={flavor}");
        }
    }
    println!("desktop_version={}", installation.version);
    println!("desktop_build={}", installation.build);
    println!("desktop_asar_integrity={}", installation.asar_integrity);
    println!("install_root={}", installation.install_root.display());
    println!(
        "desktop_launcher={}",
        installation.desktop_launcher.display()
    );
    println!(
        "desktop_executable={}",
        installation.desktop_executable.display()
    );
    println!(
        "packaged_codex_cli={}",
        installation.packaged_codex_cli.display()
    );
    println!(
        "executable_codex_cli={}",
        installation.executable_codex_cli.display()
    );
    let process_list = process_ids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    println!("desktop_process_ids={process_list}");
}

/// Resolve the Codex Desktop installation for this run.
///
/// An explicitly supplied installation root wins over the platform's own
/// discovery; without one the platform probe applies, which on Windows already
/// falls back to the portable-installation override before consulting the AppX
/// PackageManager.
fn discover_desktop(
    custom_install_root: Option<&Path>,
) -> Result<DesktopInstallation, Box<dyn Error>> {
    match custom_install_root {
        #[cfg(target_os = "windows")]
        Some(root) => Ok(codexhost_platform::discover_codex_desktop_from_root(
            &absolute_directory(root, "--custom-install")?,
        )?),
        #[cfg(not(target_os = "windows"))]
        Some(_) => Err("--custom-install is supported on Windows only".into()),
        None => Ok(discover_codex_desktop()?),
    }
}

fn inspect(custom_install_root: Option<&Path>, json: bool) -> Result<(), Box<dyn Error>> {
    if json {
        let document = console::inspect_json(discover_desktop(custom_install_root))?;
        println!("{}", serde_json::to_string(&document)?);
        return Ok(());
    }
    let installation = discover_desktop(custom_install_root)?;
    let process_ids = codexhost_platform::desktop_process_ids_for_installation(&installation)?;
    print_installation(&installation, &process_ids);
    Ok(())
}

#[derive(Debug)]
struct LaunchOptions {
    update_recovery: bool,
    windows_direct: bool,
    shim: Option<PathBuf>,
    node: Option<PathBuf>,
    host_runtime: Option<PathBuf>,
    web_runtime: Option<PathBuf>,
    desktop_controller: Option<PathBuf>,
    renderer_extension: Option<PathBuf>,
    pi: Option<PathBuf>,
    custom_install_root: Option<PathBuf>,
}

#[derive(Debug)]
struct ResolvedLaunchOptions {
    shim: PathBuf,
    node: PathBuf,
    host_runtime: PathBuf,
    desktop_controller: PathBuf,
    renderer_extension: PathBuf,
    pi: Option<PathBuf>,
}

fn required_path(arguments: &[String], index: &mut usize, option: &str) -> Result<PathBuf, String> {
    *index += 1;
    arguments
        .get(*index)
        .map(PathBuf::from)
        .ok_or_else(|| format!("{option} requires a path"))
}

fn parse_launch_options(arguments: &[String]) -> Result<LaunchOptions, String> {
    let mut update_recovery = false;
    let mut windows_direct = false;
    let mut shim = None;
    let mut node = None;
    let mut host_runtime = None;
    let mut web_runtime = None;
    let mut desktop_controller = None;
    let mut renderer_extension = None;
    let mut pi = None;
    let mut custom_install_root = None;
    let mut index = 0;
    while index < arguments.len() {
        match arguments[index].as_str() {
            "--update-recovery" => update_recovery = true,
            "--windows-direct" => windows_direct = true,
            "--shim" => shim = Some(required_path(arguments, &mut index, "--shim")?),
            "--node" => node = Some(required_path(arguments, &mut index, "--node")?),
            "--host-runtime" => {
                host_runtime = Some(required_path(arguments, &mut index, "--host-runtime")?)
            }
            "--web-runtime" => {
                web_runtime = Some(required_path(arguments, &mut index, "--web-runtime")?)
            }
            "--desktop-controller" => {
                desktop_controller = Some(required_path(
                    arguments,
                    &mut index,
                    "--desktop-controller",
                )?)
            }
            "--renderer" => {
                renderer_extension = Some(required_path(arguments, &mut index, "--renderer")?)
            }
            "--pi" => pi = Some(required_path(arguments, &mut index, "--pi")?),
            "--custom-install" => {
                custom_install_root =
                    Some(required_path(arguments, &mut index, "--custom-install")?)
            }
            unknown => return Err(format!("unknown launch option: {unknown}")),
        }
        index += 1;
    }
    if windows_direct && custom_install_root.is_some() {
        return Err("--windows-direct cannot be combined with --custom-install".into());
    }
    if windows_direct && !cfg!(target_os = "windows") {
        return Err("--windows-direct is supported on Windows only".into());
    }
    Ok(LaunchOptions {
        update_recovery,
        windows_direct,
        shim,
        node,
        host_runtime,
        web_runtime,
        desktop_controller,
        renderer_extension,
        pi,
        custom_install_root,
    })
}

/// Parse the options accepted by `codexhost inspect`.
#[derive(Debug, Default, PartialEq, Eq)]
struct InspectOptions {
    custom_install_root: Option<PathBuf>,
    json: bool,
}

fn parse_inspect_options(arguments: &[String]) -> Result<InspectOptions, String> {
    let mut options = InspectOptions::default();
    let mut index = 0;
    while index < arguments.len() {
        match arguments[index].as_str() {
            "--custom-install" => {
                options.custom_install_root =
                    Some(required_path(arguments, &mut index, "--custom-install")?)
            }
            "--json" => options.json = true,
            unknown => return Err(format!("unknown inspect option: {unknown}")),
        }
        index += 1;
    }
    Ok(options)
}

fn absolute_directory(path: &Path, label: &str) -> Result<PathBuf, Box<dyn Error>> {
    if !path.is_absolute() {
        return Err(format!("{label} must be an absolute path").into());
    }
    if !path.is_dir() {
        return Err(format!("{label} '{}' is not an existing directory", path.display()).into());
    }
    Ok(path.to_path_buf())
}

fn absolute_file(path: &Path, label: &str) -> Result<PathBuf, Box<dyn Error>> {
    if !path.is_absolute() {
        return Err(format!("{label} must be an absolute path").into());
    }
    canonical_existing_file(path)
        .map_err(|error| format!("{label} '{}': {error}", path.display()).into())
}

fn resolve_resource_path(
    explicit: Option<PathBuf>,
    bundled: &Path,
    option: &str,
    bundled_label: &str,
) -> Result<PathBuf, Box<dyn Error>> {
    match explicit {
        Some(path) => absolute_file(&path, option),
        None => absolute_file(bundled, bundled_label),
    }
}

fn default_node_with_npm(bundled: PathBuf, npm_node: Option<OsString>) -> PathBuf {
    if bundled.is_absolute() && bundled.is_file() {
        bundled
    } else {
        npm_node.map(PathBuf::from).unwrap_or(bundled)
    }
}

fn resolve_default_node(default_node: PathBuf) -> Result<PathBuf, Box<dyn Error>> {
    if default_node.is_relative() {
        resolve_executable_on_path(&default_node).ok_or_else(|| {
            format!(
                "bundled Node.js runtime '{}' was not found on PATH; pass an absolute --node path",
                default_node.display()
            )
            .into()
        })
    } else {
        Ok(default_node)
    }
}

#[cfg(target_os = "macos")]
fn macos_default_node(
    desktop_root: Option<&Path>,
    bundled: PathBuf,
    npm_node: Option<OsString>,
) -> PathBuf {
    // Native tools authenticate the peer, parent and grandparent, including the Host.
    let desktop_node = desktop_root
        .map(|root| root.join("Contents/Resources/cua_node/bin/node"))
        .filter(|node| node.is_file());
    if let Some(desktop_node) = desktop_node {
        desktop_node
    } else {
        default_node_with_npm(bundled, npm_node)
    }
}

fn select_host_node(
    explicit: Option<PathBuf>,
    desktop_root: Option<&Path>,
    bundled: PathBuf,
) -> PathBuf {
    #[cfg(target_os = "macos")]
    let bundled = macos_default_node(desktop_root, bundled, inherited_npm_node());
    #[cfg(not(target_os = "macos"))]
    let bundled = {
        let _ = desktop_root;
        default_node_with_npm(bundled, inherited_npm_node())
    };
    explicit.unwrap_or(bundled)
}

impl LaunchOptions {
    fn resolve(self, desktop_root: Option<&Path>) -> Result<ResolvedLaunchOptions, Box<dyn Error>> {
        let installed = InstalledResources::from_current_executable()?;
        let shim = resolve_resource_path(self.shim, &installed.shim, "--shim", "bundled Shim")?;
        let node = match self.node {
            Some(path) => absolute_file(&path, "--node")?,
            None => {
                let default_node =
                    resolve_default_node(select_host_node(None, desktop_root, installed.node))?;
                absolute_file(&default_node, "bundled Node.js runtime")?
            }
        };
        Ok(ResolvedLaunchOptions {
            shim,
            node,
            host_runtime: resolve_resource_path(
                self.host_runtime,
                &installed.host_runtime,
                "--host-runtime",
                "bundled Host Runtime",
            )?,
            desktop_controller: resolve_resource_path(
                self.desktop_controller,
                &installed.desktop_controller,
                "--desktop-controller",
                "bundled Desktop Controller",
            )?,
            renderer_extension: resolve_resource_path(
                self.renderer_extension,
                &installed.renderer_extension,
                "--renderer",
                "bundled Renderer Extension",
            )?,
            pi: self
                .pi
                .map(|path| absolute_file(&path, "--pi"))
                .transpose()?,
        })
    }
}

fn desktop_controller_command(
    options: &ResolvedLaunchOptions,
    control: &RuntimeControl,
    environment: &[(OsString, OsString)],
) -> Command {
    let mut command = Command::new(&options.node);
    command
        .env_remove("CODEXHOST_CONTROLLER_LIFECYCLE")
        // Keep proxy support without surfacing its experimental API notice, and trust system CAs.
        .args(NODE_RUNTIME_ARGS)
        .arg(node_entrypoint_path(&options.desktop_controller))
        .arg("--renderer-cdp-endpoint")
        .arg(&control.renderer_cdp_endpoint)
        .arg("--renderer")
        .arg(&options.renderer_extension)
        .arg("--attachment-port")
        .arg(control.attachment_port.to_string())
        .arg("--attachment-nonce")
        .arg(&control.nonce);
    for (name, value) in environment {
        if matches!(
            name.to_str(),
            Some(
                "CODEXHOST_STARTUP_TRACE"
                    | "CODEXHOST_DATA_DIR"
                    | "HTTP_PROXY"
                    | "http_proxy"
                    | "HTTPS_PROXY"
                    | "https_proxy"
                    | "ALL_PROXY"
                    | "all_proxy"
                    | "NO_PROXY"
                    | "no_proxy"
                    | "NODE_USE_ENV_PROXY"
            )
        ) {
            command.env(name, value);
        }
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    configure_background_command(&mut command);
    command
}

fn read_bounded_controller_line(mut input: impl Read) -> std::io::Result<Vec<u8>> {
    let mut line = Vec::new();
    while line.len() < MAX_CONTROLLER_READINESS_LINE_BYTES {
        let mut byte = [0_u8; 1];
        if input.read(&mut byte)? == 0 {
            break;
        }
        line.push(byte[0]);
        if byte[0] == b'\n' {
            return Ok(line);
        }
    }
    if line.len() == MAX_CONTROLLER_READINESS_LINE_BYTES && !line.ends_with(b"\n") {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Desktop Controller readiness exceeded its size limit",
        ));
    }
    Ok(line)
}

fn wait_for_controller_ready(
    controller: &mut SupervisedChild,
    timeout: Duration,
    mut stopping: impl FnMut() -> Result<bool, Box<dyn Error>>,
) -> Result<bool, Box<dyn Error>> {
    let stdout = controller
        .take_stdout()
        .ok_or("Desktop Controller stdout is unavailable")?;
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = sender.send(read_bounded_controller_line(stdout));
    });
    let deadline = Instant::now() + timeout;
    loop {
        if stopping()? {
            return Ok(false);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        match receiver.recv_timeout(remaining.min(Duration::from_millis(100))) {
            Ok(line) => {
                return parse_controller_readiness_line(&line?)
                    .map(|_| true)
                    .map_err(|error| {
                        format!("Desktop Controller returned invalid readiness: {error}").into()
                    });
            }
            Err(mpsc::RecvTimeoutError::Timeout) if !remaining.is_zero() => continue,
            Err(_) => return Err("Desktop Controller did not become ready before timeout".into()),
        }
    }
}

#[cfg(target_os = "windows")]
fn start_desktop_controller(
    options: &ResolvedLaunchOptions,
    control: &RuntimeControl,
    environment: &[(OsString, OsString)],
) -> Result<SupervisedChild, Box<dyn Error>> {
    startup_trace("spawning Desktop Controller");
    await_spawned_controller(spawn_supervised(&mut desktop_controller_command(
        options,
        control,
        environment,
    ))?)
}

#[cfg(target_os = "windows")]
fn await_spawned_controller(
    mut controller: SupervisedChild,
) -> Result<SupervisedChild, Box<dyn Error>> {
    startup_trace("waiting for Desktop Controller readiness");
    match wait_for_controller_ready(&mut controller, Duration::from_secs(120), || Ok(false)) {
        Ok(_) => {
            startup_trace("Desktop Controller ready");
            Ok(controller)
        }
        Err(error) => {
            let _ = controller.force_terminate();
            let _ = controller.wait();
            Err(error)
        }
    }
}

#[cfg(target_os = "windows")]
fn wait_for_launched_desktop_ownership(
    installation: &DesktopInstallation,
    desktop: &mut DesktopProcess,
    timeout: Duration,
) -> Result<(), Box<dyn Error>> {
    let desktop_pid = desktop.id();
    let started = Instant::now();
    loop {
        let roots = desktop_root_process_ids_for_installation(installation)?;
        if roots.iter().any(|process_id| *process_id != desktop_pid) {
            if desktop.try_wait()?.is_none() {
                let _ = desktop.kill();
                let _ = desktop.wait();
            }
            return Err(Box::new(UnmanagedDesktopConflict));
        }
        if roots.contains(&desktop_pid) {
            return Ok(());
        }
        if let Some(status) = desktop.try_wait()? {
            return Err(format!(
                "Codex Desktop exited before launch ownership was established: {status}"
            )
            .into());
        }
        if started.elapsed() >= timeout {
            let _ = desktop.kill();
            let _ = desktop.wait();
            return Err("Codex Desktop root did not appear before timeout".into());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(target_os = "windows")]
fn wait_for_desktop_exit(
    desktop: &mut DesktopProcess,
    timeout: Duration,
) -> std::io::Result<Option<ExitStatus>> {
    let started = Instant::now();
    loop {
        if let Some(status) = desktop.try_wait()? {
            return Ok(Some(status));
        }
        if started.elapsed() >= timeout {
            return Ok(None);
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn should_stop_desktop_for_update(helper_started: bool) -> bool {
    if helper_started {
        return true;
    }
    match update_waiting_for_launcher_exit() {
        Ok(waiting) => waiting,
        Err(error) => {
            eprintln!("codexhost launcher: pending update exit state could not be read: {error}");
            false
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stop_managed_desktop_for_update(
    desktop: &mut DesktopSession,
    controller: &mut SupervisedChild,
) -> Result<(), Box<dyn Error>> {
    let controller_result = stop_desktop_controller(controller);
    desktop.shutdown(Duration::from_secs(2))?;
    controller_result?;
    desktop.cleanup_escaped(Duration::from_secs(2))?;
    desktop.disarm_cleanup();
    Ok(())
}

#[cfg(target_os = "windows")]
fn stop_managed_desktop_for_update(
    desktop: &mut DesktopProcess,
    controller: &mut SupervisedChild,
) -> Result<(), Box<dyn Error>> {
    let _ = stop_desktop_controller(controller);
    let _ = desktop.kill();
    let _ = desktop.wait();
    Ok(())
}

fn stop_desktop_controller(controller: &mut SupervisedChild) -> Result<(), Box<dyn Error>> {
    if let Some(status) = controller.try_wait()? {
        controller.disarm_cleanup();
        if !status.success() {
            return Err(format!("Desktop Controller exited unsuccessfully: {status}").into());
        }
        return Ok(());
    }

    startup_trace("stopping Desktop Controller");
    controller.terminate()?;
    let started = Instant::now();
    while started.elapsed() < CONTROLLER_STOP_GRACE {
        if controller.try_wait()?.is_some() {
            startup_trace("Desktop Controller stopped");
            controller.disarm_cleanup();
            return Ok(());
        }
        thread::sleep(Duration::from_millis(20));
    }

    startup_trace("Desktop Controller did not stop gracefully; forcing termination");
    controller.force_terminate()?;
    #[cfg(unix)]
    controller.wait_for_tree_exit(Duration::from_secs(3))?;
    #[cfg(not(unix))]
    let _ = controller.wait()?;
    controller.disarm_cleanup();
    startup_trace("Desktop Controller force-stopped");
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[allow(clippy::too_many_arguments)]
fn supervise_desktop(
    installation: &DesktopInstallation,
    options: &ResolvedLaunchOptions,
    environment: &ManagedDesktopEnvironment,
    control: &RuntimeControl,
    descriptor_path: &Path,
    operation: std::fs::File,
    data: &Path,
    ensure_tray: bool,
) -> Result<(), Box<dyn Error>> {
    startup_trace("launching Codex Desktop");
    let desktop_arguments = desktop_path_overrides::launch_arguments(
        &control.renderer_cdp_arguments,
        &environment.variables,
    );
    let mut desktop = launch_desktop_session_with_removed_environment(
        installation,
        &options.shim,
        if cfg!(target_os = "macos") {
            DesktopLaunchMode::LaunchServices
        } else {
            DesktopLaunchMode::DirectExecutable
        },
        &desktop_arguments,
        &environment.variables,
        Duration::from_secs(30),
        environment.removed,
    )?;
    startup_trace("Codex Desktop launched");
    startup_trace("spawning Desktop Controller");
    let mut command = desktop_controller_command(options, control, &environment.variables);
    command
        .env("CODEXHOST_CONTROLLER_LIFECYCLE", "1")
        .stdin(Stdio::piped());
    let mut controller = spawn_supervised(&mut command)?;
    let descriptor = runtime_instance::RuntimeDescriptor::new(
        std::process::id(),
        control.attachment_port,
        control.nonce.clone(),
    )?;
    let snapshot = codexhost_platform::process_snapshot(controller.id())?;
    let published = Lifecycle::open(descriptor_path, true)?.record_start(
        descriptor.clone(),
        data,
        desktop.root_snapshot(),
        &snapshot,
    )?;
    drop(operation);
    published.bootstrap(
        controller
            .take_stdin()
            .ok_or("Desktop Controller lifecycle pipe is unavailable")?,
    )?;
    let stopping = || published.stopping();
    startup_trace("waiting for Desktop Controller readiness");
    let controller_ready =
        wait_for_controller_ready(&mut controller, Duration::from_secs(120), stopping);
    if stopping()? {
        return stop_managed_desktop_for_update(&mut desktop, &mut controller);
    }
    controller_ready?;
    startup_trace("Desktop Controller ready");
    let desktop_pid = desktop.root_snapshot().id;
    startup_trace("waiting for Host chain");
    let host_outcome = wait_for_host_chain_outcome(
        desktop.root_snapshot(),
        options,
        None,
        Duration::from_secs(60),
        stopping,
    );
    if stopping()? {
        return stop_managed_desktop_for_update(&mut desktop, &mut controller);
    }
    let host_outcome = host_outcome?;
    if let Some(error) = host_chain_failure_message(host_outcome) {
        let _ = stop_desktop_controller(&mut controller);
        let _ = desktop.shutdown(Duration::from_secs(2));
        return Err(error.into());
    }
    if host_outcome == HostChainWaitOutcome::Stopped {
        return stop_managed_desktop_for_update(&mut desktop, &mut controller);
    }
    startup_trace("Host chain ready");
    runtime_instance::write_descriptor(descriptor_path, &descriptor)?;
    startup_trace("runtime descriptor published");
    if ensure_tray {
        services::ensure_persistent_tray(data);
    }
    notify_ready_and_detach()?;
    #[cfg(target_os = "macos")]
    let mut started_update_request = None;
    let mut last_desktop_tree_refresh = Instant::now();
    loop {
        #[cfg(target_os = "macos")]
        if let Err(error) = start_pending_update(&mut started_update_request) {
            eprintln!("codexhost launcher: pending update could not be started: {error}");
        }
        #[cfg(target_os = "macos")]
        let helper_started = started_update_request.is_some();
        #[cfg(target_os = "linux")]
        let helper_started = false;
        if stopping()? || should_stop_desktop_for_update(helper_started) {
            return stop_managed_desktop_for_update(&mut desktop, &mut controller);
        }
        if let Some(status) = controller.try_wait()? {
            let _ = desktop.shutdown(Duration::from_secs(2));
            return Err(
                format!("Desktop Controller exited while Desktop was running: {status}").into(),
            );
        }
        let now = Instant::now();
        // Check only the owned Desktop root on every 100 ms lifecycle tick. Refresh the full
        // process tree less often so newly spawned descendants remain attributable for cleanup
        // without repeatedly enumerating every system process while the Desktop is idle.
        let root_is_running = desktop.is_running()?;
        let refresh_desktop_tree = desktop_tree_refresh_due(last_desktop_tree_refresh, now);
        let desktop_is_running = if root_is_running && refresh_desktop_tree {
            let live = desktop.observe()?;
            last_desktop_tree_refresh = now;
            live.iter().any(|process| process.id == desktop_pid)
        } else {
            root_is_running
        };
        if !desktop_is_running {
            stop_desktop_controller(&mut controller)?;
            desktop.cleanup_escaped(Duration::from_secs(2))?;
            desktop.disarm_cleanup();
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn host_chain_failure_message(outcome: HostChainWaitOutcome) -> Option<&'static str> {
    match outcome {
        HostChainWaitOutcome::DesktopExited => {
            Some("Codex Desktop exited before starting the codexhost Host chain")
        }
        HostChainWaitOutcome::TimedOut => {
            Some("Codex Desktop did not start the codexhost Host chain before timeout")
        }
        HostChainWaitOutcome::DirectStockCliWithoutShim => {
            Some("Codex Desktop started the official Codex CLI without the codexhost Shim")
        }
        HostChainWaitOutcome::Ready | HostChainWaitOutcome::Stopped => None,
    }
}

#[cfg(target_os = "windows")]
#[allow(clippy::too_many_arguments)]
fn supervise_desktop(
    installation: &DesktopInstallation,
    options: &ResolvedLaunchOptions,
    proxy_arguments: &[OsString],
    environment: &ManagedDesktopEnvironment,
    control: &RuntimeControl,
    descriptor_path: &Path,
    attempt: WindowsLaunchAttempt,
    ensure_tray: bool,
) -> Result<(), Box<dyn Error>> {
    let windows_direct = attempt == WindowsLaunchAttempt::WindowsDirect;
    let mode = if windows_direct {
        startup_trace("launching Codex Desktop via --windows-direct");
        DesktopLaunchMode::WindowsDirect
    } else {
        startup_trace("launching Codex Desktop");
        DesktopLaunchMode::DirectExecutable
    };
    let desktop_arguments = desktop_proxy::append_to_launch_arguments(
        &control.renderer_cdp_arguments,
        &environment.variables,
        proxy_arguments,
    );
    // Both WindowsDirect and DirectExecutable share this pre-spawn path.
    // A missing icon or a user-owned shortcut must never change launch recovery.
    if let Err(error) = shortcut::sync_windows_taskbar(&installation.desktop_executable) {
        startup_trace(&format!("skipped Windows taskbar shortcut sync: {error}"));
    }
    let mut desktop = launch_desktop_with_removed_environment(
        installation,
        &options.shim,
        mode,
        &desktop_arguments,
        &environment.variables,
        environment.removed,
    )?;
    startup_trace("Codex Desktop launched");
    let desktop_pid = desktop.id();
    if let Err(error) =
        wait_for_launched_desktop_ownership(installation, &mut desktop, Duration::from_secs(15))
    {
        if windows_direct {
            // Only direct spawn proves ownership of the handle on inspection failure.
            let _ = desktop.kill();
            let _ = desktop.wait();
        }
        return Err(error);
    }
    let desktop_snapshot = match codexhost_platform::process_snapshot(desktop_pid) {
        Ok(snapshot) => snapshot,
        Err(error) => {
            let _ = desktop.kill();
            let _ = desktop.wait();
            return Err(error.into());
        }
    };
    let mut controller = match start_desktop_controller(options, control, &environment.variables) {
        Ok(started) => started,
        Err(error) => {
            let _ = desktop.kill();
            let _ = desktop.wait();
            return Err(error);
        }
    };
    let retryable_appx = matches!(
        attempt,
        WindowsLaunchAttempt::Appx
            | WindowsLaunchAttempt::RetryAppx
            | WindowsLaunchAttempt::OwlAppx
    );
    startup_trace("waiting for Host chain");
    match wait_for_host_chain_outcome(
        &desktop_snapshot,
        options,
        Some(&installation.executable_codex_cli),
        Duration::from_secs(90),
        || Ok(false),
    ) {
        Ok(HostChainWaitOutcome::Ready) => {
            if let Err(error) = desktop.finish_packaged_activation() {
                eprintln!(
                    "codexhost launcher: could not remove temporary AppX environment after readiness: {error}"
                );
            }
        }
        result => {
            let _ = stop_desktop_controller(&mut controller);
            let desktop_exit_status = desktop.try_wait().ok().flatten();
            let _ = desktop.kill();
            let _ = desktop.wait();
            return match result {
                Err(error) => Err(error),
                Ok(HostChainWaitOutcome::DesktopExited) => {
                    let mut message =
                        "Codex Desktop exited before starting the codexhost Host chain".to_owned();
                    if let Some(status) = desktop_exit_status.as_ref() {
                        message.push_str(&format!(" (exit status: {status})"));
                    }
                    Err(host_chain_startup_error(retryable_appx, message))
                }
                Ok(HostChainWaitOutcome::DirectStockCliWithoutShim) => Err(host_chain_startup_error(
                    retryable_appx,
                    "Codex Desktop started the official Codex CLI without the codexhost Shim (AppX environment was not applied)".to_owned(),
                )),
                Ok(_) => Err(host_chain_startup_error(
                    retryable_appx,
                    "Codex Desktop did not start the codexhost Host chain before timeout"
                        .to_owned(),
                )),
            };
        }
    }
    startup_trace("Host chain ready");
    let _runtime = match publish_runtime_descriptor(descriptor_path, control) {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = stop_desktop_controller(&mut controller);
            let _ = desktop.kill();
            let _ = desktop.wait();
            return Err(error);
        }
    };
    startup_trace("runtime descriptor published");
    if ensure_tray {
        services::ensure_persistent_tray_default();
    }
    notify_ready_and_detach()?;
    let mut started_update_request = None;
    loop {
        if let Err(error) = start_pending_update(&mut started_update_request) {
            eprintln!("codexhost launcher: pending update could not be started: {error}");
        }
        if should_stop_desktop_for_update(started_update_request.is_some()) {
            if let Err(error) = stop_managed_desktop_for_update(&mut desktop, &mut controller) {
                eprintln!(
                    "codexhost launcher: managed Desktop could not be stopped for update: {error}"
                );
            } else {
                return Ok(());
            }
        }
        if let Some(status) = controller.try_wait()? {
            if let Some(desktop_status) =
                wait_for_desktop_exit(&mut desktop, Duration::from_secs(1))?
            {
                if desktop_status.success() {
                    return Ok(());
                }
                return Err(
                    format!("Codex Desktop exited unsuccessfully: {desktop_status}").into(),
                );
            }
            let _ = desktop.kill();
            let _ = desktop.wait();
            return Err(
                format!("Desktop Controller exited while Desktop was running: {status}").into(),
            );
        }
        if let Some(status) = desktop.try_wait()? {
            stop_desktop_controller(&mut controller)?;
            if !status.success() {
                return Err(format!("Codex Desktop exited unsuccessfully: {status}").into());
            }
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn desktop_environment(
    options: &ResolvedLaunchOptions,
    control: &RuntimeControl,
    launcher_executable: &Path,
    descriptor_path: &Path,
    data_directory: Option<OsString>,
) -> Vec<(OsString, OsString)> {
    let mut environment = vec![
        (
            OsString::from(HOST_NODE_PATH_ENV),
            options.node.as_os_str().to_owned(),
        ),
        (
            OsString::from(HOST_RUNTIME_PATH_ENV),
            options.host_runtime.as_os_str().to_owned(),
        ),
        (
            OsString::from(LAUNCHER_PID_ENV),
            OsString::from(std::process::id().to_string()),
        ),
        (
            OsString::from(LAUNCHER_EXECUTABLE_ENV),
            launcher_executable.as_os_str().to_owned(),
        ),
        #[cfg(target_os = "macos")]
        (
            OsString::from(LAUNCHER_EXEC_DISCLAIMED_ENV),
            OsString::from("1"),
        ),
        (
            OsString::from(RUNTIME_DESCRIPTOR_PATH_ENV),
            descriptor_path.as_os_str().to_owned(),
        ),
        (
            OsString::from(CONTROL_PORT_ENV),
            OsString::from(control.attachment_port.to_string()),
        ),
        (
            OsString::from(CONTROL_NONCE_ENV),
            OsString::from(&control.nonce),
        ),
    ];
    if let Some(pi) = &options.pi {
        environment.push((
            OsString::from(PI_COMMAND_ENV),
            node_entrypoint_path(pi).into_os_string(),
        ));
    }
    if let Some(data_directory) = data_directory {
        environment.push((OsString::from(DATA_DIRECTORY_ENV), data_directory));
    }
    if env::var_os(STARTUP_TRACE_ENV).as_deref() == Some(std::ffi::OsStr::new("1")) {
        environment.push((OsString::from(STARTUP_TRACE_ENV), OsString::from("1")));
    }
    // LaunchServices and AppX do not inherit the source launch version.
    // Runtime metadata readers validate it and use it only for source launches.
    if let Some(version) = env::var_os("CODEXHOST_DEV_VERSION") {
        environment.push((OsString::from("CODEXHOST_DEV_VERSION"), version));
    }
    if !is_source_checkout_build(launcher_executable) {
        environment.extend(npm_update_runtime_environment(env::vars_os()));
    }
    if let Ok(value) = env::var("CODEXHOST_WEB_SERVICE")
        && matches!(value.as_str(), "0" | "1")
    {
        environment.push((
            OsString::from("CODEXHOST_WEB_SERVICE"),
            OsString::from(value),
        ));
    }
    environment.extend(desktop_path_overrides::forwarded(env::vars_os()));
    if let Some(value) = env::var_os("CODEXHOST_CLAUDE_CODE_ENTRYPOINT") {
        environment.push((OsString::from("CODEXHOST_CLAUDE_CODE_ENTRYPOINT"), value));
    }
    #[cfg(target_os = "linux")]
    environment.extend(linux_wayland_runtime_environment(env::vars_os()));
    #[cfg(target_os = "macos")]
    if let Some(path) = macos_forwarded_path(codexhost_platform::user_shell_path()) {
        environment.push((OsString::from("PATH"), path));
    }
    #[cfg(target_os = "windows")]
    for name in ["PATH", "PATHEXT"] {
        if let Some(value) = env::var_os(name) {
            environment.push((OsString::from(name), value));
        }
    }
    environment
}

#[cfg(target_os = "macos")]
fn macos_forwarded_path(path: Option<OsString>) -> Option<OsString> {
    path.filter(|value| value.to_str().is_some_and(|text| !text.is_empty()))
}

#[cfg(target_os = "linux")]
const LINUX_WAYLAND_FORWARD_ENV: [&str; 3] = [
    "WAYLAND_DISPLAY",
    "XDG_SESSION_TYPE",
    "CODEXHOST_DISABLE_WAYLAND",
];

#[cfg(target_os = "linux")]
fn linux_wayland_runtime_environment(
    variables: impl IntoIterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    let variables = variables.into_iter().collect::<Vec<_>>();
    LINUX_WAYLAND_FORWARD_ENV
        .iter()
        .filter_map(|name| {
            variables.iter().find_map(|(candidate, value)| {
                (candidate == name && !value.is_empty())
                    .then(|| (OsString::from(*name), value.clone()))
            })
        })
        .collect()
}

/// Forward absolute npm update paths. AppX and LaunchServices do not inherit
/// the Launcher process environment.
fn npm_update_runtime_environment(
    variables: impl IntoIterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    let variables = variables.into_iter().collect::<Vec<_>>();
    NPM_UPDATE_RUNTIME_ENV
        .iter()
        .filter_map(|name| {
            variables.iter().find_map(|(candidate, value)| {
                (candidate == name && Path::new(value).is_absolute())
                    .then(|| (OsString::from(*name), value.clone()))
            })
        })
        .collect()
}

#[cfg(target_os = "windows")]
fn windows_executable_key(path: &Path) -> String {
    node_entrypoint_path(path)
        .to_string_lossy()
        .replace('/', "\\")
        .to_lowercase()
}

#[cfg(target_os = "windows")]
fn force_stop_external_desktop(
    installation: &DesktopInstallation,
    timeout: Duration,
) -> Result<(), Box<dyn Error>> {
    let expected = windows_executable_key(&installation.desktop_executable);
    let started = Instant::now();
    let mut last_termination_error: Option<String> = None;
    loop {
        let process_ids = codexhost_platform::desktop_process_ids_for_installation(installation)?;
        if process_ids.is_empty() {
            return Ok(());
        }
        for process_id in &process_ids {
            let executable = match process_executable_path(*process_id) {
                Ok(executable) => executable,
                Err(_) if !process_exists(*process_id) => continue,
                Err(error) => return Err(error.into()),
            };
            if windows_executable_key(&executable) != expected {
                return Err(format!(
                    "refusing to terminate Codex PID {process_id} because its executable identity changed"
                )
                .into());
            }
        }
        for process_id in process_ids {
            if let Err(error) = terminate_process_by_id(process_id)
                && process_exists(process_id)
            {
                // 拒绝访问（os error 5）常见于进程正在退出或权限提升的瞬时状态；
                // 不立即中止重启流程，记录错误并等待下一轮轮询直到整体超时。
                last_termination_error = Some(format!(
                    "could not terminate Codex PID {process_id}: {error}"
                ));
                break;
            }
        }
        if started.elapsed() >= timeout {
            return Err(last_termination_error
                .unwrap_or_else(|| "Codex Desktop did not exit after forced restart".into())
                .into());
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn launch(options: LaunchOptions) -> Result<(), Box<dyn Error>> {
    autostart::refresh();
    start_launch_console(&options);
    #[cfg(target_os = "windows")]
    let installation = if options.windows_direct {
        codexhost_platform::discover_registered_codex_desktop().map_err(Into::into)
    } else {
        discover_desktop(options.custom_install_root.as_deref())
    };
    #[cfg(not(target_os = "windows"))]
    let installation = discover_desktop(options.custom_install_root.as_deref());
    launch_official_desktop(options, installation, false)
}

fn launch_official_desktop(
    options: LaunchOptions,
    installation: Result<DesktopInstallation, Box<dyn Error>>,
    interactive: bool,
) -> Result<(), Box<dyn Error>> {
    if options.update_recovery {
        services::prepare_host_for_update(
            &options,
            installation
                .as_ref()
                .ok()
                .map(|desktop| desktop.install_root.as_path()),
        )?;
    }
    if !options.windows_direct
        && services::web_enabled()
        && installation.as_ref().is_err_and(|error| {
            matches!(
                error.downcast_ref::<codexhost_platform::PlatformError>(),
                Some(codexhost_platform::PlatformError::NotFound(_))
            )
        })
    {
        println!("Codex Desktop is not installed; opening Web instead");
        let open_browser = console::presentation() != Some(console::Presentation::Print);
        match services::open_for_launch(&options, open_browser) {
            Ok(()) => {
                if !open_browser && !options.update_recovery {
                    services::ensure_persistent_tray_default();
                }
                startup_record::finish(StartupOutcome::Ready, None);
                console::show_for_launch(None);
                emit_ready_line(&mut std::io::stdout())?;
                return Ok(());
            }
            Err(error) => {
                eprintln!("Web startup failed: {error}");
                return launch_gui(options, installation, interactive);
            }
        }
    }
    if services::web_enabled() {
        services::start_for_launch(
            &options,
            installation
                .as_ref()
                .ok()
                .map(|desktop| desktop.install_root.as_path()),
        );
    }
    let result = launch_gui(options, installation, interactive);
    services::finish_launch(false);
    result
}

fn prepare_gui(
    options: LaunchOptions,
    installation: Result<DesktopInstallation, Box<dyn Error>>,
) -> Result<(ResolvedLaunchOptions, DesktopInstallation), Box<dyn Error>> {
    startup_trace("launch requested");
    // 优先报告安装资源缺失，避免 Desktop 探测错误遮住损坏的 Host 安装。
    let options = options.resolve(
        installation
            .as_ref()
            .ok()
            .map(|desktop| desktop.install_root.as_path()),
    )?;
    let installation = installation?;
    startup_trace("resources resolved");
    startup_record::desktop(
        &installation.version,
        &installation.build,
        &installation.install_root,
    );
    startup_trace("Codex Desktop installation discovered");
    Ok((options, installation))
}

type DesktopEnvironment = Vec<(OsString, OsString)>;

struct ManagedDesktopEnvironment {
    variables: DesktopEnvironment,
    removed: &'static [&'static str],
}

fn desktop_removed_environment(launcher_executable: &Path) -> &'static [&'static str] {
    if is_source_checkout_build(launcher_executable) {
        &NPM_UPDATE_RUNTIME_ENV
    } else {
        &[]
    }
}

fn gui_controls(
    options: &ResolvedLaunchOptions,
    descriptor_path: &Path,
) -> Result<(RuntimeControl, ManagedDesktopEnvironment), Box<dyn Error>> {
    let control = allocate_runtime_control()?;
    let launcher_executable = env::current_exe()?.canonicalize()?;
    let variables = desktop_environment(
        options,
        &control,
        &launcher_executable,
        descriptor_path,
        managed_desktop_data_directory(
            env::var_os(DATA_DIRECTORY_ENV),
            env::var_os(REMOTE_SSH_MANAGED_ENV),
        ),
    );
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let variables = {
        let mut variables = variables;
        variables.extend(codexhost_platform::proxy_environment());
        variables
    };
    Ok((
        control,
        ManagedDesktopEnvironment {
            variables,
            removed: desktop_removed_environment(&launcher_executable),
        },
    ))
}

#[cfg(target_os = "windows")]
fn launch_gui(
    options: LaunchOptions,
    installation: Result<DesktopInstallation, Box<dyn Error>>,
    interactive: bool,
) -> Result<(), Box<dyn Error>> {
    let windows_direct = options.windows_direct;
    let ensure_tray = !options.update_recovery;
    let (options, installation) = prepare_gui(options, installation)?;
    startup_trace("acquiring Launcher ownership");
    let _launcher_guard = if windows_direct {
        let guard_path = runtime_instance::guard_path(&default_descriptor_path()?);
        runtime_instance::try_acquire_launcher_guard(&guard_path)?
            .ok_or("a codexhost Desktop is starting or running; completely quit it before using --windows-direct")?
    } else {
        match acquire_launcher_ownership(&installation, Duration::from_secs(120))? {
            LauncherOwnership::Acquired(guard) => {
                startup_trace("Launcher ownership acquired");
                guard
            }
            LauncherOwnership::Attached => {
                startup_trace("attached to existing controlled Desktop");
                if ensure_tray {
                    services::ensure_persistent_tray_default();
                }
                startup_record::finish(StartupOutcome::Attached, None);
                console::show_for_launch(None);
                return Ok(());
            }
        }
    };

    // An existing controlled Desktop keeps its settings. Validate before any recovery can stop a process.
    let proxy_arguments = desktop_proxy::from_environment()?;
    let mut attempt = WindowsLaunchAttempt::new(windows_direct, &installation);
    if attempt == WindowsLaunchAttempt::OwlAppx {
        startup_trace("launching Owl with AppX identity and early package environment release");
    }
    loop {
        let descriptor_path = default_descriptor_path()?;
        let descriptor = if windows_direct {
            read_descriptor(&descriptor_path)?
        } else {
            read_descriptor(&descriptor_path).ok().flatten()
        };
        let descriptor_present = descriptor_path.exists();
        let control_endpoint_ready = descriptor.as_ref().is_some_and(|descriptor| {
            endpoint_ready(descriptor.control_port, Duration::from_millis(300))
        });
        let state = if windows_direct {
            // Never attach or terminate based on a descriptor in this mode. The
            // platform checks for Store Desktop processes just before spawn.
            StartupState::CleanLaunch
        } else {
            classify_startup(StartupObservation {
                desktop_running: !desktop_root_process_ids_for_installation(&installation)?
                    .is_empty(),
                descriptor_present,
                control_endpoint_ready,
            })
        };

        match state {
            StartupState::RecoverStale => {
                if let Some(descriptor) = &descriptor {
                    stop_stale_launcher(descriptor)?;
                    let _ = remove_matching_descriptor(&descriptor_path, descriptor)?;
                } else if descriptor_present {
                    std::fs::remove_file(&descriptor_path)?;
                }
            }
            StartupState::Attach => {
                if interactive {
                    match prompt_running_desktop() {
                        RunningDesktopChoice::Restart => {
                            force_stop_external_desktop(&installation, Duration::from_secs(10))?;
                            continue;
                        }
                        RunningDesktopChoice::Retry => continue,
                        RunningDesktopChoice::Cancel => return Ok(()),
                    }
                }
                if let Some(descriptor) = &descriptor {
                    let _ = remove_matching_descriptor(&descriptor_path, descriptor);
                }
                force_stop_external_desktop(&installation, Duration::from_secs(10))?;
                continue;
            }
            StartupState::CleanLaunch => {
                if descriptor_present && control_endpoint_ready {
                    return Err(
                        "codexhost control endpoint is still active without a live Desktop; completely quit Codex Desktop and retry"
                            .into(),
                    );
                }
            }
        }

        let (control, environment) = gui_controls(&options, &descriptor_path)?;
        let result = supervise_desktop(
            &installation,
            &options,
            &proxy_arguments,
            &environment,
            &control,
            &descriptor_path,
            attempt,
            ensure_tray,
        );
        match result {
            Err(error)
                if (error.downcast_ref::<UnmanagedDesktopConflict>().is_some()
                    || error.to_string() == UNMANAGED_DESKTOP_MESSAGE)
                    && attempt.should_reclassify_conflict(
                        windows_direct,
                        interactive,
                        desktop_root_process_ids_for_installation(&installation)
                            .is_ok_and(|pids| !pids.is_empty()),
                    ) =>
            {
                continue;
            }
            Ok(()) => {
                console::stop_for_launch();
                return Ok(());
            }
            Err(error) => {
                let Some(next) = attempt.after_failure(error.as_ref()) else {
                    return Err(finalize_startup_error(
                        error,
                        attempt == WindowsLaunchAttempt::WindowsDirect,
                    ));
                };
                startup_trace(&format!(
                    "Codex Desktop {attempt:?} failed; trying {next:?}: {error}"
                ));
                if next == WindowsLaunchAttempt::RetryAppx {
                    thread::sleep(Duration::from_secs(1));
                }
                attempt = next;
            }
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn launch_gui(
    options: LaunchOptions,
    installation: Result<DesktopInstallation, Box<dyn Error>>,
    _interactive_running_desktop: bool,
) -> Result<(), Box<dyn Error>> {
    let ensure_tray = !options.update_recovery;
    let (options, installation) = prepare_gui(options, installation)?;
    let data = startup_record::data_directory().ok_or("User data directory is unavailable")?;
    service_update::ensure_start_allowed(&data)?;
    let (_launcher_guard, operation) =
        match acquire_launcher_ownership(&installation, Duration::from_secs(120), &data)? {
            LauncherOwnership::Acquired(guard, operation) => {
                startup_trace("Launcher ownership acquired");
                (guard, operation)
            }
            LauncherOwnership::Attached => {
                startup_trace("attached to existing controlled Desktop");
                if ensure_tray {
                    services::ensure_persistent_tray(&data);
                }
                startup_record::finish(StartupOutcome::Attached, None);
                console::show_for_launch(None);
                return Ok(());
            }
        };

    service_update::ensure_start_allowed(&data)?;
    let descriptor_path = default_descriptor_path()?;
    let recovered = Lifecycle::open(&descriptor_path, true)?.reconcile(
        &data,
        true,
        Instant::now() + Duration::from_secs(12),
    )?;
    if !desktop_root_process_ids_for_installation(&installation)?.is_empty() {
        #[cfg(target_os = "linux")]
        return Err(Box::new(UnmanagedDesktopConflict));
        #[cfg(target_os = "macos")]
        {
            if recovered {
                return Err(
                    "Desktop appeared during orphan recovery; no replacement was attempted".into(),
                );
            }
            codexhost_platform::force_stop_desktop(&installation, Duration::from_secs(10))?;
        }
    }
    #[cfg(target_os = "linux")]
    let _ = recovered;
    service_update::ensure_start_allowed(&data)?;
    let (control, environment) = gui_controls(&options, &descriptor_path)?;
    let result = supervise_desktop(
        &installation,
        &options,
        &environment,
        &control,
        &descriptor_path,
        operation,
        &data,
        ensure_tray,
    );
    if result.is_ok() {
        console::stop_for_launch();
    }
    result
}

fn start_launch_console(options: &LaunchOptions) {
    // Recovery needs only Node and the console entrypoint, not a complete
    // Desktop resource set. Resolve those paths before validating the rest.
    if let Ok(installed) = InstalledResources::from_current_executable() {
        let node = match options.node.as_deref() {
            Some(node) => Some(node.to_path_buf()),
            None => resolve_default_node(select_host_node(None, None, installed.node)).ok(),
        };
        if let Some(node) = node {
            console::start_for_launch(console::console_command_for(
                &node,
                options
                    .host_runtime
                    .as_deref()
                    .unwrap_or(&installed.host_runtime),
                &installed.console_server,
            ));
        }
    }
}

fn run_console_command(action: &str) -> Result<(), Box<dyn Error>> {
    let installed = InstalledResources::from_current_executable()?;
    if !installed.console_server.is_file() {
        return Err(format!(
            "bundled console is missing: {}",
            installed.console_server.display()
        )
        .into());
    }
    let node = default_node_with_npm(installed.node, inherited_npm_node());
    let node = if (!node.is_absolute() || !node.is_file())
        && console::uses_npm_distribution(&installed.console_server)
    {
        let program = if cfg!(windows) { "node.exe" } else { "node" };
        resolve_executable_on_path(Path::new(program))
            .ok_or("The npm diagnostic console needs Node.js on PATH. Run `codexhost console` from a terminal with Node.js available.")?
    } else {
        resolve_default_node(node)?
    };
    let command = console::ConsoleCommand {
        node,
        console_server: installed.console_server,
    };
    if console::run(&command, action)? {
        Ok(())
    } else {
        Err(format!("codexhost {action} failed").into())
    }
}

fn launch_presentation(arguments: &[String], terminal: bool) -> console::Presentation {
    match arguments.first().map(String::as_str) {
        Some("launch") => console::Presentation::Print,
        None | Some("app") if terminal => console::Presentation::Print,
        _ => console::Presentation::Browser,
    }
}

fn is_launch_command(arguments: &[String]) -> bool {
    arguments != ["app", "--update-recovery"]
        && matches!(
            arguments.first().map(String::as_str),
            None | Some(START_MENU_ARGUMENT | "launch" | "app")
        )
}

fn default_launch_options() -> LaunchOptions {
    LaunchOptions {
        update_recovery: false,
        windows_direct: false,
        shim: None,
        node: None,
        host_runtime: None,
        web_runtime: None,
        desktop_controller: None,
        renderer_extension: None,
        pi: None,
        custom_install_root: None,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum DesktopRoute {
    CodexDesktop,
    App,
    Onboarding,
    RememberNative,
    CodexUnavailable,
}

fn desktop_route(
    preferences: Option<Preferences>,
    codex_installed: bool,
    shell_available: bool,
) -> DesktopRoute {
    match preferences.filter(|prefs| prefs.onboarding_completed) {
        Some(prefs) => match prefs.default_desktop_surface {
            Surface::NativeShell => DesktopRoute::App,
            Surface::CodexDesktop if codex_installed => DesktopRoute::CodexDesktop,
            Surface::CodexDesktop => DesktopRoute::CodexUnavailable,
        },
        None if shell_available => DesktopRoute::Onboarding,
        None if !codex_installed => DesktopRoute::RememberNative,
        None => DesktopRoute::CodexDesktop,
    }
}

fn launch_app(shell: Option<&Path>, onboarding: bool) -> Result<(), Box<dyn Error>> {
    services::open_app(shell, onboarding)?;
    if onboarding {
        startup_record::stage("Desktop Shell onboarding launched");
    }
    startup_record::finish(StartupOutcome::Ready, None);
    console::show_for_launch(None);
    Ok(())
}

fn launch_default(interactive: bool) -> Result<(), Box<dyn Error>> {
    if !services::graphical_session() {
        services::run("web", &[])?;
        startup_record::finish(StartupOutcome::Ready, None);
        return Ok(());
    }
    if !interactive {
        shortcut::maybe_prompt_on_first_run();
    }
    let options = default_launch_options();
    autostart::refresh();
    start_launch_console(&options);
    let data = startup_record::data_directory().ok_or("User data directory is unavailable")?;
    let preferences = Preferences::read(&data)?;
    let installation = discover_desktop(None);
    let installed = InstalledResources::from_current_executable()?;
    let shell = installed.desktop_shell.as_deref();
    match desktop_route(preferences, installation.is_ok(), shell.is_some()) {
        DesktopRoute::CodexDesktop => launch_official_desktop(options, installation, interactive),
        DesktopRoute::App => launch_app(shell, false),
        DesktopRoute::Onboarding => launch_app(shell, true),
        DesktopRoute::RememberNative => {
            Preferences::new(Surface::NativeShell, true).save(&data)?;
            if shell.is_none() {
                eprintln!("Codex Desktop is not installed; opening Web instead");
            }
            launch_app(shell, false)
        }
        DesktopRoute::CodexUnavailable => {
            let fallback = if shell.is_some() {
                "the codexhost desktop shell"
            } else {
                "Web"
            };
            eprintln!("Your default Codex Desktop could not be found; opening {fallback} instead");
            launch_app(shell, false)
        }
    }
}

#[cfg(target_os = "windows")]
fn leave_npm_platform_working_directory() {
    let Ok(cwd) = env::current_dir() else {
        return;
    };
    if !codexhost_platform::is_npm_platform_package_path(&cwd) {
        return;
    }
    if let Some(dir) = shortcut::windows_stable_working_directory() {
        let _ = fs::create_dir_all(&dir);
        let _ = env::set_current_dir(&dir);
    }
}

fn run(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    match arguments.first().map(String::as_str) {
        #[cfg(target_os = "windows")]
        Some(APPX_RESUME_ARGUMENT) => {
            resume_packaged_application(&arguments[1..]).map_err(Into::into)
        }
        None => launch_default(false),
        Some("--help" | "-h" | "help") => {
            println!("{USAGE}");
            Ok(())
        }
        // Matches the npm wrapper, which prints its plain package version.
        Some("--version" | "-V" | "-v") if arguments.len() == 1 => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Some(START_MENU_ARGUMENT) if arguments.len() == 1 => launch_default(true),
        Some("launch-prefs") => launch_preferences::run(&arguments[1..]),
        Some("app") => {
            let onboarding = match &arguments[1..] {
                [] => false,
                [flag] if flag == "--onboarding" => true,
                [flag] if flag == "--update-recovery" => {
                    let shell = InstalledResources::from_current_executable()?
                        .desktop_shell
                        .ok_or("Desktop Shell executable is missing from the installation")?;
                    let data = startup_record::data_directory()
                        .ok_or("User data directory is unavailable")?;
                    service_update::ensure_start_allowed(&data)?;
                    return desktop_shell::spawn_for_update(&shell, &data);
                }
                _ => return Err("usage: codexhost app [--onboarding]".into()),
            };
            shortcut::maybe_prompt_on_first_run();
            autostart::refresh();
            start_launch_console(&default_launch_options());
            let installed = InstalledResources::from_current_executable()?;
            launch_app(installed.desktop_shell.as_deref(), onboarding)
        }
        Some("inspect") => {
            let options = parse_inspect_options(&arguments[1..])?;
            let custom_install_root = options
                .custom_install_root
                .map(|path| absolute_directory(&path, "--custom-install"))
                .transpose()?;
            inspect(custom_install_root.as_deref(), options.json)
        }
        Some(action @ ("web" | "stop" | "status" | "stop-for-update")) => {
            services::run(action, &arguments[1..])
        }
        Some("autostart") => autostart::run(&arguments[1..]),
        Some("shortcut") => shortcut::run(&arguments[1..]),
        Some("console") if arguments.len() == 1 => run_console_command("open"),
        Some("update") if arguments.len() == 1 => run_console_command("update"),
        Some("update") => Err("update accepts no arguments".into()),
        Some("console") => Err("console accepts no arguments".into()),
        Some("launch") => launch(parse_launch_options(&arguments[1..])?),
        Some("open-file") if arguments.len() == 2 => {
            let path = PathBuf::from(&arguments[1]).canonicalize()?;
            if !path.is_file() && !path.is_dir() {
                return Err("native file opener requires a regular file or directory".into());
            }
            let path = path.to_str().ok_or("file path must be valid UTF-8")?;
            codexhost_platform::open_external_url(path).map_err(Into::into)
        }
        Some("open-file") => Err("open-file requires one file path".into()),
        Some("file-applications") if arguments.len() == 2 => {
            let path = PathBuf::from(&arguments[1]).canonicalize()?;
            let applications = codexhost_platform::file_applications(&path)?;
            println!("{}", serde_json::to_string(&applications)?);
            Ok(())
        }
        Some("file-applications") => Err("file-applications requires one file path".into()),
        Some("open-file-with") if arguments.len() == 3 => {
            let path = PathBuf::from(&arguments[2]).canonicalize()?;
            codexhost_platform::open_file_with_application(&path, &arguments[1]).map_err(Into::into)
        }
        Some("open-file-with") => {
            Err("open-file-with requires an application identifier and one file path".into())
        }
        Some("reveal-file") if arguments.len() == 2 => {
            let path = Path::new(&arguments[1]);
            if !path.is_absolute() {
                return Err("reveal-file requires an absolute path".into());
            }
            let info = path.metadata()?;
            if !info.is_file() && !info.is_dir() {
                return Err("reveal-file requires a regular file or directory".into());
            }
            codexhost_platform::reveal_file(path).map_err(Into::into)
        }
        Some("reveal-file") => Err("reveal-file requires one path".into()),
        Some("open-loopback-url") if arguments.len() == 1 => {
            let url = read_bounded_loopback_url(std::io::stdin().lock())?;
            validate_loopback_root_url(&url)?;
            codexhost_platform::open_external_url(&url).map_err(Into::into)
        }
        Some("open-loopback-url") => Err("open-loopback-url accepts no arguments".into()),
        Some("desktop-screenshot") => run_desktop_screenshot(&arguments[1..]),
        Some("host") if is_delegation_host_command(arguments) => run_delegation_cli(arguments),
        Some("host") => host_service::run(&arguments[1..]),
        Some("web-service") => web_service::run(&arguments[1..]),
        Some("internal") => run_internal(&arguments[1..]),
        Some("proxy-environment") if arguments.len() == 1 => {
            system_proxy_environment::print_proxy_environment()
        }
        Some("proxy-environment") => Err("proxy-environment accepts no arguments".into()),
        Some("broker") => run_native_harness_broker_cli(&arguments[1..]),
        Some(command) if is_delegation_cli_command(command) => run_delegation_cli(arguments),
        _ => {
            usage();
            Err("invalid launcher arguments".into())
        }
    }
}

#[cfg(target_os = "macos")]
fn run_desktop_screenshot(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    match codexhost_platform::parse_desktop_screenshot_args(arguments)? {
        codexhost_platform::DesktopScreenshotCommand::ListDisplays => {
            let displays = macos_desktop_screenshot::list_desktop_displays()?;
            let encoded = codexhost_platform::serialize_desktop_displays(&displays)?;
            std::io::stdout().lock().write_all(&encoded)?;
            Ok(())
        }
        codexhost_platform::DesktopScreenshotCommand::Capture { display_id } => {
            let image = macos_desktop_screenshot::capture_desktop(display_id)?;
            std::io::stdout().lock().write_all(&image)?;
            Ok(())
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn run_desktop_screenshot(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let _ = codexhost_platform::parse_desktop_screenshot_args(arguments)?;
    Err(codexhost_platform::DesktopScreenshotError::Unsupported.into())
}

#[cfg(target_os = "windows")]
fn resolve_windows_screenshot_helper(
    executable: &Path,
    resources: &InstalledResources,
) -> Result<PathBuf, Box<dyn Error>> {
    let primary = resources
        .screenshot_helper
        .as_deref()
        .ok_or("desktop-screenshot/unsupported")?;
    if let Ok(path) = canonical_existing_file(primary) {
        return Ok(path);
    }
    // Cargo target-triple builds place sibling binaries next to the launcher.
    let sibling = executable.with_file_name("codexhost-screenshot.exe");
    canonical_existing_file(&sibling).map_err(|_| "desktop-screenshot/unavailable".into())
}

#[cfg(target_os = "windows")]
fn run_desktop_screenshot(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let parsed = codexhost_platform::parse_desktop_screenshot_args(arguments)?;
    let executable = env::current_exe()?.canonicalize()?;
    let resources = InstalledResources::from_executable(&executable)?;
    let helper = resolve_windows_screenshot_helper(&executable, &resources)?;
    let mut command = Command::new(helper);
    match parsed {
        codexhost_platform::DesktopScreenshotCommand::ListDisplays => {
            command.arg("--list-displays");
        }
        codexhost_platform::DesktopScreenshotCommand::Capture {
            display_id: Some(id),
        } => {
            command.arg("--display").arg(id.to_string());
        }
        codexhost_platform::DesktopScreenshotCommand::Capture { display_id: None } => {}
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    configure_background_command(&mut command);
    let mut child = spawn_supervised(&mut command).map_err(|_| "desktop-screenshot/unavailable")?;
    let status = child
        .wait()
        .map_err(|_| "desktop-screenshot/capture-failed")?;
    if status.success() {
        Ok(())
    } else {
        std::process::exit(status.code().unwrap_or(1));
    }
}

fn run_internal(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    match arguments.first().map(String::as_str) {
        Some("ssh-askpass") => ssh_askpass::run(&arguments[1..]),
        _ => Err(
            "usage: codexhost internal <ssh-askpass [prompt...] | exec-disclaimed -- <absolute-program> [args...]>"
                .into(),
        ),
    }
}

fn parse_exec_disclaimed_args(arguments: &[OsString]) -> Result<(&Path, &[OsString]), String> {
    let Some(separator) = arguments.first() else {
        return Err(
            "usage: codexhost internal exec-disclaimed -- <absolute-program> [args...]".into(),
        );
    };
    if separator != OsStr::new("--") {
        return Err(
            "codexhost internal exec-disclaimed requires '--' before the target program".into(),
        );
    }
    let Some(program) = arguments.get(1) else {
        return Err("codexhost internal exec-disclaimed requires an absolute program path".into());
    };
    let program = Path::new(program);
    if !program.is_absolute() {
        return Err(format!(
            "codexhost internal exec-disclaimed requires an absolute program path: {}",
            program.display()
        ));
    }
    Ok((program, &arguments[2..]))
}

fn run_exec_disclaimed(arguments: &[OsString]) -> Result<(), Box<dyn Error>> {
    let (program, target_args) = parse_exec_disclaimed_args(arguments)?;
    #[cfg(target_os = "macos")]
    {
        Err(codexhost_platform::exec_disclaimed_absolute(program, target_args).into())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        use std::os::unix::process::CommandExt;
        Err(Command::new(program).args(target_args).exec().into())
    }
    #[cfg(target_os = "windows")]
    {
        let status = Command::new(program).args(target_args).status()?;
        if status.success() {
            Ok(())
        } else {
            std::process::exit(status.code().unwrap_or(1));
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn is_update_recovery_invocation(arguments: &[OsString]) -> bool {
    let Some(first) = arguments.first().and_then(|value| value.to_str()) else {
        return false;
    };
    match first {
        "app" => arguments.len() == 2 && arguments[1] == OsStr::new("--update-recovery"),
        "launch" => {
            let mut found = false;
            let mut index = 1;
            while index < arguments.len() {
                match arguments[index].to_str() {
                    Some("--help" | "-h") => return false,
                    Some("--update-recovery") => found = true,
                    Some(
                        "--shim"
                        | "--node"
                        | "--host-runtime"
                        | "--web-runtime"
                        | "--desktop-controller"
                        | "--renderer"
                        | "--pi"
                        | "--custom-install",
                    ) => {
                        index += 1;
                    }
                    _ => {}
                }
                index += 1;
            }
            found
        }
        "web" => {
            let mut background = false;
            let mut update_recovery = false;
            let mut index = 1;
            while index < arguments.len() {
                match arguments[index].to_str() {
                    Some("--help" | "-h" | "pair" | "--pair" | "ssh-handshake") => return false,
                    Some("--background") => background = true,
                    Some("--update-recovery") => update_recovery = true,
                    Some(
                        "--node" | "--host-runtime" | "--web-runtime" | "--data" | "--host"
                        | "--port" | "--public-url" | "--trusted-proxy" | "--relay" | "--lang",
                    ) => {
                        index += 1;
                    }
                    _ => {}
                }
                index += 1;
            }
            background && update_recovery
        }
        _ => false,
    }
}

#[cfg(any(target_os = "macos", test))]
fn should_disclaim_update_recovery(
    arguments: &[OsString],
    stdin_is_terminal: bool,
    stdout_is_terminal: bool,
    stderr_is_terminal: bool,
) -> bool {
    is_update_recovery_invocation(arguments)
        && !stdin_is_terminal
        && !stdout_is_terminal
        && !stderr_is_terminal
}

#[cfg(any(target_os = "macos", test))]
fn strip_update_recovery_disclaimed_prefix(arguments: &[OsString]) -> Option<&[OsString]> {
    if arguments.first().map(OsString::as_os_str) == Some(OsStr::new("internal"))
        && arguments.get(1).map(OsString::as_os_str)
            == Some(OsStr::new(UPDATE_RECOVERY_DISCLAIMED_SUBCOMMAND))
        && arguments.get(2).map(OsString::as_os_str) == Some(OsStr::new("--"))
    {
        Some(&arguments[3..])
    } else {
        None
    }
}

#[cfg(any(target_os = "macos", test))]
fn update_recovery_disclaimed_args(arguments: &[OsString]) -> Vec<OsString> {
    let mut wrapped = Vec::with_capacity(arguments.len() + 3);
    wrapped.push(OsString::from("internal"));
    wrapped.push(OsString::from(UPDATE_RECOVERY_DISCLAIMED_SUBCOMMAND));
    wrapped.push(OsString::from("--"));
    wrapped.extend(arguments.iter().cloned());
    wrapped
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq, Eq)]
enum UpdateRecoveryDisclaimAction<'a> {
    PassThrough(&'a [OsString]),
    DisclaimInPlace(&'a [OsString]),
    AlreadyDisclaimed(&'a [OsString]),
}

#[cfg(any(target_os = "macos", test))]
fn plan_update_recovery_disclaim(
    raw_arguments: &[OsString],
    stdin_is_terminal: bool,
    stdout_is_terminal: bool,
    stderr_is_terminal: bool,
    current_pid: u32,
    responsible_pid: Option<u32>,
) -> UpdateRecoveryDisclaimAction<'_> {
    if let Some(stripped) = strip_update_recovery_disclaimed_prefix(raw_arguments) {
        return UpdateRecoveryDisclaimAction::AlreadyDisclaimed(stripped);
    }
    if should_disclaim_update_recovery(
        raw_arguments,
        stdin_is_terminal,
        stdout_is_terminal,
        stderr_is_terminal,
    ) {
        if responsible_pid.is_some_and(|responsible| responsible != current_pid) {
            return UpdateRecoveryDisclaimAction::DisclaimInPlace(raw_arguments);
        }
        return UpdateRecoveryDisclaimAction::AlreadyDisclaimed(raw_arguments);
    }
    UpdateRecoveryDisclaimAction::PassThrough(raw_arguments)
}

mod schedule_cli_tests;
use schedule_cli_tests::is_delegation_cli_command;

fn is_delegation_host_command(arguments: &[String]) -> bool {
    arguments.first().is_some_and(|arg| arg == "host")
        && arguments
            .get(1)
            .is_some_and(|arg| matches!(arg.as_str(), "info" | "list"))
}

fn main() -> ExitCode {
    let raw_arguments = env::args_os().skip(1).collect::<Vec<_>>();
    // Handle `internal exec-disclaimed` before UTF-8 arg conversion so non-UTF-8
    // target paths and arguments pass through intact.
    if raw_arguments.first().map(OsString::as_os_str) == Some(OsStr::new("internal"))
        && raw_arguments.get(1).map(OsString::as_os_str) == Some(OsStr::new("exec-disclaimed"))
    {
        return match run_exec_disclaimed(&raw_arguments[2..]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("codexhost launcher: {error}");
                ExitCode::FAILURE
            }
        };
    }
    #[cfg(target_os = "macos")]
    let effective_arguments: &[OsString] = {
        let current_pid = std::process::id();
        match plan_update_recovery_disclaim(
            &raw_arguments,
            std::io::stdin().is_terminal(),
            std::io::stdout().is_terminal(),
            std::io::stderr().is_terminal(),
            current_pid,
            codexhost_platform::responsible_pid(current_pid),
        ) {
            UpdateRecoveryDisclaimAction::PassThrough(arguments) => arguments,
            UpdateRecoveryDisclaimAction::AlreadyDisclaimed(arguments) => {
                UPDATE_RECOVERY_DISCLAIM_ACTIVE.store(true, Ordering::Relaxed);
                arguments
            }
            UpdateRecoveryDisclaimAction::DisclaimInPlace(arguments) => {
                UPDATE_RECOVERY_DISCLAIM_ACTIVE.store(true, Ordering::Relaxed);
                match env::current_exe() {
                    Ok(executable) => {
                        let wrapped = update_recovery_disclaimed_args(arguments);
                        let error =
                            codexhost_platform::exec_disclaimed_absolute(&executable, &wrapped);
                        eprintln!("codexhost launcher: update-recovery disclaim skipped: {error}");
                    }
                    Err(error) => {
                        eprintln!("codexhost launcher: update-recovery disclaim skipped: {error}");
                    }
                }
                arguments
            }
        }
    };
    #[cfg(not(target_os = "macos"))]
    let effective_arguments: &[OsString] = &raw_arguments;
    let arguments = match effective_arguments
        .iter()
        .map(|arg| {
            arg.to_str()
                .map(str::to_owned)
                .ok_or("launcher arguments must be valid UTF-8")
        })
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(arguments) => arguments,
        Err(error) => {
            eprintln!("codexhost launcher: {error}");
            return ExitCode::FAILURE;
        }
    };
    #[cfg(target_os = "macos")]
    if arguments.len() == 2 && arguments[0] == codexhost_platform::DETACHED_GUI_SPAWN_ARGUMENT {
        return match codexhost_platform::run_detached_gui_spawn_helper(Path::new(&arguments[1])) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("codexhost launcher: {error}");
                ExitCode::FAILURE
            }
        };
    }
    if let Some(synopsis) = cli_help::subcommand_usage(&arguments) {
        println!("usage: {synopsis}");
        return ExitCode::SUCCESS;
    }
    #[cfg(target_os = "windows")]
    let start_menu_launch = arguments.as_slice() == [START_MENU_ARGUMENT];
    #[cfg(target_os = "windows")]
    let appx_resume = arguments
        .first()
        .is_some_and(|argument| argument == APPX_RESUME_ARGUMENT);
    #[cfg(target_os = "windows")]
    if start_menu_launch || appx_resume {
        hide_console_window();
    }
    #[cfg(target_os = "windows")]
    if start_menu_launch {
        leave_npm_platform_working_directory();
    }
    let launching = is_launch_command(&arguments);
    if launching {
        startup_record::begin();
        let headless_app = arguments.first().is_some_and(|argument| argument == "app")
            && !services::graphical_session();
        console::set_presentation(launch_presentation(
            &arguments,
            std::io::stdin().is_terminal()
                || std::io::stdout().is_terminal()
                || std::io::stderr().is_terminal()
                || env::var_os("SSH_CONNECTION").is_some()
                || env::var_os("SSH_TTY").is_some()
                || headless_app,
        ));
    }
    match run(&arguments) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let message = format!("codexhost launcher: {error}");
            eprintln!("{message}");
            let console_opened = launching && {
                startup_record::finish(StartupOutcome::Failed, Some(&error.to_string()));
                console::show_for_launch(Some("startup-failure"))
            };
            #[cfg(target_os = "windows")]
            if start_menu_launch && !console_opened {
                show_error_dialog(&message);
            }
            #[cfg(not(target_os = "windows"))]
            let _ = console_opened;
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn group_dispatches_to_delegation_cli() {
        assert!(super::is_delegation_cli_command("group"));
        assert!(!super::is_delegation_cli_command("broker"));
        assert!(super::USAGE.contains("codexhost group list|read|post|member ..."));
    }

    #[test]
    fn role_dispatches_to_delegation_cli() {
        assert!(super::is_delegation_cli_command("role"));
        assert!(super::USAGE.contains("codexhost role list|check ..."));
        let cases: &[&[&str]] = &[
            &["role", "--help"],
            &["role", "list", "--format", "text"],
            &["role", "check"],
            &["role", "check", "reviewer", "--format", "json"],
        ];
        for raw_args in cases {
            let args = raw_args
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect::<Vec<_>>();
            assert!(
                crate::cli_help::subcommand_usage(&args).is_none(),
                "launcher must not intercept {args:?}"
            );
            assert!(super::is_delegation_cli_command(&args[0]));
            let command = super::delegation_cli_command(
                Path::new("/bin/node"),
                Path::new("/opt/codexhost/host-runtime.js"),
                Path::new("/opt/codexhost/codexhost"),
                &args,
            );
            let forwarded = command
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            let mut expected = vec![
                "/opt/codexhost/host-runtime.js".to_owned(),
                "--codexhost-delegation-cli".to_owned(),
            ];
            expected.extend(args);
            assert_eq!(forwarded, expected);
        }
    }

    #[test]
    fn group_multi_segment_commands_forward_verbatim_to_delegation_cli() {
        let cases: &[&[&str]] = &[
            &["group", "list", "--thread", "thread-1", "--format", "json"],
            &[
                "group",
                "member",
                "rebind",
                "746485d4-46a0-4ec6-b15f-c2fa5dec3030",
                "--member",
                "@alice",
                "--thread",
                "thread-2",
                "--redeliver-from",
                "3",
                "--note",
                "backup",
            ],
            &[
                "group",
                "post",
                "746485d4-46a0-4ec6-b15f-c2fa5dec3030",
                "--notice",
                "--message",
                "Seat moved to replacement Thread",
            ],
            &["group", "member", "rebind", "--help"],
        ];
        for raw_args in cases {
            let args = raw_args
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect::<Vec<_>>();
            assert!(
                crate::cli_help::subcommand_usage(&args).is_none(),
                "launcher must not intercept {args:?}"
            );
            assert!(super::is_delegation_cli_command(&args[0]));
            let command = super::delegation_cli_command(
                Path::new("/bin/node"),
                Path::new("/opt/codexhost/host-runtime.js"),
                Path::new("/opt/codexhost/codexhost"),
                &args,
            );
            let forwarded = command
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            let mut expected = vec![
                "/opt/codexhost/host-runtime.js".to_owned(),
                "--codexhost-delegation-cli".to_owned(),
            ];
            expected.extend(args);
            assert_eq!(forwarded, expected);
        }
    }

    use std::env;
    #[cfg(target_os = "windows")]
    use std::ffi::OsStr;
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    pub(crate) fn status_retrying_busy(
        command: &mut Command,
    ) -> std::io::Result<std::process::ExitStatus> {
        let mut attempts = 0;
        loop {
            match command.status() {
                Err(error)
                    if error.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 10 =>
                {
                    attempts += 1;
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                result => return result,
            }
        }
    }
    #[cfg(target_os = "macos")]
    use std::process::Stdio;
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    use std::time::Duration;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use std::time::Instant;

    #[cfg(target_os = "windows")]
    use codexhost_platform::configure_background_command;
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    use codexhost_platform::spawn_supervised;

    #[cfg(target_os = "windows")]
    use super::PI_COMMAND_ENV;
    #[cfg(target_os = "linux")]
    use super::linux_wayland_runtime_environment;
    #[cfg(target_os = "windows")]
    use super::stop_desktop_controller;
    #[cfg(target_os = "macos")]
    use super::wait_for_controller_ready;
    #[cfg(target_os = "windows")]
    use super::wait_for_desktop_exit;
    use super::{
        CONTROL_NONCE_ENV, CONTROL_PORT_ENV, HOST_NODE_PATH_ENV, LAUNCHER_EXECUTABLE_ENV,
        LAUNCHER_PID_ENV, NPM_CLI_PATH_ENV, NPM_LAUNCHER_PATH_ENV, NPM_NODE_PATH_ENV,
        NPM_PACKAGE_ROOT_ENV, RUNTIME_DESCRIPTOR_PATH_ENV, ResolvedLaunchOptions, RuntimeControl,
        STARTUP_TRACE_ENV, absolute_directory, allocate_runtime_control, delegation_node,
        desktop_controller_command, desktop_environment, emit_ready_line,
        managed_desktop_data_directory, npm_update_runtime_environment, parse_inspect_options,
        parse_launch_options, read_bounded_controller_line, read_bounded_loopback_url,
        validate_loopback_root_url,
    };
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn confirmed_desktop_exit_has_a_distinct_message_from_host_chain_timeout() {
        assert_eq!(
            host_chain_failure_message(HostChainWaitOutcome::DesktopExited),
            Some("Codex Desktop exited before starting the codexhost Host chain")
        );
        assert_eq!(
            host_chain_failure_message(HostChainWaitOutcome::TimedOut),
            Some("Codex Desktop did not start the codexhost Host chain before timeout")
        );
        assert_eq!(
            host_chain_failure_message(HostChainWaitOutcome::Ready),
            None
        );
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use super::{DESKTOP_TREE_REFRESH_INTERVAL, desktop_tree_refresh_due};
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use super::{HostChainWaitOutcome, host_chain_failure_message};
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn throttles_full_desktop_tree_refreshes() {
        let started = Instant::now();

        assert!(!desktop_tree_refresh_due(
            started,
            started + DESKTOP_TREE_REFRESH_INTERVAL - Duration::from_millis(1),
        ));
        assert!(desktop_tree_refresh_due(
            started,
            started + DESKTOP_TREE_REFRESH_INTERVAL,
        ));
    }

    #[test]
    fn native_url_handoff_accepts_only_loopback_roots() {
        let token = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        for accepted in [
            format!("http://127.0.0.1:43123/?token={token}"),
            format!("https://localhost:43123/?token={token}"),
            format!("http://[::1]:43123/?token={token}"),
            "http://127.0.0.1:43123/".into(),
            "http://127.0.0.1:43123/?service=local".into(),
        ] {
            assert!(validate_loopback_root_url(&accepted).is_ok(), "{accepted}");
        }
        for rejected in [
            format!("https://example.com:43123/?token={token}"),
            format!("http://user@127.0.0.1:43123/?token={token}"),
            format!("http://127.0.0.1:43123/path?token={token}"),
            format!("http://127.0.0.1/?token={token}"),
            format!("file:///tmp/page?token={token}"),
            format!("http://127.0.0.1:43123/?token={token}#fragment"),
            format!("http://user%40name@127.0.0.1:43123/?token={token}"),
            format!("http://127%2e0%2e0%2e1:43123/?token={token}"),
        ] {
            assert!(validate_loopback_root_url(&rejected).is_err(), "{rejected}");
        }
    }

    #[test]
    fn native_url_handoff_bounds_stdin() {
        assert_eq!(
            read_bounded_loopback_url(std::io::Cursor::new(b"http://127.0.0.1:43123/"))
                .expect("bounded URL"),
            "http://127.0.0.1:43123/"
        );
        assert!(read_bounded_loopback_url(std::io::Cursor::new(vec![b'a'; 4097])).is_err());
        assert!(read_bounded_loopback_url(std::io::Cursor::new(b"one\ntwo")).is_err());
    }

    #[test]
    fn launch_presentation_keeps_terminal_and_installer_entrypoints_distinct() {
        use super::console::Presentation::{Browser, Print};
        assert_eq!(super::launch_presentation(&[], false), Browser);
        assert_eq!(super::launch_presentation(&[], true), Print);
        assert_eq!(super::launch_presentation(&["launch".into()], false), Print);
        assert_eq!(super::launch_presentation(&["app".into()], false), Browser);
        assert_eq!(super::launch_presentation(&["app".into()], true), Print);
        assert_eq!(
            super::launch_presentation(&[super::START_MENU_ARGUMENT.into()], true),
            Browser
        );
    }

    #[test]
    fn default_desktop_routes_follow_preferences_and_available_entrypoints() {
        use super::DesktopRoute::*;
        use super::{Preferences, Surface, desktop_route};

        let native = Some(Preferences::new(Surface::NativeShell, true));
        let codex = Some(Preferences::new(Surface::CodexDesktop, true));
        let incomplete = Some(Preferences::new(Surface::CodexDesktop, false));
        for (prefs, installed, shell, expected) in [
            (None, false, true, Onboarding),
            (None, false, false, RememberNative),
            (None, true, true, Onboarding),
            (None, true, false, CodexDesktop),
            (incomplete, false, true, Onboarding),
            (incomplete, false, false, RememberNative),
            (incomplete, true, true, Onboarding),
            (incomplete, true, false, CodexDesktop),
            (native, false, true, App),
            (native, true, true, App),
            (native, true, false, App),
            (codex, true, true, CodexDesktop),
            (codex, true, false, CodexDesktop),
            (codex, false, true, CodexUnavailable),
            (codex, false, false, CodexUnavailable),
        ] {
            assert_eq!(desktop_route(prefs, installed, shell), expected);
        }
    }

    #[test]
    fn app_is_a_launch_command_but_launch_preferences_is_not() {
        assert!(super::is_launch_command(&[
            "app".into(),
            "--onboarding".into()
        ]));
        assert!(!super::is_launch_command(&[
            "launch-prefs".into(),
            "get".into(),
            "--json".into()
        ]));
    }

    #[test]
    fn host_delegation_routing_matches_info_and_list_only() {
        for args in [
            vec!["host".into(), "info".into()],
            vec!["host".into(), "info".into(), "--json".into()],
            vec!["host".into(), "list".into()],
            vec!["host".into(), "list".into(), "--json".into()],
            vec!["host".into(), "list".into(), "--help".into()],
        ] {
            assert!(super::is_delegation_host_command(&args), "{args:?}");
        }
        for args in [
            vec!["host".into()],
            vec!["host".into(), "--node".into(), "/usr/bin/node".into()],
            vec!["host".into(), "start".into()],
            vec!["host".into(), "status".into()],
            vec!["delegate".into(), "list".into()],
        ] {
            assert!(!super::is_delegation_host_command(&args), "{args:?}");
        }
        assert!(super::USAGE.contains("codexhost host info|list ..."));
    }

    #[test]
    fn ready_line_is_the_exact_wrapper_protocol() {
        let mut output = Vec::new();
        emit_ready_line(&mut output).expect("emit ready line");
        assert_eq!(output, b"ready\n");
    }

    #[test]
    fn controller_readiness_reader_bounds_eof_and_missing_newline() {
        assert_eq!(
            read_bounded_controller_line(std::io::Cursor::new(Vec::<u8>::new()))
                .expect("empty EOF"),
            Vec::<u8>::new()
        );
        assert_eq!(
            read_bounded_controller_line(std::io::Cursor::new(b"partial".to_vec()))
                .expect("partial EOF"),
            b"partial"
        );
        assert!(
            read_bounded_controller_line(std::io::Cursor::new(vec![
                b'a';
                crate::compatibility::MAX_CONTROLLER_READINESS_LINE_BYTES
            ]))
            .is_err()
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn intentional_controller_termination_accepts_the_job_exit_status() {
        let mut command = Command::new("cmd.exe");
        command.args(["/d", "/c", "ping", "-n", "30", "127.0.0.1", ">nul"]);
        configure_background_command(&mut command);
        let mut controller = spawn_supervised(&mut command).expect("spawn Controller fixture");

        stop_desktop_controller(&mut controller).expect("stop owned Controller");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn observes_a_normal_desktop_exit_during_controller_shutdown() {
        let desktop = Command::new("cmd.exe")
            .args(["/d", "/c", "exit", "0"])
            .spawn()
            .expect("spawn exiting Desktop fixture");
        let mut desktop = codexhost_platform::DesktopProcess::from_child(desktop);

        let status = wait_for_desktop_exit(&mut desktop, Duration::from_secs(1))
            .expect("observe Desktop exit")
            .expect("Desktop exited before timeout");
        assert!(status.success());
    }

    #[test]
    fn bundled_runtime_paths_are_optional_launch_arguments() {
        let options = parse_launch_options(&[]).expect("bundled launch options");

        assert!(options.shim.is_none());
        assert!(options.node.is_none());
        assert!(options.host_runtime.is_none());
        assert!(options.desktop_controller.is_none());
        assert!(options.renderer_extension.is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_host_uses_the_selected_desktop_node_and_preserves_explicit_overrides() {
        let executable = std::env::current_exe().unwrap().canonicalize().unwrap();
        let root =
            std::env::temp_dir().join(format!("codexhost-signed-node-{}", std::process::id()));
        let desktop_node = root.join("Contents/Resources/cua_node/bin/node");
        std::fs::create_dir_all(desktop_node.parent().unwrap()).unwrap();
        std::fs::write(&desktop_node, b"Desktop Node fixture").unwrap();

        for node in [None, Some(executable.clone())] {
            let expected = node.clone().unwrap_or_else(|| desktop_node.clone());
            let options = super::LaunchOptions {
                update_recovery: false,
                windows_direct: false,
                shim: Some(executable.clone()),
                node,
                host_runtime: Some(executable.clone()),
                web_runtime: None,
                desktop_controller: Some(executable.clone()),
                renderer_extension: Some(executable.clone()),
                pi: None,
                custom_install_root: None,
            };
            let resolved = options.resolve(Some(&root)).unwrap();
            assert_eq!(resolved.node, expected.canonicalize().unwrap());
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_node_fallback_preserves_bundled_and_npm_runtimes() {
        let executable = std::env::current_exe().unwrap().canonicalize().unwrap();
        let missing = executable.with_file_name("missing-desktop-node");
        assert_eq!(
            super::macos_default_node(
                Some(&missing),
                executable.clone(),
                Some(missing.clone().into())
            ),
            executable
        );
        assert_eq!(
            super::macos_default_node(
                Some(&missing),
                missing.clone(),
                Some(executable.clone().into())
            ),
            executable
        );
        assert_eq!(
            super::macos_default_node(Some(&missing), missing.clone(), None),
            missing
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn appx_startup_error_message_includes_recovery_hint() {
        use std::error::Error;
        let error: Box<dyn Error> = Box::new(super::TransientAppxStartupError("boom".to_owned()));
        let message = super::finalize_appx_startup_error(&error.to_string());
        assert!(message.starts_with("boom\n"));
        assert!(message.contains("--windows-direct"));
        assert!(message.contains("administrator privileges"));
        let default_path = super::startup_record::default_record_path();
        if let Some(path) = default_path {
            assert!(message.contains(&path.display().to_string()), "{message}");
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn appx_startup_error_message_includes_custom_data_directory() {
        use std::error::Error;
        const MARKER: &str = "CODEXHOST_TEST_APPX_HINT_DATA_DIR";
        let data_dir = std::env::temp_dir().join("codexhost-appx-hint-data-dir");
        if std::env::var_os(MARKER).is_none() {
            let output = Command::new(std::env::current_exe().expect("test executable"))
                .args([
                    "--exact",
                    "tests::appx_startup_error_message_includes_custom_data_directory",
                ])
                .env(MARKER, "1")
                .env("CODEXHOST_DATA_DIR", &data_dir)
                .output()
                .expect("run isolated AppX hint test");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let error: Box<dyn Error> = Box::new(super::TransientAppxStartupError("boom".to_owned()));
        let message = super::finalize_appx_startup_error(&error.to_string());
        let expected = data_dir
            .join("diagnostics")
            .join("launcher-startup-v1.json");
        assert!(
            message.contains(&expected.display().to_string()),
            "{message}"
        );
        assert!(message.contains("--windows-direct"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn non_appx_startup_errors_are_passed_through() {
        use std::error::Error;
        let error: Box<dyn Error> = std::io::Error::other("desktop failed").into();
        let message = error.to_string();
        let passed = super::finalize_startup_error(error, false);
        assert_eq!(passed.to_string(), message);
        assert!(!passed.to_string().contains("--windows-direct"));

        let appx: Box<dyn Error> = Box::new(super::TransientAppxStartupError("boom".to_owned()));
        let direct = super::finalize_startup_error(appx, true);
        assert_eq!(direct.to_string(), "boom");
        assert!(!direct.to_string().contains("--windows-direct"));
    }

    #[test]
    fn windows_direct_is_opt_in_and_cannot_choose_a_portable_installation() {
        assert!(!parse_launch_options(&[]).unwrap().windows_direct);
        let direct = parse_launch_options(&["--windows-direct".into()]);
        if cfg!(target_os = "windows") {
            assert!(direct.unwrap().windows_direct);
        } else {
            assert_eq!(
                direct.unwrap_err(),
                "--windows-direct is supported on Windows only"
            );
        }
        let mixed = parse_launch_options(&[
            "--custom-install".into(),
            "portable".into(),
            "--windows-direct".into(),
        ]);
        assert_eq!(
            mixed.unwrap_err(),
            "--windows-direct cannot be combined with --custom-install"
        );
    }

    #[test]
    fn windows_launch_attempt_state_preserves_store_identity_and_bounds_fallbacks() {
        use super::{TransientAppxStartupError, WindowsLaunchAttempt as Attempt};
        use codexhost_platform::PlatformError;
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "codexhost-launch-state-{}-{unique}",
            std::process::id()
        ));
        let resources = root.join("app/resources");
        fs::create_dir_all(&resources).expect("create app resources");

        let make_installation = |appx: bool| codexhost_platform::DesktopInstallation {
            identity: codexhost_platform::DesktopIdentity::WindowsPackage {
                package_name: "OpenAI.Codex".to_owned(),
                package_family_name: "OpenAI.Codex_2p2n".to_owned(),
                appx_activation: appx.then(|| codexhost_platform::WindowsAppxActivationIdentity {
                    package_full_name: "OpenAI.Codex_26.1123.12889.0_x64__2p2n".to_owned(),
                    app_user_model_id: "OpenAI.Codex_2p2n!App".to_owned(),
                }),
            },
            version: "26.1123.12889.0".to_owned(),
            build: "26.1123.12889.0".to_owned(),
            asar_integrity: "sha256:test".to_owned(),
            install_root: root.clone(),
            desktop_launcher: root.join("app/ChatGPT.exe"),
            desktop_executable: root.join("app/ChatGPT.exe"),
            packaged_codex_cli: root.join("app/resources/codex.exe"),
            executable_codex_cli: root.join("app/resources/codex.exe"),
        };

        let store = make_installation(true);
        let host_failed = TransientAppxStartupError("Host chain unavailable".into());
        let activation_failed = PlatformError::AppxActivation("activation failed".into());
        let conflict = PlatformError::UnmanagedDesktopConflict;
        let electron = Attempt::new(false, &store);
        assert_eq!(electron, Attempt::Appx);
        assert_eq!(
            electron.after_failure(&host_failed),
            Some(Attempt::RetryAppx)
        );
        assert_eq!(electron.after_failure(&activation_failed), None);
        assert_eq!(
            Attempt::RetryAppx.after_failure(&host_failed),
            Some(Attempt::WindowsDirect)
        );

        fs::write(resources.join("owl-electron-app.json"), b"{}")
            .expect("write owl-electron-app.json");
        let owl = Attempt::new(false, &store);
        assert_eq!(owl, Attempt::OwlAppx, "Owl needs AppX identity for updates");
        assert_eq!(
            owl.after_failure(&host_failed),
            Some(Attempt::WindowsDirect)
        );
        assert_eq!(
            owl.after_failure(&activation_failed),
            Some(Attempt::WindowsDirect)
        );
        assert_eq!(owl.after_failure(&conflict), None);
        assert_eq!(
            owl.after_failure(&std::io::Error::other("controller failed")),
            None
        );

        let portable = Attempt::new(false, &make_installation(false));
        assert_eq!(portable, Attempt::Portable);
        let direct = Attempt::new(true, &store);
        assert_eq!(direct, Attempt::WindowsDirect);
        for terminal in [portable, direct] {
            assert_eq!(terminal.after_failure(&host_failed), None);
            assert_eq!(terminal.after_failure(&activation_failed), None);
        }

        assert!(electron.should_reclassify_conflict(false, true, false));
        for attempt in [owl, direct] {
            assert!(attempt.should_reclassify_conflict(false, true, true));
            assert!(!attempt.should_reclassify_conflict(false, true, false));
        }
        assert!(!direct.should_reclassify_conflict(true, true, true));
        assert!(!electron.should_reclassify_conflict(false, false, true));

        fs::remove_dir_all(root).expect("remove launch state fixture");
    }

    #[test]
    fn explicit_development_paths_remain_supported() {
        let options = parse_launch_options(&[
            "--shim".into(),
            "/opt/codexhost-shim".into(),
            "--node".into(),
            "/opt/node".into(),
            "--host-runtime".into(),
            "/opt/host-runtime.mjs".into(),
            "--desktop-controller".into(),
            "/opt/desktop-controller.mjs".into(),
            "--renderer".into(),
            "/opt/renderer-extension.js".into(),
        ])
        .expect("explicit development paths");

        assert!(options.shim.is_some());
        assert!(options.node.is_some());
        assert!(options.host_runtime.is_some());
        assert!(options.desktop_controller.is_some());
        assert!(options.renderer_extension.is_some());
    }

    #[test]
    fn custom_install_root_is_accepted_by_launch_and_inspect() {
        let options =
            parse_launch_options(&["--custom-install".into(), "/opt/CodexPortable".into()])
                .expect("launch accepts a custom install root");
        assert_eq!(
            options.custom_install_root.as_deref(),
            Some(Path::new("/opt/CodexPortable"))
        );

        assert_eq!(
            parse_inspect_options(&["--custom-install".into(), "/opt/CodexPortable".into()])
                .expect("inspect accepts a custom install root")
                .custom_install_root
                .as_deref(),
            Some(Path::new("/opt/CodexPortable"))
        );
        assert_eq!(
            parse_inspect_options(&[]).expect("bare inspect"),
            super::InspectOptions::default()
        );
        assert!(
            parse_inspect_options(&["--json".into()])
                .expect("inspect accepts --json")
                .json
        );
    }

    #[test]
    fn removed_agent_option_is_rejected() {
        assert!(parse_launch_options(&["--agent".into(), "pi".into()]).is_err());
    }

    #[test]
    fn custom_install_root_rejects_missing_values_and_unknown_options() {
        assert!(parse_launch_options(&["--custom-install".into()]).is_err());
        assert!(parse_inspect_options(&["--custom-install".into()]).is_err());
        assert!(parse_inspect_options(&["--unknown".into()]).is_err());
    }

    #[test]
    fn custom_install_root_must_be_an_existing_absolute_directory() {
        assert!(absolute_directory(Path::new("relative/path"), "--custom-install").is_err());
        assert!(
            absolute_directory(Path::new("/definitely/absent/codex"), "--custom-install").is_err()
        );
        let existing = std::env::temp_dir();
        assert_eq!(
            absolute_directory(&existing, "--custom-install").expect("existing directory"),
            existing
        );
    }

    fn resolved_options() -> ResolvedLaunchOptions {
        ResolvedLaunchOptions {
            shim: PathBuf::from("/opt/codexhost-shim"),
            node: PathBuf::from("/opt/node"),
            host_runtime: PathBuf::from("/opt/host-runtime.mjs"),
            desktop_controller: PathBuf::from("/opt/desktop-controller.mjs"),
            renderer_extension: PathBuf::from("/opt/renderer-extension.js"),
            pi: None,
        }
    }

    fn runtime_control() -> RuntimeControl {
        RuntimeControl {
            renderer_cdp_endpoint: "http://127.0.0.1:43123".into(),
            renderer_cdp_arguments: [
                "--remote-debugging-address=127.0.0.1".into(),
                "--remote-debugging-port=43123".into(),
            ],
            attachment_port: 43124,
            nonce: "0123456789abcdef0123456789abcdef".into(),
        }
    }

    #[test]
    fn production_controller_uses_private_node_and_loopback_renderer_cdp() {
        let options = resolved_options();
        let command = desktop_controller_command(&options, &runtime_control(), &[]);
        assert_eq!(command.get_program(), "/opt/node");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [
                "--disable-warning=UNDICI-EHPA",
                "--use-system-ca",
                "/opt/desktop-controller.mjs",
                "--renderer-cdp-endpoint",
                "http://127.0.0.1:43123",
                "--renderer",
                "/opt/renderer-extension.js",
                "--attachment-port",
                "43124",
                "--attachment-nonce",
                "0123456789abcdef0123456789abcdef",
            ]
        );

        let control = allocate_runtime_control().expect("ephemeral runtime control");
        assert!(
            control
                .renderer_cdp_endpoint
                .starts_with("http://127.0.0.1:")
        );
        let renderer_cdp_port = control
            .renderer_cdp_endpoint
            .rsplit(':')
            .next()
            .expect("Renderer CDP endpoint port")
            .parse::<u16>()
            .expect("numeric Renderer CDP endpoint port");
        assert_ne!(renderer_cdp_port, control.attachment_port);
        assert_eq!(
            control.renderer_cdp_arguments[0].to_string_lossy(),
            "--remote-debugging-address=127.0.0.1"
        );
        assert_eq!(
            control.renderer_cdp_arguments[1].to_string_lossy(),
            format!("--remote-debugging-port={renderer_cdp_port}")
        );
        let environment = desktop_environment(
            &options,
            &control,
            Path::new("/opt/codexhost"),
            Path::new("/run/user/1000/codexhost/desktop-runtime-v1.json"),
            None,
        );
        let value = |name: &str| {
            environment
                .iter()
                .find(|(candidate, _)| candidate == name)
                .map(|(_, value)| value)
        };
        assert_eq!(
            value(LAUNCHER_PID_ENV),
            Some(&OsString::from(std::process::id().to_string()))
        );
        assert_eq!(
            value(LAUNCHER_EXECUTABLE_ENV),
            Some(&OsString::from("/opt/codexhost"))
        );
        #[cfg(target_os = "macos")]
        assert_eq!(
            value(super::LAUNCHER_EXEC_DISCLAIMED_ENV),
            Some(&OsString::from("1"))
        );
        #[cfg(not(target_os = "macos"))]
        assert_eq!(value(super::LAUNCHER_EXEC_DISCLAIMED_ENV), None);
        assert_eq!(
            value(RUNTIME_DESCRIPTOR_PATH_ENV),
            Some(&OsString::from(
                "/run/user/1000/codexhost/desktop-runtime-v1.json"
            ))
        );
        assert_eq!(
            value(CONTROL_PORT_ENV),
            Some(&OsString::from(control.attachment_port.to_string()))
        );
        assert_eq!(
            value(CONTROL_NONCE_ENV),
            Some(&OsString::from(&control.nonce))
        );
    }

    #[test]
    fn delegation_node_falls_back_to_the_host_node_only_without_a_bundled_node() {
        let bundled = std::env::current_exe().expect("resolve test executable");
        let missing = bundled.with_file_name("missing-bundled-node");
        let host_node = missing.with_file_name("host-node");

        assert_eq!(
            delegation_node(&bundled, Some(host_node.clone().into_os_string())),
            Ok(bundled.clone())
        );
        assert_eq!(
            delegation_node(&missing, Some(host_node.clone().into_os_string())),
            Ok(host_node)
        );
        assert_eq!(
            delegation_node(Path::new("node"), None),
            Ok(PathBuf::from("node"))
        );
        let error = delegation_node(&missing, Some(OsString::from("node")))
            .expect_err("a relative Host Node is rejected");
        assert!(error.contains("CODEXHOST_CLI_NODE_PATH"), "{error}");
        assert!(delegation_node(&missing, None).is_err());
    }

    #[test]
    fn npm_update_runtime_environment_forwards_only_absolute_paths() {
        let fixture_root = std::env::current_dir()
            .expect("resolve current directory")
            .join("npm-runtime-fixture");
        let node_path = fixture_root.join("node");
        let cli_path = fixture_root.join("npm/bin/npm-cli.js");
        let package_root = fixture_root.join("@codexhost/cli-platform");
        let forwarded = npm_update_runtime_environment([
            (
                OsString::from(NPM_NODE_PATH_ENV),
                node_path.clone().into_os_string(),
            ),
            (
                OsString::from(NPM_CLI_PATH_ENV),
                cli_path.clone().into_os_string(),
            ),
            (
                OsString::from(NPM_LAUNCHER_PATH_ENV),
                OsString::from("codexhost.js"),
            ),
            (
                OsString::from(NPM_PACKAGE_ROOT_ENV),
                package_root.clone().into_os_string(),
            ),
            (
                OsString::from("UNRELATED"),
                fixture_root.join("unrelated").into_os_string(),
            ),
        ]);

        assert_eq!(
            forwarded,
            [
                (
                    OsString::from(NPM_NODE_PATH_ENV),
                    node_path.into_os_string(),
                ),
                (OsString::from(NPM_CLI_PATH_ENV), cli_path.into_os_string(),),
                (
                    OsString::from(NPM_PACKAGE_ROOT_ENV),
                    package_root.into_os_string(),
                ),
            ]
        );
    }

    #[test]
    fn desktop_environment_propagates_an_explicit_local_data_directory() {
        let environment = desktop_environment(
            &resolved_options(),
            &runtime_control(),
            Path::new("/opt/codexhost"),
            Path::new("/run/user/1000/codexhost/desktop-runtime-v1.json"),
            Some(OsString::from("/home/codex/.codexhost")),
        );

        assert!(environment.contains(&(
            OsString::from("CODEXHOST_DATA_DIR"),
            OsString::from("/home/codex/.codexhost"),
        )));
    }

    #[test]
    fn desktop_environment_omits_npm_update_runtime_for_source_checkout() {
        const MARKER: &str = "CODEXHOST_TEST_SOURCE_DESKTOP_NPM_ENV";
        let root = std::env::temp_dir().join("codexhost-source-desktop-npm-env");
        if std::env::var_os(MARKER).is_none() {
            let output = Command::new(std::env::current_exe().expect("test executable"))
                .args([
                    "--exact",
                    "tests::desktop_environment_omits_npm_update_runtime_for_source_checkout",
                ])
                .env(MARKER, "1")
                .env(NPM_NODE_PATH_ENV, root.join("node"))
                .env(NPM_CLI_PATH_ENV, root.join("npm-cli.js"))
                .env(NPM_LAUNCHER_PATH_ENV, root.join("codexhost.js"))
                .env(NPM_PACKAGE_ROOT_ENV, root.join("package"))
                .output()
                .expect("run isolated desktop environment test");
            assert!(output.status.success());
            return;
        }

        let source_launcher = root
            .join("target/debug")
            .join(format!("codexhost{}", std::env::consts::EXE_SUFFIX));
        let source_env = desktop_environment(
            &resolved_options(),
            &runtime_control(),
            &source_launcher,
            &root.join("desktop-runtime-v1.json"),
            None,
        );
        for key in super::NPM_UPDATE_RUNTIME_ENV {
            assert!(
                !source_env.iter().any(|(name, _)| name == key),
                "source checkout desktop environment must not forward {key}"
            );
        }
        assert_eq!(
            super::desktop_removed_environment(&source_launcher),
            &super::NPM_UPDATE_RUNTIME_ENV
        );

        let installed_launcher = root
            .join("bin")
            .join(format!("codexhost{}", std::env::consts::EXE_SUFFIX));
        let installed_env = desktop_environment(
            &resolved_options(),
            &runtime_control(),
            &installed_launcher,
            &root.join("desktop-runtime-v1.json"),
            None,
        );
        for key in super::NPM_UPDATE_RUNTIME_ENV {
            assert!(
                installed_env.iter().any(|(name, _)| name == key),
                "installed desktop environment must keep forwarding {key}"
            );
        }
        assert!(super::desktop_removed_environment(&installed_launcher).is_empty());
    }

    #[test]
    fn source_checkout_launch_resolves_node_from_path_with_priority_and_exec_check() {
        const CHILD: &str = "CODEXHOST_TEST_SOURCE_LAUNCH_NODE";
        const MODE_FOUND: &str = "found";
        const MODE_MISSING: &str = "missing";
        let executable = std::env::current_exe().unwrap();
        if let Some(root) = env::var_os(CHILD).map(PathBuf::from) {
            let mode = env::var("CODEXHOST_TEST_SOURCE_LAUNCH_MODE").unwrap();
            let options = || super::LaunchOptions {
                update_recovery: false,
                windows_direct: false,
                shim: None,
                node: None,
                host_runtime: None,
                web_runtime: None,
                desktop_controller: None,
                renderer_extension: None,
                pi: None,
                custom_install_root: None,
            };
            if mode == MODE_FOUND {
                let resolved = options().resolve(None).unwrap();
                let expected = root
                    .join("second")
                    .join(format!("node{}", env::consts::EXE_SUFFIX))
                    .canonicalize()
                    .unwrap();
                assert_eq!(resolved.node, expected);

                let desktop_root = root.join("Codex.app");
                #[cfg(target_os = "macos")]
                {
                    let cua_node = desktop_root.join("Contents/Resources/cua_node/bin/node");
                    let resolved = options().resolve(Some(&desktop_root)).unwrap();
                    assert_eq!(resolved.node, cua_node.canonicalize().unwrap());
                }

                let explicit = root.join("explicit-node");
                let resolved = super::LaunchOptions {
                    node: Some(explicit.clone()),
                    ..options()
                }
                .resolve(Some(&desktop_root))
                .unwrap();
                assert_eq!(resolved.node, explicit.canonicalize().unwrap());
            } else {
                let error = options()
                    .resolve(None)
                    .expect_err("missing PATH node must fail");
                let message = error.to_string();
                assert!(
                    message.contains("PATH") && message.contains("--node"),
                    "unexpected missing-node error: {message}"
                );
                let explicit = root.join("explicit-node");
                let resolved = super::LaunchOptions {
                    node: Some(explicit.clone()),
                    ..options()
                }
                .resolve(None)
                .unwrap();
                assert_eq!(resolved.node, explicit.canonicalize().unwrap());
            }
            return;
        }

        let root = env::temp_dir().join(format!("codexhost-source-launch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let child = root
            .join("target/debug")
            .join(executable.file_name().unwrap());
        std::fs::create_dir_all(child.parent().unwrap()).unwrap();
        std::fs::copy(&executable, &child).unwrap();

        let suffix = env::consts::EXE_SUFFIX;
        for relative in [
            format!("target/debug/codexhost-shim{suffix}"),
            "packages/host-runtime/dist/main.js".to_string(),
            "packages/desktop-control/dist/release-main.js".to_string(),
            "packages/renderer-extension/dist/production.js".to_string(),
            "explicit-node".to_string(),
            #[cfg(target_os = "macos")]
            "Codex.app/Contents/Resources/cua_node/bin/node".to_string(),
        ] {
            let path = root.join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "fixture").unwrap();
        }

        let first = root.join("first");
        let second = root.join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let node_name = format!("node{suffix}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if rustix::process::getuid().as_raw() != 0 {
                let bad_node = first.join(&node_name);
                std::fs::write(&bad_node, "not executable by owner").unwrap();
                std::fs::set_permissions(&bad_node, std::fs::Permissions::from_mode(0o641))
                    .unwrap();
            }
        }
        let good_node = second.join(&node_name);
        std::fs::write(&good_node, "executable").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&good_node, std::fs::Permissions::from_mode(0o700)).unwrap();
        }

        let found_path = env::join_paths([&first, &second]).unwrap();
        let mut found_command = Command::new(&child);
        found_command
            .args([
                "--exact",
                "tests::source_checkout_launch_resolves_node_from_path_with_priority_and_exec_check",
            ])
            .env(CHILD, &root)
            .env("CODEXHOST_TEST_SOURCE_LAUNCH_MODE", MODE_FOUND)
            .env("PATH", &found_path);
        let found_status = status_retrying_busy(&mut found_command).unwrap();
        assert!(found_status.success());

        let missing_path = env::join_paths([&first]).unwrap();
        let mut missing_command = Command::new(&child);
        missing_command
            .args([
                "--exact",
                "tests::source_checkout_launch_resolves_node_from_path_with_priority_and_exec_check",
            ])
            .env(CHILD, &root)
            .env("CODEXHOST_TEST_SOURCE_LAUNCH_MODE", MODE_MISSING)
            .env("PATH", &missing_path);
        let missing_status = status_retrying_busy(&mut missing_command).unwrap();
        assert!(missing_status.success());

        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn desktop_environment_forwards_macos_resolved_path_and_skips_non_utf8() {
        use std::os::unix::ffi::OsStringExt;
        use std::os::unix::fs::PermissionsExt;
        use std::time::{SystemTime, UNIX_EPOCH};

        assert_eq!(super::macos_forwarded_path(None), None);
        assert_eq!(super::macos_forwarded_path(Some(OsString::new())), None);
        assert_eq!(
            super::macos_forwarded_path(Some(OsString::from_vec(vec![
                0xff, b'/', b'b', b'i', b'n'
            ]))),
            None
        );
        assert_eq!(
            super::macos_forwarded_path(Some(OsString::from("/opt/homebrew/bin:/usr/bin"))),
            Some(OsString::from("/opt/homebrew/bin:/usr/bin"))
        );

        const TEST: &str =
            "tests::desktop_environment_forwards_macos_resolved_path_and_skips_non_utf8";
        const MARKER: &str = "CODEXHOST_TEST_DESKTOP_ENV_MACOS_PATH";
        if env::var_os(MARKER).is_some() {
            let environment = desktop_environment(
                &resolved_options(),
                &runtime_control(),
                Path::new("/Applications/codexhost.app/Contents/MacOS/codexhost"),
                Path::new("/tmp/codexhost/desktop-runtime-v1.json"),
                None,
            );
            assert_eq!(
                environment
                    .iter()
                    .find(|(name, _)| name == "PATH")
                    .map(|(_, value)| value),
                Some(&OsString::from(
                    "/opt/homebrew/bin:/Users/example/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
                ))
            );
            return;
        }

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = env::temp_dir().join(format!(
            "codexhost-desktop-env-path-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let fake_shell = root.join("zsh");
        std::fs::write(
            &fake_shell,
            "#!/bin/sh\nprintf '\\0CODEXHOST_LOGIN_PATH_V1\\0/opt/homebrew/bin:/Users/example/.local/bin:/usr/bin\\0'\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_shell, std::fs::Permissions::from_mode(0o755)).unwrap();

        let status = Command::new(env::current_exe().unwrap())
            .args(["--exact", TEST])
            .env(MARKER, "1")
            .env("HOME", &root)
            .env("SHELL", &fake_shell)
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .status()
            .unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        assert!(status.success());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn desktop_environment_forwards_windows_command_search_variables() {
        let environment = desktop_environment(
            &resolved_options(),
            &runtime_control(),
            Path::new(r"C:\\codexhost.exe"),
            Path::new(r"C:\\runtime\\desktop-runtime-v1.json"),
            None,
        );

        for name in ["PATH", "PATHEXT"] {
            assert_eq!(
                environment
                    .iter()
                    .find(|(candidate, _)| candidate == name)
                    .map(|(_, value)| value),
                std::env::var_os(name).as_ref(),
                "{name} must reach the AppX-launched Host Runtime"
            );
        }
    }

    #[test]
    fn desktop_environment_preserves_explicit_native_home_and_profile() {
        const MARKER: &str = "CODEXHOST_TEST_DESKTOP_PATH_OVERRIDES";
        if std::env::var_os(MARKER).is_none() {
            let root = std::env::temp_dir().join("codexhost-desktop-path-fixture");
            let output = Command::new(std::env::current_exe().expect("test executable"))
                .args([
                    "--exact",
                    "tests::desktop_environment_preserves_explicit_native_home_and_profile",
                    "--nocapture",
                ])
                .env(MARKER, "1")
                .env("HOME", root.join("home"))
                .env("ZDOTDIR", root.join("shell"))
                .env("CODEX_HOME", root.join("codex"))
                .env("CODEX_ELECTRON_USER_DATA_PATH", root.join("electron"))
                .env("CODEXHOST_DEV_VERSION", "0.12.0")
                .env("CODEXHOST_CLAUDE_CODE_ENTRYPOINT", "cli")
                .env("OPENAI_API_KEY", "synthetic-not-forwarded")
                .env_remove(super::REMOTE_SSH_MANAGED_ENV)
                .output()
                .expect("run isolated environment test");
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }
        let environment = desktop_environment(
            &resolved_options(),
            &runtime_control(),
            Path::new("/synthetic/codexhost"),
            Path::new("/synthetic/runtime.json"),
            None,
        );
        for name in [
            "HOME",
            "ZDOTDIR",
            "CODEX_HOME",
            "CODEX_ELECTRON_USER_DATA_PATH",
            "CODEXHOST_DEV_VERSION",
            "CODEXHOST_CLAUDE_CODE_ENTRYPOINT",
        ] {
            assert!(
                environment.contains(&(
                    OsString::from(name),
                    std::env::var_os(name).expect("synthetic path override"),
                )),
                "missing Desktop environment {name}"
            );
        }
        assert!(!environment.iter().any(|(name, _)| name == "OPENAI_API_KEY"));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn linux_wayland_runtime_environment_filters_active_wayland_variables() {
        let variables = [
            (
                OsString::from("WAYLAND_DISPLAY"),
                OsString::from("wayland-0"),
            ),
            (
                OsString::from("XDG_SESSION_TYPE"),
                OsString::from("wayland"),
            ),
            (
                OsString::from("CODEXHOST_DISABLE_WAYLAND"),
                OsString::from(""),
            ),
            (OsString::from("DISPLAY"), OsString::from(":0")),
            (OsString::from("SOME_SECRET"), OsString::from("secret")),
        ];
        let forwarded = linux_wayland_runtime_environment(variables);
        assert_eq!(
            forwarded,
            [
                (
                    OsString::from("WAYLAND_DISPLAY"),
                    OsString::from("wayland-0"),
                ),
                (
                    OsString::from("XDG_SESSION_TYPE"),
                    OsString::from("wayland"),
                ),
            ]
        );
    }

    #[test]
    fn managed_desktop_data_directory_rejects_a_remote_profile_value() {
        let remote_data = Some(OsString::from("/home/codex/.codexhost/remote/data"));

        assert_eq!(
            managed_desktop_data_directory(remote_data.clone(), Some(OsString::from("1"))),
            None
        );
        assert_eq!(
            managed_desktop_data_directory(remote_data.clone(), None),
            remote_data
        );
    }

    #[test]
    fn controller_receives_only_the_managed_network_environment() {
        let options = resolved_options();
        let command = desktop_controller_command(
            &options,
            &runtime_control(),
            &[
                (
                    OsString::from("HTTPS_PROXY"),
                    OsString::from("http://proxy:8443"),
                ),
                (
                    OsString::from(HOST_NODE_PATH_ENV),
                    OsString::from("/private/node"),
                ),
                (OsString::from(STARTUP_TRACE_ENV), OsString::from("1")),
            ],
        );
        let environment = command.get_envs().collect::<Vec<_>>();

        assert!(environment.contains(&(
            std::ffi::OsStr::new("HTTPS_PROXY"),
            Some(std::ffi::OsStr::new("http://proxy:8443")),
        )));
        assert!(environment.contains(&(
            std::ffi::OsStr::new(STARTUP_TRACE_ENV),
            Some(std::ffi::OsStr::new("1")),
        )));
        assert!(
            !environment
                .iter()
                .any(|(name, _)| *name == HOST_NODE_PATH_ENV)
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn production_controller_normalizes_a_verbatim_node_entrypoint() {
        let options = ResolvedLaunchOptions {
            desktop_controller: PathBuf::from(r"\\?\C:\Program Files\codexhost\controller.mjs"),
            ..resolved_options()
        };
        let command = desktop_controller_command(&options, &runtime_control(), &[]);

        let args: Vec<_> = command.get_args().collect();
        assert_eq!(
            &args[..3],
            [
                OsStr::new("--disable-warning=UNDICI-EHPA"),
                OsStr::new("--use-system-ca"),
                OsStr::new(r"C:\Program Files\codexhost\controller.mjs"),
            ],
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn pi_environment_normalizes_a_verbatim_command_script() {
        let options = ResolvedLaunchOptions {
            pi: Some(PathBuf::from(r"\\?\C:\nvm4w\nodejs\pi.cmd")),
            ..resolved_options()
        };

        assert_eq!(
            desktop_environment(
                &options,
                &runtime_control(),
                Path::new(r"C:\codexhost.exe"),
                Path::new(r"C:\Users\Codex\AppData\Local\codexhost\desktop-runtime-v1.json"),
                None,
            )
            .into_iter()
            .find(|(name, _)| name == PI_COMMAND_ENV)
            .map(|(_, value)| value),
            Some(OsString::from(r"C:\nvm4w\nodejs\pi.cmd")),
        );
    }

    #[test]
    fn parse_exec_disclaimed_args_requires_separator_and_absolute_program() {
        let to_os = |items: &[&str]| items.iter().map(OsString::from).collect::<Vec<_>>();
        assert!(super::parse_exec_disclaimed_args(&to_os(&[])).is_err());
        assert!(super::parse_exec_disclaimed_args(&to_os(&["/bin/echo"])).is_err());
        assert!(super::parse_exec_disclaimed_args(&to_os(&["--"])).is_err());
        assert!(super::parse_exec_disclaimed_args(&to_os(&["--", "echo", "hi"])).is_err());

        let absolute = if cfg!(windows) {
            r"C:\Windows\System32\cmd.exe"
        } else {
            "/bin/echo"
        };
        let args = to_os(&["--", absolute, "--help", "hello"]);
        let (program, rest) = super::parse_exec_disclaimed_args(&args).expect("valid args");
        assert_eq!(program, Path::new(absolute));
        assert_eq!(rest, &to_os(&["--help", "hello"])[..]);
    }

    #[test]
    fn update_recovery_disclaim_only_triggers_for_non_terminal_recovery_invocations() {
        let to_os = |items: &[&str]| items.iter().map(OsString::from).collect::<Vec<_>>();
        for recovery in [
            &[
                "web",
                "--background",
                "--update-recovery",
                "--data",
                "/tmp/d",
            ][..],
            &["launch", "--update-recovery"][..],
            &["launch", "--node", "/opt/node", "--update-recovery"][..],
            &["app", "--update-recovery"][..],
        ] {
            let args = to_os(recovery);
            assert!(
                super::should_disclaim_update_recovery(&args, false, false, false),
                "expected non-terminal recovery to trigger: {recovery:?}"
            );
            assert!(
                !super::should_disclaim_update_recovery(&args, true, false, false),
                "terminal stdin must never disclaim: {recovery:?}"
            );
            assert!(
                !super::should_disclaim_update_recovery(&args, false, true, false),
                "terminal stdout must never disclaim: {recovery:?}"
            );
            assert!(
                !super::should_disclaim_update_recovery(&args, false, false, true),
                "terminal stderr must never disclaim: {recovery:?}"
            );
        }

        for non_recovery in [
            &[][..],
            &["web", "--background"][..],
            &["web", "--update-recovery"][..],
            &["web", "--background", "--update-recovery", "--help"][..],
            &["web", "--data", "--update-recovery", "--background"][..],
            &["launch"][..],
            &["launch", "--pi", "--update-recovery"][..],
            &["launch", "--update-recovery", "--help"][..],
            &["app"][..],
            &["app", "--onboarding"][..],
            &[
                "internal",
                "exec-disclaimed",
                "--",
                "/bin/echo",
                "--update-recovery",
            ][..],
        ] {
            let args = to_os(non_recovery);
            assert!(
                !super::should_disclaim_update_recovery(&args, false, false, false),
                "expected non-recovery not to trigger: {non_recovery:?}"
            );
        }
    }

    #[test]
    fn update_recovery_disclaimed_prefix_strips_once_and_prevents_reexec_loops() {
        use super::UpdateRecoveryDisclaimAction;

        let to_os = |items: &[&str]| items.iter().map(OsString::from).collect::<Vec<_>>();
        let original = to_os(&[
            "web",
            "--background",
            "--update-recovery",
            "--data",
            "/tmp/data",
        ]);

        // Different responsible PID triggers a single in-place re-exec with the internal prefix.
        assert_eq!(
            super::plan_update_recovery_disclaim(&original, false, false, false, 200, Some(100)),
            UpdateRecoveryDisclaimAction::DisclaimInPlace(&original)
        );
        let wrapped = super::update_recovery_disclaimed_args(&original);
        assert_eq!(
            wrapped,
            to_os(&[
                "internal",
                "update-recovery-disclaimed",
                "--",
                "web",
                "--background",
                "--update-recovery",
                "--data",
                "/tmp/data",
            ])
        );

        // Re-entry strips the 3 prefix arguments and never re-execs again even if responsible_pid != pid.
        assert_eq!(
            super::plan_update_recovery_disclaim(&wrapped, false, false, false, 200, Some(100)),
            UpdateRecoveryDisclaimAction::AlreadyDisclaimed(&original)
        );
        assert_eq!(
            super::plan_update_recovery_disclaim(&wrapped, false, false, false, 200, Some(200)),
            UpdateRecoveryDisclaimAction::AlreadyDisclaimed(&original)
        );

        // Already responsible for itself (or symbol missing): skip re-exec, keep recovery mode active.
        assert_eq!(
            super::plan_update_recovery_disclaim(&original, false, false, false, 200, Some(200)),
            UpdateRecoveryDisclaimAction::AlreadyDisclaimed(&original)
        );
        assert_eq!(
            super::plan_update_recovery_disclaim(&original, false, false, false, 200, None),
            UpdateRecoveryDisclaimAction::AlreadyDisclaimed(&original)
        );

        // Terminal or ordinary invocations pass through unchanged.
        assert_eq!(
            super::plan_update_recovery_disclaim(&original, true, false, false, 200, Some(100)),
            UpdateRecoveryDisclaimAction::PassThrough(&original)
        );
        let normal = to_os(&["launch"]);
        assert_eq!(
            super::plan_update_recovery_disclaim(&normal, false, false, false, 200, Some(100)),
            UpdateRecoveryDisclaimAction::PassThrough(&normal)
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn controller_must_emit_strict_json_readiness() {
        let mut command = Command::new("/bin/sh");
        command
            .args([
                "-c",
                "printf '%s\\n' '{\"schemaVersion\":2,\"state\":\"compatible\",\"issues\":[]}'",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut controller = spawn_supervised(&mut command).expect("fake Controller");
        wait_for_controller_ready(&mut controller, Duration::from_secs(2), || Ok(false))
            .expect("Controller ready");
        controller.wait().expect("wait fake Controller");
        controller.disarm_cleanup();
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    #[test]
    fn non_macos_non_windows_desktop_screenshot_is_unsupported() {
        for arguments in [
            vec![],
            vec!["--list-displays".into()],
            vec!["--display".into(), "1".into()],
        ] {
            let error = super::run_desktop_screenshot(&arguments).expect_err("must be unsupported");
            assert_eq!(error.to_string(), "desktop-screenshot/unsupported");
        }
    }
}
