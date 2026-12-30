//! Managed Codex data isolation resolution and live-Host alignment for the Launcher.
use std::error::Error;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

use codexhost_platform::node_entrypoint_path;
use serde::Deserialize;

pub(crate) const SETTINGS_FILE: &str = "codex-isolation-v1.json";
pub(crate) const SETTINGS_VERSION: u64 = 1;
pub(crate) const ISOLATED_CODEX_DIR: &str = "codex-isolated";
pub(crate) const ISOLATED_DESKTOP_USER_DATA_DIR: &str = "codex-isolated-desktop";
pub(crate) const MANAGED_CODEX_HOME_SOURCE_ENV: &str = "CODEXHOST_MANAGED_CODEX_HOME_SOURCE";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LiveSharedHostCodexHome {
    pub native_codex_home: PathBuf,
    pub native_codex_home_source: Option<String>,
}

#[derive(Deserialize)]
struct ClientHostDescriptor {
    version: u64,
    owner: Option<String>,
    pid: u32,
    #[serde(rename = "startedAt")]
    started_at: Option<u64>,
    #[serde(rename = "nativeCodexHome")]
    native_codex_home: Option<String>,
    #[serde(rename = "nativeCodexHomeSource")]
    native_codex_home_source: Option<String>,
}

/// Canonicalize an absolute path even when its trailing directories do not exist yet.
pub(crate) fn canonical_codex_home(path: &Path) -> Result<PathBuf, Box<dyn Error>> {
    let mut current = path.to_path_buf();
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(&current) {
            Ok(mut resolved) => {
                for segment in missing.into_iter().rev() {
                    resolved.push(segment);
                }
                return Ok(node_entrypoint_path(&resolved));
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let Some(name) = current.file_name().map(OsStr::to_os_string) else {
                    return Ok(node_entrypoint_path(path));
                };
                missing.push(name);
                if !current.pop() {
                    return Ok(node_entrypoint_path(path));
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
}

fn comparison_key(path: &Path) -> String {
    let normalized = node_entrypoint_path(path);
    let raw = normalized.to_string_lossy();
    let mut text = if cfg!(target_os = "windows") {
        raw.replace('/', "\\")
    } else {
        raw.into_owned()
    };
    while text.len() > 1 && text.ends_with(std::path::MAIN_SEPARATOR) {
        if cfg!(target_os = "windows") && text.len() == 3 && text.as_bytes().get(1) == Some(&b':') {
            break;
        }
        text.pop();
    }
    if cfg!(target_os = "windows") {
        text.to_lowercase()
    } else {
        text
    }
}

pub(crate) fn same_canonical_codex_home(left: &Path, right: &Path) -> bool {
    comparison_key(left) == comparison_key(right)
}

/// Reads `<data_dir>/codex-isolation-v1.json`.
/// Missing file defaults to `false`; corrupt, unreadable, or unsupported-version files fail loudly.
pub(crate) fn read_isolation_enabled(data_dir: &Path) -> Result<bool, Box<dyn Error>> {
    let file_path = data_dir.join(SETTINGS_FILE);
    let text = match fs::read_to_string(&file_path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            return Err(format!(
                "Could not read Codex isolation settings at {}: {error}",
                file_path.display()
            )
            .into());
        }
    };
    let parsed: serde_json::Value = serde_json::from_str(&text).map_err(|error| {
        format!(
            "Invalid Codex isolation settings file at {}: {error}. Repair or remove it before starting CodexHost.",
            file_path.display()
        )
    })?;
    let Some(object) = parsed.as_object() else {
        return Err(format!(
            "Invalid Codex isolation settings format at {}. Repair or remove it before starting CodexHost.",
            file_path.display()
        )
        .into());
    };
    let Some(version) = object.get("version").and_then(serde_json::Value::as_u64) else {
        return Err(format!(
            "Unsupported Codex isolation settings version in {}. Update CodexHost or repair the file before starting.",
            file_path.display()
        )
        .into());
    };
    if version != SETTINGS_VERSION {
        return Err(format!(
            "Unsupported Codex isolation settings version ({version}) in {}. Update CodexHost or repair the file before starting.",
            file_path.display()
        )
        .into());
    }
    let Some(enabled) = object.get("enabled").and_then(serde_json::Value::as_bool) else {
        return Err(format!(
            "Invalid Codex isolation settings fields in {}. Repair or remove it before starting CodexHost.",
            file_path.display()
        )
        .into());
    };
    Ok(enabled)
}

/// Discovers the running local Shared Host's active Codex home and source from its private
/// client-host descriptor, matched strictly against the live `shared-host-ready.json` owner PID.
pub(crate) fn discover_live_shared_host_codex_home(
    data_dir: &Path,
) -> Option<LiveSharedHostCodexHome> {
    let owner = crate::host_service::owner_snapshot(data_dir)?;
    discover_descriptor_for_pid(data_dir, owner.id)
}

fn discover_descriptor_for_pid(data_dir: &Path, pid: u32) -> Option<LiveSharedHostCodexHome> {
    let entries = fs::read_dir(data_dir.join("client-hosts")).ok()?;
    let prefix = format!("host-{pid}-");
    let mut best: Option<(u64, LiveSharedHostCodexHome)> = None;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !name.starts_with(&prefix) || !name.ends_with(".json") {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path()) else {
            continue;
        };
        let Ok(descriptor) = serde_json::from_slice::<ClientHostDescriptor>(&bytes) else {
            continue;
        };
        if descriptor.version != 1
            || descriptor.owner.as_deref() != Some("service")
            || descriptor.pid != pid
        {
            continue;
        }
        let Some(home) = descriptor
            .native_codex_home
            .filter(|value| !value.trim().is_empty())
        else {
            continue;
        };
        let home_path = PathBuf::from(home);
        if !home_path.is_absolute() {
            continue;
        }
        let started_at = descriptor.started_at.unwrap_or(0);
        if best.as_ref().is_none_or(|(prev, _)| started_at >= *prev) {
            best = Some((
                started_at,
                LiveSharedHostCodexHome {
                    native_codex_home: home_path,
                    native_codex_home_source: descriptor.native_codex_home_source,
                },
            ));
        }
    }
    best.map(|(_, info)| info)
}

/// An inherited managed path follows a replacement Host, but an isolated
/// client still needs a Host that can confirm which directory it uses.
pub(crate) fn verify_running_host_codex_home(
    data_dir: &Path,
    requested_codex_home: Option<&Path>,
    requires_isolation_support: bool,
) -> Result<(), Box<dyn Error>> {
    if requested_codex_home.is_none() && !requires_isolation_support {
        return Ok(());
    }
    if let Some(live) = discover_live_shared_host_codex_home(data_dir) {
        let Some(requested_codex_home) = requested_codex_home else {
            return Ok(());
        };
        let requested = canonical_codex_home(requested_codex_home)?;
        let running = canonical_codex_home(&live.native_codex_home)?;
        if !same_canonical_codex_home(&requested, &running) {
            return Err(format!(
                "A Shared Host is already running with Codex directory {}, which does not match requested {}. Restart CodexHost services to apply the new Codex directory.",
                running.display(),
                requested.display()
            )
            .into());
        }
    } else if requires_isolation_support {
        return Err(
            "An older Shared Host is running without Codex data isolation support; restart CodexHost services first."
                .into(),
        );
    }
    Ok(())
}

pub(crate) fn env_key_matches(name: &OsStr, key: &str) -> bool {
    if cfg!(windows) {
        name.eq_ignore_ascii_case(key)
    } else {
        name == key
    }
}

fn env_var_value<'a>(env: &'a [(OsString, OsString)], key: &str) -> Option<&'a OsStr> {
    env.iter()
        .rev()
        .find(|(name, _)| env_key_matches(name, key))
        .map(|(_, value)| value.as_os_str())
}

fn has_non_empty_env(env: &[(OsString, OsString)], key: &str) -> bool {
    env_var_value(env, key).is_some_and(|value| !value.to_string_lossy().trim().is_empty())
}

/// A Console, Web supervisor or Updater may outlive its original Host. Discard
/// only its managed paths; a shell may have replaced either path independently.
pub(crate) fn inherited_path_removals(
    data_dir: Option<&Path>,
    home_dir: Option<&Path>,
    env: &[(OsString, OsString)],
) -> Result<Vec<&'static str>, Box<dyn Error>> {
    let Some(source) = env_var_value(env, MANAGED_CODEX_HOME_SOURCE_ENV) else {
        return Ok(Vec::new());
    };
    let mut removed = vec![MANAGED_CODEX_HOME_SOURCE_ENV];
    let expected = match source.to_str() {
        Some("shared") => home_dir.map(|dir| dir.join(".codex")),
        Some("isolated") => data_dir.map(|dir| dir.join(ISOLATED_CODEX_DIR)),
        _ => return Ok(removed),
    };
    let profile = data_dir
        .filter(|_| source == "isolated")
        .map(|dir| dir.join(ISOLATED_DESKTOP_USER_DATA_DIR));
    for (key, expected) in [
        ("CODEX_HOME", expected),
        ("CODEX_ELECTRON_USER_DATA_PATH", profile),
    ] {
        if let (Some(value), Some(expected)) = (env_var_value(env, key), expected)
            && Path::new(value).is_absolute()
            && same_canonical_codex_home(
                &canonical_codex_home(Path::new(value))?,
                &canonical_codex_home(&expected)?,
            )
        {
            removed.push(key);
        }
    }
    Ok(removed)
}

/// Inherited managed homes still need the matching Electron profile when a Host starts Desktop.
fn isolated_desktop_profile(
    data_dir: &Path,
    current_env: &[(OsString, OsString)],
) -> Option<(OsString, OsString)> {
    let key = "CODEX_ELECTRON_USER_DATA_PATH";
    (!has_non_empty_env(current_env, key)).then(|| {
        (
            OsString::from(key),
            node_entrypoint_path(&data_dir.join(ISOLATED_DESKTOP_USER_DATA_DIR)).into_os_string(),
        )
    })
}

/// Resolve managed Codex and Electron overrides without replacing explicit user settings.
pub(crate) fn resolve_managed_desktop_codex_overrides(
    data_dir: Option<&Path>,
    home_dir: Option<&Path>,
    current_env: &[(OsString, OsString)],
    live_shared_host: Option<&LiveSharedHostCodexHome>,
) -> Result<Vec<(OsString, OsString)>, Box<dyn Error>> {
    if env_var_value(current_env, "CODEXHOST_REMOTE_SSH_MANAGED") == Some(OsStr::new("1")) {
        return Ok(Vec::new());
    }
    if let Some(explicit_home) = env_var_value(current_env, "CODEX_HOME")
        .filter(|value| !value.to_string_lossy().trim().is_empty())
    {
        if let Some(live) = live_shared_host {
            let requested = canonical_codex_home(Path::new(explicit_home))?;
            let running = canonical_codex_home(&live.native_codex_home)?;
            if !same_canonical_codex_home(&requested, &running) {
                return Err(format!(
                    "A Shared Host is already running with Codex directory {}, which does not match CODEX_HOME={}. Restart CodexHost services to apply the new Codex directory.",
                    running.display(),
                    requested.display()
                )
                .into());
            }
        }
        // desktop_path_overrides::forwarded() already includes this explicit path.
        return Ok(Vec::new());
    }
    let Some(data_dir) = data_dir.filter(|path| path.is_absolute()) else {
        return Ok(Vec::new());
    };

    if let Some(live) = live_shared_host {
        let source = live.native_codex_home_source.as_deref();
        if source == Some("isolated") {
            let mut overrides = vec![
                (
                    OsString::from("CODEX_HOME"),
                    node_entrypoint_path(&live.native_codex_home).into_os_string(),
                ),
                (
                    OsString::from(MANAGED_CODEX_HOME_SOURCE_ENV),
                    OsString::from("isolated"),
                ),
            ];
            overrides.extend(isolated_desktop_profile(data_dir, current_env));
            return Ok(overrides);
        }
        if source == Some("shared") {
            // Explicitly bind Desktop to the live Shared Host's actual Codex directory even if
            // the Launcher's HOME/USERPROFILE differs or the saved toggle was flipped to enabled.
            return Ok(vec![
                (
                    OsString::from("CODEX_HOME"),
                    node_entrypoint_path(&live.native_codex_home).into_os_string(),
                ),
                (
                    OsString::from(MANAGED_CODEX_HOME_SOURCE_ENV),
                    OsString::from("shared"),
                ),
            ]);
        }
        if let Some(home) = home_dir {
            let default_home = canonical_codex_home(&home.join(".codex"))?;
            let running_home = canonical_codex_home(&live.native_codex_home)?;
            if same_canonical_codex_home(&running_home, &default_home) {
                return Ok(Vec::new());
            }
        }
        return Ok(vec![(
            OsString::from("CODEX_HOME"),
            node_entrypoint_path(&live.native_codex_home).into_os_string(),
        )]);
    }

    if !read_isolation_enabled(data_dir)? {
        return Ok(Vec::new());
    }

    let isolated_home = canonical_codex_home(&data_dir.join(ISOLATED_CODEX_DIR))?;
    if let Some(home) = home_dir {
        let default_home = canonical_codex_home(&home.join(".codex"))?;
        if same_canonical_codex_home(&isolated_home, &default_home) {
            return Err(format!(
                "Isolated Codex directory ({}) resolves to the shared official Codex directory ({}). Remove the symlink/junction or use a separate CodexHost data directory.",
                isolated_home.display(),
                default_home.display()
            )
            .into());
        }
    }

    let mut overrides = vec![
        (OsString::from("CODEX_HOME"), isolated_home.into_os_string()),
        (
            OsString::from(MANAGED_CODEX_HOME_SOURCE_ENV),
            OsString::from("isolated"),
        ),
    ];
    overrides.extend(isolated_desktop_profile(data_dir, current_env));
    Ok(overrides)
}

/// Only an explicit Desktop launch leaves the managed SSH profile. Re-enter
/// before diagnostics, Web and Controller read the process environment, without
/// mutating the listener's environment or changing headless command routing.
pub(crate) fn local_launch_from_ssh(arguments: &[OsString]) -> Option<ExitCode> {
    if arguments.first()?.as_os_str() != "launch"
        || std::env::var_os(crate::REMOTE_SSH_MANAGED_ENV).as_deref() != Some(OsStr::new("1"))
    {
        return None;
    }
    Some(run_local_launch(arguments).unwrap_or_else(|error| {
        eprintln!("codexhost launcher: {error}");
        ExitCode::FAILURE
    }))
}

fn run_local_launch(arguments: &[OsString]) -> Result<ExitCode, Box<dyn Error>> {
    let mut command = Command::new(std::env::current_exe()?);
    command.args(arguments);
    // Match inherited managed paths against the old root before replacing it.
    // Independent shell overrides for Codex and Electron retain their priority.
    for key in inherited_path_removals(
        crate::startup_record::data_directory().as_deref(),
        crate::startup_record::home_directory().as_deref(),
        &std::env::vars_os().collect::<Vec<_>>(),
    )? {
        command.env_remove(key);
    }
    for key in [
        crate::REMOTE_SSH_MANAGED_ENV,
        crate::DATA_DIRECTORY_ENV,
        "CODEXHOST_SHARED_DATA_DIR",
        "CODEXHOST_SSH_NATIVE_HOST",
        "CODEXHOST_REMOTE_EXECUTION_SESSION",
        "CODEX_INSTALL_DIR",
    ] {
        command.env_remove(key);
    }
    if let Some(shared) = std::env::var_os("CODEXHOST_SHARED_DATA_DIR")
        && Path::new(&shared).is_absolute()
    {
        command.env(crate::DATA_DIRECTORY_ENV, shared);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(command.exec().into())
    }
    #[cfg(not(unix))]
    {
        let status = command.status()?;
        Ok(ExitCode::from(status.code().unwrap_or(1) as u8))
    }
}

/// Resolves the managed Desktop data directory from process env (ignoring remote SSH profiles).
pub(crate) fn process_managed_desktop_data_directory() -> Option<OsString> {
    crate::managed_desktop_data_directory(
        std::env::var_os(crate::DATA_DIRECTORY_ENV),
        std::env::var_os(crate::REMOTE_SSH_MANAGED_ENV),
    )
}

fn apply_desktop_paths(
    variables: &mut crate::DesktopEnvironment,
    data: Option<&Path>,
    home: Option<&Path>,
    mut inherited: crate::DesktopEnvironment,
    live: Option<&LiveSharedHostCodexHome>,
) -> Result<Vec<&'static str>, Box<dyn Error>> {
    // A local GUI opened over SSH must resolve the local Host, just as if it
    // had been started outside the remote login profile. Do not change the listener.
    let removed =
        if env_var_value(&inherited, crate::REMOTE_SSH_MANAGED_ENV) == Some(OsStr::new("1")) {
            vec![
                crate::REMOTE_SSH_MANAGED_ENV,
                "CODEX_HOME",
                "CODEX_ELECTRON_USER_DATA_PATH",
                MANAGED_CODEX_HOME_SOURCE_ENV,
            ]
        } else {
            inherited_path_removals(data, home, &inherited)?
        };
    // Direct launches inherit the process environment; AppX and LaunchServices
    // receive a forwarded list. Both must start from the same explicit overrides.
    let keep =
        |(key, _): &(OsString, OsString)| !removed.iter().any(|name| env_key_matches(key, name));
    inherited.retain(keep);
    variables.retain(keep);
    variables.extend(resolve_managed_desktop_codex_overrides(
        data, home, &inherited, live,
    )?);
    Ok(removed)
}

pub(crate) fn apply_desktop_overrides(
    managed_data_directory: Option<&OsStr>,
    variables: &mut crate::DesktopEnvironment,
) -> Result<Vec<&'static str>, Box<dyn Error>> {
    // The managed directory has already excluded the SSH profile. Reading
    // CODEXHOST_DATA_DIR again here would select the remote listener's directory.
    let home = crate::startup_record::home_directory();
    let effective_data_directory = managed_data_directory
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| home.as_ref().map(|path| path.join(".codexhost")));
    let current_env: Vec<(OsString, OsString)> = std::env::vars_os().collect();
    let live_shared_host = effective_data_directory
        .as_deref()
        .and_then(discover_live_shared_host_codex_home);
    apply_desktop_paths(
        variables,
        effective_data_directory.as_deref(),
        home.as_deref(),
        current_env,
        live_shared_host.as_ref(),
    )
}

/// Validates isolation config and live-Host directory compatibility before stopping any existing Desktop.
pub(crate) fn validate_managed_desktop_for_process() -> Result<(), Box<dyn Error>> {
    let data_dir = process_managed_desktop_data_directory();
    apply_desktop_overrides(data_dir.as_deref(), &mut Vec::new())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "codexhost-isolation-{label}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_settings_file_defaults_to_disabled_and_corrupt_fails_loudly() {
        let root = unique_temp_dir("config");
        assert!(!read_isolation_enabled(&root).unwrap());

        fs::write(root.join(SETTINGS_FILE), "{not json").unwrap();
        assert!(read_isolation_enabled(&root).is_err());

        fs::write(
            root.join(SETTINGS_FILE),
            r#"{"version": 2, "enabled": true}"#,
        )
        .unwrap();
        assert!(read_isolation_enabled(&root).is_err());

        fs::write(
            root.join(SETTINGS_FILE),
            r#"{"version": 1, "enabled": true, "extra": 42}"#,
        )
        .unwrap();
        assert!(read_isolation_enabled(&root).unwrap());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn injects_isolated_codex_home_and_electron_profile_when_enabled() {
        let root = unique_temp_dir("enabled");
        let data = root.join("data");
        let home = root.join("home");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&home).unwrap();
        fs::write(
            data.join(SETTINGS_FILE),
            r#"{"version": 1, "enabled": true}"#,
        )
        .unwrap();

        let overrides =
            resolve_managed_desktop_codex_overrides(Some(&data), Some(&home), &[], None).unwrap();
        let expected_codex = canonical_codex_home(&data.join(ISOLATED_CODEX_DIR)).unwrap();
        let expected_desktop = node_entrypoint_path(&data.join(ISOLATED_DESKTOP_USER_DATA_DIR));
        assert_eq!(
            overrides,
            vec![
                (
                    OsString::from("CODEX_HOME"),
                    expected_codex.into_os_string()
                ),
                (
                    OsString::from(MANAGED_CODEX_HOME_SOURCE_ENV),
                    OsString::from("isolated")
                ),
                (
                    OsString::from("CODEX_ELECTRON_USER_DATA_PATH"),
                    expected_desktop.into_os_string()
                ),
            ]
        );

        // Explicit user CODEX_HOME wins over saved isolation toggle.
        let explicit_env = vec![(
            OsString::from("CODEX_HOME"),
            root.join("custom-codex").into_os_string(),
        )];
        assert!(
            resolve_managed_desktop_codex_overrides(Some(&data), Some(&home), &explicit_env, None)
                .unwrap()
                .is_empty()
        );

        // Remote SSH managed context never inherits local isolation toggle.
        let ssh_env = vec![(
            OsString::from("CODEXHOST_REMOTE_SSH_MANAGED"),
            OsString::from("1"),
        )];
        assert!(
            resolve_managed_desktop_codex_overrides(Some(&data), Some(&home), &ssh_env, None)
                .unwrap()
                .is_empty()
        );

        // A GUI opened from this shell still belongs to the target machine's local Desktop.
        let mut desktop = Vec::new();
        let mut shell = ssh_env;
        shell.push(("CODEX_HOME".into(), root.join("remote").into_os_string()));
        let removed =
            apply_desktop_paths(&mut desktop, Some(&data), Some(&home), shell, None).unwrap();
        assert!(removed.contains(&"CODEX_HOME"));
        assert_eq!(desktop, overrides);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn follows_live_shared_host_mode_to_prevent_split_brain() {
        let root = unique_temp_dir("live-host");
        let data = root.join("data");
        let home = root.join("home");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&home).unwrap();

        // Saved toggle is enabled (pending restart), but live Shared Host is still shared.
        // Even with a different Launcher HOME, Desktop explicitly binds to live Shared Host's dir.
        fs::write(
            data.join(SETTINGS_FILE),
            r#"{"version": 1, "enabled": true}"#,
        )
        .unwrap();
        let other_home = root.join("other-home");
        fs::create_dir_all(&other_home).unwrap();
        let live_shared = LiveSharedHostCodexHome {
            native_codex_home: home.join(".codex"),
            native_codex_home_source: Some("shared".into()),
        };
        assert_eq!(
            resolve_managed_desktop_codex_overrides(
                Some(&data),
                Some(&other_home),
                &[],
                Some(&live_shared)
            )
            .unwrap(),
            vec![
                (
                    OsString::from("CODEX_HOME"),
                    node_entrypoint_path(&home.join(".codex")).into_os_string()
                ),
                (
                    OsString::from(MANAGED_CODEX_HOME_SOURCE_ENV),
                    OsString::from("shared")
                ),
            ]
        );

        // Explicit CODEX_HOME conflicting with live Shared Host fails early before launching Desktop.
        let conflict_env = vec![(
            OsString::from("CODEX_HOME"),
            root.join("mismatched-codex").into_os_string(),
        )];
        assert!(
            resolve_managed_desktop_codex_overrides(
                Some(&data),
                Some(&home),
                &conflict_env,
                Some(&live_shared)
            )
            .is_err()
        );

        // Live Shared Host remains authoritative even if disk config was corrupted mid-session.
        fs::write(data.join(SETTINGS_FILE), "{corrupt").unwrap();
        assert_eq!(
            resolve_managed_desktop_codex_overrides(
                Some(&data),
                Some(&home),
                &[],
                Some(&live_shared)
            )
            .unwrap()
            .len(),
            2
        );

        // Saved toggle is disabled (pending restart), but live Shared Host is still isolated.
        fs::write(
            data.join(SETTINGS_FILE),
            r#"{"version": 1, "enabled": false}"#,
        )
        .unwrap();
        let live_isolated = LiveSharedHostCodexHome {
            native_codex_home: data.join(ISOLATED_CODEX_DIR),
            native_codex_home_source: Some("isolated".into()),
        };
        let overrides = resolve_managed_desktop_codex_overrides(
            Some(&data),
            Some(&home),
            &[],
            Some(&live_isolated),
        )
        .unwrap();
        assert_eq!(overrides.len(), 3);
        assert_eq!(overrides[0].0, OsString::from("CODEX_HOME"));
        assert_eq!(
            overrides[1],
            (
                OsString::from(MANAGED_CODEX_HOME_SOURCE_ENV),
                OsString::from("isolated")
            )
        );
        assert_eq!(
            overrides[2].0,
            OsString::from("CODEX_ELECTRON_USER_DATA_PATH")
        );

        // An inherited managed home still requires exactly one matching Electron profile.
        for inherited in [&overrides[..2], &overrides[..]] {
            let mut forwarded = crate::desktop_path_overrides::forwarded(inherited.iter().cloned());
            apply_desktop_paths(
                &mut forwarded,
                Some(&data),
                Some(&home),
                inherited.to_vec(),
                Some(&live_isolated),
            )
            .unwrap();
            assert_eq!(forwarded, overrides);
        }

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refreshes_inherited_desktop_paths_after_restart_without_losing_user_overrides() {
        let root = unique_temp_dir("relaunch");
        let data = root.join("data");
        let home = root.join("home");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&home).unwrap();
        let inherited = |source: &str, path: PathBuf| {
            vec![
                (OsString::from("CODEX_HOME"), path.into_os_string()),
                (
                    OsString::from(MANAGED_CODEX_HOME_SOURCE_ENV),
                    OsString::from(source),
                ),
            ]
        };
        let launch = |env: &[(OsString, OsString)], live: Option<&LiveSharedHostCodexHome>| {
            let mut paths = crate::desktop_path_overrides::forwarded(env.iter().cloned());
            let removed =
                apply_desktop_paths(&mut paths, Some(&data), Some(&home), env.to_vec(), live)
                    .unwrap();
            for (key, value) in env {
                assert!(
                    removed.iter().any(|name| key == *name)
                        || paths.contains(&(key.clone(), value.clone()))
                );
            }
            paths
        };
        let shared = inherited("shared", home.join(".codex"));
        fs::write(data.join(SETTINGS_FILE), r#"{"version":1,"enabled":true}"#).unwrap();
        let isolated = launch(&[], None);
        assert_eq!(launch(&shared, None), isolated);
        #[cfg(windows)]
        {
            let mut inherited = shared.clone();
            inherited[0].0 = OsString::from("Codex_Home");
            let mut paths = crate::desktop_path_overrides::forwarded(inherited.iter().cloned());
            apply_desktop_paths(&mut paths, Some(&data), Some(&home), inherited, None).unwrap();
            assert_eq!(paths, isolated);
        }
        fs::write(data.join(SETTINGS_FILE), r#"{"version":1,"enabled":false}"#).unwrap();
        assert!(launch(&isolated, None).is_empty());
        let live = LiveSharedHostCodexHome {
            native_codex_home: home.join(".codex"),
            native_codex_home_source: Some("shared".into()),
        };
        assert_eq!(launch(&isolated, Some(&live)), shared);
        let mut external = inherited("isolated", root.join("custom"));
        external.push((
            OsString::from("CODEX_ELECTRON_USER_DATA_PATH"),
            root.join("electron").into_os_string(),
        ));
        assert_eq!(
            launch(&external, None),
            [external[0].clone(), external[2].clone()]
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn discovers_live_descriptor_matching_pid() {
        let root = unique_temp_dir("descriptor");
        let hosts = root.join("client-hosts");
        fs::create_dir_all(&hosts).unwrap();
        let pid = std::process::id();
        let isolated = root.join(ISOLATED_CODEX_DIR);
        let payload = serde_json::json!({
            "version": 1,
            "owner": "service",
            "pid": pid,
            "startedAt": 1000,
            "nativeCodexHome": isolated.to_string_lossy(),
            "nativeCodexHomeSource": "isolated",
            "nativeCodexHomeScope": "0123456789abcdef0123456789abcdef"
        });
        fs::write(
            hosts.join(format!("host-{pid}-epoch1.json")),
            serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();

        let found = discover_descriptor_for_pid(&root, pid).unwrap();
        assert_eq!(found.native_codex_home, isolated);
        assert_eq!(found.native_codex_home_source.as_deref(), Some("isolated"));
        assert!(discover_descriptor_for_pid(&root, pid + 1).is_none());

        fs::remove_dir_all(root).unwrap();
    }
}
