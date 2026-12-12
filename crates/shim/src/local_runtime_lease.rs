use std::error::Error;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::process;
use std::thread;
use std::time::{Duration, Instant};

use codexhost_platform::{
    PlatformError, ProcessSnapshot, atomic_replace_file, process_exists, process_snapshot,
};
use fs2::FileExt;

use crate::process_identity::{LeaseProcesses, MAPPING_STORE_NODE_STEM, configured_host_node_name};

const OWNER_DIRECTORY_NAME: &str = "local-host-runtime-owner-v1";
const OWNER_LOCK_NAME: &str = "local-host-runtime-owner.lock";
const OWNER_RECORD_NAME: &str = "owner";
const MAPPING_STORE_LOCK_PATH: [&str; 2] = ["mapping-store", "store.lock"];
const OWNER_READ_GRACE: Duration = Duration::from_millis(500);
const VERSION_ONE_STARTUP_GRACE: Duration = Duration::from_secs(4);
const HANDOFF_GRACE: Duration = Duration::from_secs(4);
const FORCE_GRACE: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(20);

#[derive(Clone, Debug, PartialEq, Eq)]
struct OwnerRecord {
    process_id: u32,
    process_started_at_micros: u64,
    desktop_process_id: u32,
    child_process_id: Option<u32>,
    child_process_started_at_micros: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct VersionOneOwnerRecord {
    process_id: u32,
    desktop_process_id: u32,
    child_process_id: Option<u32>,
}

struct VersionOneMigrationCandidate {
    record: VersionOneOwnerRecord,
    shim_snapshot: ProcessSnapshot,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum StoredOwnerRecord {
    Exact(OwnerRecord),
    VersionOne(VersionOneOwnerRecord),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OwnerShimState {
    Valid,
    Absent,
    MismatchedExecutable,
}

impl OwnerRecord {
    fn encode(&self) -> String {
        format!(
            "version=1\nprocess_id={}\nprocess_started_at_micros={}\ndesktop_process_id={}\nchild_process_id={}\nchild_process_started_at_micros={}\n",
            self.process_id,
            self.process_started_at_micros,
            self.desktop_process_id,
            self.child_process_id
                .map_or_else(String::new, |value| value.to_string()),
            self.child_process_started_at_micros
                .map_or_else(String::new, |value| value.to_string()),
        )
    }

    fn decode(value: &str) -> Option<StoredOwnerRecord> {
        let field = |name: &str| {
            value
                .lines()
                .find_map(|line| line.strip_prefix(&format!("{name}=")))
        };
        let version = field("version")?;
        let process_id = field("process_id")?.parse().ok()?;
        let desktop_process_id = field("desktop_process_id")?.parse().ok()?;
        let child_process_id = field("child_process_id").and_then(|value| value.parse().ok());
        // The released v1 shape has no start identities. Development builds of this follow-up
        // briefly emitted start identities under v1, so accept those as exact records too.
        if version == "1" && field("process_started_at_micros").is_none() {
            return Some(StoredOwnerRecord::VersionOne(VersionOneOwnerRecord {
                process_id,
                desktop_process_id,
                child_process_id,
            }));
        }
        if version != "2" && version != "1" {
            return None;
        }
        let child_process_started_at_micros =
            field("child_process_started_at_micros").and_then(|value| value.parse().ok());
        if child_process_id.is_some() != child_process_started_at_micros.is_some() {
            return None;
        }
        Some(StoredOwnerRecord::Exact(Self {
            process_id,
            process_started_at_micros: field("process_started_at_micros")?.parse().ok()?,
            desktop_process_id,
            child_process_id,
            child_process_started_at_micros,
        }))
    }
}

/// Another live Codex Desktop process owns the local Host Runtime for this data directory.
#[derive(Debug)]
pub(crate) struct OtherDesktopOwnsRuntime(String);

impl fmt::Display for OtherDesktopOwnsRuntime {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl Error for OtherDesktopOwnsRuntime {}

pub(crate) struct LocalRuntimeLease {
    data_directory: PathBuf,
    directory: PathBuf,
    record: OwnerRecord,
    mutation_lock: Option<OwnerMutationLock>,
    active: bool,
}

struct OwnerMutationLock {
    _file: File,
}

impl OwnerMutationLock {
    fn open(data_directory: &Path) -> io::Result<File> {
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data_directory.join(OWNER_LOCK_NAME))
    }

    fn acquire(data_directory: &Path) -> io::Result<Self> {
        let file = Self::open(data_directory)?;
        file.lock_exclusive()?;
        Ok(Self { _file: file })
    }

    fn try_acquire(data_directory: &Path) -> io::Result<Option<Self>> {
        let file = Self::open(data_directory)?;
        match file.try_lock_exclusive() {
            Ok(()) => Ok(Some(Self { _file: file })),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(None),
            Err(error) => Err(error),
        }
    }
}

impl Drop for OwnerMutationLock {
    fn drop(&mut self) {
        // Child publication is the ownership handoff boundary. Release it explicitly instead of
        // relying on platform-specific file-close timing before a contender observes that boundary.
        let _ = FileExt::unlock(&self._file);
    }
}

impl LocalRuntimeLease {
    fn acquire(
        data_directory: &Path,
        processes: &LeaseProcesses<'_>,
    ) -> Result<Self, Box<dyn Error>> {
        fs::create_dir_all(data_directory)?;
        // Serialize observation, retirement, removal, and publication as one cross-process
        // mutation. Without this lock, a delayed contender can delete a newer contender's lease.
        let mutation_lock = OwnerMutationLock::acquire(data_directory)?;
        let directory = data_directory.join(OWNER_DIRECTORY_NAME);
        let process_id = process::id();
        let process_snapshot = process_snapshot(process_id)?;
        let desktop_process_id = process_snapshot.parent_id;
        if desktop_process_id == 0 {
            return Err(
                io::Error::other("codexhost Shim parent process identity is unavailable").into(),
            );
        }
        let record = OwnerRecord {
            process_id,
            process_started_at_micros: process_snapshot.started_at_micros,
            desktop_process_id,
            child_process_id: None,
            child_process_started_at_micros: None,
        };

        loop {
            match fs::create_dir(&directory) {
                Ok(()) => {
                    let mut lease = Self {
                        data_directory: data_directory.to_path_buf(),
                        directory,
                        record,
                        // Keep the transaction closed to contenders until the caller has spawned
                        // the Host Runtime and atomically published that exact child instance.
                        mutation_lock: Some(mutation_lock),
                        active: true,
                    };
                    let lease_lock = lease
                        .mutation_lock
                        .as_ref()
                        .expect("new local Host Runtime lease owns the mutation lock");
                    if let Err(error) = lease.write_record(lease_lock) {
                        lease.active = false;
                        let _ = fs::remove_dir_all(&lease.directory);
                        return Err(error);
                    }
                    if let Err(error) = retire_legacy_mapping_store_owner(
                        data_directory,
                        lease.record.desktop_process_id,
                        processes,
                    ) {
                        let _ =
                            remove_owner_if_matches(lease_lock, &lease.directory, &lease.record);
                        lease.active = false;
                        return Err(error);
                    }
                    return Ok(lease);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }

            let Some(stored_owner) = read_stored_owner_with_grace(&directory)? else {
                fs::remove_dir_all(&directory)?;
                continue;
            };
            let owner = match &stored_owner {
                StoredOwnerRecord::Exact(owner) => owner.clone(),
                StoredOwnerRecord::VersionOne(owner)
                    if owner.process_id == process_id && owner.child_process_id.is_none() =>
                {
                    // A released childless record cannot belong to this acquiring Shim: it has not
                    // returned from acquire or spawned its child yet. The PID was reused after the
                    // released Shim exited, so do not wait on our own startup as a legacy owner.
                    remove_stored_owner_if_matches(&mutation_lock, &directory, &stored_owner)?;
                    continue;
                }
                StoredOwnerRecord::VersionOne(owner) => {
                    let Some(owner) =
                        migrate_version_one_owner(&mutation_lock, &directory, owner, processes)?
                    else {
                        remove_stored_owner_if_matches(&mutation_lock, &directory, &stored_owner)?;
                        continue;
                    };
                    owner
                }
            };
            if owner.process_id == process_id {
                return Err("current codexhost Shim already owns the local Host Runtime".into());
            }
            match owner_shim_state(&owner, processes)? {
                OwnerShimState::Valid => {}
                OwnerShimState::Absent => {
                    // A migrated exact record remains authoritative for its child after its Shim
                    // exits, even if the Shim PID has since been reused. Retire that exact child
                    // before admitting a replacement; never signal the absent or reused Shim PID.
                    // The record has no Desktop start identity. Once the verified Shim is gone,
                    // its PID-only parent can be stale or reused and must not block orphan cleanup.
                    stop_orphaned_owner_child(&owner, processes)?;
                    remove_owner_if_matches(&mutation_lock, &directory, &owner)?;
                    continue;
                }
                OwnerShimState::MismatchedExecutable => {
                    // The recorded Shim instance is live but is not codexhost. Treat the record as
                    // corrupt and never signal either that process or its claimed child.
                    remove_owner_if_matches(&mutation_lock, &directory, &owner)?;
                    continue;
                }
            }

            if is_live_other_desktop(owner.desktop_process_id, desktop_process_id) {
                return Err(OtherDesktopOwnsRuntime(format!(
                    "another Codex Desktop process owns the local Host Runtime (Shim PID {}, Desktop PID {})",
                    owner.process_id, owner.desktop_process_id,
                ))
                .into());
            }

            stop_owner(&owner, processes)?;
            remove_owner_if_matches(&mutation_lock, &directory, &owner)?;
        }
    }

    pub(crate) fn set_child_process_id(
        &mut self,
        child_process_id: u32,
    ) -> Result<(), Box<dyn Error>> {
        let mutation_lock = self
            .mutation_lock
            .as_ref()
            .ok_or("local Host Runtime child identity was already published")?;
        if read_owner(&self.directory).as_ref() != Some(&self.record) {
            return Err("local Host Runtime ownership changed before child startup".into());
        }
        let child_snapshot = process_snapshot(child_process_id)?;
        self.record.child_process_id = Some(child_process_id);
        self.record.child_process_started_at_micros = Some(child_snapshot.started_at_micros);
        self.write_record(mutation_lock)?;
        self.mutation_lock.take();
        Ok(())
    }

    fn write_record(&self, mutation_lock: &OwnerMutationLock) -> Result<(), Box<dyn Error>> {
        write_owner_record(mutation_lock, &self.directory, &self.record)?;
        Ok(())
    }
}

impl Drop for LocalRuntimeLease {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        if let Some(mutation_lock) = self.mutation_lock.take() {
            let _ = remove_owner_if_matches(&mutation_lock, &self.directory, &self.record);
            return;
        }
        // A replacement owns this lock while it waits for us to exit. Blocking here would make
        // its graceful handoff wait on our Drop while our Drop waits on the replacement.
        let Ok(Some(mutation_lock)) = OwnerMutationLock::try_acquire(&self.data_directory) else {
            return;
        };
        let _ = remove_owner_if_matches(&mutation_lock, &self.directory, &self.record);
    }
}

pub(crate) enum LocalRuntimeAdmission {
    Owner(LocalRuntimeLease),
    OfficialCli(String),
}

/// Admits this invocation as the local Host Runtime owner, or routes it to the official CLI.
///
/// Only Codex Desktop's main app-server may own the local Host Runtime. A caller that is
/// positively not Desktop, such as an auxiliary service whose Launcher metadata went stale,
/// must not fail when another live process already owns the Host state: it falls back to the
/// official CLI like any other Desktop helper. Desktop itself keeps the explicit failure.
pub(crate) fn admit_local_runtime(
    data_directory: &Path,
    desktop_caller: &crate::desktop_invocation::DesktopCaller,
    current_executable: &Path,
) -> Result<LocalRuntimeAdmission, Box<dyn Error>> {
    let host_node_name = configured_host_node_name();
    let processes = LeaseProcesses::new(current_executable, host_node_name.as_deref());
    let non_desktop_caller = desktop_caller.is_non_desktop();
    if non_desktop_caller && let Some(owner) = live_mapping_store_owner(data_directory, &processes)?
    {
        return Ok(LocalRuntimeAdmission::OfficialCli(format!(
            "Host Runtime PID {owner} already owns the Mapping Store"
        )));
    }
    match LocalRuntimeLease::acquire(data_directory, &processes) {
        Ok(lease) => Ok(LocalRuntimeAdmission::Owner(lease)),
        Err(error)
            if non_desktop_caller && error.downcast_ref::<OtherDesktopOwnsRuntime>().is_some() =>
        {
            Ok(LocalRuntimeAdmission::OfficialCli(error.to_string()))
        }
        Err(error) => Err(error),
    }
}

fn read_owner(directory: &Path) -> Option<OwnerRecord> {
    match read_stored_owner(directory)? {
        StoredOwnerRecord::Exact(owner) => Some(owner),
        StoredOwnerRecord::VersionOne(_) => None,
    }
}

fn read_stored_owner(directory: &Path) -> Option<StoredOwnerRecord> {
    fs::read_to_string(directory.join(OWNER_RECORD_NAME))
        .ok()
        .and_then(|value| OwnerRecord::decode(&value))
}

fn read_stored_owner_with_grace(
    directory: &Path,
) -> Result<Option<StoredOwnerRecord>, Box<dyn Error>> {
    let deadline = Instant::now() + OWNER_READ_GRACE;
    loop {
        if let Some(owner) = read_stored_owner(directory) {
            return Ok(Some(owner));
        }
        if Instant::now() >= deadline {
            return Ok(None);
        }
        thread::sleep(POLL_INTERVAL);
    }
}

fn remove_owner_if_matches(
    _mutation_lock: &OwnerMutationLock,
    directory: &Path,
    expected: &OwnerRecord,
) -> io::Result<()> {
    if read_stored_owner(directory).as_ref() == Some(&StoredOwnerRecord::Exact(expected.clone())) {
        fs::remove_dir_all(directory)?;
    }
    Ok(())
}

fn remove_stored_owner_if_matches(
    _mutation_lock: &OwnerMutationLock,
    directory: &Path,
    expected: &StoredOwnerRecord,
) -> io::Result<()> {
    if read_stored_owner(directory).as_ref() == Some(expected) {
        fs::remove_dir_all(directory)?;
    }
    Ok(())
}

fn write_owner_record(
    _mutation_lock: &OwnerMutationLock,
    directory: &Path,
    record: &OwnerRecord,
) -> io::Result<()> {
    let target = directory.join(OWNER_RECORD_NAME);
    let temporary = directory.join(format!("{OWNER_RECORD_NAME}.tmp-{}", record.process_id));
    fs::write(&temporary, record.encode())?;
    atomic_replace_file(&temporary, &target).map_err(|error| {
        let error = match error {
            PlatformError::Io(error) => error,
            PlatformError::NotFound(message) => io::Error::new(io::ErrorKind::NotFound, message),
            error => io::Error::other(error),
        };
        io::Error::new(
            error.kind(),
            format!(
                "publish local Host Runtime owner record {}: {error}",
                target.display()
            ),
        )
    })?;
    Ok(())
}

fn write_migrated_owner_record(
    mutation_lock: &OwnerMutationLock,
    directory: &Path,
    record: &OwnerRecord,
) -> Result<bool, Box<dyn Error>> {
    match write_owner_record(mutation_lock, directory, record) {
        Ok(()) => Ok(true),
        // A released v1 Shim does not use the mutation lock. Its Drop may remove the verified
        // directory between the equality check and publication; let acquisition observe again.
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn executable_file_name_matches(observed: &Path, expected: &Path) -> bool {
    let (Some(observed), Some(expected)) = (observed.file_name(), expected.file_name()) else {
        return false;
    };
    if observed == expected {
        return true;
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;

        observed.as_bytes().strip_suffix(b" (deleted)") == Some(expected.as_bytes())
    }
    #[cfg(not(target_os = "linux"))]
    false
}

#[cfg(target_os = "windows")]
fn ensure_no_live_version_one_child(
    _owner: &VersionOneOwnerRecord,
    _processes: &LeaseProcesses<'_>,
) -> Result<(), Box<dyn Error>> {
    // Released Windows Shims spawn the Host Runtime only after assigning it to their
    // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE Job. Once the Shim process is gone, that child cannot
    // legitimately remain alive; a live process at the PID-only v1 child ID is therefore PID
    // reuse. Never wait on or signal that unrelated process.
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn ensure_no_live_version_one_child(
    owner: &VersionOneOwnerRecord,
    processes: &LeaseProcesses<'_>,
) -> Result<(), Box<dyn Error>> {
    let Some(child_process_id) = owner.child_process_id else {
        return Ok(());
    };
    if processes
        .child(child_process_id, owner.process_id, None)?
        .is_some()
    {
        return Err(format!(
            "version-one local Host Runtime child PID {child_process_id} remains live without a verified Shim process instance; refusing unsafe takeover",
        )
        .into());
    }
    Ok(())
}

fn validate_version_one_shim_snapshot(
    owner: &VersionOneOwnerRecord,
    snapshot: &ProcessSnapshot,
    current_executable: &Path,
) -> Result<bool, Box<dyn Error>> {
    if !executable_file_name_matches(&snapshot.executable, current_executable) {
        return Ok(false);
    }
    if snapshot.parent_id != owner.desktop_process_id && snapshot.parent_id != 1 {
        return Err(format!(
            "live version-one local Host Runtime owner PID {} no longer belongs to its recorded Desktop PID {}; refusing unsafe takeover",
            owner.process_id, owner.desktop_process_id,
        )
        .into());
    }
    Ok(true)
}

fn stabilize_version_one_owner(
    directory: &Path,
    initial: &VersionOneOwnerRecord,
    processes: &LeaseProcesses<'_>,
) -> Result<Option<VersionOneMigrationCandidate>, Box<dyn Error>> {
    let Some(initial_snapshot) = processes.shim(initial.process_id, None)? else {
        ensure_no_live_version_one_child(initial, processes)?;
        return Ok(None);
    };
    if !validate_version_one_shim_snapshot(initial, &initial_snapshot, processes.shim_executable)? {
        ensure_no_live_version_one_child(initial, processes)?;
        return Ok(None);
    }
    if initial.child_process_id.is_some() {
        return Ok(Some(VersionOneMigrationCandidate {
            record: initial.clone(),
            shim_snapshot: initial_snapshot,
        }));
    }

    // Released Shims publish an empty owner record, spawn the child, and then replace the record
    // without taking OWNER_LOCK_NAME. Do not overwrite that startup write with a child-less exact
    // record. Pin the live Shim instance before waiting and keep validating that exact PID/start
    // identity until its final publication, or fail closed while the released owner remains live.
    let deadline = Instant::now() + VERSION_ONE_STARTUP_GRACE;
    loop {
        let Some(StoredOwnerRecord::VersionOne(current)) = read_stored_owner(directory) else {
            return Ok(None);
        };
        if current.process_id != initial.process_id
            || current.desktop_process_id != initial.desktop_process_id
        {
            return Ok(None);
        }
        let Some(shim_snapshot) = processes.shim(
            initial_snapshot.id,
            Some(initial_snapshot.started_at_micros),
        )?
        else {
            ensure_no_live_version_one_child(&current, processes)?;
            return Ok(None);
        };
        if !validate_version_one_shim_snapshot(&current, &shim_snapshot, processes.shim_executable)?
        {
            ensure_no_live_version_one_child(&current, processes)?;
            return Ok(None);
        }
        if current.child_process_id.is_some() {
            return Ok(Some(VersionOneMigrationCandidate {
                record: current,
                shim_snapshot,
            }));
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "live version-one local Host Runtime owner PID {} did not publish its child process identity; refusing unsafe takeover",
                initial.process_id,
            )
            .into());
        }
        thread::sleep(POLL_INTERVAL);
    }
}

fn migrate_version_one_owner(
    mutation_lock: &OwnerMutationLock,
    directory: &Path,
    legacy: &VersionOneOwnerRecord,
    processes: &LeaseProcesses<'_>,
) -> Result<Option<OwnerRecord>, Box<dyn Error>> {
    let Some(candidate) = stabilize_version_one_owner(directory, legacy, processes)? else {
        return Ok(None);
    };
    let legacy = candidate.record;
    // v1 cannot itself distinguish PID reuse. While the mutation is serialized, validate the
    // live Shim and its lineage before waiting, snapshot the recorded child while its lineage is
    // still provable, and publish both exact instances before sending any signal. Once captured,
    // the child snapshot remains authoritative if the Shim exits and the child is reparented.
    let child_snapshot = match legacy.child_process_id {
        Some(pid) => processes.child(pid, legacy.process_id, None)?,
        None => None,
    };
    if let Some(child) = &child_snapshot
        && child.parent_id != legacy.process_id
    {
        return Err(format!(
            "live version-one local Host Runtime child PID {} no longer belongs to Shim PID {}; refusing unsafe takeover",
            child.id, legacy.process_id,
        )
        .into());
    }
    let migrated =
        migrated_owner_record(&legacy, &candidate.shim_snapshot, child_snapshot.as_ref());

    let expected = StoredOwnerRecord::VersionOne(legacy.clone());
    if read_stored_owner(directory).as_ref() != Some(&expected) {
        return Ok(None);
    }
    if !write_migrated_owner_record(mutation_lock, directory, &migrated)? {
        return Ok(None);
    }
    Ok(Some(migrated))
}

fn migrated_owner_record(
    legacy: &VersionOneOwnerRecord,
    shim_snapshot: &ProcessSnapshot,
    child_snapshot: Option<&ProcessSnapshot>,
) -> OwnerRecord {
    OwnerRecord {
        process_id: legacy.process_id,
        process_started_at_micros: shim_snapshot.started_at_micros,
        desktop_process_id: shim_snapshot.parent_id,
        child_process_id: child_snapshot.as_ref().map(|snapshot| snapshot.id),
        child_process_started_at_micros: child_snapshot
            .as_ref()
            .map(|snapshot| snapshot.started_at_micros),
    }
}

fn owner_shim_state(
    owner: &OwnerRecord,
    processes: &LeaseProcesses<'_>,
) -> Result<OwnerShimState, Box<dyn Error>> {
    let Some(owner_snapshot) = recorded_shim(owner, processes)? else {
        return Ok(OwnerShimState::Absent);
    };
    // npm upgrades and candidate packages can move the same Shim to another absolute path.
    // PID plus start time is the process-instance identity. The basename additionally rejects a
    // corrupt lease without making an in-place npm upgrade impossible.
    Ok(
        if executable_file_name_matches(&owner_snapshot.executable, processes.shim_executable) {
            OwnerShimState::Valid
        } else {
            OwnerShimState::MismatchedExecutable
        },
    )
}

fn mapping_store_lock_path(data_directory: &Path) -> PathBuf {
    MAPPING_STORE_LOCK_PATH
        .iter()
        .fold(data_directory.to_path_buf(), |path, segment| {
            path.join(segment)
        })
}

/// Returns the live Host Runtime process recorded in the Mapping Store lock, if any.
///
/// Missing lock records and absent or non-Node processes cannot identify a live owner.
/// On macOS a readable start identity also excludes a reused PID, with Mapping Store's
/// five-second tolerance. Missing or unparseable start identities retain legacy behavior.
fn live_mapping_store_owner(
    data_directory: &Path,
    processes: &LeaseProcesses<'_>,
) -> Result<Option<u32>, Box<dyn Error>> {
    let Ok(contents) = fs::read_to_string(mapping_store_lock_path(data_directory)) else {
        return Ok(None);
    };
    let Some(process_id) = mapping_store_lock_process_id(&contents) else {
        return Ok(None);
    };
    if process_id == process::id() {
        return Ok(None);
    }
    Ok(processes
        .mapping_store(process_id)?
        .filter(|snapshot| {
            #[cfg(target_os = "macos")]
            if let Some(started_at) = mapping_store_lock_started_at_micros(&contents)
                && snapshot.started_at_micros.abs_diff(started_at) > 5_000_000
            {
                return false;
            }
            snapshot
                .executable
                .file_name()
                .is_some_and(|name| is_node_executable_name(&name.to_string_lossy()))
        })
        .map(|snapshot| snapshot.id))
}

fn retire_legacy_mapping_store_owner(
    data_directory: &Path,
    current_desktop_process_id: u32,
    processes: &LeaseProcesses<'_>,
) -> Result<(), Box<dyn Error>> {
    let lock_path = mapping_store_lock_path(data_directory);
    let Some(runtime_process_id) = legacy_lock_process_id(&lock_path) else {
        return Ok(());
    };
    let Some(runtime_snapshot) = processes.mapping_store(runtime_process_id)? else {
        return Ok(());
    };
    if !runtime_snapshot
        .executable
        .file_name()
        .is_some_and(|name| is_node_executable_name(&name.to_string_lossy()))
    {
        return Ok(());
    }

    let shim_process_id = runtime_snapshot.parent_id;
    let Some(shim_snapshot) = processes.shim(shim_process_id, None)? else {
        return Ok(());
    };
    if !executable_file_name_matches(&shim_snapshot.executable, processes.shim_executable) {
        return Ok(());
    }
    let legacy_desktop_process_id = shim_snapshot.parent_id;
    if is_live_other_desktop(legacy_desktop_process_id, current_desktop_process_id) {
        return Err(OtherDesktopOwnsRuntime(format!(
            "another Codex Desktop process owns the legacy local Host Runtime (Shim PID {shim_process_id}, Desktop PID {legacy_desktop_process_id})",
        ))
        .into());
    }

    let legacy_owner = OwnerRecord {
        process_id: shim_process_id,
        process_started_at_micros: shim_snapshot.started_at_micros,
        desktop_process_id: legacy_desktop_process_id,
        child_process_id: Some(runtime_process_id),
        child_process_started_at_micros: Some(runtime_snapshot.started_at_micros),
    };
    eprintln!(
        "codexhost shim: retiring legacy local Host Runtime owned by Shim PID {shim_process_id}"
    );
    stop_owner(&legacy_owner, &processes.with_mapping_store_node())
}

fn is_live_other_desktop(process_id: u32, current_desktop_process_id: u32) -> bool {
    if process_id == current_desktop_process_id {
        return false;
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if process_id == 1 {
        // A surviving legacy Shim is reparented to launchd/systemd after its Desktop exits.
        // PID 1 is not another Codex Desktop.
        return false;
    }
    // Refuse takeover whenever the recorded/observed parent is still alive. Executable-name
    // matching is not sufficient: another Desktop channel or build may use a different basename.
    process_exists(process_id)
}

// Node writes processStartedAt with Date.toISOString(): UTC with millisecond precision.
// Other formats cannot disprove a live owner. Linux snapshots use monotonic, not epoch time.
#[cfg(target_os = "macos")]
fn mapping_store_lock_started_at_micros(contents: &str) -> Option<u64> {
    let value = contents
        .split_once("\"processStartedAt\"")?
        .1
        .trim_start()
        .strip_prefix(':')?
        .trim_start()
        .strip_prefix('"')?
        .split_once('"')?
        .0;
    if value.len() != 24
        || !value.bytes().enumerate().all(|(index, byte)| match index {
            4 | 7 => byte == b'-',
            10 => byte == b'T',
            13 | 16 => byte == b':',
            19 => byte == b'.',
            23 => byte == b'Z',
            _ => byte.is_ascii_digit(),
        })
    {
        return None;
    }
    let number = |start, end| value.get(start..end)?.parse::<u64>().ok();
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    let leap = u64::from(year % 4 == 0 && (year % 100 != 0 || year % 400 == 0));
    let month_days = [31, 28 + leap, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if year < 1970 || !(1..=12).contains(&month) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    if day == 0 || day > month_days[(month - 1) as usize] {
        return None;
    }
    let days_through_year = |year: u64| 365 * year + year / 4 - year / 100 + year / 400;
    let days = days_through_year(year - 1) - days_through_year(1969)
        + month_days[..(month - 1) as usize].iter().sum::<u64>()
        + day
        - 1;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1_000_000 + number(20, 23)? * 1_000)
}

fn legacy_lock_process_id(path: &Path) -> Option<u32> {
    mapping_store_lock_process_id(&fs::read_to_string(path).ok()?)
}

fn mapping_store_lock_process_id(contents: &str) -> Option<u32> {
    let after_key = contents.split_once("\"pid\"")?.1;
    let after_colon = after_key.split_once(':')?.1.trim_start();
    let digits = after_colon
        .chars()
        .take_while(char::is_ascii_digit)
        .collect::<String>();
    (!digits.is_empty()).then(|| digits.parse().ok()).flatten()
}

fn is_node_executable_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(MAPPING_STORE_NODE_STEM) || name.eq_ignore_ascii_case("node.exe")
}

fn recorded_shim(
    owner: &OwnerRecord,
    processes: &LeaseProcesses<'_>,
) -> Result<Option<ProcessSnapshot>, Box<dyn Error>> {
    processes.shim(owner.process_id, Some(owner.process_started_at_micros))
}

fn recorded_child(
    owner: &OwnerRecord,
    processes: &LeaseProcesses<'_>,
) -> Result<Option<ProcessSnapshot>, Box<dyn Error>> {
    match owner
        .child_process_id
        .zip(owner.child_process_started_at_micros)
    {
        Some((pid, started_at)) => processes.child(pid, owner.process_id, Some(started_at)),
        None => Ok(None),
    }
}

fn stop_owner(owner: &OwnerRecord, processes: &LeaseProcesses<'_>) -> Result<(), Box<dyn Error>> {
    // Do not start the Windows handoff if the recorded child may still be live but cannot be
    // inspected. Terminating its Shim also closes the Job that supervises the child.
    #[cfg(target_os = "windows")]
    let _ = recorded_child(owner, processes)?;
    if let Some(snapshot) = recorded_shim(owner, processes)? {
        (processes.terminate_instance)(&snapshot, false)?;
    }
    if wait_for_owner_exit(owner, processes, HANDOFF_GRACE)? {
        return Ok(());
    }
    terminate_recorded_child(owner, processes)?;
    if let Some(snapshot) = recorded_shim(owner, processes)? {
        (processes.terminate_instance)(&snapshot, true)?;
    }
    if wait_for_owner_exit(owner, processes, FORCE_GRACE)? {
        return Ok(());
    }
    Err(format!(
        "previous local Host Runtime did not exit (Shim PID {}, child PID {:?})",
        owner.process_id, owner.child_process_id,
    )
    .into())
}

fn stop_orphaned_owner_child(
    owner: &OwnerRecord,
    processes: &LeaseProcesses<'_>,
) -> Result<(), Box<dyn Error>> {
    terminate_recorded_child(owner, processes)?;
    if wait_for_owner_exit(owner, processes, FORCE_GRACE)? {
        return Ok(());
    }
    Err(format!(
        "orphaned local Host Runtime child did not exit (former Shim PID {}, child PID {:?})",
        owner.process_id, owner.child_process_id,
    )
    .into())
}

fn terminate_recorded_child(
    owner: &OwnerRecord,
    processes: &LeaseProcesses<'_>,
) -> Result<(), Box<dyn Error>> {
    if let Some(snapshot) = recorded_child(owner, processes)? {
        (processes.terminate_group)(&snapshot, true)?;
    }
    Ok(())
}

fn wait_for_owner_exit(
    owner: &OwnerRecord,
    processes: &LeaseProcesses<'_>,
    timeout: Duration,
) -> Result<bool, Box<dyn Error>> {
    let deadline = Instant::now() + timeout;
    loop {
        let owner_alive = recorded_shim(owner, processes)?.is_some();
        let child_alive = recorded_child(owner, processes)?.is_some();
        if !owner_alive && !child_alive {
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(test)]
#[path = "local_runtime_lease_pid_reuse_tests.rs"]
mod pid_reuse_tests;

// Separate Windows handles and Linux open file descriptions contend even within one process, so
// this focused unit test covers both platforms. Each boundary observation uses a freshly opened
// contender, matching separate replacement processes and avoiding reuse of a failed flock attempt.
// macOS treats these flock acquisitions as process-scoped;
// `replacement_waits_for_the_local_runtime_owner_mutation_lock` provides the cross-process
// integration coverage there.
#[cfg(test)]
mod tests {
    use std::env;

    use super::*;

    fn decode_released_version_one_owner(value: &str) -> Option<VersionOneOwnerRecord> {
        let field = |name: &str| {
            value
                .lines()
                .find_map(|line| line.strip_prefix(&format!("{name}=")))
        };
        if field("version")? != "1" {
            return None;
        }
        Some(VersionOneOwnerRecord {
            process_id: field("process_id")?.parse().ok()?,
            desktop_process_id: field("desktop_process_id")?.parse().ok()?,
            child_process_id: field("child_process_id").and_then(|value| value.parse().ok()),
        })
    }

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    fn contender_can_acquire(data_directory: &Path) -> bool {
        let contender = OwnerMutationLock::open(data_directory).expect("open contender owner lock");
        let acquired = contender.try_lock_exclusive().is_ok();
        if acquired {
            FileExt::unlock(&contender).expect("release contender owner lock");
        }
        acquired
    }

    pub(super) fn temporary_data_directory() -> PathBuf {
        static NEXT_DIRECTORY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let sequence = NEXT_DIRECTORY.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        env::temp_dir().join(format!(
            "codexhost-local-runtime-lease-{}-{sequence}",
            process::id()
        ))
    }

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    #[test]
    fn holds_the_mutation_lock_until_child_identity_is_published() {
        let data_directory = temporary_data_directory();
        let executable = env::current_exe().expect("resolve current executable");
        let processes = LeaseProcesses::new(&executable, None);
        let mut lease =
            LocalRuntimeLease::acquire(&data_directory, &processes).expect("acquire owner lease");
        let contender_acquired_before_publish = contender_can_acquire(&data_directory);

        lease
            .set_child_process_id(process::id())
            .expect("publish child identity");
        let contender_acquired_after_publish = contender_can_acquire(&data_directory);

        drop(lease);
        fs::remove_dir_all(&data_directory).expect("remove owner lease fixture");

        assert!(
            !contender_acquired_before_publish,
            "a contender acquired ownership before the child identity was published"
        );
        assert!(
            contender_acquired_after_publish,
            "ownership mutation lock remained held after child identity publication"
        );
    }

    #[test]
    fn exact_owner_records_remain_readable_by_released_version_one_shims() {
        let record = OwnerRecord {
            process_id: 101,
            process_started_at_micros: 202,
            desktop_process_id: 303,
            child_process_id: Some(404),
            child_process_started_at_micros: Some(505),
        };

        let decoded = decode_released_version_one_owner(&record.encode())
            .expect("released v1 Shim should accept an exact owner record");

        assert_eq!(
            decoded,
            VersionOneOwnerRecord {
                process_id: record.process_id,
                desktop_process_id: record.desktop_process_id,
                child_process_id: record.child_process_id,
            }
        );
    }

    #[test]
    fn migrated_owner_records_preserve_observed_reparenting() {
        let legacy = VersionOneOwnerRecord {
            process_id: 101,
            desktop_process_id: 303,
            child_process_id: None,
        };
        let shim_snapshot = ProcessSnapshot {
            id: legacy.process_id,
            parent_id: 1,
            process_group_id: legacy.process_id,
            executable: PathBuf::from("codexhost-shim"),
            started_at_micros: 202,
        };

        let migrated = migrated_owner_record(&legacy, &shim_snapshot, None);

        assert_eq!(migrated.desktop_process_id, 1);
    }

    #[test]
    fn a_missing_owner_directory_retries_version_one_migration() {
        let data_directory = temporary_data_directory();
        fs::create_dir(&data_directory).expect("create owner lock fixture");
        let mutation_lock =
            OwnerMutationLock::acquire(&data_directory).expect("acquire owner mutation lock");
        let missing_owner_directory = data_directory.join(OWNER_DIRECTORY_NAME);
        let migrated = OwnerRecord {
            process_id: 101,
            process_started_at_micros: 202,
            desktop_process_id: 303,
            child_process_id: Some(404),
            child_process_started_at_micros: Some(505),
        };

        let result =
            write_migrated_owner_record(&mutation_lock, &missing_owner_directory, &migrated);

        drop(mutation_lock);
        fs::remove_dir_all(&data_directory).expect("remove owner lock fixture");
        assert!(!result.expect("missing owner directory should request another acquisition pass"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn matches_an_unlinked_linux_shim_executable() {
        assert!(executable_file_name_matches(
            Path::new("/tmp/codexhost-shim (deleted)"),
            Path::new("/opt/codexhost-shim"),
        ));
        assert!(!executable_file_name_matches(
            Path::new("/tmp/not-codexhost-shim (deleted)"),
            Path::new("/opt/codexhost-shim"),
        ));
    }
}
