//! Inexpensive hints for refreshing a Linux supervisor's ownership ledger.
//! Forks, including unrelated forks, request a full scan. pidfds report exits
//! of known members. Neither hint assigns ownership; the observer does that.

use std::fs::File;
use std::io::{BufRead, BufReader};
use std::os::fd::{AsFd, OwnedFd};
use std::time::{Duration, Instant};

use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
use rustix::process::{Pid, PidfdFlags, pidfd_open};

use super::{PlatformError, ProcessSnapshot};

const FALLBACK_SCAN_INTERVAL: Duration = Duration::from_secs(2);
pub(super) const MAX_PIDFDS: usize = 128;
// A scan can hold the service registry directory, a directory iterator and one file.
const SCAN_FDS: usize = 3;

pub(super) struct ProcessEvents {
    watches: Option<ProcessWatches>,
    last_total_forks: Option<u64>,
    scanned_at: Option<Instant>,
}

#[derive(Default)]
struct ProcessWatches {
    pidfds: Vec<(u32, u64, OwnedFd)>,
    scan_reserve: Vec<File>,
}

pub(super) fn reserve_scan_fds() -> std::io::Result<Vec<File>> {
    (0..SCAN_FDS).map(|_| File::open("/proc")).collect()
}

fn parse_total_forks_from_reader(mut reader: impl BufRead) -> Option<u64> {
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }
        if let Some(count) = line.strip_prefix("processes ") {
            return count.trim().parse().ok();
        }
    }
}

pub(super) fn read_total_forks() -> Result<u64, PlatformError> {
    let reader = BufReader::with_capacity(4096, File::open("/proc/stat")?);
    parse_total_forks_from_reader(reader)
        .ok_or_else(|| PlatformError::Invalid("/proc/stat fork counter is unavailable".into()))
}

impl ProcessEvents {
    pub(super) fn new() -> Result<Self, PlatformError> {
        read_total_forks()?;
        Ok(Self {
            watches: None,
            last_total_forks: None,
            scanned_at: None,
        })
    }

    pub(super) fn release_watches(&mut self) -> bool {
        self.watches
            .take()
            .is_some_and(|watches| !watches.pidfds.is_empty())
    }

    pub(super) fn scan_due(
        &self,
        now: Instant,
        read_forks: impl FnOnce() -> Result<u64, PlatformError>,
    ) -> Result<bool, PlatformError> {
        let Some(watches) = &self.watches else {
            return Ok(true);
        };
        if self
            .scanned_at
            .is_none_or(|time| now.saturating_duration_since(time) >= FALLBACK_SCAN_INTERVAL)
        {
            return Ok(true);
        }
        if self.last_total_forks != Some(read_forks()?) {
            return Ok(true);
        }
        if watches.pidfds.is_empty() {
            return Ok(false);
        }
        let mut fds: Vec<_> = watches
            .pidfds
            .iter()
            .map(|(_, _, fd)| PollFd::new(fd.as_fd(), PollFlags::POLLIN))
            .collect();
        match poll(&mut fds, PollTimeout::ZERO) {
            Ok(count) => Ok(count > 0),
            Err(nix::errno::Errno::EINTR) => Ok(true),
            Err(error) => Err(std::io::Error::from(error).into()),
        }
    }

    pub(super) fn record_scan(
        &mut self,
        owned: &[ProcessSnapshot],
        total_forks_before_scan: u64,
        now: Instant,
    ) {
        self.scanned_at = Some(now);
        // Use the counter sampled before observation, so a fork concurrent
        // with the scan requests another one on the next tick.
        self.last_total_forks = Some(total_forks_before_scan);
        let mut watches = self.watches.take().unwrap_or_default();
        if owned.len() > MAX_PIDFDS {
            return;
        }
        if owned.is_empty() {
            self.watches = Some(ProcessWatches::default());
            return;
        }
        let previous_count = watches.pidfds.len();
        watches.pidfds.retain(|(id, start, _)| {
            owned
                .iter()
                .any(|p| p.id == *id && p.started_at_micros == *start)
        });
        if watches.pidfds.len() == owned.len() && previous_count == owned.len() {
            self.watches = Some(watches);
            return;
        }
        watches.scan_reserve.clear();
        // Hold the scan slots while opening pidfds, so a complete watch set
        // cannot fill the FD table or starve the next scan.
        let Ok(mut scan_reserve) = reserve_scan_fds() else {
            return;
        };
        for process in owned {
            let instance = (process.id, process.started_at_micros);
            if watches
                .pidfds
                .iter()
                .any(|(id, start, _)| (*id, *start) == instance)
            {
                continue;
            }
            let fd = i32::try_from(process.id)
                .ok()
                .and_then(Pid::from_raw)
                .and_then(|pid| pidfd_open(pid, PidfdFlags::empty()).ok());
            let Some(fd) = fd else {
                return;
            };
            watches.pidfds.push((instance.0, instance.1, fd));
        }
        // Releasing the watches must free enough slots even if other work fills
        // the FD table between scans and the tree has only one or two members.
        scan_reserve.truncate(SCAN_FDS.saturating_sub(watches.pidfds.len()));
        watches.scan_reserve = scan_reserve;
        self.watches = Some(watches);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufReader, Write};
    use std::process::{Command, Stdio};

    #[test]
    fn parses_total_forks_across_large_proc_stat_buffers() {
        let text = format!(
            "{}processes 123456789\nprocs_running 1\n",
            "cpu0 0 0 0\n".repeat(1024)
        );
        assert_eq!(
            parse_total_forks_from_reader(BufReader::with_capacity(4096, text.as_bytes())),
            Some(123456789)
        );
        for text in [
            "cpu 0\n",
            "processes invalid\n",
            "processes 18446744073709551616\n",
        ] {
            assert_eq!(parse_total_forks_from_reader(text.as_bytes()), None);
        }
    }

    #[test]
    fn polls_when_the_watch_limit_is_exceeded() {
        let process = crate::process_snapshot(std::process::id()).unwrap();
        // Distinct synthetic identities exercise the limit using one live PID.
        let owned: Vec<_> = (0..=128)
            .map(|offset| ProcessSnapshot {
                started_at_micros: process.started_at_micros + offset,
                ..process.clone()
            })
            .collect();
        let mut events = ProcessEvents::new().unwrap();
        let now = Instant::now();
        let count = read_total_forks().unwrap();
        events.record_scan(&owned[..128], count, now);
        assert!(!events.scan_due(now, || Ok(count)).unwrap());
        events.record_scan(&owned, count, now);
        assert!(events.scan_due(now, || Ok(count)).unwrap());
        assert!(!events.release_watches());
    }

    #[test]
    fn scans_after_fork_or_watched_exit_and_otherwise_only_at_the_fallback_interval() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "printf 'ready\\n'; read -r token; /bin/sleep 0 & wait; printf 'forked\\n'; read -r token"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn().unwrap();
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let mut input = child.stdin.take().unwrap();
        let mut line = String::new();
        out.read_line(&mut line).unwrap();
        assert_eq!(line, "ready\n");
        let now = Instant::now();
        let mut events = ProcessEvents::new().unwrap();
        assert!(events.scan_due(now, read_total_forks).unwrap());
        let owned = [crate::process_snapshot(child.id()).unwrap()];
        let count = read_total_forks().unwrap();
        events.record_scan(&owned, count, now);
        // Hold the system counter fixed so unrelated forks cannot change the test input.
        let unchanged_count = || Ok(count);
        let deadline = now + FALLBACK_SCAN_INTERVAL;
        assert!(!events.scan_due(now, unchanged_count).unwrap());
        assert!(
            !events
                .scan_due(deadline - Duration::from_nanos(1), unchanged_count)
                .unwrap()
        );
        assert!(events.scan_due(deadline, unchanged_count).unwrap());
        input.write_all(b"fork\n").unwrap();
        line.clear();
        out.read_line(&mut line).unwrap();
        assert_eq!(line, "forked\n");
        assert!(events.scan_due(now, read_total_forks).unwrap());
        input.write_all(b"exit\n").unwrap();
        drop(input);
        assert!(child.wait().unwrap().success());
        // Hold the counter fixed to prove exit detection through the pidfd.
        assert!(events.scan_due(now, unchanged_count).unwrap());
    }
}
