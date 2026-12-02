use super::ProcessScan;
use crate::ProcessSnapshot;
use crate::linux_process_events::{MAX_PIDFDS, reserve_scan_fds};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;

#[derive(Default)]
pub(crate) struct TransferredInstances(HashMap<u32, Instance>);

struct Instance {
    start: u64,
    inode: u64,
    pin: Option<File>,
}

impl Instance {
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
}

impl TransferredInstances {
    pub(crate) fn ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.0.keys().copied()
    }

    pub(crate) fn release_pins(&mut self) -> bool {
        let mut released = false;
        for instance in self.0.values_mut() {
            released |= instance.pin.take().is_some();
        }
        released
    }
}

impl ProcessScan {
    pub(crate) fn exclude_transfers(
        &mut self,
        root: &ProcessSnapshot,
        known: &[ProcessSnapshot],
        previous: &mut TransferredInstances,
    ) {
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
            match fs::metadata(format!("/proc/{id}/stat")) {
                Ok(stat) => instance.pin.is_none() || stat.ino() == instance.inode,
                Err(error) => {
                    error.kind() != ErrorKind::NotFound
                        && error.raw_os_error() != Some(nix::libc::ESRCH)
                }
            }
        });
        let mut seeds: HashSet<_> = previous
            .ids()
            .filter(|id| self.samples.contains_key(id))
            .collect();
        if !self.registered.is_empty() {
            self.add_registration_seeds(root, known, &mut seeds);
        }
        if seeds.is_empty() {
            return;
        }

        let excluded = self.trace(
            &seeds.into_iter().collect::<Vec<_>>(),
            &self.snapshots,
            Some(root.id),
            |_| {},
        );
        // Only live members need identity evidence for a future scan.
        let mut pins = previous
            .0
            .values()
            .filter(|instance| instance.pin.is_some())
            .count();
        let mut reserve = None;
        self.snapshots.retain(|process| {
            if !excluded.contains(&process.id) {
                return true;
            }
            let sample = &self.samples[&process.id];
            let instance = previous.0.entry(process.id).or_insert(Instance {
                start: sample.start,
                inode: sample.inodes.own,
                pin: None,
            });
            if instance.pin.is_none() && pins < MAX_PIDFDS {
                // Leave room for the next procfs or registry traversal.
                if reserve.get_or_insert_with(reserve_scan_fds).is_ok() {
                    let pin = File::open(format!("/proc/{}/stat", process.id))
                        .ok()
                        .filter(|file| file.metadata().is_ok_and(|m| m.ino() == sample.inodes.own));
                    if pin.is_some() {
                        instance.inode = sample.inodes.own;
                        instance.pin = pin;
                        pins += 1;
                    }
                }
            }
            false
        });
        self.exited.retain(|process| {
            previous.0.remove(&process.id);
            !excluded.contains(&process.id)
        });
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
        let attributed = self.trace(&anchors, &self.snapshots, None, |_| {});
        let mut groups = HashMap::new();
        for (&(pid, inode), &start) in &self.registered {
            if attributed.contains(&pid) && self.registered_leader(pid, start, inode) {
                seeds.insert(pid);
                groups.insert(pid, start);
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
            {
                seeds.insert(id);
            }
            // The pinned registered parent may have vanished before enumeration
            // reached its PID. The child's original PPID and parent inode survive.
            if let Some(inode) = sample.inodes.parent
                && let Some(&start) = self.registered.get(&(parent, inode))
            {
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
    fn released_stat_pin_keeps_same_tick_exclusion_until_replacement_is_witnessed() {
        let pid = std::process::id();
        let start = crate::process_snapshot(pid).unwrap().started_at_micros;
        let pin = File::open("/proc/self/stat").unwrap();
        let inode = pin.metadata().unwrap().ino();
        let mut transfers = TransferredInstances::default();
        transfers.0.insert(
            pid,
            Instance {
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
