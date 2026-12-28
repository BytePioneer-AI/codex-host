#[cfg(target_os = "macos")]
use std::env;
use std::error::Error;
use std::fs;
use std::fs::File;
use std::io::Read;
use std::path::Path;
#[cfg(target_os = "linux")]
use std::path::PathBuf;
use std::process::Command;
#[cfg(any(target_os = "macos", test))]
use std::time::Duration;

#[cfg(target_os = "windows")]
use codexhost_platform::configure_background_command;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::npm::{GlobalInstallation, NpmConfiguration, global_installation, npm_command};
#[cfg(target_os = "linux")]
use crate::request::validate_linux_archive_paths;
use crate::request::validate_version;
use crate::request::{
    Installation, LinuxArchiveInstallation, MacOsInstallation, NpmInstallation, UpdateRequest,
    WindowsInstallation,
};
use crate::status::Rollback;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use crate::status::unix_seconds;

const DISTRIBUTION_FILE: &str = "codexhost-distribution.json";
#[cfg(any(target_os = "macos", target_os = "linux", test))]
const MAX_COMMAND_DETAIL_CHARS: usize = 400;
#[cfg(any(target_os = "macos", test))]
const DMG_DETACH_ATTEMPTS: usize = 3;
#[cfg(any(target_os = "macos", test))]
const DMG_FORCE_DETACH_ATTEMPTS: usize = 2;
#[cfg(any(target_os = "macos", test))]
const DMG_DETACH_RETRY_DELAY: Duration = Duration::from_millis(400);
#[cfg(target_os = "macos")]
const LSREGISTER_PATH: &str = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DistributionMetadata {
    schema_version: u8,
    version: String,
    distribution: String,
    target: String,
}

fn sha256_file(path: &Path) -> Result<String, Box<dyn Error>> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 128 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn verify_artifact(path: &Path, expected: &str) -> Result<(), Box<dyn Error>> {
    let actual = sha256_file(path)?;
    if actual != expected {
        return Err(
            format!("update artifact SHA-256 mismatch: expected {expected}, got {actual}").into(),
        );
    }
    Ok(())
}

fn distribution_metadata(path: &Path) -> Result<DistributionMetadata, Box<dyn Error>> {
    let metadata = serde_json::from_slice::<DistributionMetadata>(&fs::read(path)?)?;
    if metadata.schema_version != 1 || metadata.target.is_empty() {
        return Err("installed distribution metadata is invalid".into());
    }
    validate_version(&metadata.version)?;
    Ok(metadata)
}

fn verify_distribution(
    path: &Path,
    version: &str,
    expected_distribution: &str,
) -> Result<(), Box<dyn Error>> {
    let metadata = distribution_metadata(path)?;
    if metadata.version != version || metadata.distribution != expected_distribution {
        return Err(format!(
            "installed distribution metadata does not match {expected_distribution} {version}"
        )
        .into());
    }
    Ok(())
}

pub(crate) fn installed_version(root: &Path, distribution: &str) -> Result<String, Box<dyn Error>> {
    let metadata = distribution_metadata(&root.join("app").join(DISTRIBUTION_FILE))?;
    if metadata.distribution != distribution {
        return Err(format!("installed distribution is not {distribution}").into());
    }
    Ok(metadata.version)
}

#[cfg(target_os = "windows")]
pub(crate) fn verify_installation(
    root: &Path,
    version: &str,
    distribution: &str,
) -> Result<(), Box<dyn Error>> {
    verify_distribution(
        &root.join("app").join(DISTRIBUTION_FILE),
        version,
        distribution,
    )
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn command_failure_detail(stderr: &[u8], stdout: &[u8]) -> String {
    let raw_stderr = String::from_utf8_lossy(stderr);
    let raw = if !raw_stderr.trim().is_empty() {
        raw_stderr
    } else {
        String::from_utf8_lossy(stdout)
    };
    let compact = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    if compact.chars().count() <= MAX_COMMAND_DETAIL_CHARS {
        compact
    } else {
        let truncated: String = compact.chars().take(MAX_COMMAND_DETAIL_CHARS).collect();
        format!("{truncated}...")
    }
}

fn run_checked_status(command: &mut Command, label: &str) -> Result<(), Box<dyn Error>> {
    let status = command.status().map_err(|error| {
        format!(
            "Could not run {label} executable {}: {error}",
            Path::new(command.get_program()).display()
        )
    })?;
    if !status.success() {
        return Err(format!("{label} failed with {status}").into());
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn run_checked(command: &mut Command, label: &str) -> Result<(), Box<dyn Error>> {
    let output = command.output().map_err(|error| {
        format!(
            "Could not run {label} executable {}: {error}",
            Path::new(command.get_program()).display()
        )
    })?;
    if !output.status.success() {
        let detail = command_failure_detail(&output.stderr, &output.stdout);
        if detail.is_empty() {
            return Err(format!("{label} failed with {}", output.status).into());
        }
        eprintln!(
            "codexhost updater: {label} failed with {}: {detail}",
            output.status
        );
        return Err(format!("{label} failed with {}: {detail}", output.status).into());
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn run_best_effort(command: &mut Command, label: &str) {
    match command.output() {
        Ok(output) if output.status.success() => {}
        Ok(output) => {
            let detail = command_failure_detail(&output.stderr, &output.stdout);
            if detail.is_empty() {
                eprintln!(
                    "codexhost updater: warning: {label} failed with {}",
                    output.status
                );
            } else {
                eprintln!(
                    "codexhost updater: warning: {label} failed with {}: {detail}",
                    output.status
                );
            }
        }
        Err(error) => {
            eprintln!(
                "codexhost updater: warning: could not run {label} executable {}: {error}",
                Path::new(command.get_program()).display()
            );
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn is_app_translocation_path(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component,
            std::path::Component::Normal(segment) if segment == "AppTranslocation"
        )
    })
}

#[cfg(any(target_os = "macos", test))]
fn probe_directory_writable(directory: &Path) -> std::io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_PROBE: AtomicU64 = AtomicU64::new(0);
    let probe = directory.join(format!(
        ".codexhost-update-probe-{}-{}.tmp",
        std::process::id(),
        NEXT_PROBE.fetch_add(1, Ordering::Relaxed),
    ));
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)?;
    drop(file);
    fs::remove_file(&probe)?;
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn preflight_macos(macos: &MacOsInstallation) -> Result<(), Box<dyn Error>> {
    let canonical_app = macos.app_path.canonicalize().ok();
    if is_app_translocation_path(&macos.app_path)
        || canonical_app
            .as_deref()
            .is_some_and(is_app_translocation_path)
    {
        let display_path = canonical_app.as_deref().unwrap_or(&macos.app_path);
        return Err(format!(
            "macOS application is running from App Translocation ({}); move codexhost.app to /Applications and reopen it before updating",
            display_path.display()
        )
        .into());
    }
    let parent = macos
        .app_path
        .parent()
        .ok_or("macOS application path has no parent")?;
    probe_directory_writable(parent).map_err(|error| {
        format!(
            "macOS application directory is not writable ({}): {error}",
            parent.display()
        )
    })?;
    if let Ok(metadata) = fs::symlink_metadata(&macos.app_path) {
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(format!(
                "macOS application bundle is not writable ({}): target is not a regular app directory",
                macos.app_path.display()
            )
            .into());
        }
        probe_directory_writable(&macos.app_path).map_err(|error| {
            format!(
                "macOS application bundle is not writable ({}): {error}",
                macos.app_path.display()
            )
        })?;
    }
    Ok(())
}

/// Checks, before anything stops, that this update can replace the installation that
/// restart runs, and returns its npm layout for an npm installation.
pub(crate) fn preflight(
    request: &UpdateRequest,
) -> Result<Option<GlobalInstallation>, Box<dyn Error>> {
    match &request.installation {
        Installation::Npm(npm) => {
            let mut layout = global_installation(
                &npm.node_path,
                &npm.npm_cli_path,
                &npm.npm_launcher_path,
                &npm.npm_package_root,
            )?
            .ok_or_else(|| {
                format!(
                    "npm uses a different global installation than {}; update manually with the npm that installed codexhost",
                    npm.npm_package_root.display()
                )
            })?;
            if let Some(expected) = &npm.npm_config_sha256 {
                layout.configuration = Some(NpmConfiguration::verify(
                    &npm.node_path,
                    &npm.npm_cli_path,
                    expected,
                )?);
            }
            Ok(Some(layout))
        }
        #[cfg(target_os = "macos")]
        Installation::MacosDmg(macos) => {
            preflight_macos(macos)?;
            Ok(None)
        }
        _ => Ok(None),
    }
}

fn install_npm(
    version: &str,
    status_path: &Path,
    npm: &mut NpmInstallation,
    layout: &GlobalInstallation,
) -> Result<(), Box<dyn Error>> {
    // The installer runs this step itself for an EXE install. npm does not, so close
    // what still runs from the platform package (for example a Shim the stopped
    // Desktop left behind) before npm replaces those locked executables. The shared
    // Node runtime is not a target.
    #[cfg(target_os = "windows")]
    crate::prepare_install::prepare(&npm.npm_package_root)?;
    let mut command = npm_command(&npm.node_path, &npm.npm_cli_path);
    if let Some(configuration) = &layout.configuration {
        configuration.apply(&mut command);
    }
    command
        // The update manager downloaded these packages into the npm cache before the
        // services stopped, so the install does not wait on a slow or lagging registry.
        .args([
            "install",
            "--global",
            "--prefer-offline",
            "--no-audit",
            "--no-fund",
        ])
        // npm can silently skip a failed optional dependency. Require the native
        // payload explicitly so npm fails and restores the old packages if it cannot install it.
        .args(layout.required_specs(version));
    let log = crate::diagnostics::capture(&mut command, status_path, "npm-install.log", false)?;
    run_checked_status(&mut command, "npm update")
        .map_err(|error| format!("{error}{}", crate::diagnostics::log_details(&log, true)))?;
    // A nested payload can move to a global sibling when npm installs it explicitly.
    npm.npm_package_root = layout.resolved_platform_root();
    let package_root = &npm.npm_package_root;
    verify_distribution(
        &package_root.join("app").join(DISTRIBUTION_FILE),
        version,
        "npm",
    )
    .map_err(|error| {
        format!(
            "npm update did not replace the platform package at {}: {error}",
            package_root.display()
        )
    })?;
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
fn windows_installer_dir_argument_with(
    install_root: &Path,
    normalize: impl FnOnce(&Path) -> std::path::PathBuf,
) -> std::ffi::OsString {
    let mut directory = std::ffi::OsString::from("/DIR=");
    directory.push(normalize(install_root));
    directory
}

#[cfg(target_os = "windows")]
fn windows_installer_dir_argument(install_root: &Path) -> std::ffi::OsString {
    windows_installer_dir_argument_with(install_root, codexhost_platform::node_entrypoint_path)
}

#[cfg(target_os = "windows")]
fn install_windows(
    request: &UpdateRequest,
    windows: &WindowsInstallation,
) -> Result<(), Box<dyn Error>> {
    verify_artifact(&windows.installer_path, &windows.artifact_sha256)?;
    let mut command = Command::new(codexhost_platform::node_entrypoint_path(
        &windows.installer_path,
    ));
    command.args(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-"]);
    // Keep the running installation's directory, and leave Inno's log beside the
    // operation status for diagnosis.
    command.arg(windows_installer_dir_argument(&windows.install_root));
    if let Some(operation) = request.status_path.parent() {
        let mut log = std::ffi::OsString::from("/LOG=");
        log.push(codexhost_platform::node_entrypoint_path(
            &operation.join("installer.log"),
        ));
        command.arg(log);
    }
    configure_background_command(&mut command);
    run_checked_status(&mut command, "Windows installer")?;
    verify_distribution(
        &windows.install_root.join("app").join(DISTRIBUTION_FILE),
        &request.version,
        "installer",
    )
}

#[cfg(not(target_os = "windows"))]
fn install_windows(
    _request: &UpdateRequest,
    _windows: &WindowsInstallation,
) -> Result<(), Box<dyn Error>> {
    Err("Windows installer updates require Windows".into())
}

#[cfg(any(target_os = "macos", test))]
fn detach_dmg_with(
    mut run_detach: impl FnMut(bool) -> Result<(), String>,
    mut sleep: impl FnMut(Duration),
) -> Result<(), String> {
    let mut last_error = String::new();
    for attempt in 0..DMG_DETACH_ATTEMPTS {
        match run_detach(false) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = error;
                if attempt + 1 < DMG_DETACH_ATTEMPTS {
                    sleep(DMG_DETACH_RETRY_DELAY);
                }
            }
        }
    }
    for _ in 0..DMG_FORCE_DETACH_ATTEMPTS {
        sleep(DMG_DETACH_RETRY_DELAY);
        match run_detach(true) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = error;
            }
        }
    }
    Err(last_error)
}

#[cfg(target_os = "macos")]
fn detach_macos_dmg_best_effort(mount: &Path) {
    let result = detach_dmg_with(
        |force| {
            let mut command = Command::new("/usr/bin/hdiutil");
            command.arg("detach");
            if force {
                command.arg("-force");
            }
            command.arg(mount);
            run_checked(&mut command, "macOS DMG detach").map_err(|error| error.to_string())
        },
        std::thread::sleep,
    );
    match result {
        Ok(()) => {
            let _ = fs::remove_dir_all(mount);
        }
        Err(error) => {
            eprintln!(
                "codexhost updater: warning: could not detach macOS DMG at '{}': {error}",
                mount.display()
            );
        }
    }
}

#[cfg(target_os = "macos")]
fn finalize_macos_app_best_effort(app_path: &Path) {
    run_best_effort(
        Command::new("/usr/bin/xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(app_path),
        "macOS quarantine cleanup",
    );
    run_best_effort(
        Command::new(LSREGISTER_PATH).arg("-f").arg(app_path),
        "macOS LaunchServices registration",
    );
}

#[derive(Debug)]
pub(crate) struct InstallationRollbackError {
    pub(crate) outcome: Rollback,
    message: String,
}

impl std::fmt::Display for InstallationRollbackError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl Error for InstallationRollbackError {}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn restore_installation_backup(
    error: impl std::fmt::Display,
    backup: &Path,
    install_root: &Path,
) -> Box<dyn Error> {
    let (outcome, message) = match fs::rename(backup, install_root) {
        Ok(()) => (
            Rollback::Restored,
            format!("{error}; previous installation restored"),
        ),
        Err(rollback) => (
            Rollback::Failed,
            format!(
                "{error}; rollback failed: {rollback}; backup path: {}",
                backup.display()
            ),
        ),
    };
    Box::new(InstallationRollbackError { outcome, message })
}

#[cfg(target_os = "macos")]
fn install_macos(request: &UpdateRequest, macos: &MacOsInstallation) -> Result<(), Box<dyn Error>> {
    verify_artifact(&macos.dmg_path, &macos.artifact_sha256)?;
    let parent = macos
        .app_path
        .parent()
        .ok_or("macOS application path has no parent")?;
    let unique = format!("{}-{}", std::process::id(), unix_seconds());
    let mount = env::temp_dir().join(format!("codexhost-update-mount-{unique}"));
    let staged = parent.join(format!(".codexhost-update-{unique}.app"));
    let backup = parent.join(format!(".codexhost-backup-{unique}.app"));
    fs::create_dir_all(&mount)?;
    if staged.exists() || backup.exists() {
        return Err("macOS update staging path already exists".into());
    }
    let attach_result = run_checked(
        Command::new("/usr/bin/hdiutil")
            .args(["attach", "-nobrowse", "-readonly", "-mountpoint"])
            .arg(&mount)
            .arg(&macos.dmg_path),
        "macOS DMG mount",
    );
    if let Err(error) = attach_result {
        let _ = fs::remove_dir_all(&mount);
        return Err(error);
    }

    let prepare_result = (|| -> Result<(), Box<dyn Error>> {
        let source = mount.join("codexhost.app");
        if !source.is_dir() {
            return Err("macOS DMG does not contain codexhost.app".into());
        }
        run_checked(
            Command::new("/usr/bin/ditto").arg(&source).arg(&staged),
            "macOS application staging",
        )?;
        verify_distribution(
            &staged
                .join("Contents")
                .join("Resources")
                .join("app")
                .join(DISTRIBUTION_FILE),
            &request.version,
            "installer",
        )?;
        run_checked(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(&staged),
            "macOS application integrity check",
        )?;
        Ok(())
    })();
    if let Err(error) = prepare_result {
        let _ = fs::remove_dir_all(&staged);
        detach_macos_dmg_best_effort(&mount);
        return Err(error);
    }

    if let Err(error) = fs::rename(&macos.app_path, &backup) {
        let _ = fs::remove_dir_all(&staged);
        detach_macos_dmg_best_effort(&mount);
        return Err(error.into());
    }
    if let Err(error) = fs::rename(&staged, &macos.app_path) {
        let error = restore_installation_backup(
            format_args!("could not activate updated macOS application: {error}"),
            &backup,
            &macos.app_path,
        );
        let _ = fs::remove_dir_all(&staged);
        detach_macos_dmg_best_effort(&mount);
        return Err(error);
    }
    if let Err(error) = verify_distribution(
        &macos
            .app_path
            .join("Contents")
            .join("Resources")
            .join("app")
            .join(DISTRIBUTION_FILE),
        &request.version,
        "installer",
    ) {
        let _ = fs::remove_dir_all(&macos.app_path);
        let error = restore_installation_backup(error.as_ref(), &backup, &macos.app_path);
        detach_macos_dmg_best_effort(&mount);
        return Err(error);
    }
    if let Err(error) = fs::remove_dir_all(&backup) {
        eprintln!(
            "codexhost updater: warning: updated macOS application is active, but could not remove backup '{}': {error}",
            backup.display()
        );
    }
    detach_macos_dmg_best_effort(&mount);
    finalize_macos_app_best_effort(&macos.app_path);
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn install_macos(
    _request: &UpdateRequest,
    _macos: &MacOsInstallation,
) -> Result<(), Box<dyn Error>> {
    Err("macOS DMG updates require macOS".into())
}

/// The single top-level directory the release archive extracts to.
#[cfg(target_os = "linux")]
fn extracted_root(staging: &Path) -> Result<PathBuf, Box<dyn Error>> {
    let mut entries = fs::read_dir(staging)?.collect::<Result<Vec<_>, _>>()?;
    if entries.len() != 1 || !entries[0].file_type()?.is_dir() {
        return Err("Linux release archive must contain exactly one top-level directory".into());
    }
    Ok(entries.remove(0).path())
}

#[cfg(any(target_os = "linux", test))]
fn activate_linux_installation(
    install_root: &Path,
    staged: &Path,
    staging: &Path,
    backup: &Path,
    version: &str,
    remove_backup: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<(), Box<dyn Error>> {
    // Running processes keep their open executables after the directory moves aside.
    fs::rename(install_root, backup)?;
    if let Err(error) = fs::rename(staged, install_root) {
        let error = restore_installation_backup(
            format_args!("could not activate updated Linux installation: {error}"),
            backup,
            install_root,
        );
        let _ = fs::remove_dir_all(staging);
        return Err(error);
    }
    let _ = fs::remove_dir_all(staging);
    if let Err(error) = verify_distribution(
        &install_root.join("app").join(DISTRIBUTION_FILE),
        version,
        "installer",
    ) {
        let _ = fs::remove_dir_all(install_root);
        return Err(restore_installation_backup(
            error.as_ref(),
            backup,
            install_root,
        ));
    }
    if let Err(error) = remove_backup(backup) {
        eprintln!(
            "codexhost updater: warning: updated Linux installation is active, but could not remove backup '{}': {error}",
            backup.display()
        );
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn install_linux(
    request: &UpdateRequest,
    linux: &LinuxArchiveInstallation,
) -> Result<(), Box<dyn Error>> {
    validate_linux_archive_paths(request, linux)?;
    verify_artifact(&linux.archive_path, &linux.artifact_sha256)?;
    let parent = linux
        .install_root
        .parent()
        .ok_or("Linux install root has no parent")?;
    let unique = format!("{}-{}", std::process::id(), unix_seconds());
    // Staging beside the installation keeps both renames on one filesystem.
    let staging = parent.join(format!(".codexhost-update-{unique}"));
    let backup = parent.join(format!(".codexhost-backup-{unique}"));
    if staging.exists() || backup.exists() {
        return Err("Linux update staging path already exists".into());
    }
    fs::create_dir(&staging)?;
    let staged = (|| -> Result<PathBuf, Box<dyn Error>> {
        run_checked(
            Command::new("tar")
                .args(["--extract", "--gzip", "--no-same-owner", "--file"])
                .arg(&linux.archive_path)
                .arg("--directory")
                .arg(&staging),
            "Linux archive extraction",
        )?;
        let root = extracted_root(&staging)?;
        verify_distribution(
            &root.join("app").join(DISTRIBUTION_FILE),
            &request.version,
            "installer",
        )?;
        Ok(root)
    })();
    let staged = match staged {
        Ok(root) => root,
        Err(error) => {
            let _ = fs::remove_dir_all(&staging);
            return Err(error);
        }
    };

    activate_linux_installation(
        &linux.install_root,
        &staged,
        &staging,
        &backup,
        &request.version,
        |path| fs::remove_dir_all(path),
    )
}

#[cfg(not(target_os = "linux"))]
fn install_linux(
    _request: &UpdateRequest,
    _linux: &LinuxArchiveInstallation,
) -> Result<(), Box<dyn Error>> {
    Err("Linux archive updates require Linux".into())
}

/// `npm_layout` comes from [`preflight`].
pub(crate) fn install(
    request: &mut UpdateRequest,
    npm_layout: Option<&GlobalInstallation>,
) -> Result<(), Box<dyn Error>> {
    if let Installation::Npm(npm) = &mut request.installation {
        return install_npm(
            &request.version,
            &request.status_path,
            npm,
            npm_layout.ok_or("Missing npm update preflight layout")?,
        );
    }
    match &request.installation {
        Installation::Npm(_) => unreachable!(),
        Installation::WindowsInstaller(windows) => install_windows(request, windows),
        Installation::MacosDmg(macos) => install_macos(request, macos),
        Installation::LinuxArchive(linux) => install_linux(request, linux),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io;
    use std::path::Path;

    use super::{DistributionMetadata, activate_linux_installation};

    fn write_release_tree(root: &Path, version: &str, marker: &str) {
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(
            root.join("app/codexhost-distribution.json"),
            format!(
                r#"{{"schemaVersion":1,"version":"{version}","distribution":"installer","target":"linux-x64"}}"#
            ),
        )
        .unwrap();
        fs::write(root.join("marker"), marker).unwrap();
    }

    #[test]
    fn distribution_metadata_rejects_unknown_fields() {
        let metadata = br#"{"schemaVersion":1,"version":"1.2.3","distribution":"npm","target":"macos-arm64","extra":true}"#;
        assert!(serde_json::from_slice::<DistributionMetadata>(metadata).is_err());
    }

    #[test]
    fn linux_activation_succeeds_when_backup_cleanup_fails_after_verification() {
        let directory = std::env::temp_dir().join(format!(
            "codexhost-linux-backup-cleanup-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&directory);
        let install_root = directory.join("codexhost");
        let staging = directory.join(".codexhost-update-1");
        let staged = staging.join("codexhost-1.1.0-linux-x64");
        let backup = directory.join(".codexhost-backup-1");
        write_release_tree(&install_root, "1.0.0", "old");
        write_release_tree(&staged, "1.1.0", "new");

        activate_linux_installation(&install_root, &staged, &staging, &backup, "1.1.0", |_| {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "backup directory locked",
            ))
        })
        .unwrap();

        assert_eq!(
            fs::read_to_string(install_root.join("marker")).unwrap(),
            "new"
        );
        assert!(!staging.exists());
        assert_eq!(fs::read_to_string(backup.join("marker")).unwrap(), "old");
        fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn linux_activation_restores_backup_when_post_swap_verification_fails() {
        let directory = std::env::temp_dir().join(format!(
            "codexhost-linux-post-swap-rollback-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&directory);
        let install_root = directory.join("codexhost");
        let staging = directory.join(".codexhost-update-1");
        let staged = staging.join("codexhost-1.1.0-linux-x64");
        let backup = directory.join(".codexhost-backup-1");
        write_release_tree(&install_root, "1.0.0", "old");
        write_release_tree(&staged, "1.1.0", "new");

        let mut cleanup_called = false;
        let result =
            activate_linux_installation(&install_root, &staged, &staging, &backup, "1.2.0", |_| {
                cleanup_called = true;
                Ok(())
            });
        let error = result.unwrap_err();
        assert_eq!(
            error
                .downcast_ref::<super::InstallationRollbackError>()
                .unwrap()
                .outcome,
            crate::status::Rollback::Restored,
        );
        let message = error.to_string();
        assert!(
            message.ends_with("; previous installation restored"),
            "{message}"
        );
        assert!(!cleanup_called);
        assert_eq!(
            fs::read_to_string(install_root.join("marker")).unwrap(),
            "old"
        );
        assert!(!backup.exists());
        fs::remove_dir_all(&directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn npm_update_replaces_the_platform_package_that_restart_runs() {
        use crate::request::{Installation, NpmInstallation, RestartTarget, UpdateRequest};

        let directory =
            std::env::temp_dir().join(format!("codexhost-npm-layout-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        let global_root = directory.join("lib/node_modules");
        let modules = global_root.join("@codexhost");
        let nested = modules.join("cli/node_modules/@codexhost/cli-fixture");
        let independent = modules.join("cli-fixture");
        let elsewhere = directory.join("other/node_modules/@codexhost/cli-fixture");
        let npm_cli = directory.join("npm.sh");
        let unavailable = directory.join("platform-unavailable");
        let mismatched = directory.join("platform-mismatched");
        fs::create_dir_all(&global_root).unwrap();
        // npm can skip a failed optional download, but rolls back if the package is required.
        fs::write(
            &npm_cli,
            format!(
                r#"set -eu
if [ "$1" = root ]; then echo '{}'; exit 0; fi
shift 5
[ "$1" = '@codexhost/cli@1.1.0' ]
if [ -f '{}' ]; then
  if [ "$#" -gt 1 ]; then exit 1; fi
  rm -rf '{}'
  exit 0
fi
[ "$2" = '@codexhost/cli-fixture@1.1.0' ]
rm -rf '{}'
root='{}'
mkdir -p "$root/app"
version=${{2##*@}}
printf '{{"version":"%s"}}' "$version" > "$root/package.json"
if [ -f '{}' ]; then version=1.0.0; fi
printf '{{"schemaVersion":1,"version":"%s","distribution":"npm","target":"fixture"}}' "$version" > "$root/app/codexhost-distribution.json"
"#,
                global_root.display(),
                unavailable.display(),
                nested.display(),
                nested.display(),
                independent.display(),
                mismatched.display()
            ),
        )
        .unwrap();
        for (package_root, failure) in [
            (&nested, Some(&unavailable)),
            (&nested, Some(&mismatched)),
            (&nested, None),
            (&independent, None),
            (&elsewhere, None),
        ] {
            for root in [&nested, &independent, &elsewhere] {
                let _ = fs::remove_dir_all(root);
            }
            fs::create_dir_all(package_root.join("app")).unwrap();
            fs::write(package_root.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();
            fs::write(
                package_root.join("app/codexhost-distribution.json"),
                r#"{"schemaVersion":1,"version":"1.0.0","distribution":"npm","target":"fixture"}"#,
            )
            .unwrap();
            if let Some(marker) = failure {
                fs::write(marker, "").unwrap();
            }
            let mut request = UpdateRequest {
                schema_version: 1,
                version: "1.1.0".into(),
                wait_pid: 2,
                wait_executable: "/unused".into(),
                runtime_descriptor_path: "/unused".into(),
                restart_target: RestartTarget::Desktop,
                restart_desktop_shell: false,
                data_directory: None,
                service_managed: false,
                status_path: directory.join("status.json"),
                installation: Installation::Npm(NpmInstallation {
                    node_path: "/bin/sh".into(),
                    npm_cli_path: npm_cli.clone(),
                    npm_launcher_path: modules.join("cli/bin/codexhost.js"),
                    npm_package_root: package_root.clone(),
                    npm_config_sha256: None,
                }),
            };

            let result = super::preflight(&request)
                .and_then(|layout| super::install(&mut request, layout.as_ref()));

            if let Some(marker) = failure {
                fs::remove_file(marker).unwrap();
            }
            if failure == Some(&unavailable) {
                assert!(result.is_err());
                assert_eq!(request.installation.resources_root(), *package_root);
                let installed = super::distribution_metadata(
                    &package_root.join("app/codexhost-distribution.json"),
                )
                .unwrap();
                assert_eq!(installed.version, "1.0.0");
                continue;
            }
            if failure == Some(&mismatched) {
                let error = result.unwrap_err().to_string();
                assert!(error.contains("does not match npm 1.1.0"), "{error}");
                assert_eq!(
                    request.installation.launcher_path(),
                    independent.canonicalize().unwrap().join("bin/codexhost")
                );
                continue;
            }
            if package_root == &elsewhere {
                let error = result.unwrap_err().to_string();
                assert!(error.contains("different global installation"), "{error}");
                continue;
            }
            result.unwrap();
            let installed_root = request.installation.resources_root();
            assert_eq!(installed_root, independent.canonicalize().unwrap());
            let installed = super::distribution_metadata(
                &installed_root.join("app/codexhost-distribution.json"),
            )
            .unwrap();
            assert_eq!(installed.version, "1.1.0", "{}", package_root.display());
        }
        fs::remove_dir_all(&directory).unwrap();
    }

    #[cfg(target_os = "linux")]
    mod linux_archive {
        use std::fs;
        use std::path::{Path, PathBuf};
        use std::process::Command;

        use super::super::{install_linux, sha256_file};
        use crate::request::{
            Installation, LinuxArchiveInstallation, NpmInstallation, RestartTarget, UpdateRequest,
        };

        fn release_tree(root: &Path, version: &str, marker: &str) {
            fs::create_dir_all(root.join("app")).unwrap();
            fs::write(
                root.join("app/codexhost-distribution.json"),
                format!(
                    r#"{{"schemaVersion":1,"version":"{version}","distribution":"installer","target":"linux-x64"}}"#
                ),
            )
            .unwrap();
            fs::write(root.join("marker"), marker).unwrap();
        }

        fn archive(directory: &Path, version: &str) -> PathBuf {
            let source = directory.join("source");
            release_tree(
                &source.join(format!("codexhost-{version}-linux-x64")),
                version,
                "new",
            );
            let archive = directory.join("update.tar.gz");
            let status = Command::new("tar")
                .arg("-czf")
                .arg(&archive)
                .arg("-C")
                .arg(&source)
                .arg(".")
                .status()
                .unwrap();
            assert!(status.success());
            archive
        }

        fn request(version: &str) -> UpdateRequest {
            let path = PathBuf::from("/unused");
            UpdateRequest {
                schema_version: 1,
                version: version.into(),
                wait_pid: 2,
                wait_executable: path.clone(),
                runtime_descriptor_path: path.clone(),
                restart_target: RestartTarget::Desktop,
                restart_desktop_shell: false,
                data_directory: None,
                service_managed: false,
                status_path: path.clone(),
                installation: Installation::Npm(NpmInstallation {
                    node_path: path.clone(),
                    npm_cli_path: path.clone(),
                    npm_launcher_path: path.clone(),
                    npm_package_root: path,
                    npm_config_sha256: None,
                }),
            }
        }

        fn fixture(name: &str) -> PathBuf {
            let directory = std::env::temp_dir().join(format!(
                "codexhost-linux-archive-{name}-{}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&directory);
            fs::create_dir_all(&directory).unwrap();
            directory
        }

        fn siblings(directory: &Path) -> Vec<String> {
            let mut names = fs::read_dir(directory.join("installed"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect::<Vec<_>>();
            names.sort();
            names
        }

        #[test]
        fn replaces_the_installation_and_leaves_no_staging_behind() {
            let directory = fixture("replace");
            let install_root = directory.join("installed/codexhost");
            release_tree(&install_root, "1.0.0", "old");
            let archive_path = archive(&directory, "1.1.0");
            let linux = LinuxArchiveInstallation {
                artifact_sha256: sha256_file(&archive_path).unwrap(),
                archive_path,
                install_root: install_root.clone(),
            };

            install_linux(&request("1.1.0"), &linux).unwrap();

            assert_eq!(
                fs::read_to_string(install_root.join("marker")).unwrap(),
                "new"
            );
            assert_eq!(siblings(&directory), ["codexhost"]);
            fs::remove_dir_all(directory).unwrap();
        }

        #[test]
        fn keeps_the_installation_when_the_archive_is_not_the_requested_version() {
            let directory = fixture("mismatch");
            let install_root = directory.join("installed/codexhost");
            release_tree(&install_root, "1.0.0", "old");
            let archive_path = archive(&directory, "1.1.0");
            let linux = LinuxArchiveInstallation {
                artifact_sha256: sha256_file(&archive_path).unwrap(),
                archive_path,
                install_root: install_root.clone(),
            };

            assert!(install_linux(&request("1.2.0"), &linux).is_err());

            assert_eq!(
                fs::read_to_string(install_root.join("marker")).unwrap(),
                "old"
            );
            assert_eq!(siblings(&directory), ["codexhost"]);
            fs::remove_dir_all(directory).unwrap();
        }

        #[test]
        fn refuses_to_replace_when_data_archive_or_status_is_inside_install_root() {
            let directory = fixture("containment");
            let install_root = directory.join("installed/codexhost");
            release_tree(&install_root, "1.0.0", "old");
            let archive_path = archive(&directory, "1.1.0");
            let sha256 = sha256_file(&archive_path).unwrap();

            let mut data_inside = request("1.1.0");
            data_inside.data_directory = Some(install_root.join("data"));
            let linux = LinuxArchiveInstallation {
                artifact_sha256: sha256.clone(),
                archive_path: archive_path.clone(),
                install_root: install_root.clone(),
            };
            assert!(install_linux(&data_inside, &linux).is_err());

            let mut status_inside = request("1.1.0");
            status_inside.status_path = install_root.join("updates/status.json");
            assert!(install_linux(&status_inside, &linux).is_err());

            let archive_inside = install_root.join("update.tar.gz");
            fs::copy(&archive_path, &archive_inside).unwrap();
            let linux_archive_inside = LinuxArchiveInstallation {
                artifact_sha256: sha256,
                archive_path: archive_inside,
                install_root: install_root.clone(),
            };
            assert!(install_linux(&request("1.1.0"), &linux_archive_inside).is_err());

            assert_eq!(
                fs::read_to_string(install_root.join("marker")).unwrap(),
                "old"
            );
            assert_eq!(siblings(&directory), ["codexhost"]);
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    fn macos_preflight_rejects_app_translocation_paths() {
        use std::path::PathBuf;

        let translocated = crate::request::MacOsInstallation {
            dmg_path: PathBuf::from("/tmp/codexhost.dmg"),
            artifact_sha256: "a".repeat(64),
            app_path: PathBuf::from(
                "/private/var/folders/ab/cd/T/AppTranslocation/12345678-ABCD/d/codexhost.app",
            ),
        };
        let error = super::preflight_macos(&translocated)
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with("macOS application is running from App Translocation"),
            "unexpected App Translocation error: {error}"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_preflight_rejects_read_only_parent_and_bundle_without_modifying_files() {
        use std::os::unix::fs::PermissionsExt;

        let directory = std::env::temp_dir().join(format!(
            "codexhost-macos-preflight-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&directory);
        let applications = directory.join("Applications");
        let app_path = applications.join("codexhost.app");
        fs::create_dir_all(app_path.join("Contents")).unwrap();
        fs::write(app_path.join("Contents/marker"), "original").unwrap();

        let macos = crate::request::MacOsInstallation {
            dmg_path: directory.join("update.dmg"),
            artifact_sha256: "a".repeat(64),
            app_path: app_path.clone(),
        };

        // Writable parent + writable bundle passes and leaves no probe files behind.
        super::preflight_macos(&macos).unwrap();
        let parent_entries = fs::read_dir(&applications)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(parent_entries, ["codexhost.app"]);

        // Read-only bundle inside writable parent is rejected without touching files.
        fs::set_permissions(&app_path, fs::Permissions::from_mode(0o555)).unwrap();
        let bundle_error = super::preflight_macos(&macos).unwrap_err().to_string();
        assert!(
            bundle_error.starts_with("macOS application bundle is not writable"),
            "unexpected read-only bundle error: {bundle_error}"
        );
        fs::set_permissions(&app_path, fs::Permissions::from_mode(0o755)).unwrap();

        // Read-only parent directory is rejected without touching files.
        fs::set_permissions(&applications, fs::Permissions::from_mode(0o555)).unwrap();
        let parent_error = super::preflight_macos(&macos).unwrap_err().to_string();
        assert!(
            parent_error.starts_with("macOS application directory is not writable"),
            "unexpected read-only parent error: {parent_error}"
        );
        fs::set_permissions(&applications, fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(
            fs::read_to_string(app_path.join("Contents/marker")).unwrap(),
            "original"
        );
        fs::remove_dir_all(&directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn run_checked_includes_stderr_and_falls_back_to_stdout() {
        use std::process::Command;

        let mut stderr_cmd = Command::new("/bin/sh");
        stderr_cmd.args([
            "-c",
            "echo 'stdout hint'; echo 'real stderr failure' >&2; exit 3",
        ]);
        let stderr_error = super::run_checked(&mut stderr_cmd, "macOS DMG mount")
            .unwrap_err()
            .to_string();
        assert!(
            stderr_error.starts_with("macOS DMG mount failed with"),
            "{stderr_error}"
        );
        assert!(
            stderr_error.contains("real stderr failure"),
            "{stderr_error}"
        );
        assert!(!stderr_error.contains("stdout hint"), "{stderr_error}");

        let mut stdout_cmd = Command::new("/bin/sh");
        stdout_cmd.args(["-c", "echo 'stdout fallback detail'; exit 4"]);
        let stdout_error = super::run_checked(&mut stdout_cmd, "macOS DMG mount")
            .unwrap_err()
            .to_string();
        assert!(
            stdout_error.contains("stdout fallback detail"),
            "{stdout_error}"
        );
    }

    #[test]
    fn windows_installer_dir_argument_strips_safe_verbatim_prefixes() {
        use std::ffi::OsString;
        use std::path::{Path, PathBuf};

        let normalize = |path: &Path| {
            PathBuf::from(codexhost_platform::strip_windows_verbatim_prefix_str(
                &path.to_string_lossy(),
            ))
        };

        assert_eq!(
            super::windows_installer_dir_argument_with(
                Path::new(r"\\?\D:\Programs\codexhost"),
                normalize,
            ),
            OsString::from(r"/DIR=D:\Programs\codexhost"),
        );
        assert_eq!(
            super::windows_installer_dir_argument_with(
                Path::new(r"\\?\UNC\server\share\codexhost"),
                normalize,
            ),
            OsString::from(r"/DIR=\\server\share\codexhost"),
        );
        assert_eq!(
            super::windows_installer_dir_argument_with(
                Path::new(r"\\?\D:\Programs \codexhost"),
                normalize,
            ),
            OsString::from(r"/DIR=\\?\D:\Programs \codexhost"),
        );
        let long_root = format!(r"\\?\D:\{}", "a".repeat(260));
        assert_eq!(
            super::windows_installer_dir_argument_with(Path::new(&long_root), normalize),
            OsString::from(format!("/DIR={long_root}")),
        );
    }

    #[test]
    fn dmg_detach_retries_escalates_to_force_and_tolerates_best_effort_failures() {
        use std::process::Command;

        // Succeeds on a retry without needing -force.
        let mut normal_calls = Vec::new();
        let mut sleeps = 0;
        super::detach_dmg_with(
            |force| {
                normal_calls.push(force);
                if normal_calls.len() < 2 {
                    Err("Resource busy".into())
                } else {
                    Ok(())
                }
            },
            |_| sleeps += 1,
        )
        .unwrap();
        assert_eq!(normal_calls, vec![false, false]);
        assert_eq!(sleeps, 1);

        // Escalates to -force after normal attempts fail.
        let mut escalated_calls = Vec::new();
        super::detach_dmg_with(
            |force| {
                escalated_calls.push(force);
                if force {
                    Ok(())
                } else {
                    Err("Resource busy".into())
                }
            },
            |_| {},
        )
        .unwrap();
        assert_eq!(escalated_calls, vec![false, false, false, true]);

        // Exhausting normal + force returns the last error so caller logs warning instead of failing install.
        let mut exhausted_calls = Vec::new();
        let err = super::detach_dmg_with(
            |force| {
                exhausted_calls.push(force);
                Err(format!("still busy (force={force})"))
            },
            |_| {},
        )
        .unwrap_err();
        assert_eq!(exhausted_calls, vec![false, false, false, true, true]);
        assert_eq!(err, "still busy (force=true)");

        // Best-effort post-install commands must never panic or fail on missing binary or nonzero exit.
        super::run_best_effort(
            &mut Command::new("/nonexistent/codexhost-missing-tool"),
            "missing helper",
        );
        #[cfg(unix)]
        super::run_best_effort(
            Command::new("/bin/sh").args(["-c", "exit 1"]),
            "failing helper",
        );
    }
}
