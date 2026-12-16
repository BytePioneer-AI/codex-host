use std::env;

use codexhost_platform::ProcessIdentityExpectation;

use super::*;
use crate::process_identity::ObserveProcess;

const OLD_SHIM_PID: u32 = u32::MAX;
const OLD_HOST_PID: u32 = u32::MAX - 1;
const HOST_IMAGE: &str = "custom-node.exe";

fn assert_takeover(observe: ObserveProcess, should_take_over: bool) {
    let data_directory = super::tests::temporary_data_directory();
    let directory = data_directory.join(OWNER_DIRECTORY_NAME);
    fs::create_dir_all(&directory).unwrap();
    let owner_path = directory.join(OWNER_RECORD_NAME);
    let stale = OwnerRecord {
        process_id: OLD_SHIM_PID,
        process_started_at_micros: 100,
        desktop_process_id: process::id(),
        child_process_id: Some(OLD_HOST_PID),
        child_process_started_at_micros: Some(200),
    };
    fs::write(&owner_path, stale.encode()).unwrap();
    let shim = env::current_exe().unwrap();
    let processes = LeaseProcesses::with_process_observer(&shim, HOST_IMAGE, observe, |_, _| {
        panic!("an inaccessible process must never receive a termination signal")
    });

    let lease = LocalRuntimeLease::acquire(&data_directory, &processes);
    if should_take_over {
        let lease = lease.expect("a disproved child identity must not block takeover");
        let published = read_owner(&directory).expect("replacement owner record");
        assert_eq!(published.process_id, process::id());
        assert_eq!(published.child_process_id, None);
        drop(lease);
    } else {
        let Err(error) = lease else {
            panic!("an unconfirmed child identity must block takeover");
        };
        assert!(matches!(
            error.downcast_ref::<PlatformError>(),
            Some(PlatformError::ProcessInspection { process_id: OLD_HOST_PID, source, .. })
                if source.kind() == io::ErrorKind::PermissionDenied
        ));
        assert_eq!(fs::read_to_string(&owner_path).unwrap(), stale.encode());
    }
    fs::remove_dir_all(data_directory).unwrap();
}

fn observe_inaccessible_child(
    pid: u32,
    expected: ProcessIdentityExpectation<'_>,
    started_at: Option<u64>,
    observed_image: Option<&str>,
) -> Result<Option<ProcessSnapshot>, PlatformError> {
    match pid {
        OLD_SHIM_PID => Ok(None),
        OLD_HOST_PID => {
            assert_eq!(started_at, Some(200));
            // Model the platform contract for an access-denied PID. The platform tests cover
            // applying it to raw Toolhelp and OpenProcess results.
            assert_eq!(expected.parent_id, Some(OLD_SHIM_PID));
            assert_eq!(expected.executable_name, Some(HOST_IMAGE));
            if observed_image == Some("svchost.exe") {
                Ok(None)
            } else {
                Err(PlatformError::ProcessInspection {
                    process_id: pid,
                    operation: "read start time",
                    source: io::Error::from(io::ErrorKind::PermissionDenied),
                })
            }
        }
        _ => panic!("unexpected recorded process PID {pid}"),
    }
}

#[test]
fn replaces_stale_owner_when_toolhelp_disproves_inaccessible_child() {
    assert_takeover(
        |pid, expected, started_at| {
            observe_inaccessible_child(pid, expected, started_at, Some("svchost.exe"))
        },
        true,
    );
}

#[test]
fn preserves_stale_owner_when_inaccessible_child_cannot_be_ruled_out() {
    assert_takeover(
        |pid, expected, started_at| {
            observe_inaccessible_child(pid, expected, started_at, Some(HOST_IMAGE))
        },
        false,
    );
    assert_takeover(
        |pid, expected, started_at| observe_inaccessible_child(pid, expected, started_at, None),
        false,
    );
}
