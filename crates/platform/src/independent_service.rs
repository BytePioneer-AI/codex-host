//! Explicit ownership transfer for native services launched from a supervised Desktop tree.
//! Records describe process instances, never sessions, credentials or Harness state.
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
use crate::ProcessSnapshot;
#[cfg(target_os = "macos")]
use crate::process_identity;
use crate::{PlatformError, process_snapshot};
use serde::{Deserialize, Serialize};
#[cfg(any(not(target_os = "linux"), test))]
use std::fs;
use std::path::PathBuf;
#[cfg(not(target_os = "linux"))]
use std::{fs::OpenOptions, io::Write};

#[cfg(target_os = "linux")]
#[path = "linux_service_record.rs"]
mod linux_service_record;
#[cfg(target_os = "linux")]
#[path = "linux_service_registry.rs"]
mod linux_service_registry;
#[cfg(target_os = "linux")]
pub use linux_service_record::ProcessInstance;
#[cfg(target_os = "linux")]
pub(crate) use linux_service_record::RecordState;
#[cfg(all(test, target_os = "linux"))]
pub(crate) use linux_service_record::ServiceRecord;
#[cfg(target_os = "linux")]
pub use linux_service_registry::UnregisterOutcome;
#[cfg(target_os = "linux")]
pub(crate) use linux_service_registry::{
    CollectedEvidence, LinuxRegistrationScan, PendingRegistryGc,
};
#[cfg(target_os = "linux")]
pub(crate) use linux_service_registry::{V1_EXIT_GRACE_MS, now_unix_ms};
#[cfg(not(target_os = "linux"))]
#[derive(Debug, PartialEq, Eq)]
pub enum UnregisterOutcome {
    Removed,
    DeferredToGc,
}
#[cfg(not(target_os = "linux"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcessInstance {
    pub pid: u32,
    pub start_time: u64,
    pub stat_inode: u64,
}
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
    #[cfg(not(target_os = "linux"))]
    file: PathBuf,
    #[cfg(target_os = "linux")]
    handle: linux_service_registry::LinuxRegistrationHandle,
}

impl IndependentServiceRegistration {
    pub fn configure_managed_child_command(&self, command: &mut std::process::Command) {
        command.env_remove(crate::CODEX_DESKTOP_MANAGED_ENV);
        if let Some(id) = self.service_instance_id() {
            command.env(crate::CODEX_SERVICE_OWNER_ENV, id);
        }
    }

    pub fn service_instance_id(&self) -> Option<&str> {
        #[cfg(target_os = "linux")]
        return Some(self.handle.id());
        #[cfg(not(target_os = "linux"))]
        None
    }

    pub fn register_child_pid(&self, _pid: u32) -> Result<Option<ProcessInstance>, PlatformError> {
        #[cfg(target_os = "linux")]
        return self.handle.register_child_pid(_pid);
        #[cfg(not(target_os = "linux"))]
        Ok(None)
    }

    pub fn remove_child_pid(&self, _pid: u32) -> Result<(), PlatformError> {
        #[cfg(target_os = "linux")]
        return self.handle.remove_child_pid(_pid);
        #[cfg(not(target_os = "linux"))]
        Ok(())
    }

    pub fn unregister(&self) -> Result<UnregisterOutcome, PlatformError> {
        #[cfg(target_os = "linux")]
        return self.handle.unregister();
        #[cfg(not(target_os = "linux"))]
        match fs::remove_file(&self.file) {
            Ok(()) => Ok(UnregisterOutcome::Removed),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(UnregisterOutcome::Removed)
            }
            Err(error) => Err(error.into()),
        }
    }
}

#[cfg(not(target_os = "linux"))]
impl Drop for IndependentServiceRegistration {
    fn drop(&mut self) {
        let _ = self.unregister();
    }
}

/// Must be called by the detached native supervisor before it spawns any managed children.
pub fn register_independent_service() -> Result<IndependentServiceRegistration, PlatformError> {
    let root = process_snapshot(std::process::id())?;
    #[cfg(target_os = "linux")]
    if root.process_group_id != root.id {
        return Err(PlatformError::Invalid(
            "independent service must be its own process-group leader (PID == PGID)".into(),
        ));
    }
    let directory =
        directory().ok_or_else(|| PlatformError::Invalid("User home is unavailable".into()))?;
    #[cfg(target_os = "linux")]
    return Ok(IndependentServiceRegistration {
        handle: linux_service_registry::LinuxRegistrationHandle::register(root, &directory)?,
    });
    #[cfg(not(target_os = "linux"))]
    register_legacy(root, &directory)
}

#[cfg(not(target_os = "linux"))]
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
    Ok(IndependentServiceRegistration { file })
}

#[cfg(test)]
#[path = "independent_service_tests.rs"]
mod tests;

#[cfg(target_os = "macos")]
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

#[cfg(target_os = "linux")]
pub(crate) fn merge_late_lockless_legacy(evidence: &mut CollectedEvidence) {
    if let Some(path) = directory() {
        linux_service_registry::merge_late_lockless_legacy(&path, evidence);
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) fn write_nonleader_fixture(process: &ProcessSnapshot) {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let directory = directory().unwrap();
    fs::create_dir_all(&directory).unwrap();
    let stat = fs::metadata("/proc/self/stat").unwrap();
    let record = Record {
        pid: process.id,
        started_at_micros: process.started_at_micros,
        executable: process.executable.clone(),
        stat_inode: Some(stat.ino()),
    };
    let path = directory.join(format!(
        "{}-{}-{}.json",
        record.pid,
        record.started_at_micros,
        stat.ino()
    ));
    fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
}
