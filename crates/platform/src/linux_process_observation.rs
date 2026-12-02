//! Collect complete Linux process snapshots and scan-local lineage.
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
    registered: HashMap<(u32, u64), u64>,
    pub snapshots: Vec<ProcessSnapshot>,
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
}

struct Sample {
    inodes: ProcInodes,
    index: usize,
    start: u64,
    skipped: bool,
}

impl ProcessScan {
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
        self.trace(roots, snapshots, None, |p| descendants.push(p.clone()));
        descendants
    }

    fn trace(
        &self,
        roots: &[u32],
        snapshots: &[ProcessSnapshot],
        boundary: Option<u32>,
        mut visit: impl FnMut(&ProcessSnapshot),
    ) -> HashSet<u32> {
        let mut reached: HashSet<_> = roots.iter().copied().collect();
        loop {
            let before = reached.len();
            for process in &self.exited {
                // An exited node can only relay a witnessed edge from this scan.
                if Some(process.id) != boundary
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

type ProcSample<T> = (ProcessIdentity, ProcInodes, T);

pub(super) fn resolve_tree_candidates<T>(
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
) -> Result<ProcessScan, PlatformError> {
    let anchors: HashSet<_> = anchor_ids.into_iter().collect();
    let mut scan = ProcessScan {
        locked_registry: false,
        registered: HashMap::new(),
        snapshots: Vec::new(),
        exited: Vec::new(),
        samples: HashMap::new(),
        replaced: HashSet::new(),
    };
    let mut ambiguous = HashSet::new();
    let mut group_members = HashSet::new();
    for (index, sample) in identities.into_iter().enumerate() {
        let (process, inodes, handle) = sample?;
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
        let skipped = excluded_parent && !is_root && !anchors.contains(&id) && !in_group;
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
        if skipped || ambiguous.contains(&id) {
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

pub(super) fn tree_snapshots(
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
) -> Result<ProcessScan, PlatformError> {
    scan_pids(
        || {
            Ok(std::fs::read_dir("/proc")?
                .filter_map(Result::ok)
                .filter_map(|entry| entry.file_name().to_str()?.parse().ok()))
        },
        root,
        anchor_ids,
        process_group,
    )
}

fn scan_pids<I: Iterator<Item = u32>>(
    ids: impl FnOnce() -> io::Result<I>,
    root: &ProcessSnapshot,
    anchor_ids: impl IntoIterator<Item = u32>,
    process_group: Option<(u32, u64)>,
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
        let own = stat_file.metadata()?.ino();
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
            },
            (stat_file, stat.exited, stat.session_id == id),
        )))
    };
    let mut scan = resolve_tree_candidates(
        ids()?.filter_map(|id| sample(id).transpose()),
        root,
        anchor_ids,
        process_group,
        sample,
        |process, (stat_file, exited, session_leader), inodes| {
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
            match inspect_image(process, stat_file, inodes, executable)? {
                ProcessImage::Exited if session_leader && !locked_registry => {
                    Ok(ProcessImage::Unavailable)
                }
                image => Ok(image),
            }
        },
    )?;
    scan.locked_registry = locked_registry;
    registrations.finish_with_evidence(|pid, start, inode| {
        if pid != root.id {
            scan.registered.insert((pid, inode), start);
        }
    })?;
    Ok(scan)
}

#[cfg(test)]
#[path = "linux_process_observation_tests.rs"]
mod tests;
