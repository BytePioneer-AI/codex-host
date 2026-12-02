use super::{IndependentServiceRegistration, Record, directory};
use crate::{PlatformError, ProcessSnapshot, linux_process_stat::read_linux_stat};
use nix::fcntl::{AtFlags, OFlag, open, openat};
use nix::sys::stat::{Mode, SFlag, fstatat};
use nix::unistd::{UnlinkatFlags, getuid, unlinkat};
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::{self, DirBuilder, File, TryLockError};
use std::io::{self, ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::Path;

const MAX_RECORD_BYTES: u64 = 4096;
const PUBLISHED_MODE: Mode = Mode::S_IRUSR.union(Mode::S_IWUSR);
// The sticky bit distinguishes a retirement from an owner-read-only record.
const RETIRED_MODE: Mode = Mode::S_IRUSR.union(Mode::S_ISVTX);

/// Keeps registrations available from before procfs enumeration until the
/// caller has matched them to process instances observed by that scan.
#[derive(Default)]
pub(crate) struct LinuxRegistrationScan {
    directory: Option<File>,
    legacy: HashMap<u64, Option<LegacyWitness>>,
    already_retired: HashSet<OsString>,
}

struct LegacyWitness {
    pid: u32,
    start: u64,
    inode: u64,
}

fn local_locks(directory: &File) -> io::Result<bool> {
    use nix::sys::statfs::{
        BTRFS_SUPER_MAGIC, EXT4_SUPER_MAGIC, F2FS_SUPER_MAGIC, OVERLAYFS_SUPER_MAGIC, TMPFS_MAGIC,
        XFS_SUPER_MAGIC, fstatfs,
    };
    Ok(matches!(
        fstatfs(directory)?.filesystem_type(),
        EXT4_SUPER_MAGIC
            | XFS_SUPER_MAGIC
            | BTRFS_SUPER_MAGIC
            | TMPFS_MAGIC
            | F2FS_SUPER_MAGIC
            | OVERLAYFS_SUPER_MAGIC
    ))
}

impl LinuxRegistrationScan {
    pub(crate) fn uses_directory_lock(&self) -> bool {
        self.directory.is_some()
    }

    pub(crate) fn begin() -> Result<Self, PlatformError> {
        let Some(path) = directory() else {
            return Ok(Self::default());
        };
        Self::begin_at(&path)
    }

    fn begin_at(path: &Path) -> Result<Self, PlatformError> {
        // Lock even an empty registry so a service can register and exit
        // during the first scan. Existing directory permissions stay intact.
        let directory = match create_or_open_directory(path) {
            Ok(directory) => directory,
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::NotFound
                        | ErrorKind::PermissionDenied
                        | ErrorKind::ReadOnlyFilesystem
                ) =>
            {
                return Ok(Self::default());
            }
            Err(error) => return Err(error.into()),
        };
        if !local_locks(&directory)? {
            return Ok(Self::default());
        }
        directory.lock_shared()?;
        let mut legacy = HashMap::new();
        let mut already_retired = HashSet::new();
        // Older binaries may unlink their own records without taking the lock.
        // Their filenames have only the PID and start time.
        for name in record_names(&directory)? {
            let name = name?;
            if is_legacy_filename(&name) {
                if let Some((record, file_inode)) = read_record(&directory, &name)?
                    && record.stat_inode.is_none()
                {
                    legacy.insert(file_inode, legacy_witness(&record)?);
                }
            } else if is_current_filename(&name) && has_mode(&directory, &name, RETIRED_MODE) {
                already_retired.insert(name);
            }
        }
        Ok(Self {
            directory: Some(directory),
            legacy,
            already_retired,
        })
    }

    #[cfg(test)]
    pub(crate) fn finish(
        self,
        mut matches: impl FnMut(u32, u64, u64) -> bool,
    ) -> Result<Vec<u32>, PlatformError> {
        let mut leaders = Vec::new();
        self.finish_with_evidence(|pid, start, inode| {
            if matches(pid, start, inode) {
                leaders.push(pid);
            }
        })?;
        leaders.sort_unstable();
        leaders.dedup();
        Ok(leaders)
    }

    /// Visits each registration that can provide identity evidence for this scan.
    /// A published record can still be evidence after its process has exited.
    pub(crate) fn finish_with_evidence(
        self,
        mut observe: impl FnMut(u32, u64, u64),
    ) -> Result<(), PlatformError> {
        let Some(directory) = self.directory else {
            return Ok(());
        };
        for witness in self.legacy.values().flatten() {
            observe(witness.pid, witness.start, witness.inode);
        }
        let mut records = HashMap::new();
        for name in record_names(&directory)? {
            let name = name?;
            // Retirement preserves the payload for scans already in progress.
            if self.already_retired.contains(&name) {
                continue;
            }
            if let Some((record, inode)) = read_record(&directory, &name)? {
                if let Some(stat_inode) = record.stat_inode {
                    observe(record.pid, record.started_at_micros, stat_inode);
                } else if !self.legacy.contains_key(&inode)
                    && let Some(witness) = legacy_witness(&record)?
                {
                    observe(witness.pid, witness.start, witness.inode);
                }
                records.insert(name, (record, inode));
            }
        }

        // Other scans may still need the records, and publishers hold a shared
        // lock until their files are readable.
        directory.unlock()?;
        match directory.try_lock() {
            Ok(()) => clean_records(&directory, records),
            Err(TryLockError::WouldBlock) => Ok(()),
            Err(TryLockError::Error(error)) => Err(error.into()),
        }
    }
}

fn clean_records(
    directory: &File,
    records: HashMap<OsString, (Record, u64)>,
) -> Result<(), PlatformError> {
    // Re-enumerate under the exclusive lock to include files created while
    // the scan could still overlap a publisher.
    for name in record_names(directory)? {
        let name = name?;
        let stale_candidate = records.get(&name);
        let current_name = is_current_filename(&name);
        if !current_name && stale_candidate.is_none() {
            continue;
        }
        let Some((inode, mode)) = owned_regular_file(directory, &name) else {
            continue;
        };
        let inactive = current_name && (mode.is_empty() || mode == RETIRED_MODE);
        if inactive
            || stale_candidate
                .is_some_and(|(record, seen)| inode == *seen && record_is_stale(record))
        {
            let _ = unlinkat(directory, name.as_os_str(), UnlinkatFlags::NoRemoveDir);
        }
    }
    Ok(())
}

fn is_current_filename(name: &OsStr) -> bool {
    fn decimal(part: &str) -> bool {
        !part.is_empty()
            && (part.len() == 1 || !part.starts_with('0'))
            && part.bytes().all(|byte| byte.is_ascii_digit())
    }
    let Some((pid, rest)) = name
        .to_str()
        .and_then(|name| name.strip_suffix(".json"))
        .and_then(|name| name.split_once('-'))
    else {
        return false;
    };
    let Some((start, inode)) = rest.split_once('-') else {
        return false;
    };
    decimal(pid)
        && decimal(start)
        && decimal(inode)
        && pid.parse::<u32>().is_ok()
        && start.parse::<u64>().is_ok()
        && inode.parse::<u64>().is_ok()
}

fn owned_regular_file(directory: &File, name: &OsStr) -> Option<(u64, Mode)> {
    let stat = fstatat(directory, name, AtFlags::AT_SYMLINK_NOFOLLOW).ok()?;
    (stat.st_uid == getuid().as_raw() && SFlag::from_bits_truncate(stat.st_mode) == SFlag::S_IFREG)
        .then(|| (stat.st_ino, Mode::from_bits_truncate(stat.st_mode)))
}

fn has_mode(directory: &File, name: &OsStr, mode: Mode) -> bool {
    owned_regular_file(directory, name).is_some_and(|(_, actual)| actual == mode)
}

fn is_legacy_filename(name: &OsStr) -> bool {
    name.to_str()
        .and_then(|name| name.strip_suffix(".json"))
        .and_then(|name| name.split_once('-'))
        .is_some_and(|(pid, start)| pid.parse::<u32>().is_ok() && start.parse::<u64>().is_ok())
}

fn record_names(directory: &File) -> io::Result<impl Iterator<Item = io::Result<OsString>>> {
    // Enumerate the locked directory itself even if its path is renamed.
    let entries = fs::read_dir(format!("/proc/self/fd/{}", directory.as_raw_fd()))?;
    Ok(entries.filter_map(|entry| {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => return Some(Err(error)),
        };
        match entry.file_type() {
            Ok(kind) if kind.is_file() => Some(Ok(entry.file_name())),
            Ok(_) => None,
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => Some(Err(error)),
        }
    }))
}

pub(super) fn register(
    root: ProcessSnapshot,
    path: &Path,
) -> Result<IndependentServiceRegistration, PlatformError> {
    let directory = create_or_open_directory(path)?;
    if !local_locks(&directory)? {
        return super::register_legacy(root, path);
    }
    let stat = File::open("/proc/self/stat")?;
    let stat_inode = stat.metadata()?.ino();
    let name = format!("{}-{}-{stat_inode}.json", root.id, root.started_at_micros);
    let record = Record {
        pid: root.id,
        started_at_micros: root.started_at_micros,
        executable: root.executable,
        stat_inode: Some(stat_inode),
    };
    let data =
        serde_json::to_vec(&record).map_err(|error| PlatformError::Invalid(error.to_string()))?;
    directory.lock_shared()?;
    let mut file = File::from(
        openat(
            &directory,
            name.as_str(),
            OFlag::O_WRONLY | OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_CLOEXEC,
            Mode::empty(),
        )
        .map_err(io::Error::from)?,
    );
    // Publish by granting owner read access after the whole record is written.
    // An unpublished file cannot serve as scan evidence.
    if let Err(error) = file
        .write_all(&data)
        .and_then(|()| file.sync_all())
        .and_then(|()| file.set_permissions(fs::Permissions::from_mode(PUBLISHED_MODE.bits())))
    {
        let _ = unlinkat(&directory, name.as_str(), UnlinkatFlags::NoRemoveDir);
        return Err(error.into());
    }
    Ok(IndependentServiceRegistration {
        file: path.join(name),
        stat: Some(stat),
    })
}

pub(super) fn remove(path: &Path) {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return;
    };
    let Ok(directory) = open_directory(parent) else {
        return;
    };
    match directory.try_lock() {
        Ok(()) => {
            let _ = unlinkat(&directory, name, UnlinkatFlags::NoRemoveDir);
            return;
        }
        Err(TryLockError::WouldBlock) => {}
        Err(TryLockError::Error(_)) => return,
    }
    // Keep the record readable for overlapping scans, while a later scan
    // can recognize the retirement even if it cannot clean up yet.
    let Ok(fd) = openat(
        &directory,
        name,
        OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NONBLOCK | OFlag::O_NOFOLLOW,
        Mode::empty(),
    ) else {
        return;
    };
    let file = File::from(fd);
    if let Ok(metadata) = file.metadata()
        && is_readable_record(&metadata)
        && file
            .set_permissions(fs::Permissions::from_mode(RETIRED_MODE.bits()))
            .is_ok()
        // The scan may have released its lock before the retirement was marked.
        && directory.try_lock().is_ok()
        && owned_regular_file(&directory, name) == Some((metadata.ino(), RETIRED_MODE))
    {
        let _ = unlinkat(&directory, name, UnlinkatFlags::NoRemoveDir);
    }
}

fn create_or_open_directory(path: &Path) -> io::Result<File> {
    match open_directory(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => {
            DirBuilder::new().recursive(true).mode(0o700).create(path)?;
            open_directory(path)
        }
        result => result,
    }
}

fn open_directory(path: &Path) -> io::Result<File> {
    let directory = File::from(open(
        path,
        OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC,
        Mode::empty(),
    )?);
    let metadata = directory.metadata()?;
    if metadata.uid() != getuid().as_raw() || metadata.mode() & 0o022 != 0 {
        return Err(ErrorKind::PermissionDenied.into());
    }
    Ok(directory)
}

fn read_record(directory: &File, name: &OsStr) -> io::Result<Option<(Record, u64)>> {
    let file = match openat(
        directory,
        name,
        OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NONBLOCK | OFlag::O_NOFOLLOW,
        Mode::empty(),
    ) {
        Ok(fd) => File::from(fd),
        Err(error) => {
            let error = io::Error::from(error);
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::PermissionDenied
            ) || error.raw_os_error() == Some(nix::libc::ELOOP)
            {
                return Ok(None);
            }
            return Err(error);
        }
    };
    let metadata = file.metadata()?;
    if !is_readable_record(&metadata) {
        return Ok(None);
    }
    let mut data = Vec::new();
    file.take(MAX_RECORD_BYTES + 1).read_to_end(&mut data)?;
    if data.len() as u64 > MAX_RECORD_BYTES {
        return Ok(None);
    }
    Ok(serde_json::from_slice(&data)
        .ok()
        .map(|record| (record, metadata.ino())))
}

fn is_readable_record(metadata: &fs::Metadata) -> bool {
    metadata.is_file()
        && metadata.len() <= MAX_RECORD_BYTES
        && metadata.mode() & 0o400 != 0
        && metadata.mode() & 0o077 == 0
        && metadata.uid() == getuid().as_raw()
}

fn matching_live_stat(record: &Record) -> Result<Option<u64>, PlatformError> {
    let pid = record.pid;
    let file = match File::open(format!("/proc/{pid}/stat")) {
        Ok(file) => file,
        Err(error)
            if error.kind() == ErrorKind::NotFound
                || error.raw_os_error() == Some(nix::libc::ESRCH) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error.into()),
    };
    let inode = file.metadata()?.ino();
    if record.stat_inode.is_some_and(|expected| expected != inode) {
        return Ok(None);
    }
    match read_linux_stat(pid, &file) {
        Ok(stat) if !stat.exited && stat.started_at_micros == record.started_at_micros => {
            Ok(Some(inode))
        }
        Ok(_) | Err(PlatformError::NotFound(_)) => Ok(None),
        Err(error) => Err(error),
    }
}

fn record_is_stale(record: &Record) -> bool {
    matches!(matching_live_stat(record), Ok(None))
}

fn legacy_witness(record: &Record) -> Result<Option<LegacyWitness>, PlatformError> {
    match matching_live_stat(record) {
        Ok(Some(inode)) => Ok(Some(LegacyWitness {
            pid: record.pid,
            start: record.started_at_micros,
            inode,
        })),
        Ok(None) => Ok(None),
        Err(PlatformError::Io(error))
            if matches!(
                error.raw_os_error(),
                Some(nix::libc::EMFILE | nix::libc::ENFILE)
            ) =>
        {
            Err(error.into())
        }
        Err(_) => Ok(None),
    }
}

#[cfg(test)]
#[path = "linux_service_registry_tests.rs"]
mod tests;
