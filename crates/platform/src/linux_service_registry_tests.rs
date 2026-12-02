use super::*;
use nix::unistd::mkdtemp;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        for root in [std::env::temp_dir(), PathBuf::from("/dev/shm")] {
            let template = root.join("codexhost-linux-registry-XXXXXX");
            if let Ok(path) = mkdtemp(&template) {
                let result = Self(path);
                if local_locks(&open_directory(&result.0).unwrap()).unwrap() {
                    return result;
                }
            }
        }
        panic!("registry tests require a directory with Linux directory locking");
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn evidence(scan: LinuxRegistrationScan) -> Vec<(u32, u64, u64)> {
    assert!(scan.uses_directory_lock());
    let mut records = Vec::new();
    scan.finish_with_evidence(|pid, start, inode| records.push((pid, start, inode)))
        .unwrap();
    records
}

#[test]
fn dropping_a_live_registration_preserves_only_overlapping_scan_evidence() {
    let dir = TestDirectory::new();
    let live = crate::process_snapshot(std::process::id()).unwrap();
    let first = LinuxRegistrationScan::begin_at(&dir.0).unwrap();
    let registration = register(live.clone(), &dir.0).unwrap();
    let path = registration.file.clone();
    let inode = registration
        .stat
        .as_ref()
        .unwrap()
        .metadata()
        .unwrap()
        .ino();
    let second = LinuxRegistrationScan::begin_at(&dir.0).unwrap();
    drop(registration);

    // A scan begun after Drop must ignore the record even during contention.
    assert!(evidence(LinuxRegistrationScan::begin_at(&dir.0).unwrap()).is_empty());
    assert!(path.exists());
    let expected = [(live.id, live.started_at_micros, inode)];
    assert_eq!(evidence(first), expected);
    assert!(path.exists());
    assert_eq!(evidence(second), expected);
    assert!(!path.exists());
    assert!(crate::process_snapshot(live.id).is_ok());
    assert!(evidence(LinuxRegistrationScan::begin_at(&dir.0).unwrap()).is_empty());
}

#[test]
fn retired_registration_is_ignored_after_a_scan_is_abandoned() {
    let dir = TestDirectory::new();
    let live = crate::process_snapshot(std::process::id()).unwrap();
    let registration = register(live, &dir.0).unwrap();
    let path = registration.file.clone();
    let abandoned = LinuxRegistrationScan::begin_at(&dir.0).unwrap();
    drop(registration);
    drop(abandoned);
    assert!(evidence(LinuxRegistrationScan::begin_at(&dir.0).unwrap()).is_empty());
    assert!(!path.exists());
}

#[test]
fn evidence_visits_current_and_legacy_records_for_the_same_instance() {
    let dir = TestDirectory::new();
    let live = crate::process_snapshot(std::process::id()).unwrap();
    let current = register(live.clone(), &dir.0).unwrap();
    let _legacy = crate::independent_service::register_legacy(live.clone(), &dir.0).unwrap();
    fs::set_permissions(&current.file, fs::Permissions::from_mode(0o400)).unwrap();
    let inode = current.stat.as_ref().unwrap().metadata().unwrap().ino();
    let expected = (live.id, live.started_at_micros, inode);
    assert_eq!(
        evidence(LinuxRegistrationScan::begin_at(&dir.0).unwrap()),
        [expected, expected]
    );
    assert_eq!(
        LinuxRegistrationScan::begin_at(&dir.0)
            .unwrap()
            .finish(|_, _, _| true)
            .unwrap(),
        [live.id]
    );
    let scan = LinuxRegistrationScan::begin_at(&dir.0).unwrap();
    let path = current.file.clone();
    drop(current);
    assert_eq!(
        evidence(LinuxRegistrationScan::begin_at(&dir.0).unwrap()),
        [expected]
    );
    assert_eq!(evidence(scan), [expected, expected]);
    assert!(!path.exists());
}

#[test]
fn only_exclusive_cleanup_removes_unpublished_current_records() {
    let dir = TestDirectory::new();
    let writer = open_directory(&dir.0).unwrap();
    writer.lock_shared().unwrap();
    let make_unpublished = |name: &str| {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o000)
            .open(dir.0.join(name))
            .unwrap()
    };
    let abandoned = dir.0.join("1-2-3.json");
    drop(make_unpublished("1-2-3.json"));
    drop(make_unpublished("1-2.json"));
    drop(make_unpublished("1-2-03.json"));

    let live = crate::process_snapshot(std::process::id()).unwrap();
    let stat = File::open("/proc/self/stat").unwrap();
    let inode = stat.metadata().unwrap().ino();
    let name = format!("{}-{}-{inode}.json", live.id, live.started_at_micros);
    let mut pending = make_unpublished(&name);
    pending
        .write_all(
            &serde_json::to_vec(&Record {
                pid: live.id,
                started_at_micros: live.started_at_micros,
                executable: live.executable,
                stat_inode: Some(inode),
            })
            .unwrap(),
        )
        .unwrap();
    assert!(evidence(LinuxRegistrationScan::begin_at(&dir.0).unwrap()).is_empty());
    assert!(abandoned.exists());
    assert!(dir.0.join(&name).exists());

    let scan = LinuxRegistrationScan::begin_at(&dir.0).unwrap();
    pending.sync_all().unwrap();
    pending
        .set_permissions(fs::Permissions::from_mode(PUBLISHED_MODE.bits()))
        .unwrap();
    drop(writer);
    assert_eq!(evidence(scan), [(live.id, live.started_at_micros, inode)]);
    assert!(dir.0.join(name).exists());
    assert!(!abandoned.exists());
    assert!(dir.0.join("1-2.json").exists());
    assert!(dir.0.join("1-2-03.json").exists());
}
