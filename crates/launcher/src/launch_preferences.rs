use std::error::Error;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    discover_desktop, host_service, installation_layout::InstalledResources, startup_record,
};

const FILE: &str = "launch-preferences-v1.json";
const VERSION: u8 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Surface {
    NativeShell,
    CodexDesktop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    version: u8,
    pub default_desktop_surface: Surface,
    pub onboarding_completed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preserve_running_codex: Option<bool>,
}

impl Preferences {
    pub fn new(surface: Surface, onboarding_completed: bool) -> Self {
        Self {
            version: VERSION,
            default_desktop_surface: surface,
            onboarding_completed,
            preserve_running_codex: None,
        }
    }

    pub fn read(data: &Path) -> Result<Option<Self>, Box<dyn Error>> {
        let bytes = match fs::read(data.join(FILE)) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let preferences: Self =
            serde_json::from_slice(&bytes).map_err(|error| format!("Invalid {FILE}: {error}"))?;
        if preferences.version != VERSION {
            return Err(format!("Unsupported {FILE} version: {}", preferences.version).into());
        }
        Ok(Some(preferences))
    }

    pub fn save(&self, data: &Path) -> Result<(), Box<dyn Error>> {
        fs::create_dir_all(data)?;
        #[cfg(target_os = "windows")]
        let _writer = lock_writer(data)?;
        let mut next = *self;
        // The onboarding and tray clients only update the surface.
        if cfg!(target_os = "windows") && next.preserve_running_codex.is_none() {
            next.preserve_running_codex =
                Self::read(data)?.and_then(|current| current.preserve_running_codex);
        }
        host_service::publish_status(&data.join(FILE), &serde_json::to_string(&next)?)
    }
}

// Hold a stable sidecar across the read, merge and atomic replacement. Locking the
// preferences file itself would only protect the previous file after replacement.
#[cfg(target_os = "windows")]
fn lock_writer(data: &Path) -> std::io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::time::{Duration, Instant};

    const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
    let path = data.join("launch-preferences-v1.lock");
    let start = Instant::now();
    loop {
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
            .open(&path)
        {
            Err(error)
                if (matches!(
                    error.kind(),
                    ErrorKind::AlreadyExists | ErrorKind::PermissionDenied
                ) || error.raw_os_error() == Some(32))
                    && start.elapsed() < Duration::from_secs(2) =>
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            result => return result,
        }
    }
}

/// Managed windows have already been activated before reaching this conflict.
#[cfg(target_os = "windows")]
pub(super) fn check_desktop_restart(data: Option<&Path>) -> Result<(), Box<dyn Error>> {
    let data = data.ok_or(
        "Cannot verify launch preferences. Set CODEXHOST_DATA_DIR to an absolute path and retry.",
    )?;
    if Preferences::read(data)?.is_some_and(|prefs| prefs.preserve_running_codex == Some(true)) {
        return Err(Box::new(crate::UnmanagedDesktopConflict));
    }
    Ok(())
}

fn status(
    preferences: Option<Preferences>,
    codex_desktop_installed: bool,
    desktop_shell_available: bool,
) -> Value {
    let mut result = json!({
        "version": VERSION,
        "defaultDesktopSurface": preferences.map(|prefs| prefs.default_desktop_surface),
        "onboardingCompleted": preferences.is_some_and(|prefs| prefs.onboarding_completed),
        "codexDesktopInstalled": codex_desktop_installed,
        "desktopShellAvailable": desktop_shell_available,
    });
    if let Some(preserve) = preferences.and_then(|prefs| prefs.preserve_running_codex) {
        result["preserveRunningCodex"] = json!(preserve);
    }
    result
}

#[derive(Debug, PartialEq, Eq)]
enum Action {
    Get,
    Set(Preferences),
}

fn parse(arguments: &[String]) -> Result<Action, Box<dyn Error>> {
    if arguments == ["get", "--json"] {
        return Ok(Action::Get);
    }
    let Some((action, options)) = arguments.split_first() else {
        return Err("launch-prefs requires get or set".into());
    };
    if action != "set" {
        return Err("expected `launch-prefs get --json` or `launch-prefs set --surface <native-shell|codex-desktop>`".into());
    }
    let mut surface = None;
    let mut onboarding_completed = None;
    let mut preserve_running_codex = None;
    for option in options.chunks(2) {
        let [flag, value] = option else {
            return Err(format!("{} requires a value", option[0]).into());
        };
        match flag.as_str() {
            "--surface" if surface.is_none() => {
                surface = Some(match value.as_str() {
                    "native-shell" => Surface::NativeShell,
                    "codex-desktop" => Surface::CodexDesktop,
                    _ => return Err("--surface must be native-shell or codex-desktop".into()),
                });
            }
            "--onboarding-completed" if onboarding_completed.is_none() => {
                onboarding_completed = Some(
                    value
                        .parse::<bool>()
                        .map_err(|_| "--onboarding-completed must be true or false")?,
                );
            }
            "--preserve-running-codex" if preserve_running_codex.is_none() => {
                if !cfg!(target_os = "windows") {
                    return Err("--preserve-running-codex is supported on Windows only".into());
                }
                preserve_running_codex = Some(
                    value
                        .parse::<bool>()
                        .map_err(|_| "--preserve-running-codex must be true or false")?,
                );
            }
            _ => return Err(format!("Unknown or repeated launch-prefs option: {flag}").into()),
        }
    }
    let mut preferences = Preferences::new(
        surface.ok_or("--surface is required")?,
        onboarding_completed.unwrap_or(true),
    );
    preferences.preserve_running_codex = preserve_running_codex;
    Ok(Action::Set(preferences))
}

pub fn run(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let action = parse(arguments)?;
    let data = startup_record::data_directory().ok_or("User data directory is unavailable")?;
    match action {
        Action::Get => {
            let preferences = Preferences::read(&data)?;
            let installed = InstalledResources::from_current_executable()?;
            println!(
                "{}",
                status(
                    preferences,
                    discover_desktop(None).is_ok(),
                    installed.desktop_shell_available(),
                )
            );
            Ok(())
        }
        Action::Set(preferences) => preferences.save(&data),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_preferences_report_no_choice_and_incomplete_onboarding() {
        let data =
            std::env::temp_dir().join(format!("codexhost-prefs-missing-{}", std::process::id()));
        assert_eq!(
            status(Preferences::read(&data).unwrap(), true, false),
            json!({
                "version": 1,
                "defaultDesktopSurface": null,
                "onboardingCompleted": false,
                "codexDesktopInstalled": true,
                "desktopShellAvailable": false,
            })
        );
    }

    #[test]
    fn save_replaces_preferences_with_private_versioned_json() {
        let data =
            std::env::temp_dir().join(format!("codexhost-prefs-save-{}", std::process::id()));
        Preferences::new(Surface::NativeShell, true)
            .save(&data)
            .unwrap();
        // An open Unix reader still sees the old file after atomic replacement.
        #[cfg(unix)]
        let old = fs::File::open(data.join(FILE)).unwrap();
        let new = Preferences::new(Surface::CodexDesktop, false);
        new.save(&data).unwrap();
        assert_eq!(Preferences::read(&data).unwrap(), Some(new));
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(data.join(FILE)).unwrap()).unwrap(),
            json!({"version": 1, "defaultDesktopSurface": "codex-desktop", "onboardingCompleted": false})
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(data.join(FILE)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
            let old: Preferences = serde_json::from_reader(old).unwrap();
            assert_eq!(old, Preferences::new(Surface::NativeShell, true));
        }
        assert_eq!(fs::read_dir(&data).unwrap().count(), 1);
        fs::remove_dir_all(&data).unwrap();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn preserve_running_codex_survives_surface_changes_until_disabled() {
        let data = std::env::temp_dir().join(format!("codexhost-protect-{}", std::process::id()));
        let set = |value: &str| {
            let Action::Set(prefs) = parse(&[
                "set".into(),
                "--surface".into(),
                "codex-desktop".into(),
                "--preserve-running-codex".into(),
                value.into(),
            ])
            .unwrap() else {
                panic!("expected launch preferences");
            };
            prefs.save(&data).unwrap();
        };
        assert!(
            check_desktop_restart(None)
                .unwrap_err()
                .to_string()
                .contains("CODEXHOST_DATA_DIR")
        );
        check_desktop_restart(Some(&data)).unwrap();
        set("true");
        Preferences::new(Surface::NativeShell, false)
            .save(&data)
            .unwrap();
        let current = Preferences::read(&data).unwrap();
        assert_eq!(status(current, true, true)["preserveRunningCodex"], true);
        assert!(
            check_desktop_restart(Some(&data))
                .unwrap_err()
                .is::<crate::UnmanagedDesktopConflict>()
        );
        fs::write(data.join(FILE), b"{").unwrap();
        assert!(check_desktop_restart(Some(&data)).is_err());
        assert!(
            Preferences::new(Surface::NativeShell, true)
                .save(&data)
                .is_err()
        );
        assert_eq!(fs::read(data.join(FILE)).unwrap(), b"{");
        set("false");
        check_desktop_restart(Some(&data)).unwrap();
        fs::remove_dir_all(data).unwrap();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn concurrent_surface_saves_preserve_an_explicit_protection_choice() {
        let data = std::env::temp_dir().join(format!("codexhost-writers-{}", std::process::id()));
        let start = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for i in 0..4 {
                let (data, start) = (&data, &start);
                scope.spawn(move || {
                    let mut prefs = Preferences::new(Surface::NativeShell, true);
                    if i == 1 {
                        prefs.preserve_running_codex = Some(true);
                    }
                    start.wait();
                    prefs.save(data).unwrap();
                });
            }
        });
        assert_eq!(
            Preferences::read(&data)
                .unwrap()
                .unwrap()
                .preserve_running_codex,
            Some(true)
        );
        assert_eq!(fs::read_dir(&data).unwrap().count(), 1);
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn cli_accepts_only_valid_options_and_defaults_to_completed_onboarding() {
        let action =
            |args: &[&str]| parse(&args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>());
        assert_eq!(action(&["get", "--json"]).unwrap(), Action::Get);
        assert_eq!(
            action(&["set", "--surface", "native-shell"]).unwrap(),
            Action::Set(Preferences::new(Surface::NativeShell, true))
        );
        assert_eq!(
            action(&[
                "set",
                "--onboarding-completed",
                "false",
                "--surface",
                "codex-desktop"
            ])
            .unwrap(),
            Action::Set(Preferences::new(Surface::CodexDesktop, false))
        );
        for args in [
            &["get"][..],
            &["set", "--surface", "web"],
            &[
                "set",
                "--surface",
                "native-shell",
                "--onboarding-completed",
                "1",
            ],
            &[
                "set",
                "--surface",
                "native-shell",
                "--surface",
                "codex-desktop",
            ],
            &["set", "--surface"],
            &[
                "set",
                "--surface",
                "native-shell",
                "--preserve-running-codex",
                "1",
            ],
        ] {
            assert!(action(args).is_err(), "{args:?}");
        }
    }
}
