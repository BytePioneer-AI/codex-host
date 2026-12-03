use super::Record;
use super::linux_service_record::{
    ParsedRecord, ProcessInstance, RecordState, SUPPORTED_SCHEMA_MAX, ServiceRecord, valid_id,
};
use crate::{PlatformError, ProcessSnapshot};
use nix::fcntl::{AtFlags, OFlag, open, openat, renameat};
use nix::sys::stat::{Mode, fchmod};
use nix::unistd::{UnlinkatFlags, close, getuid, linkat, unlinkat};
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::{self, DirBuilder, File, TryLockError};
use std::io::{self, ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant, SystemTime};

const MAX_RECORD_BYTES: u64 = 64 * 1024;
const TMP_FILE_GC_GRACE: Duration = Duration::from_secs(60);
const LOCKLESS_GC_GRACE: Duration = Duration::from_secs(30);
const UNREGISTER_LOCK_TIMEOUT: Duration = Duration::from_millis(200);
const PRIVATE_FILE: Mode = Mode::S_IRUSR.union(Mode::S_IWUSR);

#[derive(Debug, Default)]
pub(crate) struct CleanupResult {
    pub removed: usize,
    pub errors: Vec<CleanupError>,
}

#[derive(Debug)]
pub(crate) struct CleanupError {
    pub path: Option<OsString>,
    pub error: io::Error,
}

#[derive(Default)]
pub(crate) struct CollectedEvidence {
    pub registrations: Vec<ServiceRecord>,
    pub unknown_schemas: Vec<(PathBuf, u32)>,
    pub v1_ambiguity_present: bool,
    pub stale_legacy_services: HashSet<(u32, u64)>,
    pub legacy_unreadable: bool,
}

#[derive(Default)]
pub(crate) struct LinuxRegistrationScan {
    path: Option<PathBuf>,
    lock: Option<File>,
    legacy: LegacyEvidence,
}

pub(crate) struct PendingRegistryGc {
    path: PathBuf,
    lock: Option<File>,
    unlock_error: Option<io::Error>,
}

fn local_locks(file: &File) -> io::Result<bool> {
    use nix::sys::statfs::{
        BTRFS_SUPER_MAGIC, EXT4_SUPER_MAGIC, F2FS_SUPER_MAGIC, OVERLAYFS_SUPER_MAGIC, TMPFS_MAGIC,
        XFS_SUPER_MAGIC, fstatfs,
    };
    Ok(matches!(
        fstatfs(file)?.filesystem_type(),
        EXT4_SUPER_MAGIC
            | XFS_SUPER_MAGIC
            | BTRFS_SUPER_MAGIC
            | TMPFS_MAGIC
            | F2FS_SUPER_MAGIC
            | OVERLAYFS_SUPER_MAGIC
    ))
}

fn open_directory(path: &Path, create: bool) -> io::Result<File> {
    let open_dir = || {
        open(
            path,
            OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC,
            Mode::empty(),
        )
        .map(File::from)
        .map_err(io::Error::from)
    };
    let dir = match open_dir() {
        Err(error) if create && error.kind() == ErrorKind::NotFound => {
            DirBuilder::new().recursive(true).mode(0o700).create(path)?;
            open_dir()?
        }
        result => result?,
    };
    let meta = dir.metadata()?;
    if meta.uid() != getuid().as_raw() || meta.mode() & 0o022 != 0 {
        return Err(ErrorKind::PermissionDenied.into());
    }
    Ok(dir)
}

fn open_lock(dir: &File) -> io::Result<File> {
    let flags = OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW | OFlag::O_NONBLOCK;
    let lock = match openat(
        dir,
        ".lock",
        flags | OFlag::O_RDWR | OFlag::O_CREAT,
        PRIVATE_FILE,
    ) {
        Err(nix::errno::Errno::EROFS | nix::errno::Errno::EACCES) => {
            openat(dir, ".lock", flags | OFlag::O_RDONLY, Mode::empty())
        }
        result => result,
    }
    .map(File::from)?;
    if !private_regular(&lock.metadata()?) {
        return Err(ErrorKind::PermissionDenied.into());
    }
    Ok(lock)
}

fn is_inaccessible(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem | ErrorKind::NotFound
    )
}

fn private_regular(meta: &fs::Metadata) -> bool {
    meta.is_file() && meta.uid() == getuid().as_raw() && meta.mode() & 0o077 == 0
}

fn record_names(dir: &File) -> io::Result<Vec<OsString>> {
    fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect()
}

fn entry_metadata(dir: &File, name: &OsStr) -> io::Result<Option<fs::Metadata>> {
    match openat(
        dir,
        name,
        OFlag::O_PATH | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => File::from(fd).metadata().map(Some),
        Err(nix::errno::Errno::ENOENT) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn read_bytes(dir: &File, name: &OsStr, limit: u64) -> io::Result<Option<(Vec<u8>, SystemTime)>> {
    read_record_bytes(dir, name, limit, true)
}

fn read_record_bytes(
    dir: &File,
    name: &OsStr,
    limit: u64,
    skip_inaccessible: bool,
) -> io::Result<Option<(Vec<u8>, SystemTime)>> {
    let file = match openat(
        dir,
        name,
        OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW | OFlag::O_NONBLOCK,
        Mode::empty(),
    ) {
        Ok(fd) => File::from(fd),
        Err(nix::errno::Errno::EACCES) if skip_inaccessible => return Ok(None),
        Err(nix::errno::Errno::ENOENT | nix::errno::Errno::ELOOP) => {
            return Ok(None);
        }
        Err(error) => return Err(error.into()),
    };
    let meta = file.metadata()?;
    if !private_regular(&meta) || meta.len() > limit {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Ok(None);
    }
    Ok(Some((bytes, meta.modified()?)))
}

fn parse_authoritative(dir: &File, name: &OsStr) -> io::Result<Option<(ParsedRecord, SystemTime)>> {
    let Some(id) = name
        .to_str()
        .and_then(|n| n.strip_suffix(".json"))
        .filter(|id| valid_id(id))
    else {
        return Ok(None);
    };
    Ok(
        read_bytes(dir, name, MAX_RECORD_BYTES)?.and_then(|(bytes, modified)| {
            ServiceRecord::parse(&bytes, id).map(|record| (record, modified))
        }),
    )
}

#[derive(Default)]
struct LegacyEvidence {
    witnesses: Vec<ServiceRecord>,
    stale: HashSet<(u32, u64)>,
    unreadable: bool,
}

fn read_legacy(path: &Path) -> Result<LegacyEvidence, PlatformError> {
    let dir = match open_directory(path, false) {
        Ok(dir) => dir,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(LegacyEvidence::default()),
        Err(error) if is_inaccessible(&error) => {
            return Ok(LegacyEvidence {
                unreadable: true,
                ..Default::default()
            });
        }
        Err(error) => return Err(error.into()),
    };
    let mut result = LegacyEvidence::default();
    for name in record_names(&dir)? {
        if !name.to_str().is_some_and(|name| name.ends_with(".json")) {
            continue;
        }
        let Some((bytes, _)) = read_bytes(&dir, &name, 4096)? else {
            continue;
        };
        let Ok(record) = serde_json::from_slice::<Record>(&bytes) else {
            continue;
        };
        match ProcessInstance::capture(record.pid) {
            Ok(Some((instance, stat, _)))
                if instance.start_time == record.started_at_micros
                    && record
                        .stat_inode
                        .is_none_or(|inode| inode == instance.stat_inode) =>
            {
                result
                    .witnesses
                    .push(ServiceRecord::from_legacy(instance, &stat))
            }
            Ok(_) => {
                result.stale.insert((record.pid, record.started_at_micros));
            }
            Err(error) if crate::linux_process_observation::fd_exhaustion(&error) => {
                return Err(error);
            }
            Err(_) => result.unreadable = true,
        }
    }
    Ok(result)
}

impl CollectedEvidence {
    fn merge_legacy(&mut self, legacy: LegacyEvidence) {
        let key = |r: &ServiceRecord| (r.supervisor.pid, r.supervisor.start_time);
        let authoritative: HashSet<_> = self
            .registrations
            .iter()
            .filter(|r| !r.is_legacy_v1)
            .map(key)
            .collect();
        let mut seen: HashSet<_> = self
            .registrations
            .iter()
            .filter(|r| r.is_legacy_v1)
            .map(|r| (key(r), r.supervisor.stat_inode))
            .collect();
        for record in legacy.witnesses {
            if !authoritative.contains(&key(&record))
                && seen.insert((key(&record), record.supervisor.stat_inode))
            {
                self.v1_ambiguity_present = true;
                self.registrations.push(record);
            }
        }
        self.stale_legacy_services.extend(
            legacy
                .stale
                .into_iter()
                .filter(|k| !authoritative.contains(k)),
        );
        self.legacy_unreadable |= legacy.unreadable;
        self.v1_ambiguity_present |=
            self.legacy_unreadable || !self.stale_legacy_services.is_empty();
    }
}

pub(super) fn merge_late_lockless_legacy(path: &Path, evidence: &mut CollectedEvidence) {
    let legacy = read_legacy(path).unwrap_or_else(|_| LegacyEvidence {
        unreadable: true,
        ..Default::default()
    });
    evidence.merge_legacy(legacy);
}

impl LinuxRegistrationScan {
    pub(crate) fn uses_directory_lock(&self) -> bool {
        self.lock.is_some()
    }

    pub(crate) fn begin() -> Result<Self, PlatformError> {
        super::directory().map_or_else(|| Ok(Self::default()), |path| Self::begin_at(&path))
    }

    fn begin_at(legacy_path: &Path) -> Result<Self, PlatformError> {
        let path = legacy_path.with_file_name("service-registry");
        let lock = match open_directory(&path, true).and_then(|dir| open_lock(&dir)) {
            Ok(lock) if local_locks(&lock)? => {
                lock.lock_shared()?;
                Some(lock)
            }
            Ok(_) => None,
            Err(error) if is_inaccessible(&error) => None,
            Err(error) => return Err(error.into()),
        };
        let legacy = read_legacy(legacy_path)?;
        Ok(Self {
            path: Some(path),
            lock,
            legacy,
        })
    }

    #[cfg(test)]
    pub(crate) fn finish(
        self,
        mut matches: impl FnMut(u32, u64, u64) -> bool,
    ) -> Result<Vec<u32>, PlatformError> {
        let (evidence, gc) = self.collect_evidence()?;
        let mut pids = Vec::new();
        for record in evidence.registrations {
            let instance = record.supervisor;
            if matches(instance.pid, instance.start_time, instance.stat_inode) {
                pids.push(instance.pid);
            }
        }
        if let Some(gc) = gc {
            gc.run();
        }
        pids.sort_unstable();
        pids.dedup();
        Ok(pids)
    }

    pub(crate) fn collect_evidence(
        self,
    ) -> Result<(CollectedEvidence, Option<PendingRegistryGc>), PlatformError> {
        self.collect_with_snapshot_hook(|| {})
    }

    fn collect_with_snapshot_hook(
        self,
        on_snapshot: impl FnOnce(),
    ) -> Result<(CollectedEvidence, Option<PendingRegistryGc>), PlatformError> {
        let Some(path) = self.path else {
            return Ok((CollectedEvidence::default(), None));
        };
        let mut result = CollectedEvidence::default();
        match open_directory(&path, false) {
            Ok(dir) => {
                for name in record_names(&dir)? {
                    match parse_authoritative(&dir, &name)? {
                        Some((ParsedRecord::Known(record), _)) => result.registrations.push(record),
                        Some((ParsedRecord::Unknown(version), _)) => {
                            result.unknown_schemas.push((path.join(name), version))
                        }
                        None => {}
                    }
                }
            }
            Err(error) if is_inaccessible(&error) => {}
            Err(error) => return Err(error.into()),
        }
        result.merge_legacy(self.legacy);
        result.merge_legacy(read_legacy(&path.with_file_name("independent-processes"))?);
        on_snapshot();
        let unlock_error = self.lock.as_ref().and_then(|lock| lock.unlock().err());
        Ok((
            result,
            Some(PendingRegistryGc {
                path,
                lock: self.lock,
                unlock_error,
            }),
        ))
    }
}

fn older_than(modified: SystemTime, grace: Duration) -> bool {
    modified.elapsed().is_ok_and(|elapsed| elapsed >= grace)
}

impl PendingRegistryGc {
    pub(crate) fn run(mut self) -> CleanupResult {
        let mut result = CleanupResult::default();
        let error =
            self.unlock_error
                .take()
                .or_else(|| match self.lock.as_ref().map(File::try_lock) {
                    Some(Err(TryLockError::WouldBlock)) => None,
                    Some(Err(TryLockError::Error(error))) => Some(error),
                    _ => self.clean(&mut result).err(),
                });
        if let Some(error) = error {
            result.errors.push(CleanupError { path: None, error });
        }
        result
    }

    fn clean(&self, result: &mut CleanupResult) -> io::Result<()> {
        let dir = match open_directory(&self.path, false) {
            Ok(dir) => dir,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        for name in record_names(&dir)? {
            let remove = match self.can_collect(&dir, &name) {
                Ok(remove) => remove,
                Err(error) => {
                    result.errors.push(CleanupError {
                        path: Some(name),
                        error,
                    });
                    continue;
                }
            };
            if remove {
                collect_entry(&dir, name, result);
            }
        }
        let mut protected = HashSet::new();
        for name in record_names(&dir)? {
            if let Some((ParsedRecord::Known(record), _)) = parse_authoritative(&dir, &name)? {
                protected.insert((record.supervisor.pid, record.supervisor.start_time));
            }
        }
        self.clean_legacy(result, &protected)?;
        Ok(())
    }

    fn clean_legacy(
        &self,
        result: &mut CleanupResult,
        protected: &HashSet<(u32, u64)>,
    ) -> io::Result<()> {
        let dir = match open_directory(&self.path.with_file_name("independent-processes"), false) {
            Ok(dir) => dir,
            Err(error) if is_inaccessible(&error) => return Ok(()),
            Err(error) => return Err(error),
        };
        for name in record_names(&dir)? {
            if name.as_encoded_bytes().starts_with(b".tmp.") {
                match stale_staging_file(&dir, &name) {
                    Ok(true) => collect_entry(&dir, name, result),
                    Ok(false) => {}
                    Err(error) => result.errors.push(CleanupError {
                        path: Some(name),
                        error,
                    }),
                }
                continue;
            }
            if !name.to_str().is_some_and(|name| name.ends_with(".json")) {
                continue;
            }
            let Some((bytes, modified)) = read_bytes(&dir, &name, 4096)? else {
                continue;
            };
            if self.lock.is_none() && !older_than(modified, LOCKLESS_GC_GRACE) {
                continue;
            }
            let Ok(record) = serde_json::from_slice::<Record>(&bytes) else {
                continue;
            };
            if protected.contains(&(record.pid, record.started_at_micros)) {
                continue;
            }
            let stale = ProcessInstance::capture(record.pid).is_ok_and(|current| {
                current.is_none_or(|(live, _, _)| {
                    live.start_time != record.started_at_micros
                        || record
                            .stat_inode
                            .is_some_and(|inode| inode != live.stat_inode)
                })
            });
            if stale
                && read_bytes(&dir, &name, 4096)?.is_some_and(|(current, current_modified)| {
                    current == bytes && current_modified == modified
                })
            {
                collect_entry(&dir, name, result);
            }
        }
        Ok(())
    }

    fn can_collect(&self, dir: &File, name: &OsStr) -> io::Result<bool> {
        self.check_record_for_collection(dir, name, ProcessInstance::confirmed_exited)
    }

    fn check_record_for_collection(
        &self,
        dir: &File,
        name: &OsStr,
        supervisor_exited: impl FnOnce(ProcessInstance) -> bool,
    ) -> io::Result<bool> {
        if name.as_encoded_bytes().starts_with(b".tmp.") {
            return stale_staging_file(dir, name);
        }
        let Some((ParsedRecord::Known(first), modified)) = parse_authoritative(dir, name)? else {
            return Ok(false);
        };
        if self.lock.is_none() && !older_than(modified, LOCKLESS_GC_GRACE)
            || !supervisor_exited(first.supervisor)
        {
            return Ok(false);
        }
        let Some((ParsedRecord::Known(latest), modified)) = parse_authoritative(dir, name)? else {
            return Ok(false);
        };
        Ok(
            (self.lock.is_some() || older_than(modified, LOCKLESS_GC_GRACE))
                && latest.service_instance_id == first.service_instance_id
                && latest.supervisor == first.supervisor
                && latest.generation >= first.generation
                && latest.children.iter().all(|child| child.confirmed_exited()),
        )
    }
}

fn stale_staging_file(dir: &File, name: &OsStr) -> io::Result<bool> {
    let Some((pid, nonce)) = name
        .to_str()
        .and_then(|n| n.strip_prefix(".tmp."))
        .and_then(|n| n.split_once('.'))
    else {
        return Ok(false);
    };
    let Some(pid) = pid
        .parse::<u32>()
        .ok()
        .and_then(|p| i32::try_from(p).ok())
        .and_then(rustix::process::Pid::from_raw)
    else {
        return Ok(false);
    };
    if !valid_id(nonce) {
        return Ok(false);
    }
    let Some(meta) = entry_metadata(dir, name)? else {
        return Ok(false);
    };
    Ok(private_regular(&meta)
        && older_than(meta.modified()?, TMP_FILE_GC_GRACE)
        && rustix::process::test_kill_process(pid) == Err(rustix::io::Errno::SRCH))
}

fn collect_entry(dir: &File, name: OsString, result: &mut CleanupResult) {
    match unlinkat(dir, &*name, UnlinkatFlags::NoRemoveDir) {
        Ok(()) => result.removed += 1,
        Err(nix::errno::Errno::ENOENT) => {}
        Err(error) => result.errors.push(CleanupError {
            path: Some(name),
            error: error.into(),
        }),
    }
}

fn nonce() -> io::Result<String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut random = [0; 16];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(format!(
        "{:032x}-{}",
        u128::from_ne_bytes(random),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}

fn names_file(dir: &File, name: &str, file: &File) -> io::Result<bool> {
    let Some(entry) = entry_metadata(dir, OsStr::new(name))? else {
        return Ok(false);
    };
    let owned = file.metadata()?;
    Ok((entry.dev(), entry.ino()) == (owned.dev(), owned.ino()))
}

fn confirm_install(dir: &File, name: &str, pin: &File, result: nix::Result<()>) -> io::Result<()> {
    if let Err(error) = result {
        // A replayed NFS request can fail after the server installed this inode.
        if !matches!(names_file(dir, name, pin), Ok(true)) {
            return Err(error.into());
        }
    }
    Ok(())
}

fn publish(
    dir: &File,
    bytes: &[u8],
    install: impl FnOnce(&str, &File) -> io::Result<()>,
) -> io::Result<File> {
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return Err(ErrorKind::InvalidData.into());
    }
    let tmp = format!(".tmp.{}.{}", std::process::id(), nonce()?);
    let mut file = File::from(openat(
        dir,
        tmp.as_str(),
        OFlag::O_WRONLY | OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        PRIVATE_FILE,
    )?);
    let result = (|| -> io::Result<File> {
        fchmod(&file, PRIVATE_FILE)?;
        let meta = file.metadata()?;
        if !private_regular(&meta) || meta.mode() & 0o7777 != 0o600 {
            return Err(ErrorKind::PermissionDenied.into());
        }
        file.write_all(bytes)?;
        let pin = File::from(open(
            format!("/proc/self/fd/{}", file.as_raw_fd()).as_str(),
            OFlag::O_PATH | OFlag::O_CLOEXEC,
            Mode::empty(),
        )?);
        close(file)?;
        install(&tmp, &pin)?;
        Ok(pin)
    })();
    if result.is_err() {
        let _ = unlinkat(dir, tmp.as_str(), UnlinkatFlags::NoRemoveDir);
    }
    result
}

fn publish_record(dir: &File, name: &str, record: &ServiceRecord) -> io::Result<()> {
    publish(dir, &record.encode()?, |tmp, pin| {
        confirm_install(dir, name, pin, renameat(dir, tmp, dir, name))
    })
    .map(drop)
}

fn publish_mirror(dir: &File, name: &str, bytes: &[u8]) -> io::Result<File> {
    publish(dir, bytes, |tmp, pin| {
        #[cfg(target_env = "gnu")]
        {
            use nix::errno::Errno;
            use nix::fcntl::{RenameFlags, renameat2};
            match renameat2(dir, tmp, dir, name, RenameFlags::RENAME_NOREPLACE) {
                Err(Errno::EOPNOTSUPP | Errno::ENOSYS | Errno::EINVAL) => {}
                result => return confirm_install(dir, name, pin, result),
            }
        }
        confirm_install(
            dir,
            name,
            pin,
            linkat(dir, tmp, dir, name, AtFlags::empty()),
        )?;
        // GC can reclaim a leftover staging link after publication.
        let _ = unlinkat(dir, tmp, UnlinkatFlags::NoRemoveDir);
        Ok(())
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UnregisterOutcome {
    Removed,
    DeferredToGc,
}

pub(super) struct LinuxRegistrationHandle {
    id: String,
    supervisor: ProcessInstance,
    directory: File,
    legacy_directory: File,
    legacy_name: String,
    legacy_file: File,
    _supervisor_pin: File,
    writer: Mutex<WriterState>,
    unregister_lock_timeout: Duration,
}

struct WriterState {
    record: ServiceRecord,
    status: WriterStatus,
    child_pins: HashMap<(u32, u64), File>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum WriterStatus {
    Active,
    Removing,
    Finished(UnregisterOutcome),
}

impl LinuxRegistrationHandle {
    pub(super) fn register(
        root: ProcessSnapshot,
        legacy_path: &Path,
    ) -> Result<Self, PlatformError> {
        let directory = open_directory(&legacy_path.with_file_name("service-registry"), true)?;
        let lock = open_lock(&directory)?;
        if local_locks(&lock)? {
            lock.lock_shared()?;
        }
        let Some((supervisor, stat, pin)) = ProcessInstance::capture(root.id)? else {
            return Err(PlatformError::NotFound(
                "independent supervisor disappeared".into(),
            ));
        };
        if stat.process_group_id != root.id || supervisor.start_time != root.started_at_micros {
            return Err(PlatformError::Invalid(
                "independent service must be its own process-group leader (PID == PGID)".into(),
            ));
        }
        let prefix = format!("svc-{}-{}-", root.id, supervisor.start_time);
        let id = format!("{prefix}{}", nonce()?);
        let record = ServiceRecord {
            schema_version: SUPPORTED_SCHEMA_MAX,
            service_instance_id: id.clone(),
            generation: 1,
            supervisor,
            supervisor_pgid: stat.process_group_id,
            supervisor_sid: stat.session_id,
            children: Vec::new(),
            state: RecordState::Prepared,
            extensions: None,
            is_legacy_v1: false,
            leader_verified: true,
        };
        let name = format!("{id}.json");
        let legacy_name = format!("{}-{}.json", root.id, root.started_at_micros);
        let legacy_directory = open_directory(legacy_path, true)?;
        let bytes = serde_json::to_vec(&Record {
            pid: root.id,
            started_at_micros: root.started_at_micros,
            executable: root.executable,
            stat_inode: None,
        })
        .map_err(io::Error::other)?;
        let legacy_file = publish_mirror(&legacy_directory, &legacy_name, &bytes)?;
        let authoritative = (|| -> io::Result<()> {
            // A legacy reader can remove the mirror while its v2 writer still owns children.
            for entry in record_names(&directory)? {
                if entry.as_encoded_bytes().starts_with(prefix.as_bytes())
                    && matches!(parse_authoritative(&directory, &entry)?, Some((ParsedRecord::Known(existing), _)) if existing.supervisor == supervisor)
                {
                    return Err(ErrorKind::AlreadyExists.into());
                }
            }
            publish_record(&directory, &name, &record)
        })();
        if let Err(error) = authoritative {
            if let Err(cleanup) = remove_mirror(&legacy_directory, &legacy_name, &legacy_file) {
                return Err(io::Error::other(format!(
                    "authoritative registration failed: {error}; mirror rollback failed: {cleanup}"
                ))
                .into());
            }
            return Err(error.into());
        }
        Ok(Self {
            id,
            supervisor,
            directory,
            legacy_directory,
            legacy_name,
            legacy_file,
            _supervisor_pin: pin,
            writer: Mutex::new(WriterState {
                record,
                status: WriterStatus::Active,
                child_pins: HashMap::new(),
            }),
            unregister_lock_timeout: UNREGISTER_LOCK_TIMEOUT,
        })
    }

    pub(super) fn id(&self) -> &str {
        &self.id
    }

    fn state(&self) -> Result<std::sync::MutexGuard<'_, WriterState>, PlatformError> {
        self.writer
            .lock()
            .map_err(|_| PlatformError::Invalid("service registry writer is poisoned".into()))
    }

    fn update(
        &self,
        writer: &mut WriterState,
        mutate: impl FnOnce(&mut ServiceRecord),
    ) -> Result<(), PlatformError> {
        if writer.status != WriterStatus::Active {
            return Err(PlatformError::Invalid(
                "service registry writer is sealed".into(),
            ));
        }
        let name = format!("{}.json", self.id);
        let baseline =
            read_record_bytes(&self.directory, OsStr::new(&name), MAX_RECORD_BYTES, false)?
                .and_then(|(bytes, _)| ServiceRecord::parse(&bytes, &self.id));
        if !matches!(baseline, Some(ParsedRecord::Known(record)) if record.supervisor == self.supervisor && record.generation == writer.record.generation)
        {
            return Err(PlatformError::Invalid(
                "service registry baseline generation changed".into(),
            ));
        }
        let mut next = writer.record.clone();
        next.generation = next.generation.checked_add(1).ok_or_else(|| {
            PlatformError::Invalid("service registry generation exhausted".into())
        })?;
        mutate(&mut next);
        publish_record(&self.directory, &name, &next)?;
        writer.record = next;
        Ok(())
    }

    pub(super) fn register_child_pid(
        &self,
        pid: u32,
    ) -> Result<Option<ProcessInstance>, PlatformError> {
        let mut writer = self.state()?;
        if writer.status != WriterStatus::Active {
            return Err(PlatformError::Invalid(
                "service registry writer is sealed".into(),
            ));
        }
        let Some((child, stat, pin)) = ProcessInstance::capture(pid)? else {
            return Ok(None);
        };
        if stat.parent_id != self.supervisor.pid {
            return Err(PlatformError::Invalid(format!(
                "PID {pid} is not a direct child of the independent supervisor"
            )));
        }
        self.bind(&mut writer, child)?;
        writer.child_pins.insert((pid, child.start_time), pin);
        Ok(Some(child))
    }

    fn bind(&self, writer: &mut WriterState, child: ProcessInstance) -> Result<(), PlatformError> {
        self.update(writer, |record| {
            if !record.children.contains(&child) {
                record.children.push(child);
            }
            record.state = RecordState::Committed;
        })
    }

    pub(super) fn remove_child_pid(&self, pid: u32) -> Result<(), PlatformError> {
        let mut writer = self.state()?;
        if !writer.record.children.iter().any(|child| child.pid == pid) {
            return Ok(());
        }
        if writer
            .record
            .children
            .iter()
            .any(|child| child.pid == pid && !child.confirmed_exited())
        {
            return Err(PlatformError::Invalid(format!(
                "cannot remove a surviving child PID {pid}"
            )));
        }
        self.update(&mut writer, |record| {
            record.children.retain(|child| child.pid != pid)
        })?;
        writer.child_pins.retain(|(child, _), _| *child != pid);
        Ok(())
    }

    pub(super) fn handoff_on_exit(&self) -> Result<(), PlatformError> {
        self.finish(true).map(drop)
    }

    pub(super) fn unregister(&self) -> Result<UnregisterOutcome, PlatformError> {
        self.finish(false)
    }

    fn finish(&self, handoff: bool) -> Result<UnregisterOutcome, PlatformError> {
        let mut writer = self.state()?;
        if let WriterStatus::Finished(outcome) = writer.status {
            return Ok(outcome);
        }
        if writer.status == WriterStatus::Active
            && writer
                .record
                .children
                .iter()
                .any(|child| !child.confirmed_exited())
        {
            if handoff {
                self.update(&mut writer, |record| {
                    record.state = RecordState::HandoffOnly
                })?;
                writer.status = WriterStatus::Finished(UnregisterOutcome::DeferredToGc);
                return Ok(UnregisterOutcome::DeferredToGc);
            }
            return Err(PlatformError::Invalid(
                "cannot unregister with surviving service children".into(),
            ));
        }
        writer.status = WriterStatus::Removing;
        writer.child_pins.clear();
        let outcome = self.remove_sealed()?;
        writer.status = WriterStatus::Finished(outcome);
        Ok(outcome)
    }

    fn remove_sealed(&self) -> Result<UnregisterOutcome, PlatformError> {
        let lock = open_lock(&self.directory)?;
        if local_locks(&lock)? {
            let deadline = Instant::now() + self.unregister_lock_timeout;
            loop {
                match lock.try_lock() {
                    Ok(()) => break,
                    Err(TryLockError::Error(error)) => return Err(error.into()),
                    Err(TryLockError::WouldBlock) => {
                        let remaining = deadline.saturating_duration_since(Instant::now());
                        if remaining.is_zero() {
                            eprintln!(
                                "codexhost service registry unregister deferred: id={}",
                                self.id
                            );
                            return Ok(UnregisterOutcome::DeferredToGc);
                        }
                        std::thread::sleep(remaining.min(Duration::from_millis(5)));
                    }
                }
            }
        } else {
            return Ok(UnregisterOutcome::DeferredToGc);
        }
        match unlinkat(
            &self.directory,
            format!("{}.json", self.id).as_str(),
            UnlinkatFlags::NoRemoveDir,
        ) {
            Ok(()) | Err(nix::errno::Errno::ENOENT) => {}
            Err(error) => return Err(io::Error::from(error).into()),
        }
        remove_mirror(&self.legacy_directory, &self.legacy_name, &self.legacy_file)?;
        Ok(UnregisterOutcome::Removed)
    }
}

fn remove_mirror(dir: &File, name: &str, published: &File) -> io::Result<()> {
    if names_file(dir, name, published)? {
        match unlinkat(dir, name, UnlinkatFlags::NoRemoveDir) {
            Ok(()) | Err(nix::errno::Errno::ENOENT) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

impl Drop for LinuxRegistrationHandle {
    fn drop(&mut self) {
        if let Err(error) = self.handoff_on_exit() {
            eprintln!("codexhost service registry handoff: {error}");
        }
    }
}

#[cfg(test)]
#[path = "linux_service_registry_tests.rs"]
mod tests;
