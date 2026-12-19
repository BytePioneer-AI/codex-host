#[cfg(any(target_os = "windows", target_os = "macos"))]
use std::env;
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
use std::fs::File;
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
use std::io::Read;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::os::unix::fs::PermissionsExt;
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
use std::path::{Path, PathBuf};
#[cfg(target_os = "windows")]
use std::time::SystemTime;

#[cfg(target_os = "macos")]
use plist::Value;
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
use sha2::{Digest, Sha256};
#[cfg(target_os = "windows")]
use windows::Management::Deployment::PackageManager;
#[cfg(target_os = "windows")]
use windows::core::HSTRING;

#[cfg(any(target_os = "windows", target_os = "macos"))]
use super::DesktopIdentity;
#[cfg(not(target_os = "linux"))]
use super::DesktopInstallation;
use super::PlatformError;
#[cfg(target_os = "windows")]
use super::WindowsAppxActivationIdentity;
#[cfg(target_os = "windows")]
use super::canonical_existing_file;

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
pub(super) fn sha256_file(path: &Path) -> Result<String, PlatformError> {
    let metadata = path.metadata().map_err(|error| {
        PlatformError::NotFound(format!(
            "Codex Desktop resource '{}' is unavailable: {error}",
            path.display()
        ))
    })?;
    if !metadata.is_file() {
        return Err(PlatformError::Invalid(format!(
            "Codex Desktop resource '{}' is not a regular file",
            path.display()
        )));
    }
    let mut file = File::open(path)?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(format!("sha256:{:x}", digest.finalize()))
}
#[cfg(any(target_os = "windows", target_os = "macos"))]
use super::CUSTOM_INSTALL_ROOT_ENV;
#[cfg(target_os = "windows")]
use super::{
    PROBE_APP_USER_MODEL_ID_ENV, PROBE_DESKTOP_VERSION_ENV, PROBE_INSTALL_ROOT_ENV,
    PROBE_PACKAGE_FAMILY_ENV, PROBE_PACKAGE_FULL_NAME_ENV, PROBE_PACKAGE_NAME_ENV,
};

#[cfg(any(target_os = "windows", test))]
mod asar;
#[cfg(any(target_os = "windows", test))]
use asar::parse_asar_package_json_version;

#[cfg(target_os = "windows")]
const WINDOWS_CODEX_PACKAGE_NAME: &str = "OpenAI.Codex";

#[cfg(target_os = "windows")]
#[derive(Clone, Debug, PartialEq, Eq)]
struct WindowsPackageDetails {
    package_name: String,
    package_family_name: String,
    appx_activation: WindowsAppxActivationIdentity,
    version: String,
    install_root: PathBuf,
}

#[cfg(target_os = "windows")]
fn probe_package_details(
    value: impl Fn(&'static str) -> Option<std::ffi::OsString>,
) -> Result<Option<WindowsPackageDetails>, PlatformError> {
    let values = [
        (PROBE_PACKAGE_NAME_ENV, value(PROBE_PACKAGE_NAME_ENV)),
        (PROBE_PACKAGE_FAMILY_ENV, value(PROBE_PACKAGE_FAMILY_ENV)),
        (
            PROBE_PACKAGE_FULL_NAME_ENV,
            value(PROBE_PACKAGE_FULL_NAME_ENV),
        ),
        (
            PROBE_APP_USER_MODEL_ID_ENV,
            value(PROBE_APP_USER_MODEL_ID_ENV),
        ),
        (PROBE_DESKTOP_VERSION_ENV, value(PROBE_DESKTOP_VERSION_ENV)),
        (PROBE_INSTALL_ROOT_ENV, value(PROBE_INSTALL_ROOT_ENV)),
    ];
    let present = values
        .iter()
        .filter(|(_, value)| value.as_ref().is_some_and(|value| !value.is_empty()))
        .count();
    if present == 0 {
        return Ok(None);
    }
    if present != values.len() {
        return Err(PlatformError::Invalid(
            "Gate A installation override must set all package identity, version, and root variables"
                .into(),
        ));
    }
    let text = |index: usize| {
        values[index]
            .1
            .as_ref()
            .expect("complete Gate A override")
            .to_string_lossy()
            .into_owned()
    };
    Ok(Some(WindowsPackageDetails {
        package_name: text(0),
        package_family_name: text(1),
        appx_activation: WindowsAppxActivationIdentity {
            package_full_name: text(2),
            app_user_model_id: text(3),
        },
        version: text(4),
        install_root: PathBuf::from(values[5].1.as_ref().expect("complete Gate A override")),
    }))
}

#[cfg(target_os = "windows")]
fn windows_api_error(context: &str, error: windows::core::Error) -> PlatformError {
    PlatformError::Invalid(format!("{context}: {error}"))
}

#[cfg(any(target_os = "windows", test))]
fn select_windows_app_user_model_id(
    app_user_model_ids: &[String],
) -> Result<String, PlatformError> {
    match app_user_model_ids {
        [] => Err(PlatformError::Invalid(
            "Codex AppX package exposed no application entries".into(),
        )),
        [single] => {
            if single.trim().is_empty() {
                Err(PlatformError::Invalid(
                    "Codex AppX package exposed a blank AppUserModelId".into(),
                ))
            } else {
                Ok(single.clone())
            }
        }
        multiple => {
            let mut primary_matches = multiple.iter().filter(|entry| {
                entry.rsplit_once('!').is_some_and(|(prefix, app_id)| {
                    !prefix.trim().is_empty() && app_id.eq_ignore_ascii_case("App")
                })
            });
            match (primary_matches.next(), primary_matches.next()) {
                (Some(selected), None) => Ok(selected.clone()),
                (None, _) => Err(PlatformError::Invalid(format!(
                    "Codex AppX package exposed multiple application entries without a !App entry: {}",
                    multiple.join(", ")
                ))),
                (Some(_), Some(_)) => Err(PlatformError::Invalid(format!(
                    "Codex AppX package exposed multiple !App application entries: {}",
                    multiple.join(", ")
                ))),
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn discover_installed_windows_package() -> Result<WindowsPackageDetails, PlatformError> {
    let manager = PackageManager::new()
        .map_err(|error| windows_api_error("cannot initialize Windows PackageManager", error))?;
    let packages = manager
        .FindPackagesByUserSecurityId(&HSTRING::new())
        .map_err(|error| windows_api_error("cannot enumerate current-user AppX packages", error))?;
    let mut candidates = Vec::new();
    for package in packages {
        let id = package
            .Id()
            .map_err(|error| windows_api_error("cannot read AppX package identity", error))?;
        let package_name = id
            .Name()
            .map_err(|error| windows_api_error("cannot read AppX package name", error))?
            .to_string_lossy();
        if package_name != WINDOWS_CODEX_PACKAGE_NAME {
            continue;
        }
        let package_version = id
            .Version()
            .map_err(|error| windows_api_error("cannot read Codex package version", error))?;
        let version_key = [
            package_version.Major,
            package_version.Minor,
            package_version.Build,
            package_version.Revision,
        ];
        let package_family_name = id
            .FamilyName()
            .map_err(|error| windows_api_error("cannot read Codex package family", error))?
            .to_string_lossy();
        let package_full_name = id
            .FullName()
            .map_err(|error| windows_api_error("cannot read Codex package full name", error))?
            .to_string_lossy();
        let app_entries = package.GetAppListEntries().map_err(|error| {
            windows_api_error("cannot enumerate Codex package applications", error)
        })?;
        let entry_count = app_entries
            .Size()
            .map_err(|error| windows_api_error("cannot count Codex package applications", error))?;
        let app_user_model_ids = (0..entry_count)
            .map(|index| {
                app_entries
                    .GetAt(index)
                    .and_then(|entry| entry.AppUserModelId())
                    .map_err(|error| windows_api_error("cannot read Codex AppUserModelId", error))
                    .map(|value| value.to_string_lossy())
            })
            .collect::<Result<Vec<_>, PlatformError>>()?;
        let app_user_model_id = select_windows_app_user_model_id(&app_user_model_ids)?;
        let install_root = package
            .InstalledLocation()
            .and_then(|folder| folder.Path())
            .map_err(|error| windows_api_error("cannot read Codex install location", error))?;
        candidates.push((
            version_key,
            WindowsPackageDetails {
                package_name,
                package_family_name,
                appx_activation: WindowsAppxActivationIdentity {
                    package_full_name,
                    app_user_model_id,
                },
                version: format!(
                    "{}.{}.{}.{}",
                    version_key[0], version_key[1], version_key[2], version_key[3]
                ),
                install_root: PathBuf::from(install_root.to_string_lossy()),
            },
        ));
    }
    candidates
        .into_iter()
        .max_by_key(|(version, _)| *version)
        .map(|(_, details)| details)
        .ok_or_else(|| {
            PlatformError::NotFound(
                "official OpenAI.Codex AppX package is not installed for the current user".into(),
            )
        })
}

#[cfg(target_os = "windows")]
fn desktop_cli_candidate(
    canonical_cache_root: &Path,
    candidate: PathBuf,
) -> Result<Option<(SystemTime, PathBuf)>, PlatformError> {
    if !candidate.is_file() {
        return Ok(None);
    }
    let modified = candidate
        .metadata()
        .and_then(|metadata| metadata.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let canonical = candidate.canonicalize().map_err(PlatformError::Io)?;
    Ok(canonical
        .starts_with(canonical_cache_root)
        .then_some((modified, canonical)))
}

#[cfg(target_os = "windows")]
fn find_desktop_cli_cache(local_app_data: &Path) -> Result<Option<PathBuf>, PlatformError> {
    let cache_root = local_app_data.join("OpenAI/Codex/bin");
    let canonical_cache_root = match cache_root.canonicalize() {
        Ok(root) => root,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(PlatformError::Io(error)),
    };
    let mut candidates = vec![cache_root.join("codex.exe")];

    if let Ok(entries) = cache_root.read_dir() {
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|file_type| file_type.is_dir()) {
                candidates.push(entry.path().join("codex.exe"));
            }
        }
    }

    candidates
        .into_iter()
        .map(|candidate| desktop_cli_candidate(&canonical_cache_root, candidate))
        .collect::<Result<Vec<_>, PlatformError>>()
        .map(|candidates| {
            candidates
                .into_iter()
                .flatten()
                .max_by_key(|(modified, _)| *modified)
                .map(|(_, candidate)| candidate)
        })
}

#[cfg(target_os = "windows")]
fn windows_codex_cli_runnable(path: &Path) -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    Command::new(path)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(any(target_os = "windows", test))]
fn resolve_windows_executable_codex_cli(
    packaged_codex_cli: &Path,
    cached_codex_cli: Option<PathBuf>,
    is_runnable: impl Fn(&Path) -> bool,
) -> Result<PathBuf, PlatformError> {
    let packaged = packaged_codex_cli.canonicalize().ok();
    if let (Some(cached), Some(packaged)) = (cached_codex_cli.as_ref(), packaged.as_ref())
        && let (Ok(cached_hash), Ok(packaged_hash)) = (sha256_file(cached), sha256_file(packaged))
        && cached_hash == packaged_hash
    {
        return Ok(cached.clone());
    }
    if let Some(packaged) = packaged
        && is_runnable(&packaged)
    {
        return Ok(packaged);
    }
    cached_codex_cli.ok_or_else(|| {
        PlatformError::NotFound(
            "no runnable Codex CLI was found in the Desktop-managed cache and the packaged CLI could not be executed directly; launch the official Desktop once to create the cache".into(),
        )
    })
}

#[cfg(target_os = "windows")]
fn windows_installation(
    details: WindowsPackageDetails,
    local_app_data: &Path,
) -> Result<DesktopInstallation, PlatformError> {
    windows_installation_with_probe(details, local_app_data, windows_codex_cli_runnable)
}

#[cfg(target_os = "windows")]
fn windows_installation_with_probe(
    details: WindowsPackageDetails,
    local_app_data: &Path,
    is_runnable: impl Fn(&Path) -> bool,
) -> Result<DesktopInstallation, PlatformError> {
    let install_root = details.install_root.canonicalize().map_err(|error| {
        PlatformError::NotFound(format!(
            "Codex Desktop package '{}' is unavailable: {error}",
            details.install_root.display()
        ))
    })?;
    let desktop_executable = install_root.join("app/ChatGPT.exe");
    let packaged_codex_cli = install_root.join("app/resources/codex.exe");
    let asar_path = install_root.join("app/resources/app.asar");
    if !desktop_executable.is_file() || !packaged_codex_cli.is_file() || !asar_path.is_file() {
        return Err(PlatformError::NotFound(format!(
            "Codex Desktop package '{}' does not contain the required executable, CLI, and app.asar resources",
            install_root.display()
        )));
    }
    // Older Windows builds cannot directly execute `codex.exe` from WindowsApps
    // and rely on the Desktop-managed cache under `%LOCALAPPDATA%\OpenAI\Codex\bin`.
    // Newer Desktop builds in app-package core runtime mode run the packaged
    // `codex.exe` directly and stop staging cache copies. Reuse a cache copy
    // when it matches the installed package hash; otherwise prefer the packaged
    // CLI when it is directly runnable, falling back to any cached copy when
    // WindowsApps ACLs block direct execution.
    let cached_codex_cli = find_desktop_cli_cache(local_app_data)?;
    let executable_codex_cli =
        resolve_windows_executable_codex_cli(&packaged_codex_cli, cached_codex_cli, is_runnable)?;

    Ok(DesktopInstallation {
        identity: DesktopIdentity::WindowsPackage {
            package_name: details.package_name,
            package_family_name: details.package_family_name,
            appx_activation: Some(details.appx_activation),
        },
        build: details.version.clone(),
        version: details.version,
        asar_integrity: sha256_file(&asar_path)?,
        install_root,
        desktop_launcher: desktop_executable.clone(),
        desktop_executable,
        packaged_codex_cli,
        executable_codex_cli,
    })
}

/// Read the standalone portable-installation override.
///
/// This is deliberately independent of the Gate A `CODEXHOST_PROBE_*` set: it
/// names an installation root on its own, so an unpacked Desktop can be located
/// without supplying package identity and version as well.
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn custom_install_root(
    value: impl Fn(&'static str) -> Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    value(CUSTOM_INSTALL_ROOT_ENV)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

#[cfg(target_os = "windows")]
fn windows_local_app_data() -> Result<PathBuf, PlatformError> {
    env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| {
            PlatformError::NotFound(
                "LOCALAPPDATA is unavailable; cannot locate the Desktop CLI cache".into(),
            )
        })
}

/// Locate the executable CLI maintained by Codex Desktop without enumerating
/// the installed AppX package.
///
/// Desktop helpers can preserve `CODEX_CLI_PATH` while dropping private
/// launcher state. This focused lookup lets the Shim recover the same
/// Desktop-managed CLI that normal installation discovery selects, without
/// paying the PackageManager cost on every helper invocation.
#[cfg(target_os = "windows")]
pub fn discover_desktop_managed_codex_cli() -> Result<PathBuf, PlatformError> {
    if let Some(root) = custom_install_root(env::var_os) {
        let installation = discover_codex_desktop_from_root(&root)?;
        let executable = canonical_existing_file(&installation.executable_codex_cli)?;
        if !executable.starts_with(&installation.install_root) {
            return Err(PlatformError::Invalid(format!(
                "portable Codex CLI '{}' resolves outside installation root '{}'",
                installation.executable_codex_cli.display(),
                installation.install_root.display()
            )));
        }
        return Ok(executable);
    }
    if let Ok(installation) = discover_registered_codex_desktop() {
        return canonical_existing_file(&installation.executable_codex_cli);
    }
    find_desktop_cli_cache(&windows_local_app_data()?)?.ok_or_else(|| {
        PlatformError::NotFound(
            "no runnable Codex CLI was found in the Desktop-managed cache; launch the official Desktop once to create it".into(),
        )
    })
}

#[cfg(all(test, target_os = "windows"))]
mod desktop_managed_cli_tests {
    use std::fs;

    use super::{desktop_cli_candidate, find_desktop_cli_cache};

    #[test]
    fn focused_cli_discovery_uses_only_the_desktop_managed_cache() {
        let root = crate::temporary_directory("desktop-managed-cli");
        let cache = root.join("OpenAI/Codex/bin/cache-build");
        fs::create_dir_all(&cache).expect("create Desktop-managed CLI cache");
        let expected = cache.join("codex.exe");
        fs::write(&expected, b"codex").expect("write cached Codex CLI");

        let discovered = find_desktop_cli_cache(&root)
            .expect("search Desktop-managed CLI cache")
            .expect("discover cached Codex CLI");
        assert_eq!(discovered, expected.canonicalize().expect("canonical CLI"));

        fs::remove_dir_all(root).expect("remove Desktop-managed CLI fixture");
    }

    #[test]
    fn focused_cli_discovery_does_not_consult_path() {
        let root = crate::temporary_directory("desktop-managed-cli-missing");
        let unrelated = root.join("path-entry");
        fs::create_dir_all(&unrelated).expect("create unrelated PATH directory");
        fs::write(unrelated.join("codex.exe"), b"codex").expect("write unrelated CLI");
        let original_path = std::env::var_os("PATH");

        // The lookup takes an explicit Desktop cache root and never reads PATH.
        let discovered = find_desktop_cli_cache(&root).expect("search empty Desktop cache");
        assert!(discovered.is_none());
        assert_eq!(std::env::var_os("PATH"), original_path);

        fs::remove_dir_all(root).expect("remove unrelated PATH fixture");
    }

    #[test]
    fn focused_cli_discovery_rejects_candidates_outside_the_cache_root() {
        let root = crate::temporary_directory("desktop-managed-cli-containment");
        let cache = root.join("OpenAI/Codex/bin");
        fs::create_dir_all(&cache).expect("create Desktop-managed CLI cache");
        let outside = root.join("outside-codex.exe");
        fs::write(&outside, b"codex").expect("write outside CLI");

        let candidate = desktop_cli_candidate(
            &cache.canonicalize().expect("canonical cache root"),
            outside,
        )
        .expect("inspect outside CLI");
        assert!(candidate.is_none());

        fs::remove_dir_all(root).expect("remove containment fixture");
    }
}

#[cfg(target_os = "windows")]
pub fn discover_codex_desktop() -> Result<DesktopInstallation, PlatformError> {
    if let Some(details) = probe_package_details(env::var_os)? {
        return windows_installation(details, &windows_local_app_data()?);
    }
    // A portable installation - an MSIX that was extracted rather than
    // installed - registers no AppX package, so the PackageManager lookup below
    // cannot find it. Honouring the override here rather than at each call site
    // keeps every entry point working, including the argument-less `codexhost`
    // and `codexhost inspect`.
    if let Some(root) = custom_install_root(env::var_os) {
        return discover_codex_desktop_from_root(&root);
    }
    discover_registered_codex_desktop()
}

/// Discover the current user's registered Store installation, ignoring overrides.
#[cfg(target_os = "windows")]
pub fn discover_registered_codex_desktop() -> Result<DesktopInstallation, PlatformError> {
    let details = discover_installed_windows_package()?;
    windows_installation(details, &windows_local_app_data()?)
}

/// Best-effort validation of a marketing or build version string.
/// Rejects empty values, non-version strings, and the misleading placeholder "0.0.0.0".
#[cfg(any(target_os = "windows", test))]
fn validate_desktop_version(version: &str) -> Option<String> {
    let trimmed = version.trim();
    if !trimmed.is_empty()
        && trimmed != "0.0.0.0"
        && trimmed.len() <= 64
        && trimmed.starts_with(|c: char| c.is_ascii_digit())
        && trimmed.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-' || byte == b'+'
        })
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

/// Best-effort read of the packaged Desktop version from `AppxManifest.xml`.
#[cfg(any(target_os = "windows", test))]
fn parse_manifest_version(content: &str) -> Option<String> {
    let identity = content.find("<Identity")?;
    let rest = &content[identity..];
    let marker = rest.find("Version=")?;
    let after = &rest[marker + "Version=".len()..];
    let value = after.strip_prefix('"')?;
    let raw = &value[..value.find('"')?];
    validate_desktop_version(raw)
}

/// Best-effort read of the "version" field from a `package.json` file.
#[cfg(any(target_os = "windows", test))]
fn parse_package_json_version(content: &str) -> Option<String> {
    let pkg: serde_json::Value = serde_json::from_str(content).ok()?;
    let raw = pkg.get("version")?.as_str()?;
    validate_desktop_version(raw)
}

#[cfg(any(target_os = "windows", test))]
const MAX_VERSION_METADATA_BYTES: u64 = 1024 * 1024;

#[cfg(any(target_os = "windows", test))]
fn read_version_metadata(path: &Path) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut content = String::new();
    let size = file
        .take(MAX_VERSION_METADATA_BYTES + 1)
        .read_to_string(&mut content)
        .ok()?;
    (size as u64 <= MAX_VERSION_METADATA_BYTES).then_some(content)
}

/// Reads the desktop version from a portable installation across candidate metadata sources:
/// 1. `AppxManifest.xml` (package or app root)
/// 2. `app.asar` package.json
/// 3. `package.json` on disk
#[cfg(any(target_os = "windows", test))]
fn portable_desktop_version(
    package_root: &Path,
    app_root: &Path,
    asar_path: &Path,
) -> Option<String> {
    // 1. Try AppxManifest.xml from package_root or app_root
    for dir in [package_root, app_root] {
        if let Some(content) = read_version_metadata(&dir.join("AppxManifest.xml"))
            && let Some(version) = parse_manifest_version(&content)
        {
            return Some(version);
        }
    }

    // 2. Try app.asar package.json
    if asar_path.is_file()
        && let Some(version) = parse_asar_package_json_version(asar_path)
    {
        return Some(version);
    }

    // 3. Try package.json on disk
    let candidates = [
        app_root.join("package.json"),
        package_root.join("package.json"),
        app_root.join("resources/app/package.json"),
        app_root.join("resources/package.json"),
    ];
    for path in &candidates {
        if let Some(content) = read_version_metadata(path)
            && let Some(version) = parse_package_json_version(&content)
        {
            return Some(version);
        }
    }

    None
}

/// Discover Codex Desktop from an explicitly supplied installation directory.
///
/// This supports portable/unpacked installations (for example an MSIX that was
/// extracted rather than installed) where no AppX package is registered for the
/// current user, so the Windows PackageManager lookup would otherwise fail. The
/// supplied directory may be the package root or its `app` payload directory.
#[cfg(target_os = "windows")]
pub fn discover_codex_desktop_from_root(
    install_root: &Path,
) -> Result<DesktopInstallation, PlatformError> {
    let supplied_root = install_root.canonicalize().map_err(|error| {
        PlatformError::NotFound(format!(
            "Codex Desktop directory '{}' is unavailable: {error}",
            install_root.display()
        ))
    })?;
    let (package_root, app_root) = if supplied_root.join("app/ChatGPT.exe").is_file() {
        (supplied_root.clone(), supplied_root.join("app"))
    } else if supplied_root.join("ChatGPT.exe").is_file() {
        let package_root = supplied_root
            .parent()
            .filter(|parent| parent.join("app") == supplied_root)
            .unwrap_or(&supplied_root)
            .to_path_buf();
        (package_root, supplied_root.clone())
    } else {
        return Err(PlatformError::NotFound(format!(
            "Codex Desktop directory '{}' does not contain app/ChatGPT.exe or ChatGPT.exe",
            supplied_root.display()
        )));
    };
    let desktop_executable = app_root.join("ChatGPT.exe");
    let packaged_codex_cli = app_root.join("resources/codex.exe");
    let asar_path = app_root.join("resources/app.asar");
    if !packaged_codex_cli.is_file() || !asar_path.is_file() {
        return Err(PlatformError::NotFound(format!(
            "Codex Desktop directory '{}' does not contain the required codex.exe and app.asar resources beside ChatGPT.exe",
            supplied_root.display()
        )));
    }
    let executable_codex_cli = packaged_codex_cli.clone();

    let version = portable_desktop_version(&package_root, &app_root, &asar_path)
        .unwrap_or_else(|| "unknown".to_owned());

    Ok(DesktopInstallation {
        identity: DesktopIdentity::WindowsPackage {
            package_name: WINDOWS_CODEX_PACKAGE_NAME.to_owned(),
            package_family_name: format!("{WINDOWS_CODEX_PACKAGE_NAME}_portable"),
            appx_activation: None,
        },
        build: version.clone(),
        version,
        asar_integrity: sha256_file(&asar_path)?,
        install_root: package_root,
        desktop_launcher: desktop_executable.clone(),
        desktop_executable,
        packaged_codex_cli,
        executable_codex_cli,
    })
}

#[cfg(all(test, target_os = "windows"))]
mod windows_tests {
    use std::collections::HashMap;
    use std::ffi::OsString;
    use std::fs;
    use std::path::PathBuf;

    use super::{WindowsPackageDetails, probe_package_details, windows_installation_with_probe};
    use crate::{
        CUSTOM_INSTALL_ROOT_ENV, PROBE_APP_USER_MODEL_ID_ENV, PROBE_DESKTOP_VERSION_ENV,
        PROBE_INSTALL_ROOT_ENV, PROBE_PACKAGE_FAMILY_ENV, PROBE_PACKAGE_FULL_NAME_ENV,
        PROBE_PACKAGE_NAME_ENV,
    };
    use crate::{
        DesktopIdentity, PlatformError, WindowsAppxActivationIdentity, temporary_directory,
    };

    #[test]
    fn gate_override_is_optional_but_must_be_complete() {
        assert_eq!(
            probe_package_details(|_| None).expect("no Gate override"),
            None
        );

        let partial = HashMap::from([(PROBE_PACKAGE_NAME_ENV, OsString::from("OpenAI.Codex"))]);
        let error = probe_package_details(|name| partial.get(name).cloned())
            .expect_err("partial Gate override must fail");
        assert!(
            matches!(error, PlatformError::Invalid(message) if message.contains("must set all"))
        );

        let complete = HashMap::from([
            (PROBE_PACKAGE_NAME_ENV, OsString::from("OpenAI.Codex")),
            (
                PROBE_PACKAGE_FAMILY_ENV,
                OsString::from("OpenAI.Codex_family"),
            ),
            (
                PROBE_PACKAGE_FULL_NAME_ENV,
                OsString::from("OpenAI.Codex_1.2.3.4_x64_family"),
            ),
            (
                PROBE_APP_USER_MODEL_ID_ENV,
                OsString::from("OpenAI.Codex_family!App"),
            ),
            (PROBE_DESKTOP_VERSION_ENV, OsString::from("1.2.3.4")),
            (PROBE_INSTALL_ROOT_ENV, OsString::from("C:\\Codex")),
        ]);
        assert_eq!(
            probe_package_details(|name| complete.get(name).cloned())
                .expect("complete Gate override"),
            Some(WindowsPackageDetails {
                package_name: "OpenAI.Codex".into(),
                package_family_name: "OpenAI.Codex_family".into(),
                appx_activation: WindowsAppxActivationIdentity {
                    package_full_name: "OpenAI.Codex_1.2.3.4_x64_family".into(),
                    app_user_model_id: "OpenAI.Codex_family!App".into(),
                },
                version: "1.2.3.4".into(),
                install_root: PathBuf::from("C:\\Codex"),
            })
        );
    }

    #[test]
    fn validates_package_layout_and_uses_the_packaged_cli() {
        let root = temporary_directory("codexhost-windows-installation");
        let install_root = root.join("WindowsApps/OpenAI.Codex_1.2.3.4_x64");
        let desktop = install_root.join("app/ChatGPT.exe");
        let packaged_cli = install_root.join("app/resources/codex.exe");
        let app_asar = install_root.join("app/resources/app.asar");
        fs::create_dir_all(desktop.parent().expect("Desktop parent"))
            .expect("create Desktop directory");
        fs::create_dir_all(packaged_cli.parent().expect("CLI parent"))
            .expect("create CLI directory");
        fs::write(&desktop, b"desktop").expect("write Desktop executable");
        fs::write(&packaged_cli, b"packaged codex cli").expect("write packaged CLI");
        fs::write(&app_asar, b"reviewed app asar").expect("write app.asar");

        let local_app_data = root.join("LocalAppData");
        let cached_cli = local_app_data.join("OpenAI/Codex/bin/version/codex.exe");
        fs::create_dir_all(cached_cli.parent().expect("cache parent")).expect("create CLI cache");
        fs::write(&cached_cli, b"different cached codex cli").expect("write cached CLI");

        let package_details = || WindowsPackageDetails {
            package_name: "OpenAI.Codex".into(),
            package_family_name: "OpenAI.Codex_family".into(),
            appx_activation: WindowsAppxActivationIdentity {
                package_full_name: "OpenAI.Codex_1.2.3.4_x64_family".into(),
                app_user_model_id: "OpenAI.Codex_family!App".into(),
            },
            version: "1.2.3.4".into(),
            install_root: install_root.clone(),
        };

        // When the packaged CLI is directly runnable, it wins over a stale cache copy.
        let installation =
            windows_installation_with_probe(package_details(), &local_app_data, |_| true)
                .expect("valid Windows installation");

        assert_eq!(
            installation.identity,
            DesktopIdentity::WindowsPackage {
                package_name: "OpenAI.Codex".into(),
                package_family_name: "OpenAI.Codex_family".into(),
                appx_activation: Some(WindowsAppxActivationIdentity {
                    package_full_name: "OpenAI.Codex_1.2.3.4_x64_family".into(),
                    app_user_model_id: "OpenAI.Codex_family!App".into(),
                }),
            }
        );
        assert_eq!(installation.version, "1.2.3.4");
        assert_eq!(installation.build, "1.2.3.4");
        assert!(installation.asar_integrity.starts_with("sha256:"));
        assert_eq!(
            installation.install_root,
            install_root.canonicalize().expect("canonical install root")
        );
        assert_eq!(
            installation.executable_codex_cli,
            packaged_cli.canonicalize().expect("canonical packaged CLI")
        );

        // When WindowsApps ACLs prevent direct execution, fall back to the cache copy.
        let fallback =
            windows_installation_with_probe(package_details(), &local_app_data, |_| false)
                .expect("Windows installation falling back to cache");
        assert_eq!(
            fallback.executable_codex_cli,
            cached_cli.canonicalize().expect("canonical cached CLI")
        );

        // Removing the stale cache copy (or the whole cache) must not break
        // discovery when the packaged CLI is runnable.
        fs::remove_dir_all(&local_app_data).expect("remove Desktop CLI cache");
        let installation =
            windows_installation_with_probe(package_details(), &local_app_data, |_| true)
                .expect("valid Windows installation without a Desktop CLI cache");
        assert_eq!(
            installation.executable_codex_cli,
            packaged_cli.canonicalize().expect("canonical packaged CLI")
        );

        fs::remove_dir_all(root).expect("remove Windows installation fixture");
    }

    fn portable_fixture(name: &str, manifest: Option<&[u8]>) -> (PathBuf, PathBuf) {
        let root = temporary_directory(name);
        let install_root = root.join("CodexPortable");
        let desktop = install_root.join("app/ChatGPT.exe");
        let packaged_cli = install_root.join("app/resources/codex.exe");
        let app_asar = install_root.join("app/resources/app.asar");
        fs::create_dir_all(packaged_cli.parent().expect("CLI parent"))
            .expect("create portable layout");
        fs::write(&desktop, b"desktop").expect("write Desktop executable");
        fs::write(&packaged_cli, b"packaged codex cli").expect("write packaged CLI");
        fs::write(&app_asar, b"portable app asar").expect("write app.asar");
        if let Some(manifest) = manifest {
            fs::write(install_root.join("AppxManifest.xml"), manifest).expect("write AppxManifest");
        }
        (root, install_root)
    }

    #[test]
    fn custom_root_discovers_a_portable_installation_without_a_registered_package() {
        let (root, install_root) = portable_fixture(
            "codexhost-windows-custom-root",
            Some(
                b"<?xml version=\"1.0\"?><Package><Identity Name=\"OpenAI.Codex\" Version=\"2.5.1.0\"/></Package>",
            ),
        );

        let installation =
            super::discover_codex_desktop_from_root(&install_root).expect("portable installation");

        assert_eq!(
            installation.identity,
            DesktopIdentity::WindowsPackage {
                package_name: "OpenAI.Codex".into(),
                package_family_name: "OpenAI.Codex_portable".into(),
                appx_activation: None,
            }
        );
        assert_eq!(installation.version, "2.5.1.0");
        assert_eq!(installation.build, "2.5.1.0");
        assert_eq!(
            installation.desktop_executable,
            install_root
                .canonicalize()
                .expect("canonical install root")
                .join("app/ChatGPT.exe")
        );
        assert_eq!(
            installation.desktop_launcher,
            installation.desktop_executable
        );
        assert!(installation.asar_integrity.starts_with("sha256:"));
        assert_eq!(
            installation.executable_codex_cli,
            installation.packaged_codex_cli
        );

        fs::remove_dir_all(root).expect("remove portable fixture");
    }

    #[test]
    fn custom_app_directory_discovers_the_same_portable_installation() {
        let (root, install_root) = portable_fixture(
            "codexhost-windows-custom-app-directory",
            Some(
                b"<?xml version=\"1.0\"?><Package><Identity Name=\"OpenAI.Codex\" Version=\"2.5.1.0\"/></Package>",
            ),
        );
        let app_root = install_root.join("app");

        let installation =
            super::discover_codex_desktop_from_root(&app_root).expect("portable app directory");

        assert_eq!(
            installation.install_root,
            install_root.canonicalize().expect("canonical package root")
        );
        assert_eq!(
            installation.desktop_executable,
            app_root
                .canonicalize()
                .expect("canonical app root")
                .join("ChatGPT.exe")
        );
        assert_eq!(installation.version, "2.5.1.0");

        fs::remove_dir_all(root).expect("remove portable app-directory fixture");
    }

    #[test]
    fn custom_root_without_a_manifest_falls_back_to_unknown_version() {
        let (root, install_root) = portable_fixture("codexhost-windows-no-manifest", None);

        let installation =
            super::discover_codex_desktop_from_root(&install_root).expect("portable installation");

        assert_eq!(installation.version, "unknown");
        assert_eq!(installation.build, "unknown");

        fs::remove_dir_all(root).expect("remove portable fixture");
    }

    #[test]
    fn custom_root_without_manifest_reads_version_from_asar() {
        let (root, install_root) = portable_fixture("codexhost-windows-asar-version", None);
        let asar_path = install_root.join("app/resources/app.asar");
        let asar_bytes = super::portable_version_tests::create_fake_asar(
            r#"{"name":"ChatGPT","version":"26.1021.3705.0"}"#,
        );
        fs::write(&asar_path, asar_bytes).expect("write fake asar");

        let installation =
            super::discover_codex_desktop_from_root(&install_root).expect("portable installation");

        assert_eq!(installation.version, "26.1021.3705.0");
        assert_eq!(installation.build, "26.1021.3705.0");

        fs::remove_dir_all(root).expect("remove portable fixture");
    }

    #[test]
    fn custom_root_without_manifest_reads_version_from_package_json() {
        let (root, install_root) = portable_fixture("codexhost-windows-pkg-json-version", None);
        let pkg_json = install_root.join("app/package.json");
        fs::write(&pkg_json, b"{\"version\":\"26.1021.3705.0\"}").expect("write package.json");

        let installation =
            super::discover_codex_desktop_from_root(&install_root).expect("portable installation");

        assert_eq!(installation.version, "26.1021.3705.0");
        assert_eq!(installation.build, "26.1021.3705.0");

        fs::remove_dir_all(root).expect("remove portable fixture");
    }

    #[test]
    fn custom_root_rejects_directories_without_the_desktop_payload() {
        let root = temporary_directory("codexhost-windows-empty-root");
        assert!(matches!(
            super::discover_codex_desktop_from_root(&root),
            Err(PlatformError::NotFound(_))
        ));
        assert!(matches!(
            super::discover_codex_desktop_from_root(&root.join("absent")),
            Err(PlatformError::NotFound(_))
        ));
        fs::remove_dir_all(root).expect("remove empty fixture");
    }

    #[test]
    fn portable_version_parsing_is_best_effort() {
        let root = temporary_directory("codexhost-version-parse");
        let app_root = root.join("app");
        let asar_path = app_root.join("resources/app.asar");
        assert_eq!(
            super::portable_desktop_version(&root, &app_root, &asar_path),
            None
        );
        fs::write(
            root.join("AppxManifest.xml"),
            b"<Package><Identity Name=\"OpenAI.Codex\" Version=\"1.2.3.4\"/></Package>",
        )
        .expect("write versioned manifest");
        assert_eq!(
            super::portable_desktop_version(&root, &app_root, &asar_path).as_deref(),
            Some("1.2.3.4")
        );
        fs::write(root.join("AppxManifest.xml"), b"not xml").expect("write invalid manifest");
        assert_eq!(
            super::portable_desktop_version(&root, &app_root, &asar_path),
            None
        );
        fs::remove_dir_all(root).expect("remove version fixture");
    }

    #[test]
    fn custom_install_root_override_stands_alone() {
        // Unlike the Gate A set, this override is read on its own and an empty
        // value is treated as absent.
        assert_eq!(super::custom_install_root(|_| None), None);
        assert_eq!(super::custom_install_root(|_| Some(OsString::new())), None);
        assert_eq!(
            super::custom_install_root(|name| (name == CUSTOM_INSTALL_ROOT_ENV)
                .then(|| OsString::from(r"C:\CodexPortable"))),
            Some(PathBuf::from(r"C:\CodexPortable"))
        );
    }
}

#[cfg(target_os = "macos")]
const CODEX_BUNDLE_IDENTIFIER: &str = "com.openai.codex";
#[cfg(target_os = "macos")]
const MACH_O_MAGICS: [[u8; 4]; 8] = [
    [0xfe, 0xed, 0xfa, 0xce],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xfe, 0xed, 0xfa, 0xcf],
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
    [0xbe, 0xba, 0xfe, 0xca],
    [0xca, 0xfe, 0xba, 0xbf],
    [0xbf, 0xba, 0xfe, 0xca],
];

#[cfg(target_os = "macos")]
fn required_string<'a>(
    dictionary: &'a plist::Dictionary,
    key: &str,
    bundle: &Path,
) -> Result<&'a str, PlatformError> {
    dictionary
        .get(key)
        .and_then(Value::as_string)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            PlatformError::Invalid(format!(
                "Codex App '{}' has no string {key}",
                bundle.display()
            ))
        })
}

#[cfg(target_os = "macos")]
fn macos_asar_integrity(
    dictionary: &plist::Dictionary,
    bundle: &Path,
) -> Result<String, PlatformError> {
    let official = dictionary
        .get("ElectronAsarIntegrity")
        .and_then(Value::as_dictionary)
        .and_then(|entries| entries.get("Resources/app.asar"))
        .and_then(Value::as_dictionary)
        .and_then(|entry| {
            let algorithm = entry.get("algorithm")?.as_string()?;
            let hash = entry.get("hash")?.as_string()?;
            (algorithm == "SHA256"
                && hash.len() == 64
                && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .then(|| format!("sha256:{}", hash.to_ascii_lowercase()))
        });
    official.map_or_else(
        || sha256_file(&bundle.join("Contents/Resources/app.asar")),
        Ok,
    )
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) fn canonical_unix_executable(
    path: &Path,
    label: &str,
) -> Result<PathBuf, PlatformError> {
    let metadata = path.symlink_metadata().map_err(|error| {
        PlatformError::NotFound(format!(
            "{label} '{}' is unavailable: {error}",
            path.display()
        ))
    })?;
    if !metadata.file_type().is_file() || metadata.permissions().mode() & 0o111 == 0 {
        return Err(PlatformError::Invalid(format!(
            "{label} '{}' is not an executable regular file",
            path.display()
        )));
    }
    path.canonicalize().map_err(PlatformError::Io)
}

#[cfg(target_os = "macos")]
fn canonical_macho_executable(path: &Path, label: &str) -> Result<PathBuf, PlatformError> {
    let canonical = canonical_unix_executable(path, label)?;
    let mut magic = [0_u8; 4];
    File::open(&canonical)?
        .read_exact(&mut magic)
        .map_err(|error| {
            PlatformError::Invalid(format!(
                "{label} '{}' has no complete Mach-O header: {error}",
                path.display()
            ))
        })?;
    if !MACH_O_MAGICS.contains(&magic) {
        return Err(PlatformError::Invalid(format!(
            "{label} '{}' is not a Mach-O executable",
            path.display()
        )));
    }
    Ok(canonical)
}

#[cfg(target_os = "macos")]
fn inspect_bundle(bundle: &Path) -> Result<DesktopInstallation, PlatformError> {
    let bundle = bundle.canonicalize().map_err(|error| {
        PlatformError::NotFound(format!(
            "Codex App bundle '{}' is unavailable: {error}",
            bundle.display()
        ))
    })?;
    let plist_path = bundle.join("Contents/Info.plist");
    let value = Value::from_file(&plist_path).map_err(|error| {
        PlatformError::Invalid(format!(
            "Codex App Info.plist '{}' is invalid: {error}",
            plist_path.display()
        ))
    })?;
    let dictionary = value.as_dictionary().ok_or_else(|| {
        PlatformError::Invalid(format!(
            "Codex App Info.plist '{}' is not a dictionary",
            plist_path.display()
        ))
    })?;
    let bundle_identifier = required_string(dictionary, "CFBundleIdentifier", &bundle)?;
    if bundle_identifier != CODEX_BUNDLE_IDENTIFIER {
        return Err(PlatformError::Invalid(format!(
            "App bundle '{}' has unexpected identifier '{bundle_identifier}'",
            bundle.display()
        )));
    }
    let executable_name = required_string(dictionary, "CFBundleExecutable", &bundle)?;
    if Path::new(executable_name).components().count() != 1 {
        return Err(PlatformError::Invalid(format!(
            "App bundle '{}' has unsafe CFBundleExecutable '{executable_name}'",
            bundle.display()
        )));
    }
    let version = required_string(dictionary, "CFBundleShortVersionString", &bundle)?.to_owned();
    let build = required_string(dictionary, "CFBundleVersion", &bundle)?.to_owned();
    let asar_integrity = macos_asar_integrity(dictionary, &bundle)?;
    let desktop_executable = canonical_macho_executable(
        &bundle.join("Contents/MacOS").join(executable_name),
        "Desktop executable",
    )?;
    // Desktop 26.924+ packages the CLI in its own app bundle and only launches
    // that copy; older builds ship the flat legacy CLI.
    let mut cli_path =
        bundle.join("Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
    if matches!(cli_path.symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
    {
        cli_path = bundle.join("Contents/Resources/codex");
    }
    let packaged_codex_cli = canonical_macho_executable(&cli_path, "Codex CLI")?;
    if !desktop_executable.starts_with(&bundle) || !packaged_codex_cli.starts_with(&bundle) {
        return Err(PlatformError::Invalid(format!(
            "App bundle '{}' resolves an executable outside the bundle",
            bundle.display()
        )));
    }

    Ok(DesktopInstallation {
        identity: DesktopIdentity::MacOsBundle {
            bundle_identifier: bundle_identifier.to_owned(),
        },
        version,
        build,
        asar_integrity,
        install_root: bundle,
        desktop_launcher: desktop_executable.clone(),
        desktop_executable,
        packaged_codex_cli: packaged_codex_cli.clone(),
        executable_codex_cli: packaged_codex_cli,
    })
}

#[cfg(target_os = "macos")]
fn discover_from_candidates(
    candidates: impl IntoIterator<Item = PathBuf>,
) -> Result<DesktopInstallation, PlatformError> {
    let mut installations = Vec::new();
    let mut invalid = Vec::new();
    for candidate in candidates {
        if !candidate.exists() {
            continue;
        }
        match inspect_bundle(&candidate) {
            Ok(installation) => installations.push(installation),
            Err(error) => invalid.push(format!("{}: {error}", candidate.display())),
        }
    }
    match installations.len() {
        1 => Ok(installations.remove(0)),
        0 if invalid.is_empty() => Err(PlatformError::NotFound(
            "official Codex App was not found in /Applications or ~/Applications".into(),
        )),
        0 => Err(PlatformError::Invalid(format!(
            "no valid official Codex App candidate: {}",
            invalid.join("; ")
        ))),
        _ => Err(PlatformError::Invalid(format!(
            "multiple valid official Codex App installations were found: {}",
            installations
                .iter()
                .map(|installation| installation.install_root.display().to_string())
                .collect::<Vec<_>>()
                .join(", ")
        ))),
    }
}

#[cfg(target_os = "macos")]
fn discover_with_custom_root(
    custom_root: Option<PathBuf>,
    candidates: impl FnOnce() -> Vec<PathBuf>,
) -> Result<DesktopInstallation, PlatformError> {
    match custom_root {
        Some(root) => inspect_bundle(&root),
        None => discover_from_candidates(candidates()),
    }
}

#[cfg(target_os = "macos")]
pub fn discover_codex_desktop() -> Result<DesktopInstallation, PlatformError> {
    discover_with_custom_root(custom_install_root(env::var_os), || {
        let mut candidates = vec![
            PathBuf::from("/Applications/Codex.app"),
            PathBuf::from("/Applications/ChatGPT.app"),
        ];
        if let Some(home) = std::env::var_os("HOME") {
            let applications = PathBuf::from(home).join("Applications");
            candidates.push(applications.join("Codex.app"));
            candidates.push(applications.join("ChatGPT.app"));
        }
        candidates
    })
}

/// Resolve a helper's official CLI from a validated Desktop bundle, never PATH.
/// An explicit installation root is authoritative, including when invalid.
#[cfg(target_os = "macos")]
pub fn discover_desktop_managed_codex_cli() -> Result<PathBuf, PlatformError> {
    let installation = match custom_install_root(env::var_os) {
        Some(root) => inspect_bundle(&root)?,
        None => discover_codex_desktop()?,
    };
    Ok(installation.executable_codex_cli)
}

/// Inspect an explicit macOS bundle without selecting another installation.
#[cfg(target_os = "macos")]
pub fn discover_codex_desktop_from_root(root: &Path) -> Result<DesktopInstallation, PlatformError> {
    inspect_bundle(root)
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn discover_codex_desktop() -> Result<DesktopInstallation, PlatformError> {
    Err(PlatformError::Unsupported(
        "the Codex Desktop probe currently supports Windows, macOS, and Linux only",
    ))
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::path::PathBuf;

    use super::{
        DesktopIdentity, PlatformError, discover_from_candidates, discover_with_custom_root,
    };
    use crate::temporary_directory;

    fn temporary_bundle(name: &str, bundle_identifier: &str, include_cli: bool) -> PathBuf {
        let bundle = temporary_directory("codexhost-platform-bundle").join(name);
        fs::create_dir_all(bundle.join("Contents/MacOS")).expect("create MacOS directory");
        fs::create_dir_all(bundle.join("Contents/Resources")).expect("create Resources directory");
        fs::write(
            bundle.join("Contents/Info.plist"),
            format!(
                concat!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
                    "<plist version=\"1.0\"><dict>",
                    "<key>CFBundleIdentifier</key><string>{}</string>",
                    "<key>CFBundleExecutable</key><string>ChatGPT</string>",
                    "<key>CFBundleShortVersionString</key><string>1.2.3</string>",
                    "<key>CFBundleVersion</key><string>456</string>",
                    "</dict></plist>"
                ),
                bundle_identifier
            ),
        )
        .expect("write plist");
        fs::write(
            bundle.join("Contents/Resources/app.asar"),
            b"reviewed app asar",
        )
        .expect("write app.asar");
        for path in [
            Some(bundle.join("Contents/MacOS/ChatGPT")),
            include_cli.then(|| bundle.join("Contents/Resources/codex")),
        ]
        .into_iter()
        .flatten()
        {
            fs::write(&path, [0xcf, 0xfa, 0xed, 0xfe]).expect("write Mach-O marker");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755))
                .expect("make fixture executable");
        }
        bundle
    }

    #[test]
    fn discovers_a_valid_macos_bundle_under_current_or_legacy_app_names() {
        for app_name in ["Codex.app", "ChatGPT.app"] {
            let bundle = temporary_bundle(app_name, "com.openai.codex", true);
            let installation = discover_from_candidates([bundle.clone()]).expect("valid bundle");
            assert_eq!(installation.version, "1.2.3");
            assert_eq!(installation.build, "456");
            assert!(installation.asar_integrity.starts_with("sha256:"));
            assert_eq!(
                installation.install_root,
                bundle.canonicalize().expect("bundle")
            );
            assert_eq!(
                installation.identity,
                DesktopIdentity::MacOsBundle {
                    bundle_identifier: "com.openai.codex".into()
                }
            );
            assert_eq!(
                installation.packaged_codex_cli,
                installation.executable_codex_cli
            );
        }
    }

    #[test]
    fn prefers_nested_cli_over_legacy_path_when_present() {
        for include_legacy_cli in [false, true] {
            let bundle = temporary_bundle("ChatGPT.app", "com.openai.codex", include_legacy_cli);
            let nested_cli =
                bundle.join("Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
            fs::create_dir_all(nested_cli.parent().expect("CLI parent"))
                .expect("create nested CLI directory");
            fs::copy(bundle.join("Contents/MacOS/ChatGPT"), &nested_cli)
                .expect("copy executable fixture");
            let installation = discover_from_candidates([bundle.clone()]).expect("valid bundle");
            let expected = nested_cli.canonicalize().expect("CLI path");
            assert_eq!(installation.packaged_codex_cli, expected);
            assert_eq!(installation.executable_codex_cli, expected);
        }
    }

    #[test]
    fn explicit_install_root_is_authoritative_over_default_candidates() {
        let default = temporary_bundle("ChatGPT.app", "com.openai.codex", true);
        let custom = temporary_bundle("CodexSide.app", "com.openai.codex", true);

        let installation = discover_with_custom_root(Some(custom.clone()), || {
            panic!("default candidates must not be consulted")
        })
        .expect("custom bundle");
        assert_eq!(
            installation.install_root,
            custom.canonicalize().expect("bundle")
        );

        let installation =
            discover_with_custom_root(None, || vec![default.clone()]).expect("default bundle");
        assert_eq!(
            installation.install_root,
            default.canonicalize().expect("bundle")
        );

        let invalid = temporary_bundle("Wrong.app", "example.invalid", true);
        assert!(matches!(
            discover_with_custom_root(Some(invalid), || vec![default]),
            Err(PlatformError::Invalid(_))
        ));
    }

    #[test]
    fn rejects_wrong_bundle_identity_and_missing_cli() {
        let wrong = temporary_bundle("Wrong.app", "example.invalid", true);
        let missing = temporary_bundle("Missing.app", "com.openai.codex", false);
        assert!(matches!(
            discover_from_candidates([wrong]),
            Err(PlatformError::Invalid(_))
        ));
        assert!(matches!(
            discover_from_candidates([missing]),
            Err(PlatformError::Invalid(_))
        ));
    }

    #[test]
    fn rejects_cli_symlink_outside_bundle() {
        for relative_path in [
            "Contents/Resources/codex",
            "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        ] {
            let bundle = temporary_bundle("Codex.app", "com.openai.codex", false);
            let external = bundle.parent().expect("parent").join("external-codex");
            fs::write(&external, [0xcf, 0xfa, 0xed, 0xfe]).expect("write external CLI");
            fs::set_permissions(&external, fs::Permissions::from_mode(0o755))
                .expect("make external CLI executable");
            let cli_path = bundle.join(relative_path);
            fs::create_dir_all(cli_path.parent().expect("CLI parent"))
                .expect("create CLI directory");
            symlink(&external, cli_path).expect("link external CLI");
            assert!(matches!(
                discover_from_candidates([bundle]),
                Err(PlatformError::Invalid(_))
            ));
        }
    }

    #[test]
    fn rejects_ambiguous_valid_bundles() {
        let first = temporary_bundle("First.app", "com.openai.codex", true);
        let second = temporary_bundle("Second.app", "com.openai.codex", true);
        assert!(matches!(
            discover_from_candidates([first, second]),
            Err(PlatformError::Invalid(message)) if message.contains("multiple valid")
        ));
    }
}

#[cfg(test)]
mod portable_version_tests {
    use super::{
        parse_asar_package_json_version, parse_manifest_version, parse_package_json_version,
        portable_desktop_version, validate_desktop_version,
    };
    use crate::temporary_directory;
    use std::fs;

    pub(super) fn create_fake_asar(pkg_json: &str) -> Vec<u8> {
        let pkg_bytes = pkg_json.as_bytes();
        let header_obj = format!(
            r#"{{"files":{{"package.json":{{"size":{},"offset":"0"}}}}}}"#,
            pkg_bytes.len()
        );
        fake_asar_with_header(&header_obj, pkg_bytes)
    }

    fn fake_asar_with_header(header: &str, data: &[u8]) -> Vec<u8> {
        let json_bytes = header.as_bytes();
        let json_len = json_bytes.len() as u32;
        let pad = (4 - (json_len % 4)) % 4;
        let header_size = 4 + 4 + json_len + pad;

        let mut asar = Vec::new();
        asar.extend_from_slice(&4_u32.to_le_bytes());
        asar.extend_from_slice(&header_size.to_le_bytes());
        asar.extend_from_slice(&(json_len + pad + 4).to_le_bytes());
        asar.extend_from_slice(&json_len.to_le_bytes());
        asar.extend_from_slice(json_bytes);
        asar.extend(std::iter::repeat_n(0, pad as usize));
        asar.extend_from_slice(data);
        asar
    }

    #[test]
    fn validates_desktop_version_and_rejects_placeholder_and_invalid() {
        assert_eq!(
            validate_desktop_version("26.1021.3705.0").as_deref(),
            Some("26.1021.3705.0")
        );
        assert_eq!(validate_desktop_version("1.2.3").as_deref(), Some("1.2.3"));
        assert_eq!(
            validate_desktop_version("1.2.3-beta.1").as_deref(),
            Some("1.2.3-beta.1")
        );
        assert_eq!(validate_desktop_version("0.0.0.0"), None);
        assert_eq!(validate_desktop_version(""), None);
        assert_eq!(validate_desktop_version("not_a_version"), None);
    }

    #[test]
    fn parses_manifest_version() {
        let xml = r#"<?xml version="1.0"?><Package><Identity Name="OpenAI.Codex" Version="26.1021.2667.0"/></Package>"#;
        assert_eq!(
            parse_manifest_version(xml).as_deref(),
            Some("26.1021.2667.0")
        );

        let placeholder_xml =
            r#"<Package><Identity Name="OpenAI.Codex" Version="0.0.0.0"/></Package>"#;
        assert_eq!(parse_manifest_version(placeholder_xml), None);

        let invalid = "<Package></Package>";
        assert_eq!(parse_manifest_version(invalid), None);
    }

    #[test]
    fn parses_package_json_version() {
        let json = r#"{"name": "ChatGPT", "version": "26.1021.3705.0", "main": "app.js"}"#;
        assert_eq!(
            parse_package_json_version(json).as_deref(),
            Some("26.1021.3705.0")
        );

        let spaces = r#"{"name":"test",  "version"  :  "1.2.3"  }"#;
        assert_eq!(parse_package_json_version(spaces).as_deref(), Some("1.2.3"));

        let placeholder = r#"{"version": "0.0.0.0"}"#;
        assert_eq!(parse_package_json_version(placeholder), None);

        let no_version = r#"{"name": "test"}"#;
        assert_eq!(parse_package_json_version(no_version), None);
    }

    #[test]
    fn parses_asar_package_json_version() {
        let root = temporary_directory("codexhost-asar-test");
        let asar_path = root.join("app.asar");

        let asar_bytes = create_fake_asar(r#"{"name":"ChatGPT","version":"26.1021.3705.0"}"#);
        fs::write(&asar_path, asar_bytes).expect("write fake asar");

        assert_eq!(
            parse_asar_package_json_version(&asar_path).as_deref(),
            Some("26.1021.3705.0")
        );

        // Corrupt / truncated asar
        fs::write(&asar_path, b"not an asar file").expect("write corrupt asar");
        assert_eq!(parse_asar_package_json_version(&asar_path), None);

        fs::remove_dir_all(root).expect("remove asar fixture");
    }

    #[test]
    fn rejects_invalid_asar_header_and_package_ranges() {
        let root = temporary_directory("codexhost-asar-invalid");
        let asar_path = root.join("app.asar");
        let pkg = br#"{"version":"1.2.3"}"#;
        let valid = create_fake_asar(std::str::from_utf8(pkg).unwrap());
        let assert_rejected = |label, bytes: &[u8]| {
            fs::write(&asar_path, bytes).expect("write invalid asar");
            assert_eq!(parse_asar_package_json_version(&asar_path), None, "{label}");
        };

        let mut bad = valid.clone();
        bad[8..12].copy_from_slice(&0_u32.to_le_bytes());
        assert_rejected("inconsistent Pickle payload size", &bad);
        bad = valid.clone();
        bad[12..16].copy_from_slice(&(16_u32 * 1024 * 1024 + 1).to_le_bytes());
        assert_rejected("oversized header JSON", &bad);
        assert_rejected("truncated header JSON", &valid[..17]);
        assert_rejected("entry extends beyond EOF", &valid[..valid.len() - 1]);

        let size = pkg.len();
        for (label, header) in [
            (
                "overflowing entry offset",
                format!(
                    r#"{{"files":{{"package.json":{{"size":{size},"offset":"{}"}}}}}}"#,
                    u64::MAX
                ),
            ),
            (
                "entry offset beyond EOF",
                format!(r#"{{"files":{{"package.json":{{"size":{size},"offset":1000}}}}}}"#),
            ),
            (
                "oversized entry",
                r#"{"files":{"package.json":{"size":1048577,"offset":"0"}}}"#.into(),
            ),
            (
                "unpacked entry cannot identify in-archive bytes",
                format!(
                    r#"{{"files":{{"package.json":{{"size":{size},"offset":"0","unpacked":true}}}}}}"#
                ),
            ),
            (
                "files must be a named object",
                format!(r#"{{"files":[{{"size":{size},"offset":"0"}}]}}"#),
            ),
            ("invalid JSON", "{".into()),
        ] {
            assert_rejected(label, &fake_asar_with_header(&header, pkg));
        }

        fs::remove_dir_all(root).expect("remove asar fixture");
    }

    #[test]
    fn parses_asar_root_package_json_and_ignores_nested_node_modules() {
        let root = temporary_directory("codexhost-asar-node-modules-test");
        let asar_path = root.join("app.asar");

        // Construct an ASAR with node_modules/atob-lite/package.json (v2.0.0)
        // and root package.json (v26.1023.50603)
        let dep_pkg = r#"{"name":"atob-lite","version":"2.0.0"}"#;
        let root_pkg = r#"{"name":"ChatGPT","version":"26.1023.50603"}"#;

        let header_obj = serde_json::json!({
            "files": {
                "node_modules": {
                    "files": {
                        "atob-lite": {
                            "files": {
                                "package.json": {
                                    "size": dep_pkg.len(),
                                    "offset": "0",
                                    "integrity": {
                                        "algorithm": "SHA256",
                                        "hash": "somehash"
                                    }
                                }
                            }
                        }
                    }
                },
                "package.json": {
                    "integrity": {
                        "algorithm": "SHA256",
                        "hash": "rootpkgjsonhash"
                    },
                    "size": root_pkg.len(),
                    "offset": dep_pkg.len()
                }
            }
        });

        let data = format!("{dep_pkg}{root_pkg}");
        let asar = fake_asar_with_header(&header_obj.to_string(), data.as_bytes());

        fs::write(&asar_path, asar).expect("write asar with node_modules");

        assert_eq!(
            parse_asar_package_json_version(&asar_path).as_deref(),
            Some("26.1023.50603")
        );

        fs::remove_dir_all(root).expect("remove asar fixture");
    }

    #[test]
    fn portable_desktop_version_prioritizes_manifest_then_asar_then_package_json() {
        let root = temporary_directory("codexhost-portable-priority");
        let package_root = root.join("package");
        let app_root = package_root.join("app");
        let resources = app_root.join("resources");
        fs::create_dir_all(&resources).expect("create layout");

        let asar_path = resources.join("app.asar");
        let manifest_path = package_root.join("AppxManifest.xml");
        let pkg_json_path = app_root.join("package.json");

        // 1. When manifest, asar, and package.json are all present, manifest wins
        fs::write(
            &manifest_path,
            b"<Package><Identity Name=\"OpenAI.Codex\" Version=\"26.1021.2667.0\"/></Package>",
        )
        .expect("write manifest");
        let asar_bytes = create_fake_asar(r#"{"version":"26.1021.3705.0"}"#);
        fs::write(&asar_path, &asar_bytes).expect("write asar");
        fs::write(&pkg_json_path, b"{\"version\":\"1.0.0\"}").expect("write pkg.json");

        assert_eq!(
            portable_desktop_version(&package_root, &app_root, &asar_path).as_deref(),
            Some("26.1021.2667.0")
        );

        // 2. When manifest is absent, app.asar wins (Issue #599 scenario!)
        fs::remove_file(&manifest_path).expect("remove manifest");
        assert_eq!(
            portable_desktop_version(&package_root, &app_root, &asar_path).as_deref(),
            Some("26.1021.3705.0")
        );

        // 3. When asar has no valid version / missing, package.json on disk wins
        fs::write(&asar_path, b"invalid asar").expect("overwrite with invalid asar");
        assert_eq!(
            portable_desktop_version(&package_root, &app_root, &asar_path).as_deref(),
            Some("1.0.0")
        );

        // 4. Oversized fallback metadata is ignored, so the version is unknown.
        let mut oversized_json = b"{\"version\":\"1.0.0\"}".to_vec();
        oversized_json.resize(super::MAX_VERSION_METADATA_BYTES as usize + 1, b' ');
        fs::write(&pkg_json_path, oversized_json).expect("write oversized pkg.json");
        assert_eq!(
            portable_desktop_version(&package_root, &app_root, &asar_path),
            None
        );

        fs::remove_dir_all(root).expect("remove priority fixture");
    }
}

#[cfg(test)]
mod windows_cli_selection_tests {
    use std::cell::Cell;
    use std::fs;

    use super::resolve_windows_executable_codex_cli;
    use crate::{PlatformError, temporary_directory};

    #[test]
    fn reuses_matching_cache_without_probing_and_handles_runnable_or_blocked_packaged_cli() {
        let root = temporary_directory("codexhost-windows-cli-selection");
        let packaged = root.join("packaged/codex.exe");
        let cached = root.join("cache/codex.exe");
        fs::create_dir_all(packaged.parent().expect("packaged parent")).expect("create packaged");
        fs::create_dir_all(cached.parent().expect("cache parent")).expect("create cache");
        fs::write(&packaged, b"codex-v2").expect("write packaged CLI");
        fs::write(&cached, b"codex-v2").expect("write matching cache CLI");

        // 1. Matching hash reuses cache without spawning a probe.
        let probe_calls = Cell::new(0usize);
        let selected = resolve_windows_executable_codex_cli(
            &packaged,
            Some(cached.canonicalize().expect("canonical cached")),
            |_| {
                probe_calls.set(probe_calls.get() + 1);
                true
            },
        )
        .expect("select matching cache");
        assert_eq!(selected, cached.canonicalize().expect("canonical cached"));
        assert_eq!(probe_calls.get(), 0);

        // 2. Stale cache + runnable packaged CLI selects packaged CLI.
        fs::write(&cached, b"codex-v1-stale").expect("write stale cache CLI");
        let selected = resolve_windows_executable_codex_cli(
            &packaged,
            Some(cached.canonicalize().expect("canonical cached")),
            |_| {
                probe_calls.set(probe_calls.get() + 1);
                true
            },
        )
        .expect("select runnable packaged CLI over stale cache");
        assert_eq!(
            selected,
            packaged.canonicalize().expect("canonical packaged")
        );
        assert_eq!(probe_calls.get(), 1);

        // 3. Stale cache + blocked packaged CLI (legacy WindowsApps ACL) falls back to cache.
        let selected = resolve_windows_executable_codex_cli(
            &packaged,
            Some(cached.canonicalize().expect("canonical cached")),
            |_| false,
        )
        .expect("fall back to cached CLI when packaged CLI is not runnable");
        assert_eq!(selected, cached.canonicalize().expect("canonical cached"));

        // 4. Missing cache + runnable packaged CLI succeeds (app-package mode).
        let selected = resolve_windows_executable_codex_cli(&packaged, None, |_| true)
            .expect("select runnable packaged CLI without cache");
        assert_eq!(
            selected,
            packaged.canonicalize().expect("canonical packaged")
        );

        // 5. Missing cache + blocked packaged CLI fails clearly.
        let error = resolve_windows_executable_codex_cli(&packaged, None, |_| false)
            .expect_err("reject when neither cache nor runnable packaged CLI is available");
        assert!(matches!(error, PlatformError::NotFound(_)));

        fs::remove_dir_all(root).expect("remove selection fixture");
    }
}

#[cfg(test)]
mod windows_store_owl_tests {
    use std::fs;
    use std::path::Path;

    use crate::{
        DesktopIdentity, DesktopInstallation, WindowsAppxActivationIdentity, temporary_directory,
    };

    fn windows_installation(install_root: &Path, appx: bool) -> DesktopInstallation {
        DesktopInstallation {
            identity: DesktopIdentity::WindowsPackage {
                package_name: "OpenAI.Codex".to_owned(),
                package_family_name: "OpenAI.Codex_2p2n".to_owned(),
                appx_activation: appx.then(|| WindowsAppxActivationIdentity {
                    package_full_name: "OpenAI.Codex_26.1123.12889.0_x64__2p2n".to_owned(),
                    app_user_model_id: "OpenAI.Codex_2p2n!App".to_owned(),
                }),
            },
            version: "26.1123.12889.0".to_owned(),
            build: "26.1123.12889.0".to_owned(),
            asar_integrity: "sha256:test".to_owned(),
            install_root: install_root.to_path_buf(),
            desktop_launcher: install_root.join("app/ChatGPT.exe"),
            desktop_executable: install_root.join("app/ChatGPT.exe"),
            packaged_codex_cli: install_root.join("app/resources/codex.exe"),
            executable_codex_cli: install_root.join("app/resources/codex.exe"),
        }
    }

    #[test]
    fn detects_both_owl_layouts_only_for_registered_store_installations() {
        let root = temporary_directory("codexhost-owl-detection");
        let app_dir = root.join("app");
        let resources_dir = app_dir.join("resources");
        fs::create_dir_all(&resources_dir).expect("create app resources");

        let store_installation = windows_installation(&root, true);
        assert!(!store_installation.is_windows_store_owl());

        let owl_electron_app = resources_dir.join("owl-electron-app.json");
        fs::write(&owl_electron_app, b"{}").expect("write owl-electron-app.json");
        assert!(store_installation.is_windows_store_owl());

        let portable_installation = windows_installation(&root, false);
        assert!(!portable_installation.is_windows_store_owl());

        let macos_installation = DesktopInstallation {
            identity: DesktopIdentity::MacOsBundle {
                bundle_identifier: "com.openai.codex".to_owned(),
            },
            ..windows_installation(&root, true)
        };
        assert!(!macos_installation.is_windows_store_owl());

        fs::remove_file(&owl_electron_app).expect("remove owl-electron-app.json");
        assert!(!store_installation.is_windows_store_owl());

        let owl_shell_runtime = app_dir.join("owl-shell-runtime.json");
        fs::write(&owl_shell_runtime, b"{}").expect("write owl-shell-runtime.json");
        assert!(store_installation.is_windows_store_owl());

        fs::remove_dir_all(root).expect("remove owl fixture");
    }
}

#[cfg(test)]
mod windows_app_user_model_id_tests {
    use super::select_windows_app_user_model_id;
    use crate::PlatformError;

    fn ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn selects_single_non_blank_entry() {
        assert_eq!(
            select_windows_app_user_model_id(&ids(&["OpenAI.Codex_2p2nqsd0c76g0!App"]))
                .expect("select single !App entry"),
            "OpenAI.Codex_2p2nqsd0c76g0!App"
        );
        assert_eq!(
            select_windows_app_user_model_id(&ids(&["OpenAI.Codex_2p2nqsd0c76g0!Legacy"]))
                .expect("select single custom entry"),
            "OpenAI.Codex_2p2nqsd0c76g0!Legacy"
        );
    }

    #[test]
    fn selects_app_entry_when_skydive_is_also_present_in_either_order() {
        let app_first = ids(&[
            "OpenAI.Codex_2p2nqsd0c76g0!App",
            "OpenAI.Codex_2p2nqsd0c76g0!Skydive",
        ]);
        assert_eq!(
            select_windows_app_user_model_id(&app_first).expect("select !App when listed first"),
            "OpenAI.Codex_2p2nqsd0c76g0!App"
        );

        let skydive_first = ids(&[
            "OpenAI.Codex_2p2nqsd0c76g0!Skydive",
            "OpenAI.Codex_2p2nqsd0c76g0!App",
        ]);
        assert_eq!(
            select_windows_app_user_model_id(&skydive_first)
                .expect("select !App when listed second"),
            "OpenAI.Codex_2p2nqsd0c76g0!App"
        );
    }

    #[test]
    fn matches_app_entry_case_insensitively() {
        let entries = ids(&[
            "OpenAI.Codex_2p2nqsd0c76g0!Skydive",
            "OpenAI.Codex_2p2nqsd0c76g0!app",
        ]);
        assert_eq!(
            select_windows_app_user_model_id(&entries).expect("select lowercase !app entry"),
            "OpenAI.Codex_2p2nqsd0c76g0!app"
        );
    }

    #[test]
    fn rejects_empty_list_and_blank_single_entry() {
        assert!(matches!(
            select_windows_app_user_model_id(&[]),
            Err(PlatformError::Invalid(_))
        ));
        assert!(matches!(
            select_windows_app_user_model_id(&ids(&[""])),
            Err(PlatformError::Invalid(_))
        ));
        assert!(matches!(
            select_windows_app_user_model_id(&ids(&["   "])),
            Err(PlatformError::Invalid(_))
        ));
    }

    #[test]
    fn rejects_ambiguous_multiple_entries_without_valid_app_match() {
        let no_app = ids(&[
            "OpenAI.Codex_2p2nqsd0c76g0!Skydive",
            "OpenAI.Codex_2p2nqsd0c76g0!Helper",
        ]);
        let error = select_windows_app_user_model_id(&no_app)
            .expect_err("reject multiple entries without !App");
        assert!(matches!(
            error,
            PlatformError::Invalid(message)
                if message.contains("OpenAI.Codex_2p2nqsd0c76g0!Skydive")
                    && message.contains("OpenAI.Codex_2p2nqsd0c76g0!Helper")
        ));

        let empty_prefix = ids(&["!App", "OpenAI.Codex_2p2nqsd0c76g0!Skydive"]);
        let error = select_windows_app_user_model_id(&empty_prefix)
            .expect_err("reject !App entry with empty prefix");
        assert!(matches!(
            error,
            PlatformError::Invalid(message)
                if message.contains("!App")
                    && message.contains("OpenAI.Codex_2p2nqsd0c76g0!Skydive")
        ));
    }

    #[test]
    fn rejects_duplicate_app_entries() {
        let case_conflict = ids(&[
            "OpenAI.Codex_2p2nqsd0c76g0!App",
            "OpenAI.Codex_2p2nqsd0c76g0!app",
        ]);
        let error = select_windows_app_user_model_id(&case_conflict)
            .expect_err("reject duplicate !App entries with different case");
        assert!(matches!(
            error,
            PlatformError::Invalid(message)
                if message.contains("OpenAI.Codex_2p2nqsd0c76g0!App")
                    && message.contains("OpenAI.Codex_2p2nqsd0c76g0!app")
        ));

        let exact_duplicate = ids(&[
            "OpenAI.Codex_2p2nqsd0c76g0!App",
            "OpenAI.Codex_2p2nqsd0c76g0!App",
        ]);
        let error = select_windows_app_user_model_id(&exact_duplicate)
            .expect_err("reject exact duplicate !App entries");
        assert!(matches!(
            error,
            PlatformError::Invalid(message) if message.contains("OpenAI.Codex_2p2nqsd0c76g0!App")
        ));
    }
}
