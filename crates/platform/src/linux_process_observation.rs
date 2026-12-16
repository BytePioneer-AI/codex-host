//! Collect complete Linux process snapshots and scan-local lineage.
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Seek, Write};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;

use nix::errno::Errno;
use nix::fcntl::{OFlag, open};
use nix::sys::stat::Mode;

use super::linux_process_stat::read_linux_stat;
use super::unix_process_observation::ProcessIdentity;
use super::{PlatformError, ProcessSnapshot};

#[path = "linux_service_transfers.rs"]
mod transfers;
pub(super) use transfers::TransferredInstances;

pub(super) struct ProcessScan {
    pub(super) locked_registry: bool,
    pub(super) evidence: super::independent_service::CollectedEvidence,
    #[cfg(test)]
    test_markers: HashMap<u32, ProcessEnvMarkers>,
    cached_markers: RefCell<HashMap<u32, Option<ProcessEnvMarkers>>>,
    adoption_candidates: HashSet<u32>,
    negative_adoption: HashMap<u32, (u64, u64)>,
    #[cfg(test)]
    environ_reads: RefCell<Vec<u32>>,
    pub(super) uncertain_transfers: HashSet<u32>,
    pub(super) registry_gc: Option<super::independent_service::PendingRegistryGc>,
    pub snapshots: Vec<ProcessSnapshot>,
    pub(super) all_snapshots: Vec<ProcessSnapshot>,
    exited: Vec<ProcessIdentity>,
    samples: HashMap<u32, Sample>,
    pub(super) replaced: HashSet<u32>,
}

// The stat inode identifies a procfs instance even for births in the same clock tick.
#[derive(Clone, Copy)]
pub(super) struct ProcInodes {
    pub own: u64,
    pub parent: Option<u64>,
    pub parent_confirmed: bool,
    pub session: Option<u32>,
}

struct Sample {
    inodes: ProcInodes,
    index: usize,
    start: u64,
    skipped: bool,
}

impl ProcessScan {
    pub(super) fn sample_identity(&self, id: u32) -> Option<(u64, u64, Option<u32>)> {
        self.samples
            .get(&id)
            .map(|s| (s.start, s.inodes.own, s.inodes.session))
    }

    pub(super) fn witnessed_session_edge(&self, child: u32, parent: u32) -> bool {
        self.parent_matches(child, parent)
            && self.samples.get(&child).and_then(|s| s.inodes.session) == Some(parent)
    }

    #[cfg(test)]
    pub(super) fn set_ownership_markers(
        &mut self,
        pid: u32,
        desktop: Option<&str>,
        service: Option<&str>,
    ) {
        self.test_markers.insert(
            pid,
            ProcessEnvMarkers {
                desktop: desktop.map(str::to_owned),
                service: service.map(str::to_owned),
            },
        );
    }

    pub(super) fn ownership_markers(&self, pid: u32) -> Option<ProcessEnvMarkers> {
        #[cfg(test)]
        if let Some(markers) = self.test_markers.get(&pid) {
            return Some(markers.clone());
        }
        if let Some(markers) = self.cached_markers.borrow().get(&pid) {
            return markers.clone();
        }
        let markers = (|| {
            let sample = self.samples.get(&pid)?;
            let stat = File::open(format!("/proc/{pid}/stat")).ok()?;
            if stat.metadata().ok()?.ino() != sample.inodes.own {
                return None;
            }
            #[cfg(test)]
            self.environ_reads.borrow_mut().push(pid);
            let markers =
                read_process_ownership_env(File::open(format!("/proc/{pid}/environ")).ok()?)?;
            let current = read_linux_stat(pid, stat).ok()?;
            (!current.exited && current.started_at_micros == sample.start).then_some(markers)
        })();
        self.cached_markers
            .borrow_mut()
            .insert(pid, markers.clone());
        markers
    }

    pub(super) fn is_out_of_tree_adopted_candidate(&self, pid: u32) -> bool {
        #[cfg(test)]
        if self.test_markers.contains_key(&pid) {
            return true;
        }
        self.adoption_candidates.contains(&pid)
    }

    pub(super) fn update_negative_adoption(&mut self, previous: &mut HashMap<u32, (u64, u64)>) {
        previous.retain(|id, identity| {
            self.samples
                .get(id)
                .is_some_and(|s| (s.start, s.inodes.own) == *identity)
        });
        previous.extend(std::mem::take(&mut self.negative_adoption));
    }

    #[cfg(test)]
    pub(super) fn environ_reads(&self) -> Vec<u32> {
        self.environ_reads.borrow().clone()
    }

    pub(super) fn uncertain_child_identity(&self, id: u32) -> bool {
        let Some(sample) = self.samples.get(&id) else {
            return false;
        };
        !self.replaced.contains(&id)
            && self.evidence.registrations.iter().any(|record| {
                record.leader_verified
                    && record.state != super::independent_service::RecordState::Prepared
                    && record.children.iter().any(|child| {
                        child.pid == id
                            && child.start_time == sample.start
                            && child.stat_inode != sample.inodes.own
                    })
            })
    }

    #[cfg(test)]
    pub(crate) fn set_unknown_schema_fixture(&mut self, path: PathBuf, version: u32) {
        self.evidence.unknown_schemas.push((path, version));
    }

    pub(super) fn unknown_schemas(&self) -> &[(PathBuf, u32)] {
        &self.evidence.unknown_schemas
    }

    fn registered_leader(&self, id: u32, start: u64, inode: u64) -> bool {
        self.samples
            .get(&id)
            .is_some_and(|sample| sample.start == start && inode == sample.inodes.own)
            && (self
                .snapshots
                .iter()
                .any(|p| p.id == id && p.process_group_id == id)
                || self
                    .exited
                    .iter()
                    .any(|p| p.id == id && p.process_group_id == id))
    }

    pub(super) fn descendants(
        &self,
        roots: &[u32],
        snapshots: &[ProcessSnapshot],
    ) -> Vec<ProcessSnapshot> {
        let mut descendants = Vec::new();
        self.trace(roots, snapshots, None, false, |p| {
            descendants.push(p.clone())
        });
        descendants
    }

    pub(super) fn desktop_descendants(
        &self,
        roots: &[u32],
        authorized: &[u32],
        confirmed_exited: &HashSet<u32>,
    ) -> Vec<ProcessSnapshot> {
        let mut descendants = Vec::new();
        let mut roots = roots.to_vec();
        roots.extend_from_slice(authorized);
        roots.extend(confirmed_exited.iter().copied());
        self.trace(&roots, &self.snapshots, None, true, |p| {
            descendants.push(p.clone())
        });
        descendants
    }

    pub(super) fn exited_instances(&self) -> impl Iterator<Item = &ProcessIdentity> {
        self.exited.iter()
    }

    pub(super) fn residual_across_session(&self, id: u32, confirmed_exited: &HashSet<u32>) -> bool {
        let mut cursor = id;
        for _ in 0..self.exited.len() + 1 {
            let Some(parent) = self
                .snapshots
                .iter()
                .find(|p| p.id == cursor)
                .map(|p| p.parent_id)
                .or_else(|| {
                    self.exited
                        .iter()
                        .find(|p| p.id == cursor)
                        .map(|p| p.parent_id)
                })
            else {
                return false;
            };
            if !self.parent_matches(cursor, parent) || !self.exited.iter().any(|p| p.id == parent) {
                return false;
            }
            if self.samples[&parent].inodes.session == Some(parent) {
                return !confirmed_exited.contains(&parent);
            }
            cursor = parent;
        }
        false
    }

    fn trace(
        &self,
        roots: &[u32],
        snapshots: &[ProcessSnapshot],
        boundary: Option<u32>,
        desktop_only: bool,
        mut visit: impl FnMut(&ProcessSnapshot),
    ) -> HashSet<u32> {
        let mut reached: HashSet<_> = roots.iter().copied().collect();
        loop {
            let before = reached.len();
            for process in &self.exited {
                // An exited node can only relay a witnessed edge from this scan.
                if Some(process.id) != boundary
                    && (!desktop_only
                        || self.samples[&process.id].inodes.session != Some(process.id)
                        || roots.contains(&process.id))
                    && reached.contains(&process.parent_id)
                    && self.parent_matches(process.id, process.parent_id)
                    && (snapshots.iter().any(|p| p.id == process.parent_id)
                        || self.exited.iter().any(|p| p.id == process.parent_id))
                {
                    reached.insert(process.id);
                }
            }
            for process in snapshots {
                if Some(process.id) != boundary
                    && reached.contains(&process.parent_id)
                    && self.parent_matches(process.id, process.parent_id)
                    && reached.insert(process.id)
                {
                    visit(process);
                }
            }
            if reached.len() == before {
                return reached;
            }
        }
    }

    fn parent_matches(&self, child: u32, parent_id: u32) -> bool {
        let child = &self.samples[&child];
        let Some(parent) = self.samples.get(&parent_id) else {
            return false;
        };
        // PID 1 lives for the lifetime of this procfs PID namespace.
        if parent_id == 1 {
            return true;
        }
        child.inodes.parent == Some(parent.inodes.own)
            && child.start >= parent.start
            // The same child still reported this PPID after the inode lookup, or
            // the sampled parent instance demonstrably predates the child's stat.
            && (child.inodes.parent_confirmed || parent.index < child.index || parent.start < child.start)
    }
}

pub(super) enum ProcessImage {
    Live(PathBuf),
    Exited,
    Unavailable,
}

pub(super) fn fd_exhaustion(error: &PlatformError) -> bool {
    matches!(error, PlatformError::Io(error)
        if matches!(error.raw_os_error(), Some(nix::libc::EMFILE | nix::libc::ENFILE)))
}

fn inspect_image(
    process: &ProcessIdentity,
    mut stat_file: File,
    inodes: &mut ProcInodes,
    executable: Option<PathBuf>,
) -> Result<ProcessImage, PlatformError> {
    // Rewind the original fd: after PID reuse it still refers to the old instance.
    #[cfg(test)]
    tests::before_stat_reread(process.id);
    stat_file.rewind()?;
    match read_linux_stat(process.id, stat_file) {
        Err(PlatformError::NotFound(_)) => Ok(ProcessImage::Exited),
        Ok(stat) if stat.started_at_micros == process.started_at_micros => {
            inodes.parent_confirmed = stat.parent_id == process.parent_id;
            if stat.exited {
                return Ok(ProcessImage::Exited);
            }
            Ok(executable.map_or(ProcessImage::Unavailable, ProcessImage::Live))
        }
        Err(error) if fd_exhaustion(&error) => Err(error),
        _ => Ok(ProcessImage::Unavailable),
    }
}

#[derive(Clone, Default, PartialEq)]
pub(super) struct ProcessEnvMarkers {
    pub desktop: Option<String>,
    pub service: Option<String>,
}

pub(super) fn read_process_ownership_env(reader: impl io::Read) -> Option<ProcessEnvMarkers> {
    use io::Read;
    const LIMIT: u64 = 256 * 1024;
    let mut bytes = Vec::new();
    reader.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > LIMIT || !bytes.is_empty() && !bytes.ends_with(&[0]) {
        return None;
    }
    let mut markers = ProcessEnvMarkers::default();
    for entry in bytes.split(|&byte| byte == 0) {
        for (key, field) in [
            (crate::CODEX_DESKTOP_MANAGED_ENV, &mut markers.desktop),
            (crate::CODEX_SERVICE_OWNER_ENV, &mut markers.service),
        ] {
            if let Some(value) = entry
                .strip_prefix(key.as_bytes())
                .and_then(|entry| entry.strip_prefix(b"="))
            {
                let value = std::str::from_utf8(value).ok()?;
                if field.as_deref().is_some_and(|known| known != value) {
                    return None;
                }
                *field = Some(value.into());
            }
        }
    }
    Some(markers)
}

type ProcSample<T> = (ProcessIdentity, ProcInodes, T);

#[cfg(test)]
pub(super) fn resolve_tree_candidates<T>(
    identities: impl IntoIterator<Item = Result<ProcSample<T>, PlatformError>>,
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
    resample_parent: impl FnMut(u32) -> Result<Option<ProcSample<T>>, PlatformError>,
    resolve_image: impl FnMut(
        &ProcessIdentity,
        T,
        &mut ProcInodes,
    ) -> Result<ProcessImage, PlatformError>,
) -> Result<ProcessScan, PlatformError> {
    resolve_tree_candidates_with_adopted_filter(
        identities,
        root,
        anchor_ids,
        process_group,
        resample_parent,
        resolve_image,
        (false, |_: &ProcessIdentity, _: &ProcInodes, _: &mut T| {
            Ok(false)
        }),
    )
}

fn resolve_tree_candidates_with_adopted_filter<T>(
    identities: impl IntoIterator<Item = Result<ProcSample<T>, PlatformError>>,
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
    mut resample_parent: impl FnMut(u32) -> Result<Option<ProcSample<T>>, PlatformError>,
    mut resolve_image: impl FnMut(
        &ProcessIdentity,
        T,
        &mut ProcInodes,
    ) -> Result<ProcessImage, PlatformError>,
    (collect_all, mut keep_adopted): (
        bool,
        impl FnMut(&ProcessIdentity, &ProcInodes, &mut T) -> Result<bool, PlatformError>,
    ),
) -> Result<ProcessScan, PlatformError> {
    let anchors: HashSet<_> = anchor_ids.into_iter().collect();
    let mut scan = ProcessScan {
        locked_registry: false,
        evidence: Default::default(),
        registry_gc: None,
        #[cfg(test)]
        test_markers: HashMap::new(),
        cached_markers: Default::default(),
        adoption_candidates: Default::default(),
        negative_adoption: Default::default(),
        #[cfg(test)]
        environ_reads: Default::default(),
        uncertain_transfers: HashSet::new(),
        snapshots: Vec::new(),
        all_snapshots: Vec::new(),
        exited: Vec::new(),
        samples: HashMap::new(),
        replaced: HashSet::new(),
    };
    let mut extra_snapshots = HashMap::new();
    let mut ambiguous = HashSet::new();
    let mut group_members = HashSet::new();
    for (index, sample) in identities.into_iter().enumerate() {
        let (process, inodes, mut handle) = sample?;
        let id = process.id;
        let is_root = id == root.id;
        let start = process.started_at_micros;
        let in_group = process_group.is_some_and(|(group, group_start)| {
            process.process_group_id == group && start >= group_start
        });
        if in_group {
            group_members.insert(id);
        }
        let excluded_parent = process.parent_id == 0
            || scan.samples.get(&process.parent_id).is_some_and(|parent| {
                parent.skipped
                    && (process.parent_id == 1 || inodes.parent == Some(parent.inodes.own))
            });
        let skipped = excluded_parent
            && !is_root
            && !anchors.contains(&id)
            && !in_group
            && !keep_adopted(&process, &inodes, &mut handle)?;
        let prior = scan.samples.insert(
            id,
            Sample {
                inodes,
                index,
                start,
                skipped,
            },
        );
        if is_root && prior.is_some() {
            return Err(PlatformError::Invalid(format!(
                "PID {id} was reused while observing the process tree"
            )));
        }
        if let Some(prior) = prior {
            if prior.inodes.own != inodes.own && prior.start <= start {
                scan.replaced.insert(id);
                scan.snapshots.retain(|p| p.id != id);
                scan.exited.retain(|p| p.id != id);
            } else {
                ambiguous.insert(id);
            }
        }
        if ambiguous.contains(&id) {
            continue;
        }
        if skipped {
            if collect_all {
                let mut image_inodes = inodes;
                if let ProcessImage::Live(executable) =
                    resolve_image(&process, handle, &mut image_inodes)?
                {
                    extra_snapshots.insert(id, (inodes.own, snapshot(&process, executable)));
                }
            }
            continue;
        }
        match resolve_image(
            &process,
            handle,
            &mut scan.samples.get_mut(&id).unwrap().inodes,
        )? {
            ProcessImage::Live(executable) => scan.snapshots.push(snapshot(&process, executable)),
            _ if is_root && start != root.started_at_micros => {
                return Err(PlatformError::Invalid(format!(
                    "PID {id} was reused while observing the process tree"
                )));
            }
            ProcessImage::Exited if !is_root => {
                scan.exited.push(process);
            }
            _ => {}
        }
    }
    if !ambiguous.is_disjoint(&group_members) {
        return Err(PlatformError::Invalid(
            "ambiguous PID in the managed Desktop process group".into(),
        ));
    }
    scan.snapshots.retain(|p| !ambiguous.contains(&p.id));
    scan.exited.retain(|p| !ambiguous.contains(&p.id));

    // Recover each replaced PID at most once. A recovered parent can itself
    // identify an ancestor whose PID the directory cursor has already passed.
    let needs_refresh = |scan: &ProcessScan, child: u32, parent: u32| {
        let child = &scan.samples[&child];
        !ambiguous.contains(&parent)
            && scan.samples.get(&parent).is_some_and(|previous| {
                previous.index < child.index
                    && child
                        .inodes
                        .parent
                        .is_some_and(|inode| inode != previous.inodes.own)
            })
    };
    let mut pending: Vec<_> = scan
        .snapshots
        .iter()
        .map(|p| (p.id, p.parent_id))
        .chain(scan.exited.iter().map(|p| (p.id, p.parent_id)))
        .filter(|&(id, parent)| needs_refresh(&scan, id, parent))
        .map(|(_, parent)| parent)
        .collect();
    let mut attempted = HashSet::new();
    let refresh_index = scan
        .samples
        .values()
        .map(|p| p.index)
        .max()
        .unwrap_or_default()
        + 1;
    while let Some(id) = pending.pop() {
        if !attempted.insert(id) {
            continue;
        }
        let Some((parent, mut inodes, handle)) = resample_parent(id)? else {
            continue;
        };
        let start = parent.started_at_micros;
        let sample = scan.samples.get_mut(&id).unwrap();
        if parent.id != id || start < sample.start || sample.inodes.own == inodes.own {
            continue;
        }
        if id == root.id {
            return Err(PlatformError::Invalid(format!(
                "PID {id} was reused while observing the process tree"
            )));
        }
        scan.replaced.insert(id);
        scan.snapshots.retain(|p| p.id != id);
        scan.exited.retain(|p| p.id != id);
        let grandparent = parent.parent_id;
        match resolve_image(&parent, handle, &mut inodes)? {
            ProcessImage::Live(executable) => scan.snapshots.push(snapshot(&parent, executable)),
            ProcessImage::Exited => scan.exited.push(parent),
            ProcessImage::Unavailable => {}
        }
        *sample = Sample {
            inodes,
            index: refresh_index + attempted.len(),
            start,
            skipped: false,
        };
        if needs_refresh(&scan, id, grandparent) {
            pending.push(grandparent);
        }
    }
    if collect_all {
        scan.all_snapshots.clone_from(&scan.snapshots);
        scan.all_snapshots
            .extend(
                extra_snapshots
                    .into_iter()
                    .filter_map(|(id, (inode, snapshot))| {
                        (!ambiguous.contains(&id)
                            && scan
                                .samples
                                .get(&id)
                                .is_some_and(|sample| sample.skipped && sample.inodes.own == inode))
                        .then_some(snapshot)
                    }),
            );
    }
    Ok(scan)
}

fn snapshot(process: &ProcessIdentity, executable: PathBuf) -> ProcessSnapshot {
    ProcessSnapshot {
        id: process.id,
        parent_id: process.parent_id,
        process_group_id: process.process_group_id,
        executable,
        started_at_micros: process.started_at_micros,
    }
}

pub(super) fn collect_reaper_parents(mut pid: u32, known: &mut HashSet<u32>) {
    let mut walked = HashSet::new();
    known.insert(1);
    while pid > 1 && walked.len() < 64 && walked.insert(pid) {
        known.insert(pid);
        let Ok(stat) = File::open(format!("/proc/{pid}/stat"))
            .map_err(PlatformError::from)
            .and_then(|file| read_linux_stat(pid, file))
        else {
            break;
        };
        pid = stat.parent_id;
    }
}

pub(super) struct DesktopDiscovery<'a> {
    pub id: &'a str,
    pub reapers: &'a HashSet<u32>,
    pub negative: &'a HashMap<u32, (u64, u64)>,
}

#[cfg(test)]
pub(super) fn tree_snapshots(
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
    desktop: Option<DesktopDiscovery<'_>>,
) -> Result<ProcessScan, PlatformError> {
    tree_snapshots_with_mode(root, anchor_ids, process_group, desktop, false)
}

pub(super) fn tree_snapshots_with_mode(
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
    desktop: Option<DesktopDiscovery<'_>>,
    collect_all: bool,
) -> Result<ProcessScan, PlatformError> {
    scan_pids_with_desktop_id(
        || {
            #[cfg(test)]
            super::process::note_proc_enumeration();
            Ok(std::fs::read_dir("/proc")?
                .filter_map(Result::ok)
                .filter_map(|entry| entry.file_name().to_str()?.parse().ok()))
        },
        root,
        anchor_ids,
        process_group,
        desktop,
        collect_all,
        || {},
    )
}

/// Reuse the registry and procfs sampling order without enumerating /proc
/// or discovering new processes during a failed launch rollback.
pub(super) fn known_snapshots(
    root: &ProcessSnapshot,
    ids: &HashSet<u32>,
) -> Result<ProcessScan, PlatformError> {
    scan_pids_with_desktop_id(
        || Ok(ids.iter().copied()),
        root,
        ids.iter().copied(),
        None,
        None,
        false,
        || {},
    )
}

#[cfg(test)]
fn scan_pids<I: Iterator<Item = u32>>(
    ids: impl FnOnce() -> io::Result<I>,
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
) -> Result<ProcessScan, PlatformError> {
    scan_pids_before_registry(ids, root, anchor_ids, process_group, || {})
}

#[cfg(test)]
fn scan_pids_before_registry<I: Iterator<Item = u32>>(
    ids: impl FnOnce() -> io::Result<I>,
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
    before_registry: impl FnOnce(),
) -> Result<ProcessScan, PlatformError> {
    scan_pids_with_desktop_id(
        ids,
        root,
        anchor_ids,
        process_group,
        None,
        false,
        before_registry,
    )
}

fn scan_pids_with_desktop_id<I: Iterator<Item = u32>>(
    ids: impl FnOnce() -> io::Result<I>,
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
    desktop: Option<DesktopDiscovery<'_>>,
    collect_all: bool,
    before_registry: impl FnOnce(),
) -> Result<ProcessScan, PlatformError> {
    let registrations = super::independent_service::LinuxRegistrationScan::begin()?;
    let locked_registry = registrations.uses_directory_lock();
    let flags = OFlag::O_RDONLY | OFlag::O_CLOEXEC;
    let sample = |id| {
        let mut path = [0_u8; 32];
        let mut tail = path.as_mut_slice();
        write!(&mut tail, "/proc/{id}/stat")?;
        let len = 32 - tail.len();
        let fd = match open(&path[..len], flags, Mode::empty()) {
            Ok(fd) => fd,
            // A failed scan must not retire live descendants from the ledger.
            Err(error @ (Errno::EMFILE | Errno::ENFILE)) => {
                return Err(io::Error::from(error).into());
            }
            Err(_) => return Ok(None),
        };
        let mut stat_file = File::from(fd);
        let stat = match read_linux_stat(id, &mut stat_file) {
            Ok(stat) => stat,
            Err(error) if fd_exhaustion(&error) => return Err(error),
            Err(_) => return Ok(None),
        };
        let meta = stat_file.metadata()?;
        let own = meta.ino();
        let parent = if stat.parent_id <= 1 {
            None
        } else {
            std::fs::metadata(format!("/proc/{}/stat", stat.parent_id))
                .ok()
                .map(|m| m.ino())
        };
        Ok(Some((
            ProcessIdentity {
                id,
                parent_id: stat.parent_id,
                process_group_id: stat.process_group_id,
                started_at_micros: stat.started_at_micros,
            },
            ProcInodes {
                own,
                parent,
                parent_confirmed: false,
                session: Some(stat.session_id),
            },
            (stat_file, stat.exited, meta.uid()),
        )))
    };
    let current_uid = nix::unistd::getuid().as_raw();
    let mut markers_cache = HashMap::new();
    let mut negative_adoption = HashMap::new();
    #[cfg(test)]
    let mut env_reads = Vec::new();
    let min_start = process_group.map_or(root.started_at_micros, |(_, start)| {
        start.min(root.started_at_micros)
    });
    let mut scan = resolve_tree_candidates_with_adopted_filter(
        ids()?.filter_map(|id| sample(id).transpose()),
        root,
        anchor_ids,
        process_group,
        sample,
        |process, (stat_file, exited, _), inodes| {
            let executable = if exited {
                None
            } else {
                match std::fs::read_link(format!("/proc/{}/exe", process.id)) {
                    Ok(path) => Some(path),
                    Err(error)
                        if error.kind() == io::ErrorKind::NotFound
                            || error.raw_os_error() == Some(nix::libc::ESRCH) =>
                    {
                        None
                    }
                    Err(_) => return Ok(ProcessImage::Unavailable),
                }
            };
            inspect_image(process, stat_file, inodes, executable)
        },
        (
            collect_all,
            |process: &ProcessIdentity,
             inodes: &ProcInodes,
             (stat_file, exited, uid): &mut (File, bool, u32)| {
                let Some(desktop) = &desktop else {
                    return Ok(false);
                };
                let identity = (process.started_at_micros, inodes.own);
                if *exited
                    || *uid != current_uid
                    || process.started_at_micros < min_start
                    || !desktop.reapers.contains(&process.parent_id)
                    || desktop.negative.get(&process.id) == Some(&identity)
                {
                    return Ok(false);
                }
                #[cfg(test)]
                env_reads.push(process.id);
                let environ = match File::open(format!("/proc/{}/environ", process.id)) {
                    Ok(file) => file,
                    Err(error)
                        if matches!(
                            error.raw_os_error(),
                            Some(nix::libc::EMFILE | nix::libc::ENFILE)
                        ) =>
                    {
                        return Err(error.into());
                    }
                    Err(_) => return Ok(false),
                };
                let markers = read_process_ownership_env(environ);
                stat_file.rewind()?;
                let current = match read_linux_stat(process.id, &mut *stat_file) {
                    Ok(stat) => stat,
                    Err(error) if fd_exhaustion(&error) => return Err(error),
                    Err(_) => return Ok(false),
                };
                if current.exited || current.started_at_micros != process.started_at_micros {
                    return Ok(false);
                }
                let keep = markers
                    .as_ref()
                    .is_some_and(|m| m.desktop.as_deref() == Some(desktop.id));
                if markers.is_some() && !keep {
                    negative_adoption.insert(process.id, identity);
                }
                markers_cache.insert(process.id, (identity, markers));
                Ok(keep)
            },
        ),
    )?;
    if let Some(desktop) = desktop {
        scan.adoption_candidates = scan
            .snapshots
            .iter()
            .filter(|p| {
                let sample = &scan.samples[&p.id];
                let identity = (sample.start, sample.inodes.own);
                sample.start >= min_start
                    && !negative_adoption
                        .get(&p.id)
                        .is_some_and(|cached| *cached == identity)
                    && desktop.negative.get(&p.id) != Some(&identity)
                    && desktop.reapers.contains(&p.parent_id)
            })
            .map(|p| p.id)
            .collect();
        markers_cache.retain(|id, (identity, _)| {
            scan.samples
                .get(id)
                .is_some_and(|sample| (sample.start, sample.inodes.own) == *identity)
        });
        negative_adoption.retain(|id, identity| {
            scan.samples
                .get(id)
                .is_some_and(|sample| (sample.start, sample.inodes.own) == *identity)
        });
        scan.cached_markers = RefCell::new(
            markers_cache
                .into_iter()
                .map(|(id, (_, markers))| (id, markers))
                .collect(),
        );
        scan.negative_adoption = negative_adoption;
    }
    #[cfg(test)]
    {
        scan.environ_reads = RefCell::new(env_reads);
    }
    scan.locked_registry = locked_registry;
    before_registry();
    (scan.evidence, scan.registry_gc) = registrations.collect_evidence()?;
    Ok(scan)
}

#[cfg(test)]
#[path = "linux_process_observation_tests.rs"]
pub(crate) mod tests;
