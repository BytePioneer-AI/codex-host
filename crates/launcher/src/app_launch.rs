//! Opening the codexhost desktop shell: `codexhost app`, foreground launches
//! from `codexhost`, and the resident tray.
use std::error::Error;
use std::path::Path;

use crate::desktop_shell::{self, ShellLaunch};
use crate::installation_layout::InstalledResources;
use crate::runtime_delivery::{self, ResolvedShell, RuntimeDemand};
use crate::services::{graphical_session, open_for_launch};
use crate::startup_record::{self, StartupOutcome, data_directory};

const APP_USAGE: &str =
    "usage: codexhost app [--onboarding | --tray | --install-runtime [--force]]";

#[derive(Debug, PartialEq, Eq)]
enum AppCommand {
    Main,
    Onboarding,
    Tray,
    UpdateRecovery,
    InstallRuntime { force: bool },
}

fn parse_app_command(arguments: &[String]) -> Result<AppCommand, &'static str> {
    match arguments {
        [] => Ok(AppCommand::Main),
        [flag] if flag == "--onboarding" => Ok(AppCommand::Onboarding),
        [flag] if flag == "--tray" => Ok(AppCommand::Tray),
        [flag] if flag == "--update-recovery" => Ok(AppCommand::UpdateRecovery),
        [flag] if flag == "--install-runtime" => Ok(AppCommand::InstallRuntime { force: false }),
        [flag, force] if flag == "--install-runtime" && force == "--force" => {
            Ok(AppCommand::InstallRuntime { force: true })
        }
        _ => Err(APP_USAGE),
    }
}

/// `codexhost app [--onboarding | --tray | --install-runtime [--force] | --update-recovery]`.
pub fn run(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let onboarding = match parse_app_command(arguments)? {
        AppCommand::Main => false,
        AppCommand::Onboarding => true,
        AppCommand::Tray => return launch_tray(),
        AppCommand::UpdateRecovery => return relaunch_for_update(),
        AppCommand::InstallRuntime { force } => return runtime_delivery::install_command(force),
    };
    crate::shortcut::maybe_prompt_on_first_run();
    crate::autostart::refresh();
    crate::start_launch_console(&crate::default_launch_options());
    launch_app(&InstalledResources::from_current_executable()?, onboarding)
}

/// Silent tray launch (`codexhost app --tray`) using an already installed or
/// cached runtime only. Never triggers a background runtime download or browser
/// fallback.
fn launch_tray() -> Result<(), Box<dyn Error>> {
    let installed = InstalledResources::from_current_executable()?;
    let data = data_directory().ok_or("User data directory is unavailable")?;
    launch_tray_with(
        graphical_session(),
        || runtime_delivery::desktop_shell(&installed, &data, RuntimeDemand::Cached),
        || Ok(crate::service_update::ensure_start_allowed(&data)?),
        |shell| desktop_shell::ensure_tray(shell, &data),
    )
}

fn launch_tray_with(
    graphical: bool,
    resolve_cached_shell: impl FnOnce() -> Result<Option<ShellLaunch>, Box<dyn Error>>,
    ensure_start_allowed: impl FnOnce() -> Result<(), Box<dyn Error>>,
    start_tray: impl FnOnce(&ShellLaunch) -> Result<(), Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    if !graphical {
        return Err("Desktop shell tray mode requires a graphical session".into());
    }
    let shell = resolve_cached_shell()?.ok_or(
        "No installed or cached desktop shell runtime is available for tray mode; run `codexhost app` or `codexhost app --install-runtime` first",
    )?;
    ensure_start_allowed()?;
    start_tray(&shell)
}

/// Supervised relaunch from the Updater. An npm upgrade that keeps the runtime
/// version reuses the cache; a new runtime version is installed first.
fn relaunch_for_update() -> Result<(), Box<dyn Error>> {
    let installed = InstalledResources::from_current_executable()?;
    let data = data_directory().ok_or("User data directory is unavailable")?;
    crate::service_update::ensure_start_allowed(&data)?;
    let shell = runtime_delivery::desktop_shell(&installed, &data, RuntimeDemand::Install)?
        .ok_or("Desktop Shell executable is missing from the installation")?;
    desktop_shell::spawn_for_update(&shell, &data)
}

pub fn launch_app(installed: &InstalledResources, onboarding: bool) -> Result<(), Box<dyn Error>> {
    open_app(installed, onboarding)?;
    if onboarding {
        startup_record::stage("Desktop Shell onboarding launched");
    }
    startup_record::finish(StartupOutcome::Ready, None);
    crate::console::show_for_launch(None);
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum AppSurface {
    Shell(ResolvedShell),
    Web,
    /// The desktop runtime could not be prepared; Web replaces the shell.
    WebFallback(String),
}

fn choose_surface(
    resolved: Option<Result<Option<ResolvedShell>, Box<dyn Error>>>,
    onboarding: bool,
    graphical: bool,
) -> Result<AppSurface, &'static str> {
    let shell = match resolved {
        Some(Err(error)) => return Ok(AppSurface::WebFallback(error.to_string())),
        Some(Ok(shell)) => shell,
        None => None,
    };
    if !graphical {
        if onboarding {
            return Err("Desktop shell onboarding requires a graphical session");
        }
        return Ok(AppSurface::Web);
    }
    match shell {
        Some(shell) => Ok(AppSurface::Shell(shell)),
        None if onboarding => Err("The codexhost desktop shell is required for onboarding"),
        None => Ok(AppSurface::Web),
    }
}

fn launch_shell_with_repair_and_fallback(
    resolved: ResolvedShell,
    onboarding: bool,
    mut spawn_shell: impl FnMut(&ShellLaunch, bool) -> Result<(), Box<dyn Error>>,
    repair_runtime: impl FnOnce() -> Result<Option<ShellLaunch>, Box<dyn Error>>,
    open_web_fallback: impl FnOnce() -> Result<(), Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    let first_error = match spawn_shell(&resolved.launch, onboarding) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    if onboarding {
        return Err(first_error);
    }
    if resolved.from_cache {
        eprintln!(
            "codexhost: cached desktop shell failed to start ({first_error}); attempting a one-time runtime repair"
        );
        match repair_runtime() {
            Ok(Some(repaired)) => match spawn_shell(&repaired, false) {
                Ok(()) => return Ok(()),
                Err(second_error) => {
                    eprintln!(
                        "codexhost: the desktop shell still failed to start after repair ({second_error}); opening Web in the browser instead"
                    );
                }
            },
            Ok(None) => {
                eprintln!(
                    "codexhost: the desktop shell failed to start ({first_error}); opening Web in the browser instead"
                );
            }
            Err(repair_error) => {
                eprintln!(
                    "codexhost: could not repair the desktop runtime ({repair_error}); opening Web in the browser instead"
                );
            }
        }
    } else {
        eprintln!(
            "codexhost: the desktop shell failed to start ({first_error}); opening Web in the browser instead"
        );
    }
    open_web_fallback()
}

fn open_app(installed: &InstalledResources, onboarding: bool) -> Result<(), Box<dyn Error>> {
    let graphical = graphical_session();
    let resolved = graphical.then(|| {
        let data = data_directory().ok_or("User data directory is unavailable")?;
        runtime_delivery::desktop_shell_with_origin(installed, &data, RuntimeDemand::Install)
    });
    let shell = match choose_surface(resolved, onboarding, graphical)? {
        AppSurface::Shell(shell) => shell,
        AppSurface::Web => return open_for_launch(&crate::default_launch_options(), true),
        AppSurface::WebFallback(reason) => {
            eprintln!(
                "codexhost: the desktop shell is unavailable ({reason}); opening Web in the browser instead"
            );
            return open_for_launch(&crate::default_launch_options(), true);
        }
    };
    let data = data_directory().ok_or("User data directory is unavailable")?;
    if onboarding {
        crate::service_update::ensure_start_allowed(&data)?;
    } else {
        open_for_launch(&crate::default_launch_options(), false)?;
    }
    launch_shell_with_repair_and_fallback(
        shell,
        onboarding,
        |launch, is_onboarding| desktop_shell::spawn(launch, &data, is_onboarding),
        || runtime_delivery::repair_desktop_shell(installed, &data),
        || open_for_launch(&crate::default_launch_options(), true),
    )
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
/// graphical sessions. It uses an installed runtime only and never downloads.
/// Failures degrade silently without interrupting the primary launch command.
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
    let Ok(Some(shell)) = runtime_delivery::desktop_shell(&installed, data, RuntimeDemand::Cached)
    else {
        return;
    };
    if crate::service_update::ensure_start_allowed(data).is_err() {
        return;
    }
    if let Err(error) = desktop_shell::ensure_tray(&shell, data) {
        eprintln!("codexhost: could not start persistent tray: {error}");
    }
}

pub fn ensure_persistent_tray_default() {
    if let Some(data) = data_directory() {
        ensure_persistent_tray(&data);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    #[test]
    fn parses_app_arguments_including_tray_mode() {
        assert_eq!(parse_app_command(&args(&[])), Ok(AppCommand::Main));
        assert_eq!(
            parse_app_command(&args(&["--onboarding"])),
            Ok(AppCommand::Onboarding)
        );
        assert_eq!(parse_app_command(&args(&["--tray"])), Ok(AppCommand::Tray));
        assert_eq!(
            parse_app_command(&args(&["--update-recovery"])),
            Ok(AppCommand::UpdateRecovery)
        );
        assert_eq!(
            parse_app_command(&args(&["--install-runtime"])),
            Ok(AppCommand::InstallRuntime { force: false })
        );
        assert_eq!(
            parse_app_command(&args(&["--install-runtime", "--force"])),
            Ok(AppCommand::InstallRuntime { force: true })
        );
        assert_eq!(
            parse_app_command(&args(&["--tray", "--onboarding"])),
            Err(APP_USAGE)
        );
        assert_eq!(parse_app_command(&args(&["--unknown"])), Err(APP_USAGE));
    }

    #[test]
    fn tray_launch_uses_cached_runtime_only_and_fails_clearly_when_unavailable() {
        let shell = ShellLaunch::bundled("codexhost-shell".into());

        // Headless session fails before resolving or starting tray
        let resolved = Cell::new(false);
        let started = Cell::new(false);
        let err = launch_tray_with(
            false,
            || {
                resolved.set(true);
                Ok(Some(shell.clone()))
            },
            || Ok(()),
            |_| {
                started.set(true);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("graphical session"));
        assert!(!resolved.get());
        assert!(!started.get());

        // Missing cached runtime fails clearly without downloading or starting tray
        let err = launch_tray_with(
            true,
            || Ok(None),
            || panic!("must not check update gate when no cached runtime exists"),
            |_| panic!("must not start tray when no cached runtime exists"),
        )
        .unwrap_err();
        assert!(
            err.to_string()
                .contains("No installed or cached desktop shell runtime")
        );

        // Cached runtime present starts tray after update gate succeeds
        let allowed = Cell::new(false);
        let launched = Cell::new(false);
        launch_tray_with(
            true,
            || Ok(Some(shell.clone())),
            || {
                allowed.set(true);
                Ok(())
            },
            |candidate| {
                assert_eq!(candidate, &shell);
                launched.set(true);
                Ok(())
            },
        )
        .unwrap();
        assert!(allowed.get());
        assert!(launched.get());
    }

    #[test]
    fn cached_shell_spawn_failure_attempts_single_repair_and_falls_back_to_web() {
        let cached_shell = ShellLaunch::bundled("cached-shell".into());
        let repaired_shell = ShellLaunch::bundled("repaired-shell".into());

        // 1. Cached spawn fails -> repair succeeds -> second spawn succeeds (no Web fallback)
        let attempts = Cell::new(0);
        let repairs = Cell::new(0);
        let fallbacks = Cell::new(0);
        launch_shell_with_repair_and_fallback(
            ResolvedShell {
                launch: cached_shell.clone(),
                from_cache: true,
            },
            false,
            |launch, onboarding| {
                assert!(!onboarding);
                let count = attempts.get() + 1;
                attempts.set(count);
                if count == 1 {
                    assert_eq!(launch, &cached_shell);
                    Err("damaged binary".into())
                } else {
                    assert_eq!(launch, &repaired_shell);
                    Ok(())
                }
            },
            || {
                repairs.set(repairs.get() + 1);
                Ok(Some(repaired_shell.clone()))
            },
            || {
                fallbacks.set(fallbacks.get() + 1);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(attempts.get(), 2);
        assert_eq!(repairs.get(), 1);
        assert_eq!(fallbacks.get(), 0);

        // 2. Cached spawn fails -> repair fails -> falls back to Web
        let repairs = Cell::new(0);
        let fallbacks = Cell::new(0);
        launch_shell_with_repair_and_fallback(
            ResolvedShell {
                launch: cached_shell.clone(),
                from_cache: true,
            },
            false,
            |_, _| Err("damaged binary".into()),
            || {
                repairs.set(repairs.get() + 1);
                Err("network offline".into())
            },
            || {
                fallbacks.set(fallbacks.get() + 1);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(repairs.get(), 1);
        assert_eq!(fallbacks.get(), 1);

        // 3. Cached spawn fails -> repair succeeds -> second spawn still fails -> falls back to Web
        let attempts = Cell::new(0);
        let fallbacks = Cell::new(0);
        launch_shell_with_repair_and_fallback(
            ResolvedShell {
                launch: cached_shell.clone(),
                from_cache: true,
            },
            false,
            |_, _| {
                attempts.set(attempts.get() + 1);
                Err("still failing".into())
            },
            || Ok(Some(repaired_shell.clone())),
            || {
                fallbacks.set(fallbacks.get() + 1);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(attempts.get(), 2);
        assert_eq!(fallbacks.get(), 1);

        // 4. Non-cached spawn fails -> skips repair -> falls back to Web
        let repairs = Cell::new(0);
        let fallbacks = Cell::new(0);
        launch_shell_with_repair_and_fallback(
            ResolvedShell {
                launch: cached_shell.clone(),
                from_cache: false,
            },
            false,
            |_, _| Err("spawn error".into()),
            || {
                repairs.set(repairs.get() + 1);
                Ok(None)
            },
            || {
                fallbacks.set(fallbacks.get() + 1);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(repairs.get(), 0);
        assert_eq!(fallbacks.get(), 1);

        // 5. Onboarding spawn failure propagates error without repair or Web fallback
        let err = launch_shell_with_repair_and_fallback(
            ResolvedShell {
                launch: cached_shell,
                from_cache: true,
            },
            true,
            |_, onboarding| {
                assert!(onboarding);
                Err("onboarding spawn error".into())
            },
            || panic!("onboarding must not silently repair"),
            || panic!("onboarding must not silently fall back to Web"),
        )
        .unwrap_err();
        assert!(err.to_string().contains("onboarding spawn error"));
    }

    #[test]
    fn headless_app_uses_web_even_with_a_shell_and_rejects_onboarding() {
        let shell = ResolvedShell {
            launch: ShellLaunch::bundled("codexhost-shell".into()),
            from_cache: false,
        };
        let found = || Some(Ok(Some(shell.clone())));
        assert_eq!(choose_surface(None, false, false), Ok(AppSurface::Web));
        assert_eq!(
            choose_surface(None, true, false),
            Err("Desktop shell onboarding requires a graphical session")
        );
        assert_eq!(
            choose_surface(found(), false, true),
            Ok(AppSurface::Shell(shell.clone()))
        );
        assert_eq!(
            choose_surface(Some(Ok(None)), false, true),
            Ok(AppSurface::Web)
        );
        assert_eq!(
            choose_surface(Some(Ok(None)), true, true),
            Err("The codexhost desktop shell is required for onboarding")
        );
    }

    #[test]
    fn failed_runtime_installation_falls_back_to_web_even_for_onboarding() {
        for onboarding in [false, true] {
            assert_eq!(
                choose_surface(Some(Err("SHA-256 mismatch".into())), onboarding, true),
                Ok(AppSurface::WebFallback("SHA-256 mismatch".into()))
            );
        }
    }

    #[test]
    fn persistent_tray_requires_supported_platform_graphical_session_shell_and_non_recovery() {
        assert!(should_ensure_persistent_tray(true, true, true, false));
        assert!(!should_ensure_persistent_tray(false, true, true, false));
        assert!(!should_ensure_persistent_tray(true, false, true, false));
        assert!(!should_ensure_persistent_tray(true, true, false, false));
        assert!(!should_ensure_persistent_tray(true, true, true, true));
    }
}
