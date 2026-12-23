//! Opening the codexhost desktop shell: `codexhost app`, foreground launches
//! from `codexhost`, and the resident tray.
use std::error::Error;
use std::path::Path;

use crate::desktop_shell::{self, ShellLaunch};
use crate::installation_layout::InstalledResources;
use crate::runtime_delivery::{self, RuntimeDemand};
use crate::services::{graphical_session, open_for_launch};
use crate::startup_record::{self, StartupOutcome, data_directory};

const APP_USAGE: &str = "usage: codexhost app [--onboarding | --install-runtime [--force]]";

/// `codexhost app [--onboarding | --install-runtime [--force] | --update-recovery]`.
pub fn run(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let onboarding = match arguments {
        [] => false,
        [flag] if flag == "--onboarding" => true,
        [flag] if flag == "--update-recovery" => return relaunch_for_update(),
        [flag] if flag == "--install-runtime" => return runtime_delivery::install_command(false),
        [flag, force] if flag == "--install-runtime" && force == "--force" => {
            return runtime_delivery::install_command(true);
        }
        _ => return Err(APP_USAGE.into()),
    };
    crate::shortcut::maybe_prompt_on_first_run();
    crate::autostart::refresh();
    crate::start_launch_console(&crate::default_launch_options());
    launch_app(&InstalledResources::from_current_executable()?, onboarding)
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
    Shell(ShellLaunch),
    Web,
    /// The desktop runtime could not be prepared; Web replaces the shell.
    WebFallback(String),
}

fn choose_surface(
    resolved: Option<Result<Option<ShellLaunch>, Box<dyn Error>>>,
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

fn open_app(installed: &InstalledResources, onboarding: bool) -> Result<(), Box<dyn Error>> {
    let graphical = graphical_session();
    let resolved = graphical.then(|| {
        let data = data_directory().ok_or("User data directory is unavailable")?;
        runtime_delivery::desktop_shell(installed, &data, RuntimeDemand::Install)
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
    desktop_shell::spawn(&shell, &data, onboarding)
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

    #[test]
    fn headless_app_uses_web_even_with_a_shell_and_rejects_onboarding() {
        let shell = ShellLaunch::bundled("codexhost-shell".into());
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
