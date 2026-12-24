//! User-facing startup and shutdown of the independent local services.
use std::env;
use std::error::Error;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{SystemTime, UNIX_EPOCH};

static WEB_STARTUP: Mutex<Option<JoinHandle<()>>> = Mutex::new(None);
static WEB_ANNOUNCED: Mutex<bool> = Mutex::new(false);

/// Finish the optional Web startup before the terminal's ready signal. Failures
/// remain independent of Desktop's outcome, and no service is started here.
pub fn finish_launch(print: bool) {
    if let Ok(mut startup) = WEB_STARTUP.lock()
        && let Some(startup) = startup.take()
    {
        let _ = startup.join();
    }
    if !print || !web_enabled() {
        return;
    }
    let Some(data) = data_directory() else {
        return;
    };
    if let Ok(Some(owner)) = web_service::owner(&data)
        && owner.web_running().unwrap_or(false)
        && let Ok(mut announced) = WEB_ANNOUNCED.lock()
        && !*announced
    {
        eprintln!("codexhost web: {}", owner.access.login_url);
        *announced = true;
    }
}

use crate::installation_layout::{
    InstalledResources, inherited_npm_node, resolve_executable_on_path,
};
use crate::startup_record::data_directory;
use crate::{LaunchOptions, console, desktop_attachment, desktop_shell, host_service, web_service};
use codexhost_platform::node_entrypoint_path;
use web_service::Options;

pub fn web_enabled() -> bool {
    env::var_os("CODEXHOST_WEB_SERVICE").as_deref() != Some(std::ffi::OsStr::new("0"))
}

fn source_web_node(node: &Path) -> Result<PathBuf, Box<dyn Error>> {
    const MISSING_NODE: &str = "Source Web requires Node on PATH or an absolute --node path";
    resolve_executable_on_path(node).ok_or_else(|| MISSING_NODE.into())
}

fn resolve_options(
    node: Option<PathBuf>,
    host: Option<PathBuf>,
    web: Option<PathBuf>,
    desktop_root: Option<&Path>,
    host_node: Option<PathBuf>,
) -> Result<Options, Box<dyn Error>> {
    let installed = InstalledResources::from_current_executable()?;
    let explicit_node = node;
    let node = match explicit_node.clone() {
        Some(node) => node,
        None if installed.node.is_relative() => source_web_node(&installed.node)?,
        None => inherited_npm_node()
            .map(PathBuf::from)
            .unwrap_or(installed.node),
    };
    let host_node = match host_node {
        Some(host_node) => host_node,
        None if !cfg!(target_os = "macos") && explicit_node.is_some() => node.clone(),
        None => crate::select_host_node(None, desktop_root, node.clone()),
    };
    Ok(Options {
        node,
        host_node,
        host_runtime: host.unwrap_or(installed.host_runtime),
        runtime: web.unwrap_or(installed.web_runtime),
        data: data_directory().ok_or("User data directory is unavailable")?,
        ready: None,
        dev_web_ui: web_service::dev_web_ui_from_env(),
    })
}

// Called with the Web lifecycle lock held, before GUI clients can connect.
fn replace_outdated(
    options: &Options,
    changed: bool,
    expected_runtime: Option<&Path>,
) -> Result<(), Box<dyn Error>> {
    let host = host_service::current_runtime(&options.data);
    let web = web_service::owner(&options.data)?;
    let host_mismatched = host.as_ref().is_some_and(|(runtime, version)| {
        runtime != &options.host_runtime || version.as_deref() != Some(env!("CARGO_PKG_VERSION"))
    });
    let web_mismatched = web.as_ref().is_some_and(|owner| {
        !owner.matches_installation(&options.runtime, options.dev_web_ui.as_deref())
    });
    if changed || host_mismatched || web_mismatched {
        web_service::stop(options, expected_runtime)?;
    }
    if host_mismatched {
        println!("codexhost: switching Host to this version and installation");
        host_service::run(&options.host_arguments("restart"))?;
    }
    Ok(())
}

fn ensure_current(
    options: &Options,
    settings: &[String],
    update_recovery: bool,
) -> Result<(), Box<dyn Error>> {
    let _guard = host_service::lifecycle_lock(&options.data, "web-service-lifecycle.lock")?;
    crate::service_update::ensure_start_allowed(&options.data)?;
    if update_recovery {
        validate_installation(options)?;
    }
    let changed = if !settings.is_empty() {
        let mut command = Command::new(&options.node);
        host_service::clean(&mut command);
        let status = command
            .arg(node_entrypoint_path(&options.runtime))
            .arg("--save-service-options")
            .arg("--ch-data")
            .arg(&options.data)
            .args(settings)
            .stderr(Stdio::inherit())
            .status()?;
        match status.code() {
            Some(0) => false,
            Some(42) => true,
            _ => return Err("Web settings were not saved".into()),
        }
    } else {
        false
    };
    // Update recovery acts on behalf of the Updater: its orphan handling must
    // be scoped to this installation's runtime, or it could stop an orphan
    // from another installation that stop-for-update deliberately left alone.
    let expected_runtime = update_recovery.then_some(options.runtime.as_path());
    replace_outdated(options, changed, expected_runtime)?;
    web_service::ensure(options, expected_runtime)
}

fn web_browser_url(login_url: &str, connect_devices: bool) -> String {
    if connect_devices {
        format!("{login_url}#connect-devices")
    } else {
        login_url.to_owned()
    }
}

fn open_web(
    options: &Options,
    settings: &[String],
    update_recovery: bool,
    connect_devices: bool,
) -> Result<(), Box<dyn Error>> {
    // Update recovery threads through so orphan cleanup is scoped to this
    // installation's runtime; device connection stays closed on this entry.
    open_web_with(
        options,
        settings,
        update_recovery,
        connect_devices,
        &ensure_current,
    )
}

type EnsureFn<'a> = dyn Fn(&Options, &[String], bool) -> Result<(), Box<dyn Error>> + 'a;

fn open_web_with(
    options: &Options,
    settings: &[String],
    update_recovery: bool,
    connect_devices: bool,
    ensure: &EnsureFn<'_>,
) -> Result<(), Box<dyn Error>> {
    ensure(options, settings, update_recovery)?;
    let ready =
        web_service::owner(&options.data)?.ok_or("Web exited before its address could be read")?;
    println!("codexhost web: {}", ready.access.login_url);
    if let Ok(mut announced) = WEB_ANNOUNCED.lock() {
        *announced = true;
    }
    println!("Web is running in the background; use `codexhost stop` to stop it");
    if graphical_session() {
        if !update_recovery {
            ensure_persistent_tray(&options.data);
        }
        codexhost_platform::open_external_url(&web_browser_url(
            &ready.access.login_url,
            connect_devices,
        ))?;
    } else {
        println!("Use `codexhost web pair` to get a remote URL and access token.");
        if !update_recovery && is_interactive_tty() {
            let language = pair_language(None);
            let mut stdin = io::stdin().lock();
            let mut stdout = io::stdout();
            if prompt_headless_pair_wizard(&mut stdin, &mut stdout, language)? {
                drop(stdin);
                return pair_web(options, &[]);
            }
        }
    }
    Ok(())
}

pub fn graphical_session() -> bool {
    env::var_os("SSH_CONNECTION").is_none()
        && env::var_os("SSH_TTY").is_none()
        && (!cfg!(target_os = "linux")
            || env::var_os("DISPLAY").is_some_and(|value| !value.is_empty())
            || env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty()))
}

fn should_ensure_persistent_tray(
    supported_platform: bool,
    graphical: bool,
    shell_available: bool,
    update_recovery: bool,
) -> bool {
    supported_platform && graphical && shell_available && !update_recovery
}

/// Best-effort background launch of the silent resident tray on macOS/Windows
/// graphical sessions. Failures degrade silently without interrupting the
/// primary launch command.
pub fn ensure_persistent_tray(data: &Path) {
    if !should_ensure_persistent_tray(
        cfg!(any(target_os = "macos", target_os = "windows")),
        graphical_session(),
        true,
        false,
    ) {
        return;
    }
    let Ok(installed) = InstalledResources::from_current_executable() else {
        return;
    };
    let Some(shell) = installed.desktop_shell.as_deref() else {
        return;
    };
    if crate::service_update::ensure_start_allowed(data).is_err() {
        return;
    }
    if let Err(error) = desktop_shell::ensure_tray(shell, data) {
        eprintln!("codexhost: could not start persistent tray: {error}");
    }
}

pub fn ensure_persistent_tray_default() {
    if let Some(data) = data_directory() {
        ensure_persistent_tray(&data);
    }
}

pub fn open_for_launch(options: &LaunchOptions, open_browser: bool) -> Result<(), Box<dyn Error>> {
    let resolved = resolve_options(
        options.node.clone(),
        options.host_runtime.clone(),
        options.web_runtime.clone(),
        None,
        options.node.clone(),
    )?;
    if open_browser {
        open_web(&resolved, &[], options.update_recovery, false)
    } else {
        ensure_current(&resolved, &[], options.update_recovery)
    }
}

fn select_app_shell(
    shell: Option<&Path>,
    onboarding: bool,
    graphical: bool,
) -> Result<Option<&Path>, &'static str> {
    if !graphical {
        if onboarding {
            return Err("Desktop shell onboarding requires a graphical session");
        }
        return Ok(None);
    }
    if onboarding && shell.is_none() {
        return Err("The codexhost desktop shell is required for onboarding");
    }
    Ok(shell)
}

pub fn open_app(shell: Option<&Path>, onboarding: bool) -> Result<(), Box<dyn Error>> {
    let Some(shell) = select_app_shell(shell, onboarding, graphical_session())? else {
        return open_for_launch(&crate::default_launch_options(), true);
    };
    let data = data_directory().ok_or("User data directory is unavailable")?;
    if onboarding {
        crate::service_update::ensure_start_allowed(&data)?;
    } else {
        open_for_launch(&crate::default_launch_options(), false)?;
    }
    desktop_shell::spawn(shell, &data, onboarding)
}

// LaunchServices may reparent Desktop, so its bridge cannot rely on Updater ancestry.
pub fn prepare_host_for_update(
    options: &LaunchOptions,
    desktop_root: Option<&Path>,
) -> Result<(), Box<dyn Error>> {
    let resolved = resolve_options(
        options.node.clone(),
        options.host_runtime.clone(),
        options.web_runtime.clone(),
        desktop_root,
        options.node.clone(),
    )?;
    let _guard = host_service::lifecycle_lock(&resolved.data, "web-service-lifecycle.lock")?;
    validate_installation(&resolved)?;
    host_service::run(&resolved.host_arguments("ensure"))
}

fn record_failure(error: &dyn std::fmt::Display) {
    if let Some(data) = data_directory() {
        let _ = fs::create_dir_all(&data);
        let _ = host_service::publish_status(&data.join(web_service::FAILURE), &error.to_string());
    }
}

pub fn start_for_launch(options: &LaunchOptions, desktop_root: Option<&Path>) {
    let prepare = || -> Result<Options, Box<dyn Error>> {
        let resolved = resolve_options(
            options.node.clone(),
            options.host_runtime.clone(),
            options.web_runtime.clone(),
            desktop_root,
            options.node.clone(),
        )?;
        let _guard = host_service::lifecycle_lock(&resolved.data, "web-service-lifecycle.lock")?;
        crate::service_update::ensure_start_allowed(&resolved.data)?;
        // Update recovery acts on behalf of the Updater: its orphan handling
        // must be scoped to this installation's runtime on every branch that
        // may stop a Web, or it could terminate an orphan that stop-for-update
        // deliberately left alone.
        let expected_runtime = options
            .update_recovery
            .then_some(resolved.runtime.as_path());
        replace_outdated(&resolved, false, expected_runtime)?;
        Ok(resolved)
    };
    let resolved = match prepare() {
        Ok(options) => options,
        Err(error) => {
            record_failure(&error);
            return;
        }
    };
    let update_recovery = options.update_recovery;
    let startup = thread::spawn(move || {
        let start = || -> Result<(), Box<dyn Error>> {
            let _guard =
                host_service::lifecycle_lock(&resolved.data, "web-service-lifecycle.lock")?;
            crate::service_update::ensure_start_allowed(&resolved.data)?;
            let expected_runtime = update_recovery.then_some(resolved.runtime.as_path());
            web_service::ensure(&resolved, expected_runtime)
        };
        if let Err(error) = start() {
            record_failure(&error);
        }
    });
    if let Ok(mut slot) = WEB_STARTUP.lock() {
        *slot = Some(startup);
    }
}

fn validate_web_and_host_installation(options: &Options) -> Result<(), Box<dyn Error>> {
    if let Some((runtime, _)) = host_service::current_runtime(&options.data) {
        let runtime = runtime
            .canonicalize()
            .map_err(|error| format!("Host: canonicalizing runtime failed: {error}"))?;
        let expected = options
            .host_runtime
            .canonicalize()
            .map_err(|error| format!("Host: canonicalizing host runtime failed: {error}"))?;
        if runtime != expected {
            return Err("The running Host belongs to a different installation".into());
        }
    }
    if let Some(owner) = web_service::owner(&options.data)? {
        let runtime = owner
            .runtime
            .canonicalize()
            .map_err(|error| format!("Web: canonicalizing running Web runtime failed: {error}"))?;
        let expected = options.runtime.canonicalize().map_err(|error| {
            format!("Web: canonicalizing configured Web runtime failed: {error}")
        })?;
        if runtime != expected {
            return Err("The running Web belongs to a different installation".into());
        }
    }
    Ok(())
}

fn validate_installation(options: &Options) -> Result<(), Box<dyn Error>> {
    validate_web_and_host_installation(options)?;
    desktop_attachment::running_for_update(&options.data)
        .map_err(|error| format!("Desktop ownership check failed: {error}"))?;
    Ok(())
}

fn stop_for_update(options: &Options) -> Result<(), Box<dyn Error>> {
    validate_installation(options)?;
    desktop_shell::stop(&options.data)
        .map_err(|error| format!("stopping desktop shell failed: {error}"))?;
    // Stop Desktop before taking web-service-lifecycle.lock: the Launcher joins its
    // background Web startup thread before exiting, and that thread waits on the same lock.
    desktop_attachment::stop_managed(&options.data)
        .map_err(|error| format!("stopping Desktop failed: {error}"))?;
    let _guard = host_service::lifecycle_lock(&options.data, "web-service-lifecycle.lock")?;
    validate_web_and_host_installation(options)?;
    // The orphan cleanup must apply the installation check to the record it
    // actually cleans: validate_installation only inspects the live owner
    // record, so a Web from another installation sharing this data directory
    // would otherwise be terminated here.
    web_service::stop(options, Some(&options.runtime))
        .map_err(|error| format!("stopping Web failed: {error}"))?;
    if host_service::current_runtime(&options.data).is_some() {
        host_service::run(&options.host_arguments("stop"))
            .map_err(|error| format!("stopping Host failed: {error}"))?;
    }
    Ok(())
}

fn stop_all(options: &Options) -> Result<(), Box<dyn Error>> {
    #[cfg(not(target_os = "windows"))]
    let home = PathBuf::from(env::var_os("HOME").ok_or("HOME is unavailable")?);
    let mut failures = Vec::new();
    let mut running = false;
    match desktop_shell::stop(&options.data) {
        Ok(stopped) => running |= stopped,
        Err(error) => failures.push(format!("Desktop shell: {error}")),
    }
    match desktop_attachment::stop_managed(&options.data) {
        Ok(stopped) => running |= stopped,
        Err(error) => failures.push(format!("GUI: {error}")),
    }
    let web_lock = host_service::lifecycle_lock(&options.data, "web-service-lifecycle.lock");
    let web = match &web_lock {
        Ok(_) => web_service::stop(options, None),
        Err(error) => Err(error.to_string().into()),
    };
    match web {
        Ok(stopped) => running |= stopped,
        Err(error) => failures.push(format!("Web: {error}")),
    }
    let host_running = host_service::current_runtime(&options.data).is_some();
    running |= host_running;
    if host_running && let Err(error) = host_service::run(&options.host_arguments("stop")) {
        failures.push(format!("Host: {error}"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        if home.join(".codexhost/remote/manifest.json").is_file() {
            let remote = || -> Result<bool, Box<dyn Error>> {
                let output = Command::new(&options.host_node)
                    .arg(node_entrypoint_path(&options.host_runtime))
                    .args(["--codexhost-remote", "stop"])
                    .output()?;
                if !output.status.success() {
                    return Err(format!(
                        "stop failed ({}): {}",
                        output.status,
                        String::from_utf8_lossy(&output.stderr)
                    )
                    .into());
                }
                #[derive(serde::Deserialize)]
                struct Stopped {
                    changed: bool,
                }
                Ok(serde_json::from_slice::<Stopped>(&output.stdout)?.changed)
            };
            match remote() {
                Ok(true) => {
                    running = true;
                    println!(
                        "Remote service stopped; reconnect from the other computer to restore it"
                    );
                }
                Ok(false) => {}
                Err(error) => failures.push(format!("Remote: {error}")),
            }
        }
        #[cfg(target_os = "macos")]
        match crate::native_harness_broker::stop_installed_brokers(
            &home,
            &options.host_node,
            &options.host_runtime,
        ) {
            Ok(stopped) => running |= stopped,
            Err(error) => failures.push(format!("Broker: {error}")),
        }
    }
    let installed = InstalledResources::from_current_executable()?;
    match console::stop(&console::console_command_for(
        &options.node,
        &options.host_runtime,
        &installed.console_server,
    )) {
        Ok(stopped) => running |= stopped,
        Err(error) => failures.push(format!("Console: {error}")),
    }
    if !failures.is_empty() {
        return Err(failures.join("\n").into());
    }
    println!(
        "{}",
        if running {
            "codexhost services stopped"
        } else {
            "No codexhost services are running"
        }
    );
    Ok(())
}

pub fn run(action: &str, arguments: &[String]) -> Result<(), Box<dyn Error>> {
    if action == "status" {
        if !arguments.is_empty() {
            return Err("status accepts no arguments".into());
        }
        let data = data_directory().ok_or("User data directory is unavailable")?;
        match host_service::current_runtime(&data) {
            Some((_, version)) => println!(
                "Host: running; version {}",
                version.as_deref().unwrap_or("unknown")
            ),
            None => println!("Host: stopped"),
        }
        match web_service::owner(&data)? {
            Some(owner) => {
                // A failed presence query is not an exit: report the status as
                // unknown instead of showing a live Web as stopped.
                let state = match owner.web_running() {
                    Ok(true) => "running".to_string(),
                    Ok(false) => "stopped".to_string(),
                    Err(error) => format!("status unknown ({error})"),
                };
                println!(
                    "Web: {state}; version {}; {}",
                    owner.version, owner.access.address
                );
            }
            None => println!("Web: stopped"),
        }
        match fs::read_to_string(data.join(web_service::FAILURE)) {
            Ok(reason) => println!("Web last failure: {reason}"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        println!("Autostart: {}", crate::autostart::status_line());
        return Ok(());
    }
    let pairing_args = if action == "web" {
        extract_web_subcommand_args(arguments, &["pair", "--pair"])
    } else {
        None
    };
    let pairing = pairing_args.is_some();
    let ssh_handshake_args = if action == "web" && !pairing {
        extract_web_subcommand_args(arguments, &["ssh-handshake"])
    } else {
        None
    };
    let ssh_handshake = ssh_handshake_args.is_some();
    let arguments = pairing_args
        .as_deref()
        .or(ssh_handshake_args.as_deref())
        .unwrap_or(arguments);
    let mut node = None;
    let mut host = None;
    let mut web = None;
    let mut data = None;
    let mut settings = Vec::new();
    let mut background = false;
    let mut connect_devices = false;
    let mut update_recovery = false;
    let mut pairing_options = Vec::new();
    let mut pair_has_relay = false;
    let mut pair_has_lan = false;
    let mut pair_has_public_url = false;
    let mut pair_has_trusted_proxy = false;
    let mut arguments = arguments.iter();
    while let Some(option) = arguments.next() {
        if pairing {
            match option.as_str() {
                "--json" | "--yes" | "--non-interactive" => {
                    pairing_options.push(option.clone());
                    continue;
                }
                "--lan" => {
                    pair_has_lan = true;
                    pairing_options.push(option.clone());
                    continue;
                }
                "--relay" => {
                    let host = arguments
                        .next()
                        .filter(|value| !value.starts_with("--"))
                        .ok_or("--relay requires a control hostname")?;
                    pair_has_relay = true;
                    pairing_options.extend([option.clone(), host.clone()]);
                    continue;
                }
                "--public-url" => {
                    let url = arguments
                        .next()
                        .filter(|value| !value.starts_with("--"))
                        .ok_or("--public-url requires a URL")?;
                    pair_has_public_url = true;
                    pairing_options.extend([option.clone(), url.clone()]);
                    continue;
                }
                "--trusted-proxy" => {
                    let proxy = arguments
                        .next()
                        .filter(|value| !value.starts_with("--"))
                        .ok_or("--trusted-proxy requires an IP address list")?;
                    pair_has_trusted_proxy = true;
                    pairing_options.extend([option.clone(), proxy.clone()]);
                    continue;
                }
                "--lang" => {
                    let lang = arguments
                        .next()
                        .filter(|value| !value.starts_with("--"))
                        .ok_or("--lang requires zh, en or es")?;
                    let normalized = lang.to_ascii_lowercase();
                    if !matches!(normalized.as_str(), "zh" | "en" | "es") {
                        return Err("--lang must be zh, en or es".into());
                    }
                    pairing_options.extend([option.clone(), normalized]);
                    continue;
                }
                "--node" | "--host-runtime" | "--web-runtime" | "--data" => {}
                _ => return Err(format!("Unknown web pair option: {option}").into()),
            }
        }
        if ssh_handshake {
            match option.as_str() {
                "--json" => continue,
                "--data" => {
                    let value = arguments
                        .next()
                        .filter(|value| !value.is_empty())
                        .ok_or("--data requires a directory path")?;
                    let path = PathBuf::from(value);
                    data = Some(if path.is_absolute() {
                        path
                    } else {
                        env::current_dir()?.join(path)
                    });
                    continue;
                }
                "--node" | "--host-runtime" | "--web-runtime" => {}
                _ => return Err(format!("Unknown web ssh-handshake option: {option}").into()),
            }
        }
        if option == "--background" && action == "web" {
            background = true;
            continue;
        }
        if option == "--connect-devices" && action == "web" {
            connect_devices = true;
            continue;
        }
        if option == "--update-recovery" && action == "web" {
            update_recovery = true;
            continue;
        }
        let value = arguments
            .next()
            .ok_or_else(|| format!("{option} requires a value"))?;
        let path = PathBuf::from(value);
        if matches!(
            option.as_str(),
            "--node" | "--host-runtime" | "--web-runtime" | "--data"
        ) && !path.is_absolute()
        {
            return Err(format!("{option} must be absolute").into());
        }
        match option.as_str() {
            "--node" => node = Some(path),
            "--host-runtime" => host = Some(path),
            "--web-runtime" => web = Some(path),
            "--data" if action == "stop-for-update" || action == "web" => data = Some(path),
            "--host" | "--port" | "--public-url" | "--trusted-proxy" | "--relay"
                if action == "web" =>
            {
                settings.extend([option.clone(), value.clone()])
            }
            _ => return Err(format!("Unknown {action} option: {option}").into()),
        }
    }
    if update_recovery && !background {
        return Err("--update-recovery requires --background".into());
    }
    let desktop = if action == "web" {
        Some(crate::discover_desktop(None))
    } else {
        None
    };
    let desktop_root = desktop
        .as_ref()
        .and_then(|result| result.as_ref().ok())
        .map(|desktop| desktop.install_root.as_path());
    let mut options = resolve_options(node, host, web, desktop_root, None)?;
    if let Some(data) = data {
        options.data = data;
    }
    if pairing {
        let mode_count = usize::from(pair_has_relay)
            + usize::from(pair_has_lan)
            + usize::from(pair_has_public_url);
        if mode_count > 1 {
            return Err("--relay, --lan, and --public-url cannot be combined".into());
        }
        if pair_has_trusted_proxy && !pair_has_public_url {
            return Err("--trusted-proxy requires --public-url".into());
        }
        return pair_web(&options, &pairing_options);
    }
    if ssh_handshake {
        return crate::ssh_handshake::run(&options);
    }
    if action == "web" {
        crate::autostart::refresh();
        if background {
            let result = ensure_current(&options, &settings, update_recovery);
            if let Err(error) = &result {
                record_failure(error);
            }
            result
        } else {
            open_web(&options, &settings, update_recovery, connect_devices)
        }
    } else if action == "stop-for-update" {
        stop_for_update(&options)
    } else {
        stop_all(&options)
    }
}

fn extract_web_subcommand_args(arguments: &[String], names: &[&str]) -> Option<Vec<String>> {
    let mut index = 0;
    while index < arguments.len() {
        let argument = arguments[index].as_str();
        if names.contains(&argument) {
            let mut rest = Vec::with_capacity(arguments.len() - 1);
            rest.extend_from_slice(&arguments[..index]);
            rest.extend_from_slice(&arguments[index + 1..]);
            return Some(rest);
        }
        match argument {
            "--node" | "--host-runtime" | "--web-runtime" => {
                index += 2;
            }
            _ => return None,
        }
    }
    None
}

static LOGIN_URL_FILE_SEQ: AtomicU64 = AtomicU64::new(0);

struct LoginUrlFileGuard {
    path: PathBuf,
}

impl Drop for LoginUrlFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn write_login_url_file(data: &Path, login_url: &str) -> Result<LoginUrlFileGuard, Box<dyn Error>> {
    let launches = data.join("service-launches");
    fs::create_dir_all(&launches)?;
    let pid = std::process::id();
    for _ in 0..16 {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let seq = LOGIN_URL_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = launches.join(format!("pair-login-{pid}-{nonce}-{seq}.url"));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(mut file) => {
                let guard = LoginUrlFileGuard { path };
                file.write_all(login_url.as_bytes())?;
                file.flush()?;
                return Ok(guard);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    Err("Failed to create a unique pairing credential file".into())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PairLanguage {
    Chinese,
    English,
    Spanish,
}

fn pair_language_from(explicit: Option<&str>, candidates: &[Option<String>]) -> PairLanguage {
    let tag = explicit
        .into_iter()
        .chain(candidates.iter().flatten().map(String::as_str))
        .map(str::trim)
        .find(|tag| !tag.is_empty())
        .unwrap_or_default();
    match tag
        .split(['-', '_', '.'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "zh" => PairLanguage::Chinese,
        "es" => PairLanguage::Spanish,
        _ => PairLanguage::English,
    }
}

fn pair_language(explicit_lang: Option<&str>) -> PairLanguage {
    let candidates = [
        env::var("CODEXHOST_UI_LOCALE").ok(),
        env::var("LC_ALL").ok(),
        env::var("LC_MESSAGES").ok(),
        env::var("LANG").ok(),
    ];
    pair_language_from(explicit_lang, &candidates)
}

fn explicit_pair_lang(arguments: &[String]) -> Option<&str> {
    let mut iter = arguments.iter();
    while let Some(arg) = iter.next() {
        if arg == "--lang" {
            return iter.next().map(String::as_str);
        }
    }
    None
}

fn is_interactive_tty() -> bool {
    io::stdin().is_terminal()
        && io::stdout().is_terminal()
        && env::var("CI").ok().as_deref() != Some("true")
}

fn has_non_interactive_pair_flag(arguments: &[String]) -> bool {
    arguments
        .iter()
        .any(|arg| matches!(arg.as_str(), "--json" | "--non-interactive" | "--yes"))
}

fn prompt_headless_pair_wizard(
    input: &mut impl BufRead,
    output: &mut impl Write,
    language: PairLanguage,
) -> io::Result<bool> {
    if language == PairLanguage::Spanish {
        write!(
            output,
            "¿Iniciar ahora el asistente de vinculación remota? [S/n] "
        )?;
    } else if language == PairLanguage::Chinese {
        write!(output, "是否立即进入远程配对向导？[Y/n] ")?;
    } else {
        write!(output, "Launch the remote pairing wizard now? [Y/n] ")?;
    }
    output.flush()?;
    let mut line = String::new();
    let bytes = input.read_line(&mut line)?;
    if bytes == 0 {
        return Ok(false);
    }
    let answer = line.trim().to_ascii_lowercase();
    Ok(answer.is_empty()
        || answer == "y"
        || answer == "yes"
        || (language == PairLanguage::Spanish && matches!(answer.as_str(), "s" | "si" | "sí")))
}

#[derive(Debug, PartialEq, Eq)]
enum VersionMismatchAction {
    RestartWebOnly,
    RestartWebAndHost,
    ContinueRunning,
    Cancel,
}

fn prompt_version_mismatch_choice(
    input: &mut impl BufRead,
    output: &mut impl Write,
    language: PairLanguage,
    running_web_version: &str,
    host_mismatched: bool,
) -> io::Result<VersionMismatchAction> {
    let current = env!("CARGO_PKG_VERSION");
    if !host_mismatched {
        if language == PairLanguage::Spanish {
            writeln!(
                output,
                "\nLa versión de Web en segundo plano (v{running_web_version}) difiere de la instalada (v{current}). La versión del Host compartido coincide."
            )?;
            writeln!(
                output,
                "Reiniciar solo Web NO interrumpirá las tareas del Host."
            )?;
            writeln!(
                output,
                "  [1] Reiniciar Web con la versión instalada y vincular (predeterminado)"
            )?;
            writeln!(
                output,
                "  [2] Continuar la vinculación con la versión de Web en ejecución"
            )?;
            writeln!(output, "  [3] Cancelar")?;
            write!(output, "Elige una opción [1-3] (1 por defecto): ")?;
        } else if language == PairLanguage::Chinese {
            writeln!(
                output,
                "\n检测到运行中的后台 Web（v{running_web_version}）与当前安装（v{current}）不一致，但共享 Host 版本一致。"
            )?;
            writeln!(
                output,
                "仅重启 Web 至当前版本不会中断 Host 正在运行的任务。"
            )?;
            writeln!(output, "  [1] 重启 Web 至当前版本并配对（默认）")?;
            writeln!(output, "  [2] 使用当前运行中的 Web 继续配对")?;
            writeln!(output, "  [3] 取消")?;
            write!(output, "请选择 [1-3]（默认 1）: ")?;
        } else {
            writeln!(
                output,
                "\nThe running background Web (v{running_web_version}) differs from this installation (v{current}), while Shared Host matches."
            )?;
            writeln!(
                output,
                "Restarting Web to the current version will NOT interrupt running Host tasks."
            )?;
            writeln!(
                output,
                "  [1] Restart Web to current version and pair (default)"
            )?;
            writeln!(
                output,
                "  [2] Continue pairing with the currently running Web"
            )?;
            writeln!(output, "  [3] Cancel")?;
            write!(output, "Choose [1-3] (default 1): ")?;
        }
        output.flush()?;
        let mut line = String::new();
        if input.read_line(&mut line)? == 0 {
            return Ok(VersionMismatchAction::Cancel);
        }
        return Ok(match line.trim() {
            "" | "1" => VersionMismatchAction::RestartWebOnly,
            "2" => VersionMismatchAction::ContinueRunning,
            _ => VersionMismatchAction::Cancel,
        });
    }

    if language == PairLanguage::Spanish {
        writeln!(
            output,
            "\nAdvertencia: las versiones de Web (v{running_web_version}) y del Host compartido en ejecución difieren de la instalada (v{current})."
        )?;
        writeln!(
            output,
            "Cambiar de versión reiniciará el Host compartido e INTERRUMPIRÁ las tareas en curso."
        )?;
        writeln!(output, "  [1] Cancelar (predeterminado)")?;
        writeln!(
            output,
            "  [2] Continuar la vinculación con la versión de Web en ejecución"
        )?;
        writeln!(
            output,
            "  [3] Reiniciar Web y el Host compartido con la versión instalada (interrumpe las tareas en curso)"
        )?;
        write!(output, "Elige una opción [1-3] (1 por defecto): ")?;
    } else if language == PairLanguage::Chinese {
        writeln!(
            output,
            "\n警告：运行中的后台 Web（v{running_web_version}）和共享 Host 均与当前安装（v{current}）不一致。"
        )?;
        writeln!(
            output,
            "切换到当前版本需要重启共享 Host，将会中断当前正在运行的任务！"
        )?;
        writeln!(output, "  [1] 取消（默认）")?;
        writeln!(output, "  [2] 使用当前运行中的 Web 继续配对")?;
        writeln!(
            output,
            "  [3] 重启 Web 与共享 Host 至当前版本（将中断正在运行的任务）"
        )?;
        write!(output, "请选择 [1-3]（默认 1）: ")?;
    } else {
        writeln!(
            output,
            "\nWarning: Both the running Web (v{running_web_version}) and Shared Host differ from this installation (v{current})."
        )?;
        writeln!(
            output,
            "Switching to this version restarts Shared Host and WILL INTERRUPT currently running tasks."
        )?;
        writeln!(output, "  [1] Cancel (default)")?;
        writeln!(
            output,
            "  [2] Continue pairing with the currently running Web"
        )?;
        writeln!(
            output,
            "  [3] Restart Web and Shared Host to current version (interrupts running tasks)"
        )?;
        write!(output, "Choose [1-3] (default 1): ")?;
    }
    output.flush()?;
    let mut line = String::new();
    if input.read_line(&mut line)? == 0 {
        return Ok(VersionMismatchAction::Cancel);
    }
    match line.trim() {
        "2" => Ok(VersionMismatchAction::ContinueRunning),
        "3" => {
            if language == PairLanguage::Spanish {
                write!(
                    output,
                    "Confirma de nuevo: reiniciar el Host compartido interrumpirá todas las tareas en curso. Escribe 'yes' para continuar o pulsa Intro para cancelar: "
                )?;
            } else if language == PairLanguage::Chinese {
                write!(
                    output,
                    "二次确认：重启共享 Host 将中断所有正在运行的任务。输入 yes 确认切换，直接回车取消: "
                )?;
            } else {
                write!(
                    output,
                    "Confirm again: restarting Shared Host will interrupt all running tasks. Type 'yes' to continue, or press Enter to cancel: "
                )?;
            }
            output.flush()?;
            let mut confirm = String::new();
            if input.read_line(&mut confirm)? == 0 {
                return Ok(VersionMismatchAction::Cancel);
            }
            if confirm.trim().eq_ignore_ascii_case("yes") {
                Ok(VersionMismatchAction::RestartWebAndHost)
            } else {
                Ok(VersionMismatchAction::Cancel)
            }
        }
        _ => Ok(VersionMismatchAction::Cancel),
    }
}

fn is_host_mismatched(options: &Options) -> bool {
    host_service::current_runtime(&options.data).is_some_and(|(runtime, version)| {
        runtime != options.host_runtime || version.as_deref() != Some(env!("CARGO_PKG_VERSION"))
    })
}

fn pair_web(options: &Options, arguments: &[String]) -> Result<(), Box<dyn Error>> {
    // Always release web-service-lifecycle.lock before waiting for user input.
    let (mut login_url, running_web_version, web_mismatched, host_mismatched) = {
        let _guard = host_service::lifecycle_lock(&options.data, "web-service-lifecycle.lock")?;
        web_service::ensure(options, None)?;
        let owner = web_service::owner(&options.data)?
            .ok_or("Web exited before its address could be read")?;
        let web_mismatched =
            !owner.matches_installation(&options.runtime, options.dev_web_ui.as_deref());
        let host_mismatched = is_host_mismatched(options);
        (
            owner.access.login_url,
            owner.version,
            web_mismatched,
            host_mismatched,
        )
    };
    if web_mismatched {
        if !is_interactive_tty() || has_non_interactive_pair_flag(arguments) {
            return Err(
                "The running Web service uses a different version or installation. When it is safe to switch services, run `codexhost web --background` from this installation, then retry pairing."
                    .into(),
            );
        }
        let language = pair_language(explicit_pair_lang(arguments));
        let action = {
            let mut stdin = io::stdin().lock();
            let mut stdout = io::stdout();
            prompt_version_mismatch_choice(
                &mut stdin,
                &mut stdout,
                language,
                &running_web_version,
                host_mismatched,
            )?
        };
        match action {
            VersionMismatchAction::Cancel => return Ok(()),
            VersionMismatchAction::ContinueRunning => {}
            VersionMismatchAction::RestartWebOnly => {
                let _guard =
                    host_service::lifecycle_lock(&options.data, "web-service-lifecycle.lock")?;
                crate::service_update::ensure_start_allowed(&options.data)?;
                if is_host_mismatched(options) {
                    return Err(
                        "Shared Host changed while waiting for confirmation; retry pairing when ready."
                            .into(),
                    );
                }
                web_service::stop(options, None)?;
                web_service::ensure(options, None)?;
                let owner = web_service::owner(&options.data)?
                    .ok_or("Web exited before its address could be read")?;
                login_url = owner.access.login_url;
            }
            VersionMismatchAction::RestartWebAndHost => {
                let _guard =
                    host_service::lifecycle_lock(&options.data, "web-service-lifecycle.lock")?;
                crate::service_update::ensure_start_allowed(&options.data)?;
                replace_outdated(options, false, None)?;
                web_service::ensure(options, None)?;
                let owner = web_service::owner(&options.data)?
                    .ok_or("Web exited before its address could be read")?;
                login_url = owner.access.login_url;
            }
        }
    }
    let login_url_file = write_login_url_file(&options.data, &login_url)?;
    let mut command = Command::new(&options.node);
    host_service::clean(&mut command);
    if let Some(locale) = env::var_os("CODEXHOST_UI_LOCALE") {
        command.env("CODEXHOST_UI_LOCALE", locale);
    }
    let status = command
        .args(crate::NODE_RUNTIME_ARGS)
        .arg(node_entrypoint_path(&options.runtime))
        .arg("--pair")
        .arg("--login-url-file")
        .arg(&login_url_file.path)
        .args(arguments)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()?;
    drop(login_url_file);
    if !status.success() {
        return Err("Web pairing failed".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "windows")]
    use crate::NPM_NODE_PATH_ENV;
    #[cfg(target_os = "windows")]
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn finishing_without_output_waits_for_web_startup() {
        let (done, completed) = std::sync::mpsc::channel();
        *WEB_STARTUP.lock().unwrap() = Some(thread::spawn(move || {
            thread::sleep(std::time::Duration::from_millis(30));
            done.send(()).unwrap();
        }));
        finish_launch(false);
        completed
            .try_recv()
            .expect("startup completed before returning");
        assert!(WEB_STARTUP.lock().unwrap().is_none());
        assert!(
            !*WEB_ANNOUNCED.lock().unwrap(),
            "joining must not announce Web"
        );
    }

    #[test]
    fn open_web_recovery_forwards_update_recovery_without_device_connection() {
        let root = env::temp_dir().join(format!("codexhost-open-web-flags-{}", std::process::id()));
        let options = Options {
            node: root.clone(),
            host_node: root.clone(),
            runtime: root.clone(),
            host_runtime: root.clone(),
            data: root.clone(),
            ready: None,
            dev_web_ui: None,
        };
        let captured = Mutex::new(None);
        let ensure = |_: &Options, settings: &[String], update_recovery: bool| {
            *captured.lock().unwrap() = Some((settings.to_vec(), update_recovery));
            Ok(())
        };
        // Recovery launch: ensure must see update_recovery=true, and the
        // device-connection page must stay closed (connect_devices=false).
        let result = open_web_with(&options, &[], true, false, &ensure);
        assert_eq!(
            captured
                .lock()
                .unwrap()
                .as_ref()
                .map(|(s, r)| (s.as_slice(), *r)),
            Some((&[][..], true)),
            "ensure_current must receive update_recovery=true on the recovery path"
        );
        assert!(result.is_err());
        // Plain interactive launch keeps device connection opt-in.
        let ensure = |_: &Options, _: &[String], update_recovery: bool| {
            assert!(!update_recovery, "plain launch is not update recovery");
            Ok(())
        };
        assert!(open_web_with(&options, &[], false, true, &ensure).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn headless_app_uses_web_even_with_a_shell_and_rejects_onboarding() {
        let shell = Some(Path::new("codexhost-shell"));
        assert_eq!(select_app_shell(shell, false, false), Ok(None));
        assert_eq!(
            select_app_shell(shell, true, false),
            Err("Desktop shell onboarding requires a graphical session")
        );
        assert_eq!(select_app_shell(shell, false, true), Ok(shell));
    }

    #[test]
    fn persistent_tray_requires_supported_platform_graphical_session_shell_and_non_recovery() {
        assert!(should_ensure_persistent_tray(true, true, true, false));
        assert!(!should_ensure_persistent_tray(false, true, true, false));
        assert!(!should_ensure_persistent_tray(true, false, true, false));
        assert!(!should_ensure_persistent_tray(true, true, false, false));
        assert!(!should_ensure_persistent_tray(true, true, true, true));
    }

    #[test]
    fn web_browser_url_only_appends_the_requested_section() {
        let login = "http://127.0.0.1:4478/?token=fixture-secret";
        assert_eq!(web_browser_url(login, false), login);
        assert_eq!(
            web_browser_url(login, true),
            "http://127.0.0.1:4478/?token=fixture-secret#connect-devices"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn npm_node_is_shared_with_host_when_launch_options_omit_node() {
        const TEST: &str =
            "services::tests::npm_node_is_shared_with_host_when_launch_options_omit_node";
        if let Some(npm_node) = env::var_os("CODEXHOST_NPM_NODE_TEST") {
            let npm_node = PathBuf::from(npm_node);
            let options = resolve_options(None, None, None, None, None).unwrap();
            assert_eq!(options.node, npm_node);
            assert_eq!(options.host_node, npm_node);

            let explicit = PathBuf::from(r"C:\explicit\node.exe");
            let explicit_options =
                resolve_options(Some(explicit.clone()), None, None, None, None).unwrap();
            assert_eq!(explicit_options.node, explicit);
            assert_eq!(explicit_options.host_node, explicit);
            return;
        }

        let root = env::temp_dir().join(format!(
            "codexhost-service-npm-node-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let npm_node = root.join("node.exe");
        fs::write(&npm_node, "fixture").unwrap();
        let status = Command::new(env::current_exe().unwrap())
            .args(["--exact", TEST])
            .env("CODEXHOST_NPM_NODE_TEST", &npm_node)
            .env(NPM_NODE_PATH_ENV, &npm_node)
            .status()
            .unwrap();
        fs::remove_dir_all(root).unwrap();
        assert!(status.success());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn web_uses_its_node_while_host_matches_the_gui_node_selection() {
        let root = env::temp_dir().join(format!("codexhost-service-nodes-{}", std::process::id()));
        let desktop_node = root.join("Contents/Resources/cua_node/bin/node");
        fs::create_dir_all(desktop_node.parent().unwrap()).unwrap();
        fs::write(&desktop_node, "fixture").unwrap();
        let web_node = root.join("npm-node");
        fs::write(&web_node, "fixture").unwrap();
        let options =
            resolve_options(Some(web_node.clone()), None, None, Some(&root), None).unwrap();
        assert_eq!(options.node, web_node);
        assert_eq!(options.host_node, desktop_node);
        assert_eq!(
            options.host_node,
            crate::select_host_node(None, Some(&root), web_node.clone())
        );
        assert_eq!(
            options.host_arguments("ensure")[2],
            desktop_node.to_string_lossy()
        );
        let without_desktop =
            resolve_options(Some(web_node.clone()), None, None, None, None).unwrap();
        assert_eq!(without_desktop.host_node, web_node);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn login_url_file_is_private_and_removed_on_drop() {
        let root = env::temp_dir().join(format!("codexhost-login-url-file-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path = {
            let guard =
                write_login_url_file(&root, "http://127.0.0.1:4501/?token=secret-value").unwrap();
            assert_eq!(
                fs::read_to_string(&guard.path).unwrap(),
                "http://127.0.0.1:4501/?token=secret-value"
            );
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&guard.path).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600);
            }
            guard.path.clone()
        };
        assert!(!path.exists(), "credential file must be removed on drop");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn locale_detection_prefers_explicit_and_ui_locale() {
        use PairLanguage::*;
        let zh = Some("zh_CN.UTF-8".into());
        let en = Some("en_US.UTF-8".into());
        assert_eq!(pair_language_from(Some("zh"), &[en.clone()]), Chinese);
        assert_eq!(pair_language_from(Some("en"), &[zh.clone()]), English);
        assert_eq!(pair_language_from(Some("es"), &[zh.clone()]), Spanish);
        assert_eq!(
            pair_language_from(None, &[Some("zh-CN".into()), en.clone()]),
            Chinese
        );
        assert_eq!(
            pair_language_from(None, &[None, Some("".into()), Some("zh_TW.UTF-8".into())]),
            Chinese
        );
        assert_eq!(
            pair_language_from(None, &[Some("es_NI.UTF-8".into()), en.clone()]),
            Spanish
        );
        assert_eq!(pair_language_from(None, &[en, zh]), English);
        assert_eq!(pair_language_from(None, &[None, None, None, None]), English);
    }

    #[test]
    fn headless_pair_prompt_defaults_to_yes_and_handles_no_or_eof() {
        let mut es = Vec::new();
        assert!(
            prompt_headless_pair_wizard(
                &mut io::Cursor::new(b"s\n"),
                &mut es,
                PairLanguage::Spanish
            )
            .unwrap()
        );
        assert!(String::from_utf8(es).unwrap().contains("[S/n]"));
        let mut out = Vec::new();
        assert!(
            prompt_headless_pair_wizard(
                &mut io::Cursor::new(b"\n"),
                &mut out,
                PairLanguage::Chinese
            )
            .unwrap()
        );
        assert!(String::from_utf8(out).unwrap().contains("[Y/n]"));

        let mut out = Vec::new();
        assert!(
            !prompt_headless_pair_wizard(
                &mut io::Cursor::new(b"n\n"),
                &mut out,
                PairLanguage::English
            )
            .unwrap()
        );
        assert!(String::from_utf8(out).unwrap().contains("[Y/n]"));

        let mut out = Vec::new();
        assert!(
            !prompt_headless_pair_wizard(
                &mut io::Cursor::new(b""),
                &mut out,
                PairLanguage::English
            )
            .unwrap()
        );
    }

    #[test]
    fn extract_web_subcommand_args_handles_direct_and_npm_injected_options() {
        let direct = ["ssh-handshake", "--data", "/srv/data", "--json"].map(String::from);
        assert_eq!(
            extract_web_subcommand_args(&direct, &["ssh-handshake"]),
            Some(["--data", "/srv/data", "--json"].map(String::from).to_vec())
        );

        let wrapped = [
            "--node",
            "/usr/bin/node",
            "--host-runtime",
            "/opt/host.mjs",
            "--web-runtime",
            "/opt/web.mjs",
            "ssh-handshake",
            "--json",
        ]
        .map(String::from);
        assert_eq!(
            extract_web_subcommand_args(&wrapped, &["ssh-handshake"]),
            Some(
                [
                    "--node",
                    "/usr/bin/node",
                    "--host-runtime",
                    "/opt/host.mjs",
                    "--web-runtime",
                    "/opt/web.mjs",
                    "--json",
                ]
                .map(String::from)
                .to_vec()
            )
        );

        for action in ["pair", "--pair"] {
            let wrapped_pair = [
                "--node",
                "/usr/bin/node",
                "--host-runtime",
                "/opt/host.mjs",
                "--web-runtime",
                "/opt/web.mjs",
                action,
            ]
            .map(String::from);
            assert_eq!(
                extract_web_subcommand_args(&wrapped_pair, &["pair", "--pair"]),
                Some(
                    [
                        "--node",
                        "/usr/bin/node",
                        "--host-runtime",
                        "/opt/host.mjs",
                        "--web-runtime",
                        "/opt/web.mjs",
                    ]
                    .map(String::from)
                    .to_vec()
                )
            );
        }

        let value_collision = ["--node", "ssh-handshake"].map(String::from);
        assert_eq!(
            extract_web_subcommand_args(&value_collision, &["ssh-handshake"]),
            None
        );

        let pair_value_collision = ["--node", "pair"].map(String::from);
        assert_eq!(
            extract_web_subcommand_args(&pair_value_collision, &["pair", "--pair"]),
            None
        );
    }

    #[test]
    fn version_mismatch_prompt_distinguishes_web_only_and_host_mismatch() {
        // Web-only mismatch defaults to restarting Web only (without interrupting Host).
        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"\n"),
                &mut out,
                PairLanguage::Chinese,
                "0.1.0",
                false
            )
            .unwrap(),
            VersionMismatchAction::RestartWebOnly
        );
        assert!(String::from_utf8(out).unwrap().contains("不会中断"));

        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"2\n"),
                &mut out,
                PairLanguage::English,
                "0.1.0",
                false
            )
            .unwrap(),
            VersionMismatchAction::ContinueRunning
        );

        // Host mismatch defaults to Cancel and requires explicit 'yes' second confirmation for [3].
        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"\n"),
                &mut out,
                PairLanguage::Chinese,
                "0.1.0",
                true
            )
            .unwrap(),
            VersionMismatchAction::Cancel
        );
        assert!(String::from_utf8(out).unwrap().contains("中断"));

        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"3\n\n"),
                &mut out,
                PairLanguage::English,
                "0.1.0",
                true
            )
            .unwrap(),
            VersionMismatchAction::Cancel
        );

        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"3\nyes\n"),
                &mut out,
                PairLanguage::English,
                "0.1.0",
                true
            )
            .unwrap(),
            VersionMismatchAction::RestartWebAndHost
        );
    }
}
