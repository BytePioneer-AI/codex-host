//! Explicit ownership transfer for native services launched from a supervised Desktop tree.
//! Records describe process instances, never sessions, credentials or Harness state.
use crate::{PlatformError, process_snapshot};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use crate::{ProcessSnapshot, process_identity};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

#[cfg(target_os = "linux")]
#[path = "linux_service_registry.rs"]
mod linux_service_registry;
#[cfg(target_os = "linux")]
pub(crate) use linux_service_registry::LinuxRegistrationScan;
#[derive(Deserialize, Serialize)]
struct Record {
    pid: u32,
    started_at_micros: u64,
    executable: PathBuf,
    #[cfg(target_os = "linux")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stat_inode: Option<u64>,
}

fn directory() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|home| !home.is_empty())
        .map(|home| PathBuf::from(home).join(".codexhost/independent-processes"))
}

pub struct IndependentServiceRegistration {
    file: PathBuf,
    // Procfs can recreate an unpinned stat inode while the process is live.
    #[cfg(target_os = "linux")]
    stat: Option<std::fs::File>,
}
impl Drop for IndependentServiceRegistration {
    fn drop(&mut self) {
        #[cfg(target_os = "linux")]
        if self.stat.is_some() {
            linux_service_registry::remove(&self.file);
            return;
        }
        let _ = fs::remove_file(&self.file);
    }
}

/// Must be called by the detached native supervisor before it spawns any managed children.
pub fn register_independent_service() -> Result<IndependentServiceRegistration, PlatformError> {
    let root = process_snapshot(std::process::id())?;
    let directory =
        directory().ok_or_else(|| PlatformError::Invalid("User home is unavailable".into()))?;
    #[cfg(target_os = "linux")]
    return linux_service_registry::register(root, &directory);
    #[cfg(not(target_os = "linux"))]
    register_legacy(root, &directory)
}

fn register_legacy(
    root: crate::ProcessSnapshot,
    directory: &std::path::Path,
) -> Result<IndependentServiceRegistration, PlatformError> {
    fs::create_dir_all(directory)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    }
    let file = directory.join(format!("{}-{}.json", root.id, root.started_at_micros));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut handle = options.open(&file)?;
    let record = Record {
        pid: root.id,
        started_at_micros: root.started_at_micros,
        executable: root.executable,
        #[cfg(target_os = "linux")]
        stat_inode: None,
    };
    handle.write_all(
        &serde_json::to_vec(&record).map_err(|e| PlatformError::Invalid(e.to_string()))?,
    )?;
    handle.sync_all()?;
    Ok(IndependentServiceRegistration {
        file,
        #[cfg(target_os = "linux")]
        stat: None,
    })
}

#[cfg(test)]
#[path = "independent_service_tests.rs"]
mod tests;

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn transferred_processes(root: &ProcessSnapshot, owned: &[ProcessSnapshot]) -> Vec<u32> {
    use std::os::unix::fs::MetadataExt;
    let Some(directory) = directory() else {
        return Vec::new();
    };
    let Ok(files) = fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut excluded = Vec::new();
    for file in files.flatten() {
        let Ok(metadata) = fs::symlink_metadata(file.path()) else {
            continue;
        };
        if !metadata.is_file()
            || metadata.len() > 4096
            || metadata.mode() & 0o077 != 0
            || metadata.uid() != nix::unistd::getuid().as_raw()
        {
            continue;
        }
        let Some(record) = fs::read(file.path())
            .ok()
            .and_then(|data| serde_json::from_slice::<Record>(&data).ok())
        else {
            continue;
        };
        match process_identity(record.pid) {
            Ok(live) if live.started_at_micros == record.started_at_micros => {}
            Ok(_) | Err(PlatformError::NotFound(_)) => {
                let _ = fs::remove_file(file.path());
                continue;
            }
            Err(_) => continue,
        }
        // This is a same-user ownership declaration, not an execution sandbox.
        // Web and Desktop may ship identical Launchers at different paths.
        if record.pid == root.id {
            continue;
        }
        if owned.iter().any(|live| {
            live.id == record.pid
                && live.started_at_micros == record.started_at_micros
                && live.process_group_id == live.id
        }) {
            excluded.push(record.pid);
        }
    }
    loop {
        let previous = excluded.len();
        for process in owned {
            if !excluded.contains(&process.id) && excluded.contains(&process.parent_id) {
                excluded.push(process.id);
            }
        }
        if previous == excluded.len() {
            return excluded;
        }
    }
}
