#[cfg(target_os = "windows")]
use super::windows_process;
use super::{DesktopInstallation, PlatformError};
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::thread;
#[cfg(target_os = "macos")]
use std::time::{Duration, Instant};

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
#[path = "process_observation_tests.rs"]
mod observation_tests;
#[cfg(all(test, target_os = "linux"))]
pub(crate) use observation_tests::test_stale_legacy_ownership;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessSnapshot {
    pub id: u32,
    pub parent_id: u32,
    pub process_group_id: u32,
    pub executable: PathBuf,
    pub started_at_micros: u64,
}

#[cfg(target_os = "macos")]
pub(crate) fn unix_process_snapshot(process_id: u32) -> Result<ProcessSnapshot, PlatformError> {
    use libproc::libproc::bsd_info::BSDInfo;
    use libproc::libproc::proc_pid::{pidinfo, pidpath};

    let native_id = i32::try_from(process_id)
        .map_err(|_| PlatformError::Invalid(format!("PID {process_id} exceeds i32::MAX")))?;
    let info = pidinfo::<BSDInfo>(native_id, 0).map_err(|error| {
        PlatformError::NotFound(format!("cannot inspect PID {process_id}: {error}"))
    })?;
    let executable = PathBuf::from(pidpath(native_id).map_err(|error| {
        PlatformError::NotFound(format!(
            "cannot resolve PID {process_id} executable: {error}"
        ))
    })?);
    Ok(ProcessSnapshot {
        id: info.pbi_pid,
        parent_id: info.pbi_ppid,
        process_group_id: info.pbi_pgid,
        executable,
        started_at_micros: info
            .pbi_start_tvsec
            .saturating_mul(1_000_000)
            .saturating_add(info.pbi_start_tvusec),
    })
}

#[cfg(target_os = "linux")]
pub(crate) fn unix_process_snapshot(process_id: u32) -> Result<ProcessSnapshot, PlatformError> {
    let (parent_id, process_group_id, started_at_micros) =
        super::linux_process_stat::linux_stat_fields(process_id)?;
    let executable = std::fs::read_link(format!("/proc/{process_id}/exe")).map_err(|error| {
        match error.kind() {
            std::io::ErrorKind::NotFound => {
                PlatformError::NotFound(format!("cannot resolve PID {process_id}: {error}"))
            }
            _ => PlatformError::Io(error),
        }
    })?;
    Ok(ProcessSnapshot {
        id: process_id,
        parent_id,
        process_group_id,
        executable,
        started_at_micros,
    })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn process_snapshot(process_id: u32) -> Result<ProcessSnapshot, PlatformError> {
    unix_process_snapshot(process_id)
}

#[cfg(target_os = "windows")]
pub fn process_snapshot(process_id: u32) -> Result<ProcessSnapshot, PlatformError> {
    let parent_id = windows_process::process_entries()
        .map_err(|error| {
            PlatformError::Io(std::io::Error::new(
                error.kind(),
                format!("enumerate processes while inspecting PID {process_id}: {error}"),
            ))
        })?
        .into_iter()
        .find(|process| process.id == process_id)
        .ok_or_else(|| PlatformError::NotFound(format!("cannot inspect PID {process_id}")))?
        .parent_id;
    windows_process_snapshot(process_id, parent_id)
}

#[cfg(target_os = "windows")]
pub(crate) fn windows_process_snapshot(
    process_id: u32,
    parent_id: u32,
) -> Result<ProcessSnapshot, PlatformError> {
    let executable = windows_process::process_image_path(process_id).map_err(|source| {
        PlatformError::ProcessInspection {
            process_id,
            operation: "read executable",
            source,
        }
    })?;
    let started_at_micros = process_started_at_micros(process_id)?;
    Ok(ProcessSnapshot {
        id: process_id,
        parent_id,
        process_group_id: process_id,
        executable,
        started_at_micros,
    })
}

/// Like `process_snapshot`, but on macOS a process whose executable was unlinked
/// after exec reports the exec path recorded at start instead of failing. That
/// path is readable and writable by the target process, so use this only where
/// the identity is proven another way, such as the Controller's HMAC handshake.
/// Linux and Windows already report an unlinked image through `process_snapshot`.
#[cfg(target_os = "macos")]
pub fn process_snapshot_with_recorded_executable(
    process_id: u32,
) -> Result<ProcessSnapshot, PlatformError> {
    match unix_process_snapshot(process_id) {
        Ok(snapshot) => Ok(snapshot),
        Err(error) => {
            super::macos_recorded_executable::unlinked_process_snapshot(process_id)?.ok_or(error)
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn process_snapshot_with_recorded_executable(
    process_id: u32,
) -> Result<ProcessSnapshot, PlatformError> {
    process_snapshot(process_id)
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn process_snapshot(_process_id: u32) -> Result<ProcessSnapshot, PlatformError> {
    Err(PlatformError::Unsupported(
        "process snapshots require Windows, macOS, or Linux",
    ))
}

#[cfg(target_os = "macos")]
pub fn process_snapshots() -> Result<Vec<ProcessSnapshot>, PlatformError> {
    use libproc::processes::{ProcFilter, pids_by_type};

    Ok(pids_by_type(ProcFilter::All)?
        .into_iter()
        .filter_map(|process_id| unix_process_snapshot(process_id).ok())
        .collect())
}

#[cfg(all(test, target_os = "linux"))]
thread_local! {
    static PROC_ENUMERATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn note_proc_enumeration() {
    PROC_ENUMERATIONS.with(|count| count.set(count.get() + 1));
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn take_proc_enumerations() -> usize {
    PROC_ENUMERATIONS.with(|count| count.replace(0))
}

#[cfg(target_os = "linux")]
pub fn process_snapshots() -> Result<Vec<ProcessSnapshot>, PlatformError> {
    #[cfg(test)]
    note_proc_enumeration();
    let entries = std::fs::read_dir("/proc")?;
    Ok(entries
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str()?.parse::<u32>().ok())
        .filter_map(|process_id| unix_process_snapshot(process_id).ok())
        .collect())
}

#[cfg(target_os = "linux")]
type LaunchObservation = (
    Result<Vec<ProcessSnapshot>, PlatformError>,
    Vec<ProcessSnapshot>,
);

#[cfg(target_os = "linux")]
fn classify_residual(
    markers: Option<super::linux_process_observation::ProcessEnvMarkers>,
    desktop_id: &str,
    v1: bool,
    unknown_schema: bool,
    prepared: impl FnOnce(&str) -> bool,
) -> OwnershipDecision {
    use OwnershipDecision::{DesktopManaged, UnknownPending};
    use PendingReason::*;
    let Some(markers) = markers else {
        return UnknownPending(IdentityUncertain);
    };
    let desktop = markers.desktop.as_deref() == Some(desktop_id);
    if let Some(service) = markers.service.as_deref() {
        return UnknownPending(if desktop {
            EnvConflict
        } else if prepared(service) {
            PreparedUnbound
        } else {
            UnverifiedEnvOnly
        });
    }
    if desktop && !v1 && !unknown_schema {
        DesktopManaged
    } else {
        UnknownPending(if unknown_schema {
            UnknownSchemaPresent
        } else if desktop && v1 {
            V1AmbiguityWindow
        } else {
            MissingEvidence
        })
    }
}

pub(crate) fn same_process_instance(expected: &ProcessSnapshot, current: &ProcessSnapshot) -> bool {
    expected.id == current.id && expected.started_at_micros == current.started_at_micros
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn descendant_snapshots(
    roots: &[u32],
    snapshots: &[ProcessSnapshot],
) -> Vec<ProcessSnapshot> {
    let mut owned_ids = roots.to_vec();
    let mut descendants = Vec::new();
    loop {
        let mut changed = false;
        for snapshot in snapshots {
            if !owned_ids.contains(&snapshot.id) && owned_ids.contains(&snapshot.parent_id) {
                owned_ids.push(snapshot.id);
                descendants.push(snapshot.clone());
                changed = true;
            }
        }
        if !changed {
            return descendants;
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn desktop_process_tree_from_snapshots(
    desktop_executable: &Path,
    snapshots: &[ProcessSnapshot],
) -> Vec<ProcessSnapshot> {
    let matching_ids = snapshots
        .iter()
        .filter(|process| process.executable == desktop_executable)
        .map(|process| process.id)
        .collect::<Vec<_>>();
    let roots = snapshots
        .iter()
        .filter(|process| {
            process.executable == desktop_executable && !matching_ids.contains(&process.parent_id)
        })
        .cloned()
        .collect::<Vec<_>>();
    let root_ids = roots.iter().map(|process| process.id).collect::<Vec<_>>();
    let mut tree = roots;
    tree.extend(descendant_snapshots(&root_ids, snapshots));
    tree.sort_by_key(|process| process.id);
    tree
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn desktop_root_snapshots(
    desktop_executable: &Path,
    snapshots: &[ProcessSnapshot],
) -> Vec<ProcessSnapshot> {
    let tree = desktop_process_tree_from_snapshots(desktop_executable, snapshots);
    let tree_ids = tree.iter().map(|process| process.id).collect::<Vec<_>>();
    tree.into_iter()
        .filter(|process| {
            process.executable == desktop_executable && !tree_ids.contains(&process.parent_id)
        })
        .collect()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn desktop_process_tree(
    installation: &DesktopInstallation,
) -> Result<Vec<ProcessSnapshot>, PlatformError> {
    Ok(desktop_process_tree_from_snapshots(
        &installation.desktop_executable,
        &process_snapshots()?,
    ))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
enum RootExecutablePolicy {
    Fixed,
    FollowSameProcess,
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum PendingReason {
    UnknownSchemaPresent,
    IdentityUncertain,
    PreparedUnbound,
    V1AmbiguityWindow,
    EnvConflict,
    UnverifiedEnvOnly,
    MissingEvidence,
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum OwnershipDecision {
    DesktopManaged,
    IndependentService,
    UnknownPending(PendingReason),
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct PendingCandidate {
    pub pid: u32,
    pub reason: PendingReason,
}

#[cfg(target_os = "linux")]
#[derive(serde::Serialize)]
struct UnknownSchemaWarning {
    path: PathBuf,
    schema_version: u32,
    first_seen_secs: u64,
    duration_secs: u64,
    affected_pending_count: usize,
    recommended_action: &'static str,
}

#[cfg(target_os = "linux")]
const MAX_KNOWN_LEADER_PINS: usize = 32;

#[cfg(target_os = "linux")]
struct KnownProcessInstance {
    start: u64,
    inode: u64,
    pin: Option<std::fs::File>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) struct ObservedProcessTree {
    #[cfg(target_os = "linux")]
    last_pending: Vec<PendingCandidate>,
    #[cfg(target_os = "linux")]
    reaper_parents: std::collections::HashSet<u32>,
    #[cfg(target_os = "linux")]
    negative_adoption: std::collections::HashMap<u32, (u64, u64)>,
    #[cfg(all(test, target_os = "linux"))]
    pub(super) last_environ_reads: Vec<u32>,
    #[cfg(target_os = "linux")]
    desktop_instance_id: Option<String>,
    #[cfg(target_os = "linux")]
    observed_v1_services: std::collections::HashMap<(u32, u64), Option<std::time::Instant>>,
    #[cfg(target_os = "linux")]
    v1_ambiguity_until: Option<std::time::Instant>,
    #[cfg(target_os = "linux")]
    unknown_schema_first_seen: std::collections::HashMap<(PathBuf, u32), u64>,
    #[cfg(target_os = "linux")]
    last_unknown_schema_warnings: Vec<UnknownSchemaWarning>,
    #[cfg(target_os = "linux")]
    transferred: super::linux_process_observation::TransferredInstances,
    pub(crate) root: ProcessSnapshot,
    known: Vec<ProcessSnapshot>,
    #[cfg(target_os = "linux")]
    known_instances: std::collections::HashMap<u32, KnownProcessInstance>,
    process_group_id: Option<u32>,
    process_group_started_at_micros: u64,
    root_executable_policy: RootExecutablePolicy,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl ObservedProcessTree {
    pub(crate) fn new(root: ProcessSnapshot) -> Self {
        let process_group_id = (root.process_group_id == root.id).then_some(root.process_group_id);
        Self::new_with_process_group(root, process_group_id, None)
    }

    pub(crate) fn new_following_root_exec(root: ProcessSnapshot) -> Self {
        let mut tree = Self::new(root);
        tree.root_executable_policy = RootExecutablePolicy::FollowSameProcess;
        tree
    }

    pub(crate) fn new_with_process_group(
        root: ProcessSnapshot,
        process_group_id: Option<u32>,
        process_group_started_at_micros: Option<u64>,
    ) -> Self {
        Self::new_with_owned_processes(
            root,
            process_group_id,
            process_group_started_at_micros,
            Vec::new(),
        )
    }

    pub(crate) fn new_with_owned_processes(
        root: ProcessSnapshot,
        process_group_id: Option<u32>,
        process_group_started_at_micros: Option<u64>,
        mut known: Vec<ProcessSnapshot>,
    ) -> Self {
        if !known
            .iter()
            .any(|process| same_process_instance(process, &root))
        {
            known.push(root.clone());
        }
        Self {
            process_group_id,
            process_group_started_at_micros: process_group_started_at_micros
                .unwrap_or(root.started_at_micros),
            known,
            #[cfg(target_os = "linux")]
            known_instances: Default::default(),
            root,
            root_executable_policy: RootExecutablePolicy::Fixed,
            #[cfg(target_os = "linux")]
            transferred: Default::default(),
            #[cfg(target_os = "linux")]
            last_pending: Vec::new(),
            #[cfg(target_os = "linux")]
            reaper_parents: Default::default(),
            #[cfg(target_os = "linux")]
            negative_adoption: Default::default(),
            #[cfg(all(test, target_os = "linux"))]
            last_environ_reads: Vec::new(),
            #[cfg(target_os = "linux")]
            desktop_instance_id: None,
            #[cfg(target_os = "linux")]
            observed_v1_services: Default::default(),
            #[cfg(target_os = "linux")]
            v1_ambiguity_until: None,
            #[cfg(target_os = "linux")]
            unknown_schema_first_seen: Default::default(),
            #[cfg(target_os = "linux")]
            last_unknown_schema_warnings: Vec::new(),
        }
    }

    pub(crate) fn process_group_id(&self) -> u32 {
        self.process_group_id.unwrap_or(self.root.process_group_id)
    }

    pub(crate) fn observe(&mut self) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        #[cfg(target_os = "macos")]
        {
            let group = self
                .process_group_id
                .map(|group| (group, self.process_group_started_at_micros));
            let snapshots =
                super::macos_process_observation::tree_snapshots(self.root.id, &self.known, group)?;
            let mut owned = self.observe_snapshots(&snapshots)?;
            let transferred = super::independent_service::transferred_processes(&self.root, &owned);
            self.forget_transferred(&mut owned, &transferred);
            Ok(owned)
        }
        #[cfg(target_os = "linux")]
        {
            let scan = self.collect_linux_scan(false)?;
            self.observe_linux_scan(scan)
        }
    }

    #[cfg(target_os = "linux")]
    fn collect_linux_scan(
        &mut self,
        collect_all: bool,
    ) -> Result<super::linux_process_observation::ProcessScan, PlatformError> {
        let group = self
            .process_group_id
            .map(|group| (group, self.process_group_started_at_micros));
        use super::linux_process_observation::{DesktopDiscovery, collect_reaper_parents};
        if self.desktop_instance_id.is_some() {
            collect_reaper_parents(self.root.parent_id, &mut self.reaper_parents);
        }
        let collect = |tree: &Self| {
            super::linux_process_observation::tree_snapshots_with_mode(
                &tree.root,
                tree.known
                    .iter()
                    .map(|p| p.id)
                    .chain(tree.transferred.ids()),
                group,
                tree.desktop_instance_id
                    .as_deref()
                    .map(|id| DesktopDiscovery {
                        id,
                        reapers: &tree.reaper_parents,
                        negative: &tree.negative_adoption,
                    }),
                collect_all,
            )
        };
        match collect(self) {
            Err(error)
                if super::linux_process_observation::fd_exhaustion(&error)
                    && (self.transferred.release_pins() | self.release_known_pins()) =>
            {
                collect(self)
            }
            result => result,
        }
    }

    #[cfg(target_os = "linux")]
    pub(super) fn observe_with_all_snapshots(
        &mut self,
    ) -> Result<LaunchObservation, PlatformError> {
        let mut scan = self.collect_linux_scan(true)?;
        let all = std::mem::take(&mut scan.all_snapshots);
        Ok((self.observe_linux_scan(scan), all))
    }

    #[cfg(target_os = "linux")]
    pub(super) fn set_desktop_instance_id(&mut self, id: String) {
        self.desktop_instance_id = Some(id);
    }

    #[cfg(target_os = "linux")]
    pub(super) fn take_service_observations_from(&mut self, previous: &mut Self) {
        self.transferred = std::mem::take(&mut previous.transferred);
        self.last_pending = std::mem::take(&mut previous.last_pending);
        self.observed_v1_services = std::mem::take(&mut previous.observed_v1_services);
        self.v1_ambiguity_until = previous.v1_ambiguity_until.take();
    }

    #[cfg(target_os = "linux")]
    pub(super) fn cleanup_skipped_pending_count(&self) -> usize {
        self.last_pending.len()
    }

    #[cfg(all(test, target_os = "linux"))]
    pub(super) fn test_is_transferred(&self, pid: u32) -> bool {
        self.transferred.ids().any(|id| id == pid)
    }

    #[cfg(target_os = "linux")]
    fn release_known_pins(&mut self) -> bool {
        let mut released = false;
        for instance in self.known_instances.values_mut() {
            released |= instance.pin.take().is_some();
        }
        released
    }

    #[cfg(target_os = "linux")]
    fn record_known_instances(&mut self, scan: &super::linux_process_observation::ProcessScan) {
        use std::os::unix::fs::MetadataExt;

        self.known_instances.retain(|&id, instance| {
            !scan.replaced.contains(&id)
                && self
                    .known
                    .iter()
                    .any(|p| p.id == id && p.started_at_micros == instance.start)
                && !(instance.pin.is_some()
                    && scan
                        .sample_identity(id)
                        .is_some_and(|(_, inode, _)| inode != instance.inode))
        });
        let mut pins = self
            .known_instances
            .values()
            .filter(|p| p.pin.is_some())
            .count();
        let mut reserve = None;
        for p in &self.known {
            let Some((start, inode, session)) = scan.sample_identity(p.id) else {
                continue;
            };
            if start != p.started_at_micros {
                continue;
            }
            let entry = self
                .known_instances
                .entry(p.id)
                .or_insert(KnownProcessInstance {
                    start,
                    inode,
                    pin: None,
                });
            if entry.pin.is_none() {
                entry.inode = inode;
            }
            if session == Some(p.id)
                && p.id != self.root.id
                && entry.pin.is_none()
                && pins < MAX_KNOWN_LEADER_PINS
                && reserve
                    .get_or_insert_with(super::linux_process_events::reserve_scan_fds)
                    .is_ok()
            {
                entry.pin = std::fs::File::open(format!("/proc/{}/stat", p.id))
                    .ok()
                    .filter(|file| file.metadata().is_ok_and(|meta| meta.ino() == inode));
                pins += usize::from(entry.pin.is_some());
            }
        }
    }

    #[cfg(target_os = "linux")]
    pub(super) fn observe_descendants(&mut self) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        let scan = self.collect_linux_scan(false)?;
        self.observe_linux_scan_with_clock(scan, std::time::Instant::now, false)
    }

    #[cfg(target_os = "linux")]
    pub(super) fn observe_linux_scan(
        &mut self,
        scan: super::linux_process_observation::ProcessScan,
    ) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        self.observe_linux_scan_with_clock(scan, std::time::Instant::now, true)
    }

    #[cfg(test)]
    #[cfg(target_os = "linux")]
    fn observe_linux_scan_at(
        &mut self,
        scan: super::linux_process_observation::ProcessScan,
        now: std::time::Instant,
    ) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        self.observe_linux_scan_with_clock(scan, || now, true)
    }

    #[cfg(target_os = "linux")]
    fn observe_linux_scan_with_clock(
        &mut self,
        mut scan: super::linux_process_observation::ProcessScan,
        clock: impl FnOnce() -> std::time::Instant,
        include_group_members: bool,
    ) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        let desktop_only = self.desktop_instance_id.is_some();
        if desktop_only {
            for p in &scan.snapshots {
                if self.known_instances.get(&p.id).is_some_and(|instance| {
                    instance.pin.is_some()
                        && instance.start == p.started_at_micros
                        && scan
                            .sample_identity(p.id)
                            .is_some_and(|(_, inode, _)| inode != instance.inode)
                }) {
                    scan.replaced.insert(p.id);
                }
            }
        }
        let conflicts = self.exclude_service_transfers(&mut scan);
        let confirmed_exited = scan
            .exited_instances()
            .filter(|p| {
                desktop_only
                    && !scan.replaced.contains(&p.id)
                    && self.known.iter().any(|known| {
                        known.id == p.id && known.started_at_micros == p.started_at_micros
                    })
                    && self.known_instances.get(&p.id).is_some_and(|instance| {
                        instance.start == p.started_at_micros
                            && scan
                                .sample_identity(p.id)
                                .is_some_and(|(_, inode, session)| {
                                    inode == instance.inode && session == Some(p.id)
                                })
                    })
            })
            .map(|p| p.id)
            .collect();
        let authorized = self.classify_ownership(&mut scan, &conflicts, &confirmed_exited, clock());
        if let Some(cleanup) = scan.registry_gc.take() {
            for failure in cleanup.run().errors {
                eprintln!(
                    "codexhost service registry cleanup {:?}: {}",
                    failure.path, failure.error
                );
            }
        }
        // A same-tick PID replacement must establish its own lineage.
        self.known.retain(|p| !scan.replaced.contains(&p.id));
        self.known_instances
            .retain(|id, _| !scan.replaced.contains(id));
        let owned = self.observe_frame(&scan.snapshots, include_group_members, |roots| {
            if !desktop_only {
                return scan.descendants(roots, &scan.snapshots);
            }
            let mut descendants = scan.desktop_descendants(roots, &authorized, &confirmed_exited);
            descendants.extend(
                scan.snapshots
                    .iter()
                    .filter(|p| authorized.contains(&p.id))
                    .cloned(),
            );
            descendants
        })?;
        if desktop_only {
            self.record_known_instances(&scan);
            scan.update_negative_adoption(&mut self.negative_adoption);
            #[cfg(test)]
            {
                self.last_environ_reads = scan.environ_reads();
            }
        }
        Ok(owned)
    }

    #[cfg(target_os = "linux")]
    fn exclude_service_transfers(
        &mut self,
        scan: &mut super::linux_process_observation::ProcessScan,
    ) -> std::collections::HashSet<u32> {
        if !scan.locked_registry {
            super::independent_service::merge_late_lockless_legacy(&mut scan.evidence);
        }
        // Keep confirmed transfers before registry cleanup and even if
        // Desktop root or group validation rejects this frame.
        scan.exclude_transfers_with_marker(
            &self.root,
            &self.known,
            &mut self.transferred,
            self.desktop_instance_id.as_deref(),
        )
    }

    #[cfg(target_os = "linux")]
    fn rollback_candidates(
        &mut self,
        scan: &mut super::linux_process_observation::ProcessScan,
    ) -> Vec<ProcessSnapshot> {
        use std::collections::HashSet;
        // A rejected frame can still establish a transfer or pending ownership.
        let mut blocked: HashSet<_> = self
            .last_pending
            .iter()
            .map(|p| p.pid)
            .chain(self.transferred.ids())
            .collect();
        blocked.extend(self.exclude_service_transfers(scan));
        let v1 = self.update_v1_ambiguity_window(scan, std::time::Instant::now());
        let Some(desktop_id) = self.desktop_instance_id.as_deref() else {
            return Vec::new();
        };

        // Require unchanged snapshots (including executable, PPID and PGID)
        // and a continuous chain back to the current launcher. A birth marker
        // alone cannot authorize an adopted helper or its descendants.
        let snapshots = std::mem::take(&mut scan.snapshots);
        for current in snapshots {
            let pid = current.id;
            if blocked.contains(&pid)
                || scan.replaced.contains(&pid)
                || scan.uncertain_child_identity(pid)
                || !self.known.contains(&current)
                || !self.known_instances.get(&pid).is_some_and(|instance| {
                    scan.sample_identity(pid).is_some_and(|(start, inode, _)| {
                        start == instance.start && inode == instance.inode
                    })
                })
            {
                continue;
            }
            if pid != self.root.id {
                let markers = scan.ownership_markers(pid);
                let owned = if current.process_group_id == self.process_group_id() {
                    markers.is_some_and(|m| {
                        m.service.is_none()
                            && m.desktop.as_deref().is_none_or(|id| id == desktop_id)
                    })
                } else {
                    classify_residual(
                        markers,
                        desktop_id,
                        v1,
                        !scan.unknown_schemas().is_empty(),
                        |_| false,
                    ) == OwnershipDecision::DesktopManaged
                };
                if !owned {
                    continue;
                }
            }
            scan.snapshots.push(current);
        }
        if !scan.snapshots.contains(&self.root) {
            return Vec::new();
        }
        scan.desktop_descendants(&[self.root.id], &[], &HashSet::new())
    }

    /// Never rediscover helpers or signal a group after an incomplete scan.
    #[cfg(target_os = "linux")]
    pub(super) fn rollback_launch_helpers(&mut self) -> Result<(), PlatformError> {
        use super::linux_process_observation::{known_snapshots, read_process_ownership_env};
        use super::process_termination::signal_process_identity_if;
        use nix::sys::signal::Signal;
        use std::os::unix::fs::MetadataExt;

        if self.known.len() <= 1 {
            return Ok(());
        }
        let ids = self
            .known
            .iter()
            .map(|p| p.id)
            .chain(self.transferred.ids())
            .collect();
        let mut scan = known_snapshots(&self.root, &ids)?;
        let helpers = self.rollback_candidates(&mut scan);
        let mut issues = Vec::new();
        for known in &self.known {
            if known.id == self.root.id
                || helpers.contains(known)
                || self.transferred.ids().any(|id| id == known.id)
            {
                continue;
            }
            match super::observe_process_identity(known.id) {
                Ok(None) => {}
                Ok(Some(_)) => issues.push(format!("skipped uncertain helper PID {}", known.id)),
                Err(error) => issues.push(format!("helper PID {}: {error}", known.id)),
            }
        }
        // Trace visits parents first; signal children before reparenting them.
        for helper in helpers.iter().rev() {
            let pid = helper.id;
            let inode = self.known_instances[&pid].inode;
            if let Err(error) = signal_process_identity_if(&helper.into(), Signal::SIGKILL, || {
                let env = std::fs::File::open(format!("/proc/{pid}/environ"))?;
                if read_process_ownership_env(env) != scan.ownership_markers(pid)
                    || process_snapshot(pid)? != *helper
                    || std::fs::metadata(format!("/proc/{pid}/stat"))?.ino() != inode
                {
                    return Err(PlatformError::Invalid(
                        "identity or ownership changed".into(),
                    ));
                }
                Ok(())
            }) {
                issues.push(format!("helper PID {pid}: {error}"));
            }
        }
        if issues.is_empty() {
            Ok(())
        } else {
            Err(PlatformError::Invalid(issues.join("; ")))
        }
    }

    #[cfg(target_os = "linux")]
    fn update_v1_ambiguity_window(
        &mut self,
        scan: &super::linux_process_observation::ProcessScan,
        now: std::time::Instant,
    ) -> bool {
        const GRACE: std::time::Duration = std::time::Duration::from_secs(30);
        let current: std::collections::HashSet<_> = scan
            .evidence
            .registrations
            .iter()
            .filter(|record| record.is_legacy_v1)
            .map(|record| (record.supervisor.pid, record.supervisor.start_time))
            .collect();
        for key in &current {
            self.observed_v1_services.insert(*key, None);
        }
        let stale = &scan.evidence.stale_legacy_services;
        for &key in stale {
            if !current.contains(&key) {
                self.observed_v1_services
                    .entry(key)
                    .or_default()
                    .get_or_insert(now);
            }
        }
        self.observed_v1_services.retain(|key, disappeared| {
            if current.contains(key) {
                return true;
            }
            let since = *disappeared.get_or_insert(now);
            stale.contains(key) || now.saturating_duration_since(since) < GRACE
        });
        if scan.evidence.legacy_unreadable
            || (scan.evidence.v1_ambiguity_present && current.is_empty() && stale.is_empty())
        {
            self.v1_ambiguity_until = Some(now + GRACE);
        }
        if self.v1_ambiguity_until.is_some_and(|until| now >= until) {
            self.v1_ambiguity_until = None;
        }
        self.observed_v1_services
            .values()
            .any(|d| d.is_none_or(|since| now.saturating_duration_since(since) < GRACE))
            || self.v1_ambiguity_until.is_some()
    }

    #[cfg(target_os = "linux")]
    fn classify_ownership(
        &mut self,
        scan: &mut super::linux_process_observation::ProcessScan,
        conflicts: &std::collections::HashSet<u32>,
        confirmed_exited: &std::collections::HashSet<u32>,
        now: std::time::Instant,
    ) -> Vec<u32> {
        use std::time::{SystemTime, UNIX_EPOCH};
        self.last_pending.clear();
        self.last_unknown_schema_warnings.clear();
        let unknown = if self.desktop_instance_id.is_some() {
            scan.unknown_schemas()
        } else {
            &[]
        };
        let unknown = unknown.to_vec();
        let v1_ambiguity_active =
            self.desktop_instance_id.is_some() && self.update_v1_ambiguity_window(scan, now);
        self.unknown_schema_first_seen
            .retain(|entry, _| unknown.contains(entry));
        let group = self.process_group_id();
        let desktop_id = self.desktop_instance_id.as_deref();
        let is_known = |p: &ProcessSnapshot| {
            !scan.replaced.contains(&p.id)
                && self
                    .known
                    .iter()
                    .any(|known| same_process_instance(known, p))
        };
        let in_tree: std::collections::HashSet<_> =
            desktop_id.map_or_else(Default::default, |_| {
                let mut roots = vec![self.root.id];
                roots.extend(scan.snapshots.iter().filter(|p| is_known(p)).map(|p| p.id));
                scan.desktop_descendants(&roots, &[], confirmed_exited)
                    .into_iter()
                    .map(|p| p.id)
                    .chain(roots)
                    .collect()
            });
        let has_prepared = |id: &str| {
            scan.evidence.registrations.iter().any(|record| {
                record.leader_verified
                    && record.service_instance_id == id
                    && record.state == super::independent_service::RecordState::Prepared
            })
        };
        let mut authorized = Vec::new();
        let mut pending: Vec<_> = scan
            .snapshots
            .iter()
            .filter_map(|p| {
                if p.id == self.root.id {
                    return None;
                }
                let mut authorize = false;
                let decision = if conflicts.contains(&p.id) {
                    OwnershipDecision::UnknownPending(PendingReason::EnvConflict)
                } else if scan.uncertain_child_identity(p.id) {
                    OwnershipDecision::UnknownPending(PendingReason::IdentityUncertain)
                } else if let Some(desktop_id) =
                    desktop_id.filter(|_| p.process_group_id == group && in_tree.contains(&p.id))
                {
                    match scan.ownership_markers(p.id) {
                        Some(markers) if markers.service.is_none() => {
                            OwnershipDecision::DesktopManaged
                        }
                        markers => classify_residual(
                            markers,
                            desktop_id,
                            v1_ambiguity_active,
                            !unknown.is_empty(),
                            has_prepared,
                        ),
                    }
                } else if let Some(desktop_id) = desktop_id.filter(|_| !is_known(p)) {
                    let direct_residual = p.parent_id == self.root.id
                        && p.process_group_id != group
                        || scan.residual_across_session(p.id, confirmed_exited);
                    let out_of_tree = !in_tree.contains(&p.id);
                    if direct_residual || out_of_tree {
                        if !direct_residual && !scan.is_out_of_tree_adopted_candidate(p.id) {
                            return None;
                        }
                        let markers = scan.ownership_markers(p.id);
                        if !direct_residual
                            && markers.as_ref().and_then(|m| m.desktop.as_deref())
                                != Some(desktop_id)
                        {
                            return None;
                        }
                        authorize = true;
                        classify_residual(
                            markers,
                            desktop_id,
                            v1_ambiguity_active,
                            !unknown.is_empty(),
                            has_prepared,
                        )
                    } else if p.process_group_id != group {
                        let verified_exited_session_child = confirmed_exited.contains(&p.parent_id)
                            && scan.witnessed_session_edge(p.id, p.parent_id);
                        let markers = scan.ownership_markers(p.id);
                        let matches_desktop =
                            markers.as_ref().and_then(|m| m.desktop.as_deref()) == Some(desktop_id);
                        if let Some(service_id) =
                            markers.as_ref().and_then(|m| m.service.as_deref())
                        {
                            OwnershipDecision::UnknownPending(if matches_desktop {
                                PendingReason::EnvConflict
                            } else if has_prepared(service_id) {
                                PendingReason::PreparedUnbound
                            } else {
                                PendingReason::UnverifiedEnvOnly
                            })
                        } else if matches_desktop || verified_exited_session_child {
                            OwnershipDecision::DesktopManaged
                        } else {
                            OwnershipDecision::UnknownPending(if !unknown.is_empty() {
                                PendingReason::UnknownSchemaPresent
                            } else if v1_ambiguity_active {
                                PendingReason::V1AmbiguityWindow
                            } else {
                                PendingReason::MissingEvidence
                            })
                        }
                    } else {
                        OwnershipDecision::DesktopManaged
                    }
                } else {
                    OwnershipDecision::DesktopManaged
                };
                match decision {
                    OwnershipDecision::UnknownPending(reason) => {
                        Some(PendingCandidate { pid: p.id, reason })
                    }
                    OwnershipDecision::DesktopManaged => {
                        if authorize {
                            authorized.push(p.id);
                        }
                        None
                    }
                    OwnershipDecision::IndependentService => None,
                }
            })
            .collect();
        if let Some(desktop_id) = desktop_id.filter(|_| !authorized.is_empty()) {
            // Recovering a marked helper does not prove the origin of any
            // process it may have adopted before this observer found it.
            let mut examined: std::collections::HashSet<_> = in_tree
                .iter()
                .copied()
                .chain(authorized.iter().copied())
                .chain(pending.iter().map(|p| p.pid))
                .collect();
            let descendants = scan.desktop_descendants(&authorized, &[], confirmed_exited);
            for child in descendants.into_iter().filter(|p| examined.insert(p.id)) {
                match classify_residual(
                    scan.ownership_markers(child.id),
                    desktop_id,
                    v1_ambiguity_active,
                    !unknown.is_empty(),
                    has_prepared,
                ) {
                    OwnershipDecision::DesktopManaged => authorized.push(child.id),
                    OwnershipDecision::UnknownPending(reason) => pending.push(PendingCandidate {
                        pid: child.id,
                        reason,
                    }),
                    OwnershipDecision::IndependentService => {}
                }
            }
        }
        if !pending.is_empty() {
            let blocked: std::collections::HashSet<_> = pending.iter().map(|p| p.pid).collect();
            scan.snapshots.retain(|p| !blocked.contains(&p.id));
            if let Some(desktop_id) = desktop_id {
                // Removing a pending parent also removes the lineage proof for
                // descendants reached only through it. Keep independent anchors.
                let mut roots = vec![self.root.id];
                roots.extend(scan.snapshots.iter().filter(|p| is_known(p)).map(|p| p.id));
                roots.extend(authorized.iter().copied());
                let reachable: std::collections::HashSet<_> = scan
                    .desktop_descendants(&roots, &[], confirmed_exited)
                    .into_iter()
                    .map(|p| p.id)
                    .chain(roots)
                    .collect();
                let mut skipped = std::collections::HashSet::new();
                for child in scan
                    .snapshots
                    .iter()
                    .filter(|p| in_tree.contains(&p.id) && !reachable.contains(&p.id))
                {
                    match classify_residual(
                        scan.ownership_markers(child.id),
                        desktop_id,
                        v1_ambiguity_active,
                        !unknown.is_empty(),
                        has_prepared,
                    ) {
                        OwnershipDecision::DesktopManaged => authorized.push(child.id),
                        OwnershipDecision::UnknownPending(reason) => {
                            pending.push(PendingCandidate {
                                pid: child.id,
                                reason,
                            });
                            skipped.insert(child.id);
                        }
                        OwnershipDecision::IndependentService => {}
                    }
                }
                scan.snapshots.retain(|p| !skipped.contains(&p.id));
            }
        }
        if std::env::var_os("CODEXHOST_DEBUG_PROCESS_OWNERSHIP").as_deref()
            == Some(std::ffi::OsStr::new("1"))
        {
            for candidate in &pending {
                eprintln!(
                    "debug codexhost process ownership pid={} reason={:?}",
                    candidate.pid, candidate.reason
                );
            }
        }
        self.last_pending = pending;
        self.last_pending.extend(
            scan.uncertain_transfers
                .iter()
                .map(|&pid| PendingCandidate {
                    pid,
                    reason: PendingReason::IdentityUncertain,
                }),
        );
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        for (path, schema_version) in unknown {
            let first_seen_secs = *self
                .unknown_schema_first_seen
                .entry((path.clone(), schema_version))
                .or_insert(now);
            let warning = UnknownSchemaWarning {
                path,
                schema_version,
                first_seen_secs,
                duration_secs: now.saturating_sub(first_seen_secs),
                affected_pending_count: self
                    .last_pending
                    .iter()
                    .filter(|p| p.reason == PendingReason::UnknownSchemaPresent)
                    .count(),
                recommended_action: "upgrade codexhost or inspect the service registry manually",
            };
            if let Ok(json) = serde_json::to_string(&warning) {
                eprintln!("warn codexhost unknown service registry schema {json}");
            }
            self.last_unknown_schema_warnings.push(warning);
        }
        authorized
    }

    #[cfg(target_os = "macos")]
    fn forget_transferred(&mut self, owned: &mut Vec<ProcessSnapshot>, transferred: &[u32]) {
        owned.retain(|process| !transferred.contains(&process.id));
        self.known
            .retain(|process| !transferred.contains(&process.id));
        #[cfg(target_os = "linux")]
        self.known_instances
            .retain(|id, _| !transferred.contains(id));
    }

    #[cfg(any(test, target_os = "macos"))]
    fn observe_snapshots(
        &mut self,
        snapshots: &[ProcessSnapshot],
    ) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        self.observe_frame(
            snapshots,
            #[cfg(target_os = "linux")]
            true,
            |roots| descendant_snapshots(roots, snapshots),
        )
    }

    fn observe_frame(
        &mut self,
        snapshots: &[ProcessSnapshot],
        #[cfg(target_os = "linux")] include_group_members: bool,
        descendants_of: impl FnOnce(&[u32]) -> Vec<ProcessSnapshot>,
    ) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        let current_root = snapshots.iter().find(|process| process.id == self.root.id);
        if let Some(current) = current_root {
            if !same_process_instance(&self.root, current) {
                return Err(PlatformError::Invalid(format!(
                    "PID {} was reused while observing the process tree",
                    self.root.id
                )));
            }
            if current.executable != self.root.executable {
                if matches!(self.root_executable_policy, RootExecutablePolicy::Fixed) {
                    return Err(PlatformError::Invalid(format!(
                        "Desktop root PID {} changed executable identity",
                        self.root.id
                    )));
                }
                // A supervised root may legitimately exec into another executable while
                // retaining the same PID and start identity. Preserve the strict
                // process-instance check above, then follow that exact root across exec.
                self.root.executable = current.executable.clone();
            }
        }

        // `known` is an ownership ledger for live descendants, not a permanent PID history.
        // Once a descendant exits, a later unrelated process may legitimately receive the
        // same PID. Forget retired or replaced descendants here; lineage discovery below may
        // re-adopt a new process only when it is still attributable to the live owned tree.
        // The root remains strict because it anchors the entire ownership boundary.
        let mut refreshed = Vec::with_capacity(self.known.len());
        for expected in &self.known {
            if expected.id == self.root.id {
                refreshed.push(current_root.unwrap_or(expected).clone());
                continue;
            }
            if let Some(current) = snapshots
                .iter()
                .find(|process| same_process_instance(expected, process))
            {
                refreshed.push(current.clone());
            }
        }
        let known_ids = refreshed
            .iter()
            .map(|process| process.id)
            .collect::<Vec<_>>();
        let descendants = descendants_of(&known_ids);
        let mut observed = self
            .process_group_id
            .map_or_else(Vec::new, |process_group_id| {
                // Retention only needs proven descendants; cleanup must also check the group.
                #[cfg(target_os = "linux")]
                if !include_group_members {
                    return Vec::new();
                }
                snapshots
                    .iter()
                    .filter(|process| {
                        process.started_at_micros >= self.process_group_started_at_micros
                            && process.process_group_id == process_group_id
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            });
        // The Linux managed-launch group is private when it is created, but a
        // later foreign member still must not silently become owned. The root
        // itself (exec path) and known descendants prove lineage; a same-PGID
        // process that cannot be traced from either is rejected before any
        // lifecycle signal can reach it.
        #[cfg(target_os = "linux")]
        if let Some(foreign) = observed.iter().find(|process| {
            !refreshed
                .iter()
                .any(|known| same_process_instance(known, process))
                && !descendants
                    .iter()
                    .any(|descendant| same_process_instance(descendant, process))
        }) {
            // Retire lost identities as usual but do not let a rejected frame
            // replace the last confirmed executable or lineage for rollback.
            self.known
                .retain(|previous| refreshed.iter().any(|p| same_process_instance(previous, p)));
            return Err(PlatformError::Invalid(format!(
                "unattributed PID {} joined the managed Desktop process group",
                foreign.id
            )));
        }
        self.known = refreshed;
        observed.extend(descendants);
        for process in observed {
            if !self.known.iter().any(|known| known.id == process.id) {
                self.known.push(process);
            }
        }
        Ok(self
            .known
            .iter()
            .filter_map(|expected| {
                snapshots
                    .iter()
                    .find(|current| same_process_instance(expected, current))
                    .cloned()
            })
            .collect())
    }

    pub(crate) fn root_is_current(&self) -> Result<bool, PlatformError> {
        let current = match unix_process_snapshot(self.root.id) {
            Ok(current) => current,
            Err(PlatformError::NotFound(_)) => return Ok(false),
            Err(error) => return Err(error),
        };
        if !same_process_instance(&self.root, &current) {
            return Err(PlatformError::Invalid(format!(
                "PID {} was reused while observing the process tree",
                self.root.id
            )));
        }
        if current.executable != self.root.executable
            && matches!(self.root_executable_policy, RootExecutablePolicy::Fixed)
        {
            return Err(PlatformError::Invalid(format!(
                "Desktop root PID {} changed executable identity",
                self.root.id
            )));
        }
        Ok(true)
    }

    pub(crate) fn escaped(&mut self) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        let live = self.observe()?;
        let descendants = descendant_snapshots(&[self.root.id], &live);
        Ok(live
            .into_iter()
            .filter(|process| {
                process.id != self.root.id
                    && !descendants
                        .iter()
                        .any(|descendant| descendant.id == process.id)
            })
            .collect())
    }

    pub(crate) fn signal_processes(
        &self,
        processes: &[ProcessSnapshot],
        signal: nix::sys::signal::Signal,
    ) -> Result<(), PlatformError> {
        for expected in processes {
            super::process_termination::signal_process_identity(&expected.into(), signal)?;
        }
        Ok(())
    }

    pub(crate) fn signal_exact(
        &mut self,
        signal: nix::sys::signal::Signal,
    ) -> Result<(), PlatformError> {
        let live = self.observe()?;
        self.signal_processes(&live, signal)
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn signal_processes_exact(
    processes: &[ProcessSnapshot],
    signal: nix::sys::signal::Signal,
) -> Result<(), PlatformError> {
    let snapshots = process_snapshots()?;
    let live = processes
        .iter()
        .filter_map(
            |expected| match snapshots.iter().find(|current| current.id == expected.id) {
                Some(current) if same_process_instance(expected, current) => {
                    Some(Ok(expected.clone()))
                }
                Some(_) => Some(Err(PlatformError::Invalid(format!(
                    "PID {} was reused before cleanup",
                    expected.id
                )))),
                None => None,
            },
        )
        .collect::<Result<Vec<_>, _>>()?;
    let Some(root) = live.first().cloned() else {
        return Ok(());
    };
    // This is a one-shot exact-identity operation rather than supervision of
    // a new process group. Do not discover additional same-PGID processes.
    ObservedProcessTree::new_with_process_group(root, None, None).signal_processes(&live, signal)
}

#[cfg(target_os = "windows")]
pub fn desktop_process_ids() -> Result<Vec<u32>, PlatformError> {
    let mut matches = Vec::new();
    for process in windows_process::process_entries()? {
        let Ok(path) = windows_process::process_image_path(process.id) else {
            continue;
        };
        if is_windows_store_desktop_path(&windows_executable_key(&path)) {
            matches.push(process.id);
        }
    }
    Ok(matches)
}

#[cfg(any(target_os = "windows", test))]
fn is_windows_store_desktop_path(key: &str) -> bool {
    key.contains("\\windowsapps\\openai.codex_") && key.ends_with("\\app\\chatgpt.exe")
}

#[cfg(any(target_os = "windows", test))]
fn matches_packaged_desktop_key(candidate_key: &str, expected_key: &str) -> bool {
    candidate_key == expected_key || is_windows_store_desktop_path(candidate_key)
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, PartialEq, Eq)]
enum StoreDesktopProbeOutcome {
    /// The process exited after the snapshot was taken; it is safe to skip it.
    Exited,
    /// The path could not be read, so a running packaged Desktop may own it.
    Conflict,
    /// Any other inspection failure is reported as-is.
    Inspect,
}

#[cfg(any(target_os = "windows", test))]
fn classify_store_desktop_probe_error(raw_os_error: Option<i32>) -> StoreDesktopProbeOutcome {
    // Windows error codes: 5 = ERROR_ACCESS_DENIED, 87 = ERROR_INVALID_PARAMETER.
    match raw_os_error {
        Some(5) => StoreDesktopProbeOutcome::Conflict,
        Some(87) => StoreDesktopProbeOutcome::Exited,
        _ => StoreDesktopProbeOutcome::Inspect,
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn require_no_running_store_desktop(
    installation: &DesktopInstallation,
) -> Result<(), PlatformError> {
    let expected = windows_executable_key(&installation.desktop_executable);
    for entry in windows_process::process_entries()? {
        if !entry.has_executable_name("ChatGPT.exe") {
            continue;
        }
        // A stale snapshot may include an exited process, but other inspection
        // failures are not proof that it is safe to start another Desktop.
        let path = match windows_process::process_image_path(entry.id) {
            Ok(path) => path,
            Err(error) => match classify_store_desktop_probe_error(error.raw_os_error()) {
                StoreDesktopProbeOutcome::Exited => continue,
                StoreDesktopProbeOutcome::Conflict => {
                    return Err(PlatformError::UnmanagedDesktopConflict);
                }
                StoreDesktopProbeOutcome::Inspect => {
                    return Err(PlatformError::ProcessInspection {
                        process_id: entry.id,
                        operation: "check for a running Codex Desktop before Store launch",
                        source: error,
                    });
                }
            },
        };
        let key = windows_executable_key(&path);
        // Store updates can leave the previous version running.
        if matches_packaged_desktop_key(&key, &expected) {
            return Err(PlatformError::UnmanagedDesktopConflict);
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub(crate) fn packaged_desktop_root_process_ids(
    desktop_executable: &Path,
) -> Result<Vec<u32>, PlatformError> {
    let expected = windows_executable_key(desktop_executable);
    let entries = windows_process::process_entries()?;
    let desktop_ids = entries
        .iter()
        .filter(|process| {
            windows_process::process_image_path(process.id).is_ok_and(|path| {
                matches_packaged_desktop_key(&windows_executable_key(&path), &expected)
            })
        })
        .map(|process| process.id)
        .collect::<Vec<_>>();
    Ok(entries
        .into_iter()
        .filter(|process| {
            desktop_ids.contains(&process.id) && !desktop_ids.contains(&process.parent_id)
        })
        .map(|process| process.id)
        .collect())
}

#[cfg(target_os = "windows")]
pub fn desktop_root_process_ids() -> Result<Vec<u32>, PlatformError> {
    let entries = windows_process::process_entries()?;
    let desktop_ids = desktop_process_ids()?;
    Ok(entries
        .into_iter()
        .filter(|process| {
            desktop_ids.contains(&process.id) && !desktop_ids.contains(&process.parent_id)
        })
        .map(|process| process.id)
        .collect())
}

#[cfg(target_os = "windows")]
pub fn desktop_process_ids_for_installation(
    installation: &DesktopInstallation,
) -> Result<Vec<u32>, PlatformError> {
    let expected = windows_executable_key(&installation.desktop_executable);
    Ok(windows_process::process_entries()?
        .into_iter()
        .filter(|process| {
            windows_process::process_image_path(process.id)
                .is_ok_and(|path| windows_executable_key(&path) == expected)
                && !windows_process::process_has_exited(process.id)
        })
        .map(|process| process.id)
        .collect())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn desktop_process_ids_for_installation(
    installation: &DesktopInstallation,
) -> Result<Vec<u32>, PlatformError> {
    Ok(desktop_process_tree(installation)?
        .into_iter()
        .filter(|process| process.executable == installation.desktop_executable)
        .map(|process| process.id)
        .collect())
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn desktop_process_ids_for_installation(
    _installation: &DesktopInstallation,
) -> Result<Vec<u32>, PlatformError> {
    Err(PlatformError::Unsupported(
        "Desktop process discovery currently supports Windows, macOS, and Linux only",
    ))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn desktop_root_snapshots_for_installation(
    installation: &DesktopInstallation,
) -> Result<Vec<ProcessSnapshot>, PlatformError> {
    Ok(desktop_root_snapshots(
        &installation.desktop_executable,
        &process_snapshots()?,
    ))
}

#[cfg(target_os = "windows")]
pub fn desktop_root_process_ids_for_installation(
    installation: &DesktopInstallation,
) -> Result<Vec<u32>, PlatformError> {
    let entries = windows_process::process_entries()?;
    let desktop_ids = desktop_process_ids_for_installation(installation)?;
    Ok(entries
        .into_iter()
        .filter(|process| {
            desktop_ids.contains(&process.id) && !desktop_ids.contains(&process.parent_id)
        })
        .map(|process| process.id)
        .collect())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn desktop_root_process_ids_for_installation(
    installation: &DesktopInstallation,
) -> Result<Vec<u32>, PlatformError> {
    Ok(desktop_root_snapshots_for_installation(installation)?
        .into_iter()
        .map(|process| process.id)
        .collect())
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn desktop_root_process_ids_for_installation(
    _installation: &DesktopInstallation,
) -> Result<Vec<u32>, PlatformError> {
    Err(PlatformError::Unsupported(
        "Desktop process discovery currently supports Windows, macOS, and Linux only",
    ))
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn windows_executable_key(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('/', "\\").to_lowercase();
    if let Some(rest) = normalized.strip_prefix(r"\\?\") {
        if let Some(unc) = rest.strip_prefix(r"unc\") {
            return format!(r"\\{unc}");
        }
        if rest.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && rest.as_bytes().get(1) == Some(&b':')
        {
            return rest.to_string();
        }
    }
    normalized
}

#[cfg(target_os = "windows")]
pub fn parent_process_id(process_id: u32) -> Result<Option<u32>, PlatformError> {
    Ok(windows_process::process_entries()?
        .into_iter()
        .find(|process| process.id == process_id)
        .map(|process| process.parent_id))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn parent_process_id(process_id: u32) -> Result<Option<u32>, PlatformError> {
    unix_process_snapshot(process_id).map(|process| Some(process.parent_id))
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn parent_process_id(_process_id: u32) -> Result<Option<u32>, PlatformError> {
    Err(PlatformError::Unsupported(
        "parent process discovery currently supports Windows, macOS, and Linux only",
    ))
}

#[cfg(target_os = "windows")]
pub fn process_executable_path(process_id: u32) -> Result<PathBuf, PlatformError> {
    windows_process::process_image_path(process_id).map_err(PlatformError::Io)
}

#[cfg(target_os = "windows")]
pub fn process_started_at_micros(process_id: u32) -> Result<u64, PlatformError> {
    windows_process::process_started_at_micros(process_id).map_err(|source| {
        PlatformError::ProcessInspection {
            process_id,
            operation: "read start time",
            source,
        }
    })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn process_executable_path(process_id: u32) -> Result<PathBuf, PlatformError> {
    process_snapshot(process_id).map(|process| process.executable)
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn process_executable_path(_process_id: u32) -> Result<PathBuf, PlatformError> {
    Err(PlatformError::Unsupported(
        "process executable discovery currently supports Windows, macOS, and Linux only",
    ))
}

#[cfg(target_os = "windows")]
pub fn terminate_process_by_id(process_id: u32) -> Result<(), PlatformError> {
    windows_process::terminate_process(process_id, 1).map_err(PlatformError::Io)
}

#[cfg(not(target_os = "windows"))]
pub fn terminate_process_by_id(_process_id: u32) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(
        "process termination by ID is currently supported on Windows only",
    ))
}

#[cfg(target_os = "windows")]
pub fn process_exists(process_id: u32) -> bool {
    !windows_process::process_has_exited(process_id)
        && windows_process::process_entries()
            .is_ok_and(|entries| entries.iter().any(|process| process.id == process_id))
}

#[cfg(target_os = "macos")]
pub fn process_exists(process_id: u32) -> bool {
    use nix::{errno::Errno, sys::signal::kill, unistd::Pid};

    let Some(native_id) = i32::try_from(process_id).ok().filter(|id| *id > 0) else {
        return false;
    };
    // Use BSDInfo rather than proc_pidpath (which fails with ENOENT once a live
    // process's executable is unlinked) or bare kill(pid, 0) (which still succeeds
    // for unreaped zombies). Fall back to kill(pid, 0) only when BSDInfo cannot
    // inspect another user's PID (for example EPERM on PID 1).
    match super::observe_process_identity(process_id) {
        Ok(Some(_)) => true,
        Ok(None) => false,
        Err(_) => matches!(
            kill(Pid::from_raw(native_id), None),
            Ok(()) | Err(Errno::EPERM)
        ),
    }
}

#[cfg(target_os = "linux")]
pub fn process_exists(process_id: u32) -> bool {
    let Some(process_id) = i32::try_from(process_id)
        .ok()
        .and_then(rustix::process::Pid::from_raw)
    else {
        return false;
    };
    match rustix::process::test_kill_process(process_id) {
        Ok(()) | Err(rustix::io::Errno::PERM) => true,
        Err(_) => false,
    }
}

/// Forcefully stop an unmanaged macOS Desktop process tree, verifying every
/// process identity before signal delivery.
#[cfg(target_os = "macos")]
pub fn force_stop_desktop(
    installation: &DesktopInstallation,
    grace: Duration,
) -> Result<(), PlatformError> {
    let tree = desktop_process_tree(installation)?;
    if tree.is_empty() {
        return Ok(());
    }
    let mut observed = ObservedProcessTree::new(tree[0].clone());
    observed.signal_processes(&tree, nix::sys::signal::Signal::SIGTERM)?;
    let started = Instant::now();
    let survivors = loop {
        let survivors = observed.observe()?;
        if survivors.is_empty() {
            return Ok(());
        }
        if started.elapsed() >= grace {
            break survivors;
        }
        thread::sleep(Duration::from_millis(20));
    };
    observed.signal_processes(&survivors, nix::sys::signal::Signal::SIGKILL)?;
    let forced_at = Instant::now();
    loop {
        let still_alive = observed.observe()?;
        if still_alive.is_empty() {
            return Ok(());
        }
        if forced_at.elapsed() >= grace {
            return Err(PlatformError::Invalid(format!(
                "Desktop processes remained after forced termination: {}",
                still_alive
                    .iter()
                    .map(|process| process.id.to_string())
                    .collect::<Vec<_>>()
                    .join(",")
            )));
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn process_exists(_process_id: u32) -> bool {
    false
}

#[cfg(test)]
mod windows_tests {
    use std::path::Path;

    use super::{
        StoreDesktopProbeOutcome, classify_store_desktop_probe_error,
        is_windows_store_desktop_path, matches_packaged_desktop_key, windows_executable_key,
    };

    #[test]
    fn classifies_store_desktop_probe_errors() {
        // ERROR_INVALID_PARAMETER: the snapshotted process has exited.
        assert_eq!(
            classify_store_desktop_probe_error(Some(87)),
            StoreDesktopProbeOutcome::Exited
        );
        // ERROR_ACCESS_DENIED from an AppX container still means a Desktop may run.
        assert_eq!(
            classify_store_desktop_probe_error(Some(5)),
            StoreDesktopProbeOutcome::Conflict
        );
        for raw in [Some(6), Some(0), None] {
            assert_eq!(
                classify_store_desktop_probe_error(raw),
                StoreDesktopProbeOutcome::Inspect
            );
        }
    }

    #[test]
    fn matches_store_desktop_across_versions_and_volumes_but_not_portable_copies() {
        for path in [
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.1.0.0_x64__publisher\app\ChatGPT.exe",
            r"\\?\D:\WindowsApps\OpenAI.Codex_25.9.0.0_x64__publisher\app\ChatGPT.exe",
        ] {
            assert!(is_windows_store_desktop_path(&windows_executable_key(
                Path::new(path)
            )));
        }
        assert!(!is_windows_store_desktop_path(&windows_executable_key(
            Path::new(r"C:\portable\app\ChatGPT.exe")
        )));
    }

    #[test]
    fn treats_verbatim_and_regular_windows_executable_paths_as_equal() {
        assert_eq!(
            windows_executable_key(Path::new(r"\\?\D:\Program\node.exe")),
            windows_executable_key(Path::new(r"d:\program\node.exe")),
        );
        assert_eq!(
            windows_executable_key(Path::new(r"\\?\D:\CodexDesktopPatched\app\ChatGPT.exe")),
            windows_executable_key(Path::new(r"D:\CodexDesktopPatched\app\ChatGPT.exe")),
        );
        assert_eq!(
            windows_executable_key(Path::new(r"\\?\D:\CodexDesktopPatched\app\ChatGPT.exe")),
            windows_executable_key(Path::new("D:/CodexDesktopPatched/app/ChatGPT.exe")),
        );
        assert_eq!(
            windows_executable_key(Path::new(r"\\?\UNC\Server\Share\app\ChatGPT.exe")),
            windows_executable_key(Path::new(r"\\server\share\app\chatgpt.exe")),
        );
    }

    #[test]
    fn matches_loose_registered_packaged_desktop_and_store_versions_but_not_unrelated_portable() {
        let loose_expected =
            windows_executable_key(Path::new(r"\\?\D:\CodexDesktopPatched\app\ChatGPT.exe"));
        let loose_observed =
            windows_executable_key(Path::new(r"D:\CodexDesktopPatched\app\ChatGPT.exe"));
        // Regression guard: loose-registered package roots are outside WindowsApps,
        // so the Store-path-only predicate rejects them.
        assert!(!is_windows_store_desktop_path(&loose_observed));
        assert!(matches_packaged_desktop_key(
            &loose_observed,
            &loose_expected
        ));

        let store_expected = windows_executable_key(Path::new(
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.1.0.0_x64__publisher\app\ChatGPT.exe",
        ));
        let store_previous_version = windows_executable_key(Path::new(
            r"\\?\D:\WindowsApps\OpenAI.Codex_25.9.0.0_x64__publisher\app\ChatGPT.exe",
        ));
        assert!(matches_packaged_desktop_key(
            &store_previous_version,
            &store_expected
        ));
        assert!(matches_packaged_desktop_key(
            &store_previous_version,
            &loose_expected
        ));

        let unrelated_portable = windows_executable_key(Path::new(r"C:\portable\app\ChatGPT.exe"));
        assert!(!matches_packaged_desktop_key(
            &unrelated_portable,
            &loose_expected
        ));
        assert!(!matches_packaged_desktop_key(
            &unrelated_portable,
            &store_expected
        ));
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use std::path::Path;

    use super::{
        ObservedProcessTree, ProcessSnapshot, desktop_process_tree_from_snapshots,
        desktop_root_snapshots, process_snapshot, same_process_instance,
    };

    fn snapshot(
        id: u32,
        parent_id: u32,
        executable: &str,
        started_at_micros: u64,
    ) -> ProcessSnapshot {
        ProcessSnapshot {
            id,
            parent_id,
            process_group_id: id,
            executable: executable.into(),
            started_at_micros,
        }
    }

    #[test]
    fn snapshots_the_current_unix_process() {
        let snapshot = process_snapshot(std::process::id()).expect("current process snapshot");
        assert_eq!(snapshot.id, std::process::id());
        assert!(snapshot.parent_id > 0);
        assert!(snapshot.process_group_id > 0);
        assert!(snapshot.executable.is_absolute());
        assert!(snapshot.started_at_micros > 0);
    }

    #[test]
    fn checks_the_owned_root_without_refreshing_the_full_process_tree() {
        use std::io::{BufRead, BufReader};
        use std::process::Stdio;

        // Bind the image only after fixture code is executing, not in the
        // transient spawn/exec observation window. The shell stays in read.
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "printf 'ready\\n'; read -r token"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn root fixture");
        let mut ready = String::new();
        BufReader::new(child.stdout.take().expect("fixture stdout"))
            .read_line(&mut ready)
            .expect("read fixture readiness");
        assert_eq!(ready, "ready\n");
        let root = process_snapshot(child.id()).expect("snapshot root fixture");
        let tree = ObservedProcessTree::new(root);

        assert!(tree.root_is_current().expect("check live root"));
        child.kill().expect("stop root fixture");
        child.wait().expect("reap root fixture");
        assert!(!tree.root_is_current().expect("check exited root"));
    }

    #[test]
    fn selects_only_the_target_desktop_root_and_its_descendants() {
        let target = "/Applications/Codex.app/Contents/MacOS/ChatGPT";
        let snapshots = [
            snapshot(10, 1, target, 100),
            snapshot(11, 10, target, 101),
            snapshot(
                12,
                11,
                "/Applications/Codex.app/Contents/Resources/codex",
                102,
            ),
            snapshot(20, 1, "/tmp/Other.app/Contents/MacOS/ChatGPT", 90),
            snapshot(21, 20, "/tmp/unrelated-child", 91),
        ];
        let tree = desktop_process_tree_from_snapshots(Path::new(target), &snapshots);
        assert_eq!(
            tree.iter().map(|process| process.id).collect::<Vec<_>>(),
            [10, 11, 12]
        );
        assert_eq!(
            desktop_root_snapshots(Path::new(target), &snapshots)
                .iter()
                .map(|process| process.id)
                .collect::<Vec<_>>(),
            [10]
        );
    }

    #[test]
    fn distinguishes_pid_reuse_from_a_legitimate_exec() {
        let original = snapshot(10, 1, "/tmp/helper", 100);
        let execed = snapshot(10, 1, "/tmp/tool", 100);
        let reused = snapshot(10, 1, "/tmp/helper", 101);
        assert!(same_process_instance(&original, &execed));
        assert!(!same_process_instance(&original, &reused));
    }

    #[test]
    fn forgets_a_retired_descendant_when_its_pid_is_reused() {
        let mut root = snapshot(10, 1, "/tmp/root", 100);
        root.process_group_id = 10;
        let mut retired = snapshot(20, 10, "/tmp/transient-helper", 101);
        retired.process_group_id = 10;
        let mut tree = ObservedProcessTree::new_with_owned_processes(
            root.clone(),
            Some(10),
            Some(100),
            vec![retired],
        );

        let reused = snapshot(20, 1, "/tmp/unrelated", 200);
        let observed = tree
            .observe_snapshots(&[root, reused])
            .expect("a reused retired descendant PID is no longer owned");

        assert_eq!(
            observed
                .iter()
                .map(|process| process.id)
                .collect::<Vec<_>>(),
            [10]
        );
        assert_eq!(
            tree.known
                .iter()
                .map(|process| process.id)
                .collect::<Vec<_>>(),
            [10]
        );
    }

    #[test]
    fn still_rejects_reuse_of_the_owned_root_pid() {
        let root = snapshot(10, 1, "/tmp/root", 100);
        let mut tree = ObservedProcessTree::new(root);
        let reused_root = snapshot(10, 1, "/tmp/unrelated", 200);

        let error = tree
            .observe_snapshots(&[reused_root])
            .expect_err("the ownership root must retain its process identity");

        assert!(error.to_string().contains("PID 10 was reused"));
    }

    #[test]
    fn readopts_a_reused_descendant_pid_only_through_current_lineage() {
        let mut root = snapshot(10, 1, "/tmp/root", 100);
        root.process_group_id = 10;
        let mut retired = snapshot(20, 10, "/tmp/old-helper", 101);
        retired.process_group_id = 10;
        let mut replacement = snapshot(20, 10, "/tmp/new-helper", 200);
        replacement.process_group_id = 10;
        let mut tree = ObservedProcessTree::new_with_owned_processes(
            root.clone(),
            Some(10),
            Some(100),
            vec![retired],
        );

        let observed = tree
            .observe_snapshots(&[root, replacement.clone()])
            .expect("a current descendant may reuse a retired descendant PID");

        assert!(
            observed
                .iter()
                .any(|process| same_process_instance(process, &replacement))
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn process_exists_tracks_unlinked_live_process_and_treats_zombie_and_reaped_as_absent() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::path::PathBuf;
        use std::process::{Child, Command, Stdio};
        use std::time::{Duration, Instant};

        use nix::libc::timespec;
        use nix::sys::event::{EvFlags, EventFilter, FilterFlag, KEvent, Kqueue};
        use nix::sys::signal::{Signal, kill};
        use nix::unistd::Pid;

        use super::process_exists;

        const TEST: &str = "process::tests::process_exists_tracks_unlinked_live_process_and_treats_zombie_and_reaped_as_absent";
        const HELPER: &str = "CODEXHOST_TEST_MACOS_PROCESS_EXISTS_UNLINKED";
        const READY: &str = "codexhost-process-exists-unlinked-ready";

        if std::env::var_os(HELPER).is_some() {
            println!("{READY}");
            std::io::stdout().flush().expect("flush readiness");
            let _ = std::io::stdin().read_to_end(&mut Vec::new());
            return;
        }

        struct Fixture {
            child: Option<Child>,
            dir: PathBuf,
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                if let Some(child) = self.child.as_mut() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                let _ = std::fs::remove_dir_all(&self.dir);
            }
        }

        assert!(!process_exists(0));
        assert!(!process_exists(u32::MAX));
        assert!(process_exists(std::process::id()));
        assert!(process_exists(1));

        let dir = crate::temporary_directory("codexhost-macos-process-exists");
        let mut fixture = Fixture {
            child: None,
            dir: dir.canonicalize().expect("canonical fixture dir"),
        };
        let package_dir = fixture.dir.join("pkg");
        let executable = package_dir.join("codexhost-helper");
        std::fs::create_dir_all(&package_dir).expect("create package dir");
        std::fs::copy(std::env::current_exe().expect("test binary"), &executable)
            .expect("copy fixture executable");
        let child = fixture.child.insert(
            Command::new(&executable)
                .args(["--exact", TEST, "--nocapture", "--test-threads=1"])
                .env(HELPER, "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("spawn fixture"),
        );
        let ready = BufReader::new(child.stdout.take().expect("fixture stdout"))
            .lines()
            .map_while(Result::ok)
            .any(|line| line.ends_with(READY));
        assert!(ready, "fixture never reported readiness");
        let pid = child.id();

        assert!(process_exists(pid));

        // Simulate in-place package directory replacement (npm rename + unlink + recreate).
        let displaced = fixture.dir.join(".pkg-old");
        std::fs::rename(&package_dir, &displaced).expect("displace package dir");
        std::fs::remove_dir_all(&displaced).expect("remove displaced package dir");
        assert!(
            process_snapshot(pid).is_err(),
            "proc_pidpath must fail with ENOENT after package directory unlink"
        );
        assert!(
            process_exists(pid),
            "unlinked live process must still be reported as existing"
        );
        std::fs::create_dir_all(&package_dir).expect("recreate package dir");
        std::fs::write(&executable, b"replaced").expect("replace executable on disk");
        assert!(
            process_snapshot(pid).is_err(),
            "proc_pidpath must remain ENOENT for the old inode after directory replacement"
        );
        assert!(
            process_exists(pid),
            "live process whose executable was replaced in place must still exist"
        );

        // Kill without reaping yet: the child becomes an unreaped zombie where
        // kill(pid, 0) still succeeds, yet process_exists must report false.
        let queue = Kqueue::new().expect("create kqueue");
        let watch = KEvent::new(
            pid as usize,
            EventFilter::EVFILT_PROC,
            EvFlags::EV_ADD | EvFlags::EV_ONESHOT,
            FilterFlag::NOTE_EXIT,
            0,
            0,
        );
        queue.kevent(&[watch], &mut [], None).expect("watch exit");
        kill(Pid::from_raw(pid as i32), Signal::SIGKILL).expect("kill fixture");
        let mut events = [watch];
        assert_eq!(
            queue
                .kevent(
                    &[],
                    &mut events,
                    Some(timespec {
                        tv_sec: 5,
                        tv_nsec: 0,
                    }),
                )
                .expect("wait for NOTE_EXIT"),
            1
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while process_exists(pid) {
            assert!(
                Instant::now() < deadline,
                "unreaped exited child must not stay reported as existing"
            );
            std::thread::sleep(Duration::from_millis(10));
        }

        child.wait().expect("reap fixture");
        assert!(!process_exists(pid));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pidfd_signal_targets_the_observed_process_instance() {
        use std::process::Command;
        use std::thread;
        use std::time::{Duration, Instant};

        let mut child = Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        let observed = process_snapshot(child.id()).expect("snapshot child");
        let tree = ObservedProcessTree::new(observed.clone());
        tree.signal_processes(&[observed], nix::sys::signal::Signal::SIGTERM)
            .expect("signal observed child");
        let started = Instant::now();
        loop {
            if child.try_wait().expect("wait child").is_some() {
                break;
            }
            assert!(
                started.elapsed() < Duration::from_secs(2),
                "pidfd signal did not terminate child"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
}
