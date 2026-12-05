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
const LEGACY_FIXED_NAME_BIRTH_GRACE_MICROS: u64 = 30 * 1_000_000;
pub(crate) const V1_EXIT_GRACE_MS: u64 = 30_000;
const V1_EXIT_WITNESS_RETENTION_MS: u64 = 24 * 60 * 60 * 1_000;
const V1_EXIT_PREFIX: &str = ".v1-exit.";
const V1_EXIT_TMP_PREFIX: &str = ".tmp-v1-exit.";
const UNREGISTER_LOCK_TIMEOUT: Duration = Duration::from_millis(200);
const PRIVATE_FILE: Mode = Mode::S_IRUSR.union(Mode::S_IWUSR);

#[derive(Debug, Default)]
pub(crate) struct CleanupResult {
    pub removed: usize,
    pub errors: Vec<CleanupError>,
    pub(crate) retry_successors: HashMap<LegacyKey, ProcessInstance>,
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
    pub expired_legacy_services: HashSet<LegacyKey>,
    pub stale_legacy_services: HashMap<LegacyKey, u64>,
    pub unwitnessed_stale_legacy_services: HashSet<LegacyKey>,
    pub legacy_unreadable_deadline_unix_ms: Option<u64>,
    pub legacy_unreadable: bool,
}

#[derive(Default)]
pub(crate) struct LinuxRegistrationScan {
    path: Option<PathBuf>,
    lock: Option<File>,
    legacy: LegacyEvidence,
}

pub(crate) struct PendingRegistryGc {
    successors: HashMap<LegacyKey, ProcessInstance>,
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

// Register on the stable authoritative directory inode. Reopening "." gives the
// lock its own open file description, so returning a handle releases the flock.
fn registration_lock(directory: &File) -> io::Result<File> {
    let lock = File::from(openat(
        directory,
        ".",
        OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC,
        Mode::empty(),
    )?);
    lock.lock()?;
    Ok(lock)
}

fn parse_legacy_fixed_name(name: &OsStr) -> Option<(u32, u64)> {
    let text = name.to_str()?;
    let stem = text.strip_suffix(".json")?;
    let (pid_str, start_str) = stem.split_once('-')?;
    let pid: u32 = pid_str.parse().ok()?;
    let start: u64 = start_str.parse().ok()?;
    (text == format!("{pid}-{start}.json")).then_some((pid, start))
}

fn now_boot_micros() -> io::Result<u64> {
    let ts = nix::time::clock_gettime(nix::time::ClockId::CLOCK_BOOTTIME)?;
    let secs = u64::try_from(ts.tv_sec()).map_err(|_| io::Error::other("negative boot clock"))?;
    let nsecs = u64::try_from(ts.tv_nsec()).map_err(|_| io::Error::other("negative boot nsec"))?;
    secs.checked_mul(1_000_000)
        .and_then(|us| us.checked_add(nsecs / 1_000))
        .ok_or_else(|| io::Error::other("boot clock overflow"))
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
        Err(nix::errno::Errno::ENOENT | nix::errno::Errno::ELOOP) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    read_private_file(file, limit)
}

fn read_present_bytes(
    dir: &File,
    name: &OsStr,
    limit: u64,
) -> io::Result<Option<(Vec<u8>, SystemTime)>> {
    let file = match openat(
        dir,
        name,
        OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW | OFlag::O_NONBLOCK,
        Mode::empty(),
    ) {
        Ok(fd) => File::from(fd),
        Err(nix::errno::Errno::EACCES | nix::errno::Errno::ELOOP) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    read_private_file(file, limit)
}

fn read_private_file(file: File, limit: u64) -> io::Result<Option<(Vec<u8>, SystemTime)>> {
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

#[path = "linux_v1_exit.rs"]
mod v1_exit;
#[cfg(test)]
use v1_exit::V1ExitWitness;
use v1_exit::{LegacyKey, V1History};

pub(crate) fn now_unix_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(u64::MAX)
}

#[derive(Default)]
struct LegacyEvidence {
    witnesses: Vec<ServiceRecord>,
    exit_deadlines: HashMap<LegacyKey, u64>,
    unwitnessed_stale: HashSet<LegacyKey>,
    unreadable_deadline: Option<u64>,
}

fn read_legacy(path: &Path) -> Result<LegacyEvidence, PlatformError> {
    read_legacy_with_clock(path, &mut now_unix_ms)
}

fn read_legacy_with_clock(
    path: &Path,
    clock: &mut impl FnMut() -> u64,
) -> Result<LegacyEvidence, PlatformError> {
    let dir = match open_directory(path, false) {
        Ok(dir) => dir,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(LegacyEvidence::default()),
        Err(error) if is_inaccessible(&error) => {
            return Ok(LegacyEvidence {
                unreadable_deadline: Some(clock().saturating_add(V1_EXIT_GRACE_MS)),
                ..Default::default()
            });
        }
        Err(error) => return Err(error.into()),
    };
    let mut result = LegacyEvidence::default();
    let mut vanished = false;
    let names = record_names(&dir)?;
    // Read published exits before sampling live registrations. Only a live
    // instance verified after that cutoff can begin a successor generation.
    let history = V1History::read(&dir, &names)?;
    history.collect(&mut result);
    for name in names {
        if !name.to_str().is_some_and(|name| name.ends_with(".json")) {
            continue;
        }
        let bytes = match read_present_bytes(&dir, &name, 4096) {
            Ok(Some((bytes, _))) => bytes,
            Ok(None) => continue,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                vanished = true;
                continue;
            }
            Err(error) => return Err(error.into()),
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
                let mut service = ServiceRecord::from_legacy(instance, &stat);
                service.generation = history
                    .key(
                        record.pid,
                        record.started_at_micros,
                        service.leader_verified,
                    )
                    .2;
                result.witnesses.push(service);
            }
            Ok(_) => {
                result.unwitnessed_stale.insert(history.key(
                    record.pid,
                    record.started_at_micros,
                    false,
                ));
            }
            Err(error) if crate::linux_process_observation::fd_exhaustion(&error) => {
                return Err(error);
            }
            Err(_) => {
                let deadline = clock().saturating_add(V1_EXIT_GRACE_MS);
                result.unreadable_deadline = Some(
                    result
                        .unreadable_deadline
                        .map_or(deadline, |first| first.min(deadline)),
                );
            }
        }
    }
    if vanished {
        // A concurrent GC publishes the witness before unlinking the record.
        V1History::read(&dir, &record_names(&dir)?)?.collect(&mut result);
    }
    result
        .unwitnessed_stale
        .retain(|key| !result.exit_deadlines.contains_key(key));
    Ok(result)
}

impl CollectedEvidence {
    fn merge_legacy(&mut self, legacy: LegacyEvidence, now: u64) {
        let key = |record: &ServiceRecord| (record.supervisor.pid, record.supervisor.start_time);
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
            .map(|r| (r.legacy_key(), r.supervisor.stat_inode))
            .collect();
        for record in legacy.witnesses {
            if !authoritative.contains(&key(&record))
                && seen.insert((record.legacy_key(), record.supervisor.stat_inode))
            {
                self.registrations.push(record);
            }
        }
        for (key, deadline) in legacy.exit_deadlines {
            if authoritative.contains(&(key.0, key.1))
                || self.expired_legacy_services.contains(&key)
            {
                continue;
            }
            self.stale_legacy_services
                .entry(key)
                .and_modify(|known| *known = (*known).min(deadline))
                .or_insert(deadline);
            self.unwitnessed_stale_legacy_services.remove(&key);
        }
        self.stale_legacy_services.retain(|&key, deadline| {
            if now >= *deadline {
                self.expired_legacy_services.insert(key);
                false
            } else {
                true
            }
        });
        self.unwitnessed_stale_legacy_services
            .extend(legacy.unwitnessed_stale.into_iter().filter(|key| {
                !authoritative.contains(&(key.0, key.1))
                    && !self.stale_legacy_services.contains_key(key)
                    && !self.expired_legacy_services.contains(key)
            }));
        if let Some(deadline) = legacy.unreadable_deadline {
            self.legacy_unreadable = true;
            self.legacy_unreadable_deadline_unix_ms = Some(
                self.legacy_unreadable_deadline_unix_ms
                    .map_or(deadline, |first| first.min(deadline)),
            );
        }
        self.v1_ambiguity_present = self
            .registrations
            .iter()
            .any(|r| r.is_legacy_v1 && !self.expired_legacy_services.contains(&r.legacy_key()))
            || self.legacy_unreadable
            || !self.stale_legacy_services.is_empty()
            || !self.unwitnessed_stale_legacy_services.is_empty();
    }
}

// Keep the same evidence cutoff for every ownership decision in a frame.
pub(super) fn merge_late_lockless_legacy(path: &Path, evidence: &mut CollectedEvidence) {
    let legacy = read_legacy(path).unwrap_or_else(|_| LegacyEvidence {
        unreadable_deadline: Some(now_unix_ms().saturating_add(V1_EXIT_GRACE_MS)),
        ..Default::default()
    });
    evidence.merge_legacy(legacy, now_unix_ms());
}

impl LinuxRegistrationScan {
    pub(crate) fn uses_directory_lock(&self) -> bool {
        self.lock.is_some()
    }

    pub(crate) fn begin() -> Result<Self, PlatformError> {
        super::directory().map_or_else(|| Ok(Self::default()), |path| Self::begin_at(&path))
    }

    fn begin_at(legacy_path: &Path) -> Result<Self, PlatformError> {
        Self::begin_with_clock(legacy_path, &mut now_unix_ms)
    }

    #[cfg(test)]
    fn begin_at_time(legacy_path: &Path, now: u64) -> Result<Self, PlatformError> {
        Self::begin_with_clock(legacy_path, &mut || now)
    }

    fn begin_with_clock(
        legacy_path: &Path,
        clock: &mut impl FnMut() -> u64,
    ) -> Result<Self, PlatformError> {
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
        let legacy = read_legacy_with_clock(legacy_path, clock)?;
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
        self.collect_with_clock(&mut now_unix_ms, on_snapshot)
    }

    #[cfg(test)]
    fn collect_at(
        self,
        now: u64,
        on_snapshot: impl FnOnce(),
    ) -> Result<(CollectedEvidence, Option<PendingRegistryGc>), PlatformError> {
        self.collect_with_clock(&mut || now, on_snapshot)
    }

    fn collect_with_clock(
        self,
        clock: &mut impl FnMut() -> u64,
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
        let latest = read_legacy_with_clock(&path.with_file_name("independent-processes"), clock)?;
        let now = clock();
        result.merge_legacy(self.legacy, now);
        result.merge_legacy(latest, now);
        on_snapshot();
        let unlock_error = self.lock.as_ref().and_then(|lock| lock.unlock().err());
        let mut gc = PendingRegistryGc {
            path,
            lock: self.lock,
            unlock_error,
            successors: HashMap::new(),
        };
        gc.remember_successors(&result);
        Ok((result, Some(gc)))
    }
}

fn older_than(modified: SystemTime, grace: Duration) -> bool {
    modified.elapsed().is_ok_and(|elapsed| elapsed >= grace)
}

fn older_than_at(modified: SystemTime, now: u64, grace: Duration) -> bool {
    (SystemTime::UNIX_EPOCH + Duration::from_millis(now))
        .duration_since(modified)
        .is_ok_and(|elapsed| elapsed >= grace)
}

impl PendingRegistryGc {
    pub(crate) fn remember_successors(&mut self, evidence: &CollectedEvidence) {
        self.successors.extend(
            evidence
                .registrations
                .iter()
                .filter(|r| r.is_legacy_v1 && r.leader_verified && r.generation > 1)
                .map(|r| (r.legacy_key(), r.supervisor)),
        );
    }

    pub(crate) fn retry_successors(&mut self, previous: &mut HashMap<LegacyKey, ProcessInstance>) {
        self.successors.extend(previous.drain());
    }

    pub(crate) fn run(self) -> CleanupResult {
        self.run_with_clocks(now_unix_ms, now_boot_micros, || {}, || {})
    }

    #[cfg(test)]
    fn run_at(self, now: u64) -> CleanupResult {
        let base_wall = now_unix_ms();
        let boot_offset = now.saturating_sub(base_wall).saturating_mul(1_000);
        self.run_with_clocks(
            || now,
            || now_boot_micros().map(|boot| boot.saturating_add(boot_offset)),
            || {},
            || {},
        )
    }

    #[cfg(test)]
    fn run_at_with_legacy_publish_hook(
        self,
        now: u64,
        before_publish: impl FnMut(),
    ) -> CleanupResult {
        let base_wall = now_unix_ms();
        let boot_offset = now.saturating_sub(base_wall).saturating_mul(1_000);
        self.run_with_clocks(
            || now,
            || now_boot_micros().map(|boot| boot.saturating_add(boot_offset)),
            || {},
            before_publish,
        )
    }

    #[cfg(test)]
    fn run_at_with_boot_clock(
        self,
        now: u64,
        boot_micros: u64,
        before_publish: impl FnMut(),
    ) -> CleanupResult {
        self.run_with_clocks(|| now, || Ok(boot_micros), || {}, before_publish)
    }

    #[cfg(test)]
    fn run_with_clock(
        self,
        clock: impl FnMut() -> u64,
        before_confirm_stale: impl FnMut(),
        before_publish: impl FnMut(),
    ) -> CleanupResult {
        self.run_with_clocks(clock, now_boot_micros, before_confirm_stale, before_publish)
    }

    fn run_with_clocks(
        mut self,
        mut clock: impl FnMut() -> u64,
        mut boot_clock: impl FnMut() -> io::Result<u64>,
        before_confirm_stale: impl FnMut(),
        before_publish: impl FnMut(),
    ) -> CleanupResult {
        let mut result = CleanupResult::default();
        let error =
            self.unlock_error
                .take()
                .or_else(|| match self.lock.as_ref().map(File::try_lock) {
                    Some(Err(TryLockError::WouldBlock)) => {
                        // A legacy service can unregister before the next GC.
                        // Share the verified instance even when deletion must wait.
                        self.publish_deferred_successors(&mut result).err()
                    }
                    Some(Err(TryLockError::Error(error))) => Some(error),
                    _ => self
                        .clean_at(
                            &mut result,
                            &mut clock,
                            &mut boot_clock,
                            before_confirm_stale,
                            before_publish,
                        )
                        .err(),
                });
        if let Some(error) = error {
            result.errors.push(CleanupError { path: None, error });
        }
        result.retry_successors = self.successors;
        result
    }

    fn publish_deferred_successors(&mut self, result: &mut CleanupResult) -> io::Result<()> {
        if self.successors.is_empty() {
            return Ok(());
        }
        let registry = open_directory(&self.path, false)?;
        let protected = Self::authoritative_keys(&registry)?;
        let dir = open_directory(&self.path.with_file_name("independent-processes"), false)?;
        let mut history = V1History::read(&dir, &record_names(&dir)?)?;
        self.track_successors(&dir, &mut history, &protected, result);
        Ok(())
    }

    fn track_successors(
        &mut self,
        dir: &File,
        history: &mut V1History,
        protected: &HashSet<(u32, u64)>,
        result: &mut CleanupResult,
    ) {
        self.successors.retain(|&key, instance| {
            !protected.contains(&(key.0, key.1))
                && !history.track_or_report(dir, key, *instance, result)
        });
    }

    fn authoritative_keys(dir: &File) -> io::Result<HashSet<(u32, u64)>> {
        let mut protected = HashSet::new();
        for name in record_names(dir)? {
            if let Some((ParsedRecord::Known(record), _)) = parse_authoritative(dir, &name)? {
                protected.insert((record.supervisor.pid, record.supervisor.start_time));
            }
        }
        Ok(protected)
    }

    fn clean_at(
        &mut self,
        result: &mut CleanupResult,
        clock: &mut impl FnMut() -> u64,
        boot_clock: &mut impl FnMut() -> io::Result<u64>,
        before_confirm_stale: impl FnMut(),
        before_publish: impl FnMut(),
    ) -> io::Result<()> {
        let dir = match open_directory(&self.path, false) {
            Ok(dir) => dir,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        let mut collected_v2 = HashSet::new();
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
                let collected = match parse_authoritative(&dir, &name)? {
                    Some((ParsedRecord::Known(record), _)) => {
                        Some((record.supervisor.pid, record.supervisor.start_time))
                    }
                    _ => None,
                };
                let removed = result.removed;
                collect_entry(&dir, name, result);
                if result.removed != removed {
                    collected_v2.extend(collected);
                }
            }
        }
        let protected = Self::authoritative_keys(&dir)?;
        self.clean_legacy_at(
            result,
            &protected,
            &collected_v2,
            clock,
            boot_clock,
            before_confirm_stale,
            before_publish,
        )?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn clean_legacy_at(
        &mut self,
        result: &mut CleanupResult,
        protected: &HashSet<(u32, u64)>,
        collected_v2: &HashSet<(u32, u64)>,
        clock: &mut impl FnMut() -> u64,
        boot_clock: &mut impl FnMut() -> io::Result<u64>,
        mut before_confirm_stale: impl FnMut(),
        mut before_publish: impl FnMut(),
    ) -> io::Result<()> {
        let dir = match open_directory(&self.path.with_file_name("independent-processes"), false) {
            Ok(dir) => dir,
            Err(error) if is_inaccessible(&error) => return Ok(()),
            Err(error) => return Err(error),
        };
        let names = record_names(&dir)?;
        let mut history = V1History::read(&dir, &names)?;
        self.track_successors(&dir, &mut history, protected, result);
        let mut remaining_json = HashSet::new();
        for name in names {
            if let Some(prefix) = staging_prefix(&name) {
                match stale_staging_file(&dir, &name, prefix) {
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
            let Ok(record) = serde_json::from_slice::<Record>(&bytes) else {
                continue;
            };
            let pair = (record.pid, record.started_at_micros);
            let key = history.key(pair.0, pair.1, false);
            if protected.contains(&pair) {
                remaining_json.insert(key);
                continue;
            }
            let fixed_name_target = parse_legacy_fixed_name(&name);
            before_confirm_stale();
            // Sample CLOCK_BOOTTIME before inspecting /proc so any process born
            // after the grace cutoff cannot match this legacy fixed filename.
            let fixed_birth_passed = fixed_name_target.is_none_or(|(_, name_start)| {
                name_start
                    .max(record.started_at_micros)
                    .checked_add(LEGACY_FIXED_NAME_BIRTH_GRACE_MICROS)
                    .is_some_and(|cutoff| boot_clock().is_ok_and(|boot_now| boot_now >= cutoff))
            });
            let captured = ProcessInstance::capture(record.pid);
            if let Ok(Some((live, stat, _))) = &captured
                && live.start_time == record.started_at_micros
                && record
                    .stat_inode
                    .is_none_or(|inode| inode == live.stat_inode)
            {
                let key = history.key(pair.0, pair.1, stat.process_group_id == live.pid);
                if key.2 > 1
                    && stat.process_group_id == live.pid
                    && !self.successors.contains_key(&key)
                    && !history.track_or_report(&dir, key, *live, result)
                {
                    self.successors.insert(key, *live);
                }
                remaining_json.insert(key);
                continue;
            }
            if captured.is_err() || !unchanged(&dir, &name, 4096, &bytes, modified)? {
                remaining_json.insert(key);
                continue;
            }
            let observed_at = clock();
            // An old registration can have the same PID/start as a live
            // successor. Only a confirmed exit may seal that successor.
            let same_birth_alive = captured.as_ref().is_ok_and(|current| {
                current
                    .as_ref()
                    .is_some_and(|(p, _, _)| p.start_time == pair.1)
            });
            let fixed_owner_alive = fixed_name_target.is_some_and(|(name_pid, name_start)| {
                same_birth_alive
                    || if name_pid == record.pid {
                        captured.as_ref().is_ok_and(|current| {
                            current
                                .as_ref()
                                .is_some_and(|(p, _, _)| p.start_time == name_start)
                        })
                    } else {
                        !ProcessInstance::capture(name_pid).is_ok_and(|current| {
                            current.is_none_or(|(p, _, _)| p.start_time != name_start)
                        })
                    }
            });
            if !collected_v2.contains(&pair)
                && (key.2 == 1 || !same_birth_alive)
                && let Err(error) =
                    history.publish_exit(&dir, key, observed_at, &mut before_publish)
            {
                result.errors.push(CleanupError {
                    path: Some(name),
                    error,
                });
                remaining_json.insert(key);
                continue;
            }
            if !fixed_birth_passed || fixed_owner_alive {
                remaining_json.insert(key);
                continue;
            }
            if self.lock.is_none() && !older_than_at(modified, observed_at, LOCKLESS_GC_GRACE) {
                remaining_json.insert(key);
                continue;
            }
            let errors = result.errors.len();
            collect_entry(&dir, name, result);
            if result.errors.len() != errors {
                remaining_json.insert(key);
            }
        }
        history.finish(&dir, &remaining_json, result, clock, &mut before_publish)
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
        if let Some(prefix) = staging_prefix(name) {
            return stale_staging_file(dir, name, prefix);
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

fn staging_prefix(name: &OsStr) -> Option<&'static str> {
    let bytes = name.as_encoded_bytes();
    if bytes.starts_with(b".tmp.") {
        Some(".tmp.")
    } else if bytes.starts_with(V1_EXIT_TMP_PREFIX.as_bytes()) {
        Some(V1_EXIT_TMP_PREFIX)
    } else {
        None
    }
}

fn stale_staging_file(dir: &File, name: &OsStr, prefix: &str) -> io::Result<bool> {
    let Some((pid, nonce)) = name
        .to_str()
        .and_then(|name| name.strip_prefix(prefix))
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

fn unchanged(
    dir: &File,
    name: &OsStr,
    limit: u64,
    bytes: &[u8],
    modified: SystemTime,
) -> io::Result<bool> {
    Ok(read_bytes(dir, name, limit)?
        .is_some_and(|(current, stamp)| current == bytes && stamp == modified))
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

fn publish_with_install(
    dir: &File,
    bytes: &[u8],
    install: impl FnOnce(&str, &File) -> io::Result<()>,
) -> io::Result<File> {
    with_staged_file(dir, ".tmp.", bytes, |tmp, pin| {
        install(tmp, &pin)?;
        Ok(pin)
    })
}

#[cfg(test)]
fn publish(dir: &File, name: &str, bytes: &[u8]) -> io::Result<()> {
    publish_with_install(dir, bytes, |tmp, pin| {
        confirm_install(dir, name, pin, renameat(dir, tmp, dir, name))
    })
    .map(drop)
}

fn publish_if_absent(dir: &File, name: &str, bytes: &[u8]) -> io::Result<bool> {
    with_staged_file(
        dir,
        V1_EXIT_TMP_PREFIX,
        bytes,
        |tmp, pin| match install_if_absent(dir, tmp, name, &pin) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                discard_staged_file(dir, tmp);
                Ok(false)
            }
            Err(error) => Err(error),
        },
    )
}

fn with_staged_file<T>(
    dir: &File,
    prefix: &str,
    bytes: &[u8],
    install: impl FnOnce(&str, File) -> io::Result<T>,
) -> io::Result<T> {
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return Err(ErrorKind::InvalidData.into());
    }
    let tmp = format!("{prefix}{}.{}", std::process::id(), nonce()?);
    let mut file = File::from(openat(
        dir,
        tmp.as_str(),
        OFlag::O_WRONLY | OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        PRIVATE_FILE,
    )?);
    let result = (|| -> io::Result<T> {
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
        install(&tmp, pin)
    })();
    if result.is_err() {
        discard_staged_file(dir, &tmp);
    }
    result
}

fn discard_staged_file(dir: &File, name: &str) {
    let _ = unlinkat(dir, name, UnlinkatFlags::NoRemoveDir);
}

fn replace_record(dir: &File, name: &str, record: &ServiceRecord) -> io::Result<()> {
    publish_with_install(dir, &record.encode()?, |tmp, pin| {
        confirm_install(dir, name, pin, renameat(dir, tmp, dir, name))
    })
    .map(drop)
}

fn publish_record(dir: &File, name: &str, record: &ServiceRecord) -> io::Result<()> {
    publish_new(dir, name, &record.encode()?).map(drop)
}

fn publish_new(dir: &File, name: &str, bytes: &[u8]) -> io::Result<File> {
    publish_with_install(dir, bytes, |tmp, pin| {
        install_if_absent(dir, tmp, name, pin)
    })
}

fn install_if_absent(dir: &File, tmp: &str, name: &str, pin: &File) -> io::Result<()> {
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
    discard_staged_file(dir, tmp);
    Ok(())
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

// The registration lock excludes an in-flight mirror-first publication. An
// orphan mirror without its matching primary is recoverable on retry.
fn remove_orphan_mirrors(directory: &File, legacy: &File, prefix: &str) -> io::Result<()> {
    for entry in record_names(legacy)? {
        let Some(primary) = entry.to_str().and_then(|name| name.strip_prefix("v1-")) else {
            continue;
        };
        let Some((random, sequence)) = primary
            .strip_prefix(prefix)
            .and_then(|name| name.strip_suffix(".json"))
            .and_then(|nonce| nonce.split_once('-'))
        else {
            continue;
        };
        if random.len() != 32
            || !random.bytes().all(|b| b.is_ascii_hexdigit())
            || sequence.parse::<u64>().is_err()
            || entry_metadata(directory, OsStr::new(primary))?.is_some()
        {
            continue;
        }
        if entry_metadata(legacy, &entry)?.is_some_and(|meta| private_regular(&meta)) {
            match unlinkat(legacy, &*entry, UnlinkatFlags::NoRemoveDir) {
                Ok(()) | Err(nix::errno::Errno::ENOENT) => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(())
}

impl LinuxRegistrationHandle {
    pub(super) fn register(
        root: ProcessSnapshot,
        legacy_path: &Path,
    ) -> Result<Self, PlatformError> {
        Self::register_with_after_mirror_hook(root, legacy_path, || {})
    }

    fn register_with_after_mirror_hook(
        root: ProcessSnapshot,
        legacy_path: &Path,
        after_mirror: impl FnOnce(),
    ) -> Result<Self, PlatformError> {
        let directory = open_directory(&legacy_path.with_file_name("service-registry"), true)?;
        let lock = open_lock(&directory)?;
        if local_locks(&lock)? {
            lock.lock_shared()?;
        }
        let _directory_guard;
        let _process_guard;
        if local_locks(&directory)? {
            _directory_guard = registration_lock(&directory)?;
        } else {
            // The public API registers only the calling process. Within one PID
            // namespace, concurrent publishers for this PID can only be threads
            // of this process. Orphan recovery is scoped to its PID/birth pair.
            if root.id != std::process::id() {
                return Err(io::Error::new(
                    ErrorKind::Unsupported,
                    "lockless filesystems support self-registration only",
                )
                .into());
            }
            static SELF_REGISTRATION: Mutex<()> = Mutex::new(());
            _process_guard = SELF_REGISTRATION.lock().unwrap_or_else(|e| e.into_inner());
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
        // A legacy reader can remove the mirror while its v2 writer still owns children.
        for entry in record_names(&directory)? {
            let Some(id) = entry
                .to_str()
                .and_then(|name| name.strip_suffix(".json"))
                .filter(|id| id.starts_with(&prefix) && valid_id(id))
            else {
                continue;
            };
            let parsed = read_record_bytes(&directory, &entry, MAX_RECORD_BYTES, false)?
                .and_then(|(bytes, _)| ServiceRecord::parse(&bytes, id));
            match parsed {
                Some(ParsedRecord::Known(existing)) if existing.supervisor == supervisor => {
                    return Err(io::Error::from(ErrorKind::AlreadyExists).into());
                }
                Some(ParsedRecord::Known(_)) => {}
                _ if entry_metadata(&directory, &entry)?.is_none() => {}
                _ => {
                    return Err(io::Error::new(
                        ErrorKind::InvalidData,
                        "cannot identify existing service registration",
                    )
                    .into());
                }
            }
        }
        let legacy_directory = open_directory(legacy_path, true)?;
        let fixed_name = format!("{}-{}.json", root.id, root.started_at_micros);
        if entry_metadata(&legacy_directory, OsStr::new(&fixed_name))?.is_some() {
            return Err(io::Error::from(ErrorKind::AlreadyExists).into());
        }
        remove_orphan_mirrors(&directory, &legacy_directory, &prefix)?;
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
        let legacy_name = format!("v1-{id}.json");
        let bytes = serde_json::to_vec(&Record {
            pid: root.id,
            started_at_micros: root.started_at_micros,
            executable: root.executable,
            stat_inode: None,
        })
        .map_err(io::Error::other)?;
        let legacy_file = publish_new(&legacy_directory, &legacy_name, &bytes)?;
        after_mirror();
        if let Err(error) = publish_record(&directory, &name, &record) {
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
        replace_record(&self.directory, &name, &next)?;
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
