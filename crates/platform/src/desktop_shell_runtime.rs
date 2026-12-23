//! Layout of the shared desktop shell runtime cache used by npm installations.
//!
//! An npm platform package ships `app/desktop-shell-runtime.json`; the signed
//! Electron runtime it names is installed once per runtime version into
//! `<cache root>/electron-<runtimeVersion>-<target>/` and marked complete by
//! `.runtime-ready.json`. Launcher and Updater share these rules so an upgrade
//! that keeps the runtime version reuses the existing cache.
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;

use crate::PlatformError;

pub const RUNTIME_MANIFEST_RELATIVE: &str = "app/desktop-shell-runtime.json";
pub const RUNTIME_READY_FILE: &str = ".runtime-ready.json";
pub const RUNTIME_INSTALL_LOCK_FILE: &str = ".runtime-install.lock";
pub const RUNTIME_CACHE_DIR_ENV: &str = "CODEXHOST_RUNTIME_CACHE_DIR";
const MAX_RECORD_BYTES: u64 = 64 * 1024;

/// The fields of `app/desktop-shell-runtime.json` that locate a cached runtime.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopShellRuntimeManifest {
    pub schema_version: u32,
    pub runtime_version: String,
    pub electron_version: String,
    pub target: String,
    pub executable_relative_path: String,
    pub sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyRecord {
    schema_version: u32,
    runtime_version: String,
    sha256: String,
    executable_relative_path: String,
}

impl DesktopShellRuntimeManifest {
    pub fn read(path: &Path) -> Result<Self, PlatformError> {
        let manifest: Self = serde_json::from_slice(&read_bounded(path)?).map_err(|error| {
            PlatformError::Invalid(format!(
                "desktop runtime manifest {} is invalid: {error}",
                path.display()
            ))
        })?;
        manifest.validate()?;
        Ok(manifest)
    }

    fn validate(&self) -> Result<(), PlatformError> {
        let invalid = |field: &str| {
            Err(PlatformError::Invalid(format!(
                "desktop runtime manifest has an invalid {field}"
            )))
        };
        if self.schema_version != 1 {
            return invalid("schemaVersion");
        }
        if !is_path_token(&self.runtime_version) {
            return invalid("runtimeVersion");
        }
        if !is_path_token(&self.target) {
            return invalid("target");
        }
        if self.sha256.len() != 64 || !self.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return invalid("sha256");
        }
        if relative_inside(&self.executable_relative_path).is_none() {
            return invalid("executableRelativePath");
        }
        Ok(())
    }

    /// `electron-<runtimeVersion>-<target>`, the per-version cache directory name.
    pub fn cache_directory_name(&self) -> String {
        format!("electron-{}-{}", self.runtime_version, self.target)
    }

    /// The version directory below `cache_root`.
    pub fn cache_directory(&self, cache_root: &Path) -> PathBuf {
        cache_root.join(self.cache_directory_name())
    }

    /// The runtime executable when `version_directory` holds a complete
    /// installation of exactly this manifest's runtime.
    pub fn ready_executable(&self, version_directory: &Path) -> Option<PathBuf> {
        let bytes = read_bounded(&version_directory.join(RUNTIME_READY_FILE)).ok()?;
        let record: ReadyRecord = serde_json::from_slice(&bytes).ok()?;
        if record.schema_version != 1
            || record.runtime_version != self.runtime_version
            || !record.sha256.eq_ignore_ascii_case(&self.sha256)
        {
            return None;
        }
        let relative = relative_inside(&record.executable_relative_path)?;
        let root = version_directory.canonicalize().ok()?;
        let executable = root.join(relative).canonicalize().ok()?;
        let metadata = fs::metadata(&executable).ok()?;
        if !executable.starts_with(&root) || !metadata.is_file() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o111 == 0 {
                return None;
            }
        }
        Some(executable)
    }
}

/// The shared runtime cache root: an absolute `CODEXHOST_RUNTIME_CACHE_DIR`,
/// otherwise `<data directory>/runtime`.
pub fn runtime_cache_root(data_directory: &Path) -> PathBuf {
    runtime_cache_root_from(std::env::var_os(RUNTIME_CACHE_DIR_ENV), data_directory)
}

fn runtime_cache_root_from(
    configured: Option<std::ffi::OsString>,
    data_directory: &Path,
) -> PathBuf {
    configured
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| data_directory.join("runtime"))
}

/// The manifest target for this build, such as `darwin-arm64` or `win32-x64`.
pub fn current_runtime_target() -> Option<&'static str> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        "linux" => "linux",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        _ => return None,
    };
    Some(match (os, arch) {
        ("darwin", "arm64") => "darwin-arm64",
        ("darwin", _) => "darwin-x64",
        ("win32", "arm64") => "win32-arm64",
        ("win32", _) => "win32-x64",
        ("linux", "arm64") => "linux-arm64",
        _ => "linux-x64",
    })
}

fn is_path_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// A relative path made only of normal components, or `None`.
fn relative_inside(value: &str) -> Option<PathBuf> {
    let path = Path::new(value);
    (!value.is_empty()
        && !value.contains('\\')
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_))))
    .then(|| path.to_path_buf())
}

fn read_bounded(path: &Path) -> Result<Vec<u8>, PlatformError> {
    let metadata = fs::symlink_metadata(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => PlatformError::NotFound(path.display().to_string()),
        _ => PlatformError::Io(error),
    })?;
    if !metadata.is_file() || metadata.len() > MAX_RECORD_BYTES {
        return Err(PlatformError::Invalid(format!(
            "{} is not a bounded regular file",
            path.display()
        )));
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(MAX_RECORD_BYTES + 1)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "codexhost-runtime-layout-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    pub(crate) fn manifest_json() -> serde_json::Value {
        json!({
            "schemaVersion": 1,
            "runtimeVersion": "45.8.2-1",
            "electronVersion": "45.8.2",
            "target": "darwin-arm64",
            "assetName": "codexhost-electron-runtime-45.8.2-1-darwin-arm64.tar.gz",
            "archiveFormat": "tar.gz",
            "executableRelativePath": "CodexHost.app/Contents/MacOS/CodexHost",
            "size": 3,
            "sha256": "ab".repeat(32),
            "mirrors": { "github": "https://example.invalid/a.tar.gz" }
        })
    }

    #[test]
    fn reads_the_frozen_manifest_and_rejects_unsafe_fields() {
        let root = root("manifest");
        let path = root.join("desktop-shell-runtime.json");
        fs::write(&path, manifest_json().to_string()).unwrap();
        let manifest = DesktopShellRuntimeManifest::read(&path).unwrap();
        assert_eq!(
            manifest.cache_directory(Path::new("/cache")),
            Path::new("/cache/electron-45.8.2-1-darwin-arm64")
        );
        for (field, value) in [
            ("schemaVersion", json!(2)),
            ("runtimeVersion", json!("../x")),
            ("target", json!("a/b")),
            ("sha256", json!("zz")),
            ("executableRelativePath", json!("../outside")),
            ("executableRelativePath", json!("/abs/path")),
        ] {
            let mut invalid = manifest_json();
            invalid[field] = value;
            fs::write(&path, invalid.to_string()).unwrap();
            assert!(DesktopShellRuntimeManifest::read(&path).is_err(), "{field}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cache_root_prefers_an_absolute_override() {
        let data = Path::new("/data");
        assert_eq!(runtime_cache_root_from(None, data), data.join("runtime"));
        assert_eq!(
            runtime_cache_root_from(Some("relative".into()), data),
            data.join("runtime")
        );
        let custom = std::env::temp_dir().join("custom-runtime");
        assert_eq!(
            runtime_cache_root_from(Some(custom.clone().into()), data),
            custom
        );
    }

    #[cfg(unix)]
    #[test]
    fn ready_executable_requires_matching_record_and_an_executable_inside_the_cache() {
        use std::os::unix::fs::PermissionsExt;

        let root = root("ready");
        let manifest: DesktopShellRuntimeManifest =
            serde_json::from_value(manifest_json()).unwrap();
        let version = manifest.cache_directory(&root);
        let executable = version.join(&manifest.executable_relative_path);
        fs::create_dir_all(executable.parent().unwrap()).unwrap();
        fs::write(&executable, "binary").unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(manifest.ready_executable(&version), None, "no ready record");

        let mut record = json!({
            "schemaVersion": 1, "runtimeVersion": "45.8.2-1", "electronVersion": "45.8.2",
            "target": "darwin-arm64", "sha256": "AB".repeat(32),
            "executableRelativePath": "CodexHost.app/Contents/MacOS/CodexHost",
            "installedAt": "2026-12-23T16:00:00Z"
        });
        let write = |record: &serde_json::Value| {
            fs::write(version.join(RUNTIME_READY_FILE), record.to_string()).unwrap()
        };
        write(&record);
        assert_eq!(
            manifest.ready_executable(&version),
            Some(executable.canonicalize().unwrap())
        );

        for (field, value) in [
            ("schemaVersion", json!(2)),
            ("runtimeVersion", json!("45.8.2-2")),
            ("sha256", json!("cd".repeat(32))),
            ("executableRelativePath", json!("../escape")),
            ("executableRelativePath", json!("CodexHost.app/Contents")),
        ] {
            let mut changed = record.clone();
            changed[field] = value;
            write(&changed);
            assert_eq!(manifest.ready_executable(&version), None, "{field}");
        }

        // A link that resolves outside the version directory is not trusted.
        let outside = root.join("outside-binary");
        fs::write(&outside, "binary").unwrap();
        fs::set_permissions(&outside, fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&outside, version.join("escape")).unwrap();
        record["executableRelativePath"] = json!("escape");
        write(&record);
        assert_eq!(manifest.ready_executable(&version), None);

        fs::set_permissions(&executable, fs::Permissions::from_mode(0o644)).unwrap();
        record["executableRelativePath"] = json!("CodexHost.app/Contents/MacOS/CodexHost");
        write(&record);
        assert_eq!(manifest.ready_executable(&version), None, "not executable");
        fs::remove_dir_all(root).unwrap();
    }
}
