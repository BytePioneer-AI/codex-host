use super::{process_identity, process_instance};

#[test]
fn process_instance_rejects_a_different_start_time() {
    let live = process_identity(std::process::id()).unwrap();
    assert_eq!(live.id, std::process::id());
    assert!(process_instance(live.id, live.started_at_micros).is_some());
    assert!(process_instance(live.id, live.started_at_micros + 1).is_none());
}

#[cfg(target_os = "macos")]
#[test]
fn observation_distinguishes_absent_invalid_and_live_pids() {
    use super::observe_process_identity;
    assert!(observe_process_identity(i32::MAX as u32).unwrap().is_none());
    assert!(observe_process_identity(0).is_err());
    let own = std::process::id();
    assert_eq!(observe_process_identity(own).unwrap().unwrap().id, own);
}

#[cfg(target_os = "linux")]
#[test]
fn an_unreaped_exited_process_is_not_a_running_instance() {
    use std::process::Command;
    use std::time::{Duration, Instant};
    use std::{fs, thread};

    let mut child = Command::new("/bin/sleep").arg("0.1").spawn().unwrap();
    let result = std::panic::catch_unwind(|| {
        let live = process_identity(child.id()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let stat = fs::read_to_string(format!("/proc/{}/stat", live.id)).unwrap();
            if stat[stat.rfind(')').unwrap() + 2..].starts_with("Z ") {
                break;
            }
            assert!(Instant::now() < deadline, "fixture did not exit");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(process_instance(live.id, live.started_at_micros).is_none());
    });
    let _ = child.kill();
    child.wait().unwrap();
    result.unwrap();
}

#[cfg(target_os = "macos")]
#[test]
fn observation_treats_an_unreaped_exited_child_as_absent() {
    use nix::libc::timespec;
    use nix::sys::event::{EvFlags, EventFilter, FilterFlag, KEvent, Kqueue};
    use nix::{
        sys::signal::{Signal, kill},
        unistd::Pid,
    };
    use std::process::Command;
    use std::time::{Duration, Instant};

    let mut child = Command::new("/bin/sleep").arg("30").spawn().unwrap();
    let child_id = child.id();
    let pid = Pid::from_raw(child_id as i32);
    let result = std::panic::catch_unwind(|| {
        let queue = Kqueue::new().unwrap();
        let watch = KEvent::new(
            child_id as usize,
            EventFilter::EVFILT_PROC,
            EvFlags::EV_ADD | EvFlags::EV_ONESHOT,
            FilterFlag::NOTE_EXIT,
            0,
            0,
        );
        queue.kevent(&[watch], &mut [], None).unwrap();
        kill(pid, Signal::SIGKILL).unwrap();
        let mut events = [watch];
        assert_eq!(
            queue
                .kevent(
                    &[],
                    &mut events,
                    Some(timespec {
                        tv_sec: 5,
                        tv_nsec: 0
                    })
                )
                .unwrap(),
            1,
            "fixture did not exit",
        );
        assert!(events[0].fflags().contains(FilterFlag::NOTE_EXIT));
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            assert!(kill(pid, None).is_ok());
            if super::observe_process_identity(child_id).unwrap().is_none() {
                break;
            }
            assert!(Instant::now() < deadline, "fixture remained observable");
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    let _ = child.kill();
    child.wait().unwrap();
    result.unwrap();
}

#[test]
fn windows_access_denied_treats_proven_reused_pid_as_absent_but_keeps_matching_process_unconfirmed()
{
    use std::collections::VecDeque;
    use std::io;

    use super::{
        ProcessIdentityExpectation, observe_expected_process_identity_with,
        windows_executable_name_matches,
    };
    use crate::PlatformError;

    let access_denied = |pid| PlatformError::ProcessInspection {
        process_id: pid,
        operation: "read start time",
        source: io::Error::from_raw_os_error(5),
    };
    let web_expected = ProcessIdentityExpectation {
        parent_id: Some(1200),
        executable_name: Some("node.exe"),
    };

    // Recycled PID owned by a protected system process (different parent & image).
    let mut waits = 0;
    let observed = observe_expected_process_identity_with(
        4896,
        web_expected,
        5,
        |_| Ok(Some((716, "MsMpEng.exe".into()))),
        |pid| Err(access_denied(pid)),
        |_| false,
        || waits += 1,
    )
    .expect("protected process reusing stale Web PID must be recognized as replaced");
    assert_eq!(observed, None);
    assert_eq!(waits, 0);

    // Double-PID-reuse coincidence (same parent PID, different image name).
    let observed = observe_expected_process_identity_with(
        4896,
        web_expected,
        5,
        |_| Ok(Some((1200, "svchost.exe".into()))),
        |pid| Err(access_denied(pid)),
        |_| false,
        || panic!("proven image mismatch must not retry"),
    )
    .expect("mismatched image name must prove PID reuse");
    assert_eq!(observed, None);

    // Live elevated Web child (both parent PID and image name still match): must fail closed.
    let mut waits = 0;
    let error = observe_expected_process_identity_with(
        4896,
        web_expected,
        3,
        |_| Ok(Some((1200, "NODE.EXE".into()))),
        |pid| Err(access_denied(pid)),
        |_| false,
        || waits += 1,
    )
    .expect_err("matching inaccessible Web child must stay unconfirmed");
    assert!(matches!(
        error,
        PlatformError::ProcessInspection {
            process_id: 4896,
            operation: "read start time",
            ref source,
        } if source.raw_os_error() == Some(5)
    ));
    assert_eq!(waits, 2);

    // Transient access denial while our own process exits resolves once the PID disappears.
    let mut entries = VecDeque::from([Some((1200, "node.exe".into())), None]);
    let mut waits = 0;
    let observed = observe_expected_process_identity_with(
        4896,
        web_expected,
        3,
        |_| Ok(entries.pop_front().flatten()),
        |pid| Err(access_denied(pid)),
        |_| false,
        || waits += 1,
    )
    .expect("transient access denial during exit must resolve to absent");
    assert_eq!(observed, None);
    assert_eq!(waits, 1);

    // Supervisor PID reused by a protected system service vs. live elevated supervisor.
    let supervisor_expected = ProcessIdentityExpectation {
        parent_id: None,
        executable_name: Some("codexhost.exe"),
    };
    let observed = observe_expected_process_identity_with(
        1200,
        supervisor_expected,
        3,
        |_| Ok(Some((716, "svchost.exe".into()))),
        |pid| Err(access_denied(pid)),
        |_| false,
        || panic!("proven supervisor image mismatch must not retry"),
    )
    .expect("system service reusing supervisor PID must be recognized as replaced");
    assert_eq!(observed, None);

    assert!(
        observe_expected_process_identity_with(
            1200,
            supervisor_expected,
            2,
            |_| Ok(Some((900, "codexhost.exe".into()))),
            |pid| Err(access_denied(pid)),
            |_| false,
            || {},
        )
        .is_err(),
        "matching inaccessible supervisor must stay unconfirmed"
    );

    // Executable name matching handles case-insensitivity, optional .exe suffix, and UTF-8.
    assert!(windows_executable_name_matches("NODE.EXE", "node"));
    assert!(windows_executable_name_matches("node.exe", "node.exe"));
    assert!(windows_executable_name_matches("程序.exe", "程序"));
    assert!(!windows_executable_name_matches("svchost.exe", "node.exe"));
    assert!(!windows_executable_name_matches("程序", "node"));
}
