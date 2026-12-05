//! A published exit orders subsequent positive observations of the same PID/start tick.
//! Successor markers are GC bookkeeping only; they never authorize a transfer.
use super::*;

pub(super) type LegacyKey = (u32, u64, u64);
const SUCCESSOR_PREFIX: &str = ".v1-successor.";

#[derive(serde::Deserialize, serde::Serialize)]
pub(super) struct V1ExitWitness {
    pub(super) pid: u32,
    pub(super) started_at_micros: u64,
    pub(super) observed_stale_unix_ms: u64,
}

impl V1ExitWitness {
    #[cfg(test)]
    pub(super) fn name(&self) -> String {
        exit_name((self.pid, self.started_at_micros, 1))
    }

    #[cfg(test)]
    pub(super) fn read(dir: &File, name: &OsStr) -> io::Result<Option<Self>> {
        Ok(read_bytes(dir, name, 1024)?
            .and_then(|(bytes, _)| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|witness| name == OsStr::new(&witness.name())))
    }

    pub(super) fn deadline_unix_ms(&self) -> u64 {
        self.observed_stale_unix_ms.saturating_add(V1_EXIT_GRACE_MS)
    }

    pub(super) fn retained(&self, now: u64) -> bool {
        now < self
            .observed_stale_unix_ms
            .saturating_add(V1_EXIT_WITNESS_RETENTION_MS)
    }
}

fn exit_name((pid, start, generation): LegacyKey) -> String {
    if generation == 1 {
        format!("{V1_EXIT_PREFIX}{pid}-{start}")
    } else {
        format!("{V1_EXIT_PREFIX}{pid}-{start}.{generation}")
    }
}

fn successor_name((pid, start, generation): LegacyKey) -> String {
    format!("{SUCCESSOR_PREFIX}{pid}-{start}.{generation}")
}

fn parse_name(name: &OsStr, prefix: &str) -> Option<LegacyKey> {
    let (pid, tail) = name.to_str()?.strip_prefix(prefix)?.split_once('-')?;
    let (start, generation) = match tail.split_once('.') {
        Some((start, n)) => (
            start,
            n.parse::<u64>()
                .ok()
                .filter(|n| (2..u64::MAX).contains(n))?,
        ),
        None if prefix == V1_EXIT_PREFIX => (tail, 1),
        None => return None,
    };
    Some((pid.parse().ok()?, start.parse().ok()?, generation))
}

struct StoredExit {
    witness: V1ExitWitness,
    bytes: Vec<u8>,
    modified: SystemTime,
}

#[derive(Default)]
pub(super) struct V1History {
    exits: HashMap<LegacyKey, StoredExit>,
    successors: HashMap<LegacyKey, ProcessInstance>,
    // Latest confirmed exit and latest observed successor for each coarse key.
    generations: HashMap<(u32, u64), (u64, u64)>,
}

impl V1History {
    pub(super) fn read(dir: &File, names: &[OsString]) -> io::Result<Self> {
        let mut history = Self::default();
        for name in names {
            if let Some(key) = parse_name(name, V1_EXIT_PREFIX) {
                history.read_exit(dir, key)?;
            } else if let Some(key) = parse_name(name, SUCCESSOR_PREFIX) {
                if let Some((bytes, _)) = read_bytes(dir, name, 1024)? {
                    if let Ok(instance) = serde_json::from_slice::<ProcessInstance>(&bytes)
                        && (instance.pid, instance.start_time) == (key.0, key.1)
                        && instance.stat_inode != 0
                    {
                        history.successors.insert(key, instance);
                        let generation =
                            &mut history.generations.entry((key.0, key.1)).or_default().1;
                        *generation = (*generation).max(key.2);
                    }
                } else {
                    // GC publishes the successor's exit before removing its marker.
                    history.read_exit(dir, key)?;
                }
            }
        }
        Ok(history)
    }

    fn read_exit(&mut self, dir: &File, key: LegacyKey) -> io::Result<()> {
        if let Some((bytes, modified)) = read_bytes(dir, OsStr::new(&exit_name(key)), 1024)?
            && let Ok(witness) = serde_json::from_slice::<V1ExitWitness>(&bytes)
            && (witness.pid, witness.started_at_micros) == (key.0, key.1)
        {
            let generation = &mut self.generations.entry((key.0, key.1)).or_default().0;
            *generation = (*generation).max(key.2);
            self.exits.insert(
                key,
                StoredExit {
                    witness,
                    bytes,
                    modified,
                },
            );
        }
        Ok(())
    }

    pub(super) fn key(&self, pid: u32, start: u64, verified_live: bool) -> LegacyKey {
        let (exit, successor) = self
            .generations
            .get(&(pid, start))
            .copied()
            .unwrap_or_default();
        (
            pid,
            start,
            (exit + u64::from(verified_live)).max(successor).max(1),
        )
    }

    pub(super) fn collect(&self, evidence: &mut LegacyEvidence) {
        for (&key, exit) in &self.exits {
            let deadline = exit.witness.deadline_unix_ms();
            evidence
                .exit_deadlines
                .entry(key)
                .and_modify(|old| *old = (*old).min(deadline))
                .or_insert(deadline);
        }
        for (&key, instance) in &self.successors {
            if !self.exits.contains_key(&key) && instance.confirmed_exited() {
                evidence.unwitnessed_stale.insert(key);
            }
        }
    }

    pub(super) fn track_or_report(
        &mut self,
        dir: &File,
        key: LegacyKey,
        instance: ProcessInstance,
        result: &mut CleanupResult,
    ) -> bool {
        if let Err(error) = self.track(dir, key, instance) {
            result.errors.push(CleanupError {
                path: Some(successor_name(key).into()),
                error,
            });
            return false;
        }
        true
    }

    fn track(&mut self, dir: &File, key: LegacyKey, instance: ProcessInstance) -> io::Result<()> {
        // A delayed scan must not revive a generation after its evidence has
        // been collected or a newer exit has already been published.
        if self.key(key.0, key.1, true) != key || self.successors.contains_key(&key) {
            return Ok(());
        }
        let bytes = serde_json::to_vec(&instance).map_err(io::Error::other)?;
        let name = successor_name(key);
        let instance = if publish_if_absent(dir, &name, &bytes)? {
            instance
        } else {
            read_bytes(dir, OsStr::new(&name), 1024)?
                .and_then(|(data, _)| serde_json::from_slice::<ProcessInstance>(&data).ok())
                .filter(|p| (p.pid, p.start_time) == (key.0, key.1) && p.stat_inode != 0)
                .ok_or_else(|| {
                    io::Error::other("existing v1 successor marker could not be verified")
                })?
        };
        self.successors.insert(key, instance);
        let generation = &mut self.generations.entry((key.0, key.1)).or_default().1;
        *generation = (*generation).max(key.2);
        Ok(())
    }

    pub(super) fn publish_exit(
        &mut self,
        dir: &File,
        key: LegacyKey,
        now: u64,
        before_publish: &mut impl FnMut(),
    ) -> io::Result<()> {
        if self.exits.contains_key(&key) {
            return Ok(());
        }
        let witness = V1ExitWitness {
            pid: key.0,
            started_at_micros: key.1,
            observed_stale_unix_ms: now,
        };
        let bytes = serde_json::to_vec(&witness).map_err(io::Error::other)?;
        before_publish();
        publish_if_absent(dir, &exit_name(key), &bytes)?;
        self.read_exit(dir, key)?;
        if !self.exits.contains_key(&key) {
            return Err(io::Error::other(
                "published v1 exit witness could not be verified",
            ));
        }
        Ok(())
    }

    pub(super) fn finish(
        &mut self,
        dir: &File,
        remaining: &HashSet<LegacyKey>,
        result: &mut CleanupResult,
        clock: &mut impl FnMut() -> u64,
        before_publish: &mut impl FnMut(),
    ) -> io::Result<()> {
        for (key, instance) in std::mem::take(&mut self.successors) {
            if !self.exits.contains_key(&key) {
                if !instance.confirmed_exited() {
                    continue;
                }
                if let Err(error) = self.publish_exit(dir, key, clock(), before_publish) {
                    result.errors.push(CleanupError {
                        path: Some(exit_name(key).into()),
                        error,
                    });
                    continue;
                }
            }
            collect_entry(dir, successor_name(key).into(), result);
        }
        for (&key, stored) in &self.exits {
            let name = OsString::from(exit_name(key));
            if !stored.witness.retained(clock())
                && !remaining.contains(&key)
                && unchanged(dir, &name, 1024, &stored.bytes, stored.modified)?
            {
                collect_entry(dir, name, result);
            }
        }
        Ok(())
    }
}
