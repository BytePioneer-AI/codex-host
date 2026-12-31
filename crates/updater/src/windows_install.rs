//! Keep a complete, same-volume copy until Windows finishes activation.
#[cfg(target_os = "windows")]
use std::error::Error;
#[cfg(target_os = "windows")]
use std::fs;
use std::io;
#[cfg(target_os = "windows")]
use std::os::windows::fs::MetadataExt;
#[cfg(target_os = "windows")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "windows")]
use std::thread;
use std::time::Duration;
#[cfg(target_os = "windows")]
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use crate::install::{installed_version, verify_installation};
#[cfg(target_os = "windows")]
use crate::request::{UpdateRequest, WindowsInstallation};

const TRANSIENT_FILE_RETRY_DELAYS_MS: &[u64] = &[25, 50, 100, 200, 400, 800, 1000];

fn is_transient_windows_file_error(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

fn retry_transient_file_op<T>(
    mut operation: impl FnMut() -> io::Result<T>,
    delays_ms: &[u64],
    mut sleep: impl FnMut(Duration),
) -> io::Result<T> {
    let mut delays = delays_ms.iter().copied();
    loop {
        match operation() {
            Ok(value) => return Ok(value),
            Err(error) => {
                if is_transient_windows_file_error(&error)
                    && let Some(delay) = delays.next()
                {
                    sleep(Duration::from_millis(delay));
                    continue;
                }
                return Err(error);
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) struct WindowsUpdate {
    root: PathBuf,
    backup: PathBuf,
    failed: PathBuf,
    pub(crate) previous_version: String,
}

#[cfg(target_os = "windows")]
impl WindowsUpdate {
    pub(crate) fn inspect(
        request: &UpdateRequest,
        windows: &WindowsInstallation,
    ) -> Result<Self, Box<dyn Error>> {
        let root = windows.install_root.canonicalize()?;
        let parent = root
            .parent()
            .ok_or("Windows installation has no parent directory")?;
        let updater = std::env::current_exe()?;
        for path in [
            Some(windows.installer_path.as_path()),
            Some(request.status_path.as_path()),
            Some(request.runtime_descriptor_path.as_path()),
            request.data_directory.as_deref(),
            Some(updater.as_path()),
        ]
        .into_iter()
        .flatten()
        {
            if crate::request::path_is_within(path, &root) {
                return Err(format!(
                    "Update state must be outside Windows installation: {}",
                    path.display()
                )
                .into());
            }
        }
        let previous_version = installed_version(&root, "installer")?;
        verify_installation(&root, &previous_version, "installer")?;
        for name in [
            "bin/codexhost.exe",
            "runtime/node.exe",
            "app/host-runtime.mjs",
            "app/web-server.mjs",
        ] {
            if !root.join(name).is_file() {
                return Err(format!(
                    "Previous installation is missing {}",
                    root.join(name).display()
                )
                .into());
            }
        }
        let id = format!(
            "{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
        );
        let backup = parent.join(format!(".codexhost-backup-{id}"));
        let failed = parent.join(format!(".codexhost-failed-{id}"));
        Ok(Self {
            root,
            backup,
            failed,
            previous_version,
        })
    }

    pub(crate) fn backup(&self) -> Result<(), Box<dyn Error>> {
        crate::prepare_install::prepare(&self.root)?;
        fs::create_dir(&self.backup)?;
        let result = copy_contents(&self.root, &self.backup)
            .map_err(|error| -> Box<dyn Error> { Box::new(error) })
            .and_then(|()| verify_installation(&self.backup, &self.previous_version, "installer"));
        if result.is_err() {
            self.cleanup(&self.backup);
        }
        result
    }

    pub(crate) fn rollback(&self) -> Result<(), Box<dyn Error>> {
        verify_installation(&self.backup, &self.previous_version, "installer")?;
        if self.root.exists() {
            crate::prepare_install::prepare(&self.root)?;
        }
        match fs::symlink_metadata(&self.root) {
            Ok(_) => rename_with_retry(&self.root, &self.failed)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        rename_with_retry(&self.backup, &self.root)?;
        if let Err(error) = verify_installation(&self.root, &self.previous_version, "installer") {
            rename_with_retry(&self.root, &self.backup).map_err(|rename| {
                format!("Restored installation failed verification: {error}; could not preserve it separately: {rename}")
            })?;
            return Err(error);
        }
        self.cleanup(&self.failed);
        Ok(())
    }

    pub(crate) fn backup_path(&self) -> &Path {
        &self.backup
    }

    pub(crate) fn discard_backup(&self) {
        self.cleanup(&self.backup);
        self.cleanup_stale_siblings();
    }

    fn cleanup_stale_siblings(&self) {
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        let Some(parent) = self.root.parent() else {
            return;
        };
        let Ok(entries) = fs::read_dir(parent) else {
            return;
        };
        let current_pid = std::process::id();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let Some(suffix) = name
                .strip_prefix(".codexhost-backup-")
                .or_else(|| name.strip_prefix(".codexhost-failed-"))
            else {
                continue;
            };
            let Some(owner_pid) = suffix
                .split_once('-')
                .and_then(|(pid, _)| pid.parse::<u32>().ok())
            else {
                continue;
            };
            if owner_pid != current_pid && codexhost_platform::process_exists(owner_pid) {
                continue;
            }
            let path = entry.path();
            if let Ok(metadata) = fs::symlink_metadata(&path)
                && metadata.is_dir()
                && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
            {
                self.cleanup(&path);
            }
        }
    }

    fn cleanup(&self, path: &Path) {
        let mut delays = [50, 100, 250, 500, 1000].into_iter();
        loop {
            match fs::remove_dir_all(path) {
                Ok(()) => return,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return,
                Err(error) => {
                    if matches!(error.raw_os_error(), Some(5 | 32 | 33 | 145))
                        && let Some(delay) = delays.next()
                    {
                        thread::sleep(Duration::from_millis(delay));
                        continue;
                    }
                    eprintln!(
                        "codexhost updater: could not clean up {}: {error}",
                        path.display()
                    );
                    return;
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn copy_contents(source: &Path, destination: &Path) -> io::Result<()> {
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let from = entry.path();
        let to = destination.join(entry.file_name());
        let metadata = fs::symlink_metadata(&from)?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::other(format!(
                "Cannot back up a reparse point: {}",
                from.display()
            )));
        }
        if metadata.is_dir() {
            fs::create_dir(&to)?;
            copy_contents(&from, &to)?;
        } else {
            copy_with_retry(&from, &to)?;
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn copy_with_retry(source: &Path, destination: &Path) -> io::Result<()> {
    retry_transient_file_op(
        || fs::copy(source, destination).map(|_| ()),
        TRANSIENT_FILE_RETRY_DELAYS_MS,
        thread::sleep,
    )
    .map_err(|error| io::Error::other(format!("Copy {}: {error}", source.display())))
}

#[cfg(target_os = "windows")]
fn rename_with_retry(source: &Path, destination: &Path) -> io::Result<()> {
    retry_transient_file_op(
        || fs::rename(source, destination),
        TRANSIENT_FILE_RETRY_DELAYS_MS,
        thread::sleep,
    )
    .map_err(|error| {
        io::Error::other(format!(
            "Rename {} to {}: {error}",
            source.display(),
            destination.display()
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_transient_windows_sharing_errors_with_backoff_until_success() {
        let mut errors = [5, 32, 33].into_iter();
        let mut sleeps = Vec::new();
        let value = retry_transient_file_op(
            || match errors.next() {
                Some(code) => Err(io::Error::from_raw_os_error(code)),
                None => Ok("copied"),
            },
            TRANSIENT_FILE_RETRY_DELAYS_MS,
            |delay| sleeps.push(delay),
        )
        .expect("transient sharing errors should recover");
        assert_eq!(value, "copied");
        assert_eq!(
            sleeps,
            vec![
                Duration::from_millis(25),
                Duration::from_millis(50),
                Duration::from_millis(100),
            ]
        );
    }

    #[test]
    fn does_not_retry_non_transient_errors_and_stops_when_retries_are_exhausted() {
        let mut attempts = 0;
        let mut sleeps = Vec::new();
        let error = retry_transient_file_op::<()>(
            || {
                attempts += 1;
                Err(io::Error::from_raw_os_error(2))
            },
            TRANSIENT_FILE_RETRY_DELAYS_MS,
            |delay| sleeps.push(delay),
        )
        .expect_err("non-transient error must fail immediately");
        assert_eq!(error.raw_os_error(), Some(2));
        assert_eq!(attempts, 1);
        assert!(sleeps.is_empty());

        let mut exhausted_attempts = 0;
        let mut exhausted_sleeps = Vec::new();
        let exhausted = retry_transient_file_op::<()>(
            || {
                exhausted_attempts += 1;
                Err(io::Error::from_raw_os_error(32))
            },
            &[10, 20],
            |delay| exhausted_sleeps.push(delay),
        )
        .expect_err("persistent sharing error must fail after exhausting retries");
        assert_eq!(exhausted.raw_os_error(), Some(32));
        assert_eq!(exhausted_attempts, 3);
        assert_eq!(
            exhausted_sleeps,
            vec![Duration::from_millis(10), Duration::from_millis(20)]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn restores_the_complete_old_tree_after_partial_installation() {
        let parent =
            std::env::temp_dir().join(format!("codexhost-backup-test-{}", std::process::id()));
        fs::create_dir(&parent).unwrap();
        let root = parent.join("install");
        let backup = parent.join("backup");
        let failed = parent.join("failed");
        let transaction = WindowsUpdate {
            root: root.clone(),
            backup: backup.clone(),
            failed: failed.clone(),
            previous_version: "0.28.0".into(),
        };
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app/codexhost-distribution.json"), r#"{"schemaVersion":1,"version":"0.28.0","distribution":"installer","target":"windows-x64"}"#).unwrap();
        fs::write(root.join("old-only"), "old").unwrap();
        transaction.backup().unwrap();
        fs::write(root.join("app/codexhost-distribution.json"), r#"{"schemaVersion":1,"version":"0.29.0","distribution":"installer","target":"windows-x64"}"#).unwrap();
        fs::remove_file(root.join("old-only")).unwrap();
        fs::write(root.join("new-only"), "new").unwrap();
        let backup_metadata = backup.join("app/codexhost-distribution.json");
        let previous_metadata = fs::read(&backup_metadata).unwrap();
        fs::write(&backup_metadata, b"{}").unwrap();
        assert!(transaction.rollback().is_err());
        assert!(root.join("new-only").exists());
        assert!(backup.join("old-only").exists());
        fs::write(backup_metadata, previous_metadata).unwrap();
        transaction.rollback().unwrap();
        assert_eq!(fs::read_to_string(root.join("old-only")).unwrap(), "old");
        assert!(!root.join("new-only").exists());
        assert!(!backup.exists());
        assert!(!failed.exists());
        let stale_backup = parent.join(".codexhost-backup-999999999-1");
        let stale_failed = parent.join(".codexhost-failed-999999999-2");
        let unrelated = parent.join("keep-me");
        fs::create_dir(&stale_backup).unwrap();
        fs::create_dir(&stale_failed).unwrap();
        fs::create_dir(&unrelated).unwrap();
        transaction.discard_backup();
        assert!(!stale_backup.exists());
        assert!(!stale_failed.exists());
        assert!(unrelated.exists());
        fs::remove_dir_all(parent).unwrap();
    }
}
