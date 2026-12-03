use super::ProcessScan;
use crate::ProcessSnapshot;
use crate::linux_process_events::{MAX_PIDFDS, reserve_scan_fds};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;

#[derive(Default)]
pub(crate) struct TransferredInstances(HashMap<u32, StatFdHandle>);

#[derive(Clone, Copy, Eq, PartialEq)]
enum HandleLiveness {
    Alive,
    Exited,
    Uncertain,
}

trait ProcessInstanceHandle {
    fn matches(&self, start: u64, inode: u64, replaced: bool) -> bool;
    fn is_alive(&self, pid: u32) -> HandleLiveness;
    fn is_pinned(&self) -> bool;
    fn release_pin(&mut self) -> bool;
}

struct StatFdHandle {
    start: u64,
    inode: u64,
    pin: Option<File>,
}

impl ProcessInstanceHandle for StatFdHandle {
    fn matches(&self, start: u64, inode: u64, replaced: bool) -> bool {
        self.start == start
            && if self.pin.is_some() {
                self.inode == inode
            } else {
                // Without a pin procfs can assign another inode to the same live
                // task. Protect it until we witness replacement or a different birth.
                !replaced
            }
    }
    fn is_alive(&self, pid: u32) -> HandleLiveness {
        let file = match File::open(format!("/proc/{pid}/stat")) {
            Ok(file) => file,
            Err(error)
                if error.kind() == ErrorKind::NotFound
                    || error.raw_os_error() == Some(nix::libc::ESRCH) =>
            {
                return HandleLiveness::Exited;
            }
            Err(_) => return HandleLiveness::Uncertain,
        };
        let inode = match file.metadata() {
            Ok(meta) => meta.ino(),
            Err(_) => return HandleLiveness::Uncertain,
        };
        match crate::linux_process_stat::read_linux_stat(pid, file) {
            Ok(stat) if !stat.exited && self.matches(stat.started_at_micros, inode, false) => {
                HandleLiveness::Alive
            }
            Ok(_) | Err(crate::PlatformError::NotFound(_)) => HandleLiveness::Exited,
            Err(_) => HandleLiveness::Uncertain,
        }
    }

    fn is_pinned(&self) -> bool {
        self.pin.is_some()
    }
    fn release_pin(&mut self) -> bool {
        self.pin.take().is_some()
    }
}

impl TransferredInstances {
    pub(crate) fn ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.0.keys().copied()
    }

    pub(crate) fn release_pins(&mut self) -> bool {
        let mut released = false;
        for instance in self.0.values_mut() {
            released |= instance.release_pin();
        }
        released
    }

    pub(crate) fn record_from_scan(
        &mut self,
        ids: impl IntoIterator<Item = u32>,
        scan: &ProcessScan,
    ) {
        let mut pins = self
            .0
            .values()
            .filter(|instance| instance.is_pinned())
            .count();
        let mut reserve = None;
        for id in ids {
            let Some(sample) = scan.samples.get(&id) else {
                continue;
            };
            let instance = self.0.entry(id).or_insert(StatFdHandle {
                start: sample.start,
                inode: sample.inodes.own,
                pin: None,
            });
            if instance.pin.is_none() && pins < MAX_PIDFDS {
                // Leave room for the next procfs or registry traversal.
                if reserve.get_or_insert_with(reserve_scan_fds).is_ok() {
                    let pin = File::open(format!("/proc/{id}/stat"))
                        .ok()
                        .filter(|file| file.metadata().is_ok_and(|m| m.ino() == sample.inodes.own));
                    if pin.is_some() {
                        instance.inode = sample.inodes.own;
                        instance.pin = pin;
                        pins += 1;
                    }
                }
            }
        }
    }
}

impl ProcessScan {
    #[cfg(test)]
    pub(crate) fn exclude_transfers(
        &mut self,
        root: &ProcessSnapshot,
        known: &[ProcessSnapshot],
        previous: &mut TransferredInstances,
    ) {
        self.exclude_transfers_with_marker(root, known, previous, None);
    }

    pub(crate) fn exclude_transfers_with_marker(
        &mut self,
        root: &ProcessSnapshot,
        known: &[ProcessSnapshot],
        previous: &mut TransferredInstances,
        desktop_id: Option<&str>,
    ) -> HashSet<u32> {
        previous.0.retain(|id, instance| {
            if let Some(sample) = self.samples.get(id) {
                return instance.matches(
                    sample.start,
                    sample.inodes.own,
                    self.replaced.contains(id),
                );
            }
            // Procfs enumeration can omit a live task. Retry its identity on the
            // next sample unless the PID disappeared or its pinned inode changed.
            let liveness = instance.is_alive(*id);
            if liveness == HandleLiveness::Uncertain {
                self.uncertain_transfers.insert(*id);
            }
            liveness != HandleLiveness::Exited
        });
        let mut seeds: HashSet<_> = previous
            .ids()
            .filter(|id| self.samples.contains_key(id))
            .collect();
        if !self.evidence.registrations.is_empty() {
            self.add_registration_seeds(root, known, &mut seeds);
        }
        if seeds.is_empty() {
            return HashSet::new();
        }

        let mut excluded = self.trace(
            &seeds.into_iter().collect::<Vec<_>>(),
            &self.snapshots,
            Some(root.id),
            false,
            |_| {},
        );
        use crate::process::{OwnershipDecision, PendingReason};
        let mut conflicts = HashSet::new();
        if let Some(desktop_id) = desktop_id {
            let live_service_groups: HashMap<_, _> = self
                .snapshots
                .iter()
                .filter(|p| excluded.contains(&p.id))
                .map(|p| (p.id, p.process_group_id))
                .collect();
            for process in self.snapshots.iter().filter(|p| excluded.contains(&p.id)) {
                if previous.0.contains_key(&process.id)
                    || process.parent_id != root.id
                        && live_service_groups.get(&process.parent_id)
                            == Some(&process.process_group_id)
                        && self.parent_matches(process.id, process.parent_id)
                {
                    continue;
                }
                let decision = if self
                    .ownership_markers(process.id)
                    .and_then(|markers| markers.desktop)
                    .as_deref()
                    == Some(desktop_id)
                {
                    OwnershipDecision::UnknownPending(PendingReason::EnvConflict)
                } else {
                    OwnershipDecision::IndependentService
                };
                if matches!(decision, OwnershipDecision::UnknownPending(_)) {
                    conflicts.insert(process.id);
                }
            }
            let blocked = self.trace(
                &conflicts.iter().copied().collect::<Vec<_>>(),
                &self.snapshots,
                Some(root.id),
                false,
                |_| {},
            );
            excluded.retain(|pid| !blocked.contains(pid));
            conflicts = blocked;
        }
        // Only live members need identity evidence for a future scan.
        previous.record_from_scan(
            self.snapshots
                .iter()
                .map(|process| process.id)
                .filter(|id| excluded.contains(id)),
            self,
        );
        self.snapshots
            .retain(|process| !excluded.contains(&process.id));
        self.exited.retain(|process| {
            previous.0.remove(&process.id);
            !excluded.contains(&process.id)
        });
        conflicts
    }

    fn add_registration_seeds(
        &self,
        root: &ProcessSnapshot,
        known: &[ProcessSnapshot],
        seeds: &mut HashSet<u32>,
    ) {
        let mut anchors = vec![root.id];
        anchors.extend(
            known
                .iter()
                .filter(|p| {
                    p.id != root.id
                        && !self.replaced.contains(&p.id)
                        && self
                            .snapshots
                            .iter()
                            .any(|current| crate::process::same_process_instance(p, current))
                })
                .map(|p| p.id),
        );
        let attributed = self.trace(&anchors, &self.snapshots, None, false, |_| {});
        let mut groups = HashMap::new();
        let mut sessions = HashMap::new();
        for record in &self.evidence.registrations {
            let leader = record.supervisor;
            let pid = leader.pid;
            if pid == root.id || !record.leader_verified {
                continue;
            }
            if attributed.contains(&pid)
                && self.registered_leader(pid, leader.start_time, leader.stat_inode)
            {
                seeds.insert(pid);
                groups.insert(pid, leader.start_time);
                if record.supervisor_sid == pid
                    && self
                        .samples
                        .get(&root.id)
                        .and_then(|root| root.inodes.session)
                        .is_some_and(|sid| sid != pid)
                    && self.samples[&pid].inodes.session == Some(pid)
                {
                    sessions.insert(pid, leader.start_time);
                }
            }
            if !record.is_legacy_v1
                && record.state != crate::independent_service::RecordState::Prepared
            {
                for child in &record.children {
                    if child.pid != root.id
                        && self.samples.get(&child.pid).is_some_and(|sample| {
                            sample.start == child.start_time
                                && sample.inodes.own == child.stat_inode
                        })
                    {
                        seeds.insert(child.pid);
                    }
                }
            }
        }
        let candidates = self
            .snapshots
            .iter()
            .map(|p| (p.id, p.parent_id, p.process_group_id))
            .chain(
                self.exited
                    .iter()
                    .map(|p| (p.id, p.parent_id, p.process_group_id)),
            );
        for (id, parent, group) in candidates {
            if id == root.id {
                continue;
            }
            let sample = &self.samples[&id];
            // An adopted member retains its service PGID even if the leader
            // exited between the two samples. Use only a verified service in
            // this tree, never a registration above the Desktop root.
            if groups
                .get(&group)
                .is_some_and(|start| sample.start >= *start)
                || sample
                    .inodes
                    .session
                    .and_then(|sid| sessions.get(&sid))
                    .is_some_and(|start| sample.start >= *start)
            {
                seeds.insert(id);
            }
            // The pinned registered parent may have vanished before enumeration
            // reached its PID. The child's original PPID and parent inode survive.
            if let Some(inode) = sample.inodes.parent
                && parent != root.id
                && let Some(record) = self.evidence.registrations.iter().find(|record| {
                    record.leader_verified
                        && record.supervisor.pid == parent
                        && record.supervisor.stat_inode == inode
                })
            {
                let start = record.supervisor.start_time;
                let parent_sampled_first = self.samples.get(&parent).is_some_and(|p| {
                    p.start == start && p.inodes.own == inode && p.index < sample.index
                });
                if sample.start > start
                    || (sample.start == start
                        && (sample.inodes.parent_confirmed || parent_sampled_first))
                {
                    seeds.insert(id);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reused_pid_does_not_inherit_lockless_transfer() {
        use crate::linux_process_observation::{ProcInodes, ProcessImage, resolve_tree_candidates};
        use crate::unix_process_observation::ProcessIdentity;

        let root = crate::process_snapshot(std::process::id()).unwrap();
        let pid = u32::MAX;
        let frame = |start| {
            resolve_tree_candidates(
                [Ok((
                    ProcessIdentity {
                        id: pid,
                        parent_id: root.id,
                        process_group_id: root.process_group_id,
                        started_at_micros: start,
                    },
                    ProcInodes {
                        own: 13,
                        parent: None,
                        parent_confirmed: false,
                        session: None,
                    },
                    (),
                ))],
                &root,
                [pid],
                None,
                |_| Ok(None),
                |_, (), _| Ok(ProcessImage::Live("/fixture/child".into())),
            )
            .unwrap()
        };
        let mut transfers = TransferredInstances::default();
        transfers.record_from_scan([pid], &frame(1));
        let mut same = frame(1);
        same.exclude_transfers(&root, &[], &mut transfers);
        assert!(same.snapshots.is_empty());
        let mut replacement = frame(2);
        replacement.exclude_transfers(&root, &[], &mut transfers);
        assert_eq!(replacement.snapshots[0].id, pid);
        assert_eq!(transfers.ids().count(), 0);
    }

    #[test]
    fn transfer_pin_budget_and_exit_reclamation() {
        use crate::linux_process_observation::{ProcInodes, ProcessImage, resolve_tree_candidates};
        use crate::unix_process_observation::ProcessIdentity;
        let root = crate::process_snapshot(std::process::id()).unwrap();
        let ids: Vec<_> = (u32::MAX - 140..u32::MAX).collect();
        let frame = |ids: &[u32]| {
            resolve_tree_candidates(
                ids.iter().map(|&id| {
                    Ok((
                        ProcessIdentity {
                            id,
                            parent_id: root.id,
                            process_group_id: id,
                            started_at_micros: 1,
                        },
                        ProcInodes {
                            own: u64::from(id),
                            parent: None,
                            parent_confirmed: false,
                            session: None,
                        },
                        (),
                    ))
                }),
                &root,
                ids.iter().copied(),
                None,
                |_| Ok(None),
                |_, (), _| Ok(ProcessImage::Live("/fixture".into())),
            )
            .unwrap()
        };
        let mut ledger = TransferredInstances::default();
        // Use cloned real stat descriptors to fill the budget without having
        // to allocate 128 runnable processes on the test worker.
        let pin = File::open("/proc/self/stat").unwrap();
        for &pid in &ids[..MAX_PIDFDS] {
            ledger.0.insert(
                pid,
                StatFdHandle {
                    start: 1,
                    inode: u64::from(pid),
                    pin: Some(pin.try_clone().unwrap()),
                },
            );
        }
        let all = frame(&ids);
        ledger.record_from_scan(ids.iter().copied(), &all);
        assert_eq!(ledger.ids().count(), 140);
        assert_eq!(
            ledger
                .0
                .values()
                .filter(|handle| handle.is_pinned())
                .count(),
            MAX_PIDFDS
        );
        let remaining: Vec<_> = ids.into_iter().step_by(2).collect();
        let mut next = frame(&remaining);
        next.exclude_transfers(&root, &[], &mut ledger);
        assert!(next.snapshots.is_empty());
        assert_eq!(ledger.ids().count(), remaining.len());
    }

    #[test]
    fn released_stat_pin_keeps_same_tick_exclusion_until_replacement_is_witnessed() {
        let pid = std::process::id();
        let start = crate::process_snapshot(pid).unwrap().started_at_micros;
        let pin = File::open("/proc/self/stat").unwrap();
        let inode = pin.metadata().unwrap().ino();
        let mut transfers = TransferredInstances::default();
        transfers.0.insert(
            pid,
            StatFdHandle {
                start,
                inode,
                pin: Some(pin),
            },
        );

        assert!(transfers.0[&pid].matches(start, inode, false));
        assert!(!transfers.0[&pid].matches(start, inode + 1, false));
        assert!(transfers.release_pins());
        assert!(transfers.0[&pid].matches(start, inode + 1, false));
        assert!(!transfers.0[&pid].matches(start, inode + 1, true));
        assert!(!transfers.0[&pid].matches(start + 1, inode, false));
    }
}
