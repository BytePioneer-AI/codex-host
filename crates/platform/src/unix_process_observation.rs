//! Select possible tree members without changing ownership decisions.
#[cfg(target_os = "macos")]
use std::collections::HashSet;
#[cfg(target_os = "macos")]
use std::path::PathBuf;

#[cfg(target_os = "macos")]
use super::ProcessSnapshot;

pub(super) struct ProcessIdentity {
    pub id: u32,
    pub parent_id: u32,
    pub process_group_id: u32,
    pub started_at_micros: u64,
}

#[cfg(target_os = "macos")]
pub(super) fn resolve_tree_candidates(
    identities: Vec<ProcessIdentity>,
    root_id: u32,
    known: &[ProcessSnapshot],
    process_group: Option<(u32, u64)>,
    mut resolve_path: impl FnMut(u32) -> Option<PathBuf>,
) -> Vec<ProcessSnapshot> {
    // Deliberately over-approximate. Include reused known PIDs and the root even
    // when their identity changed, so the original checks still see them. Keeping
    // absent known IDs also preserves discovery after a parent has exited.
    let mut candidates = known
        .iter()
        .map(|process| process.id)
        .collect::<HashSet<_>>();
    candidates.insert(root_id);
    if let Some((group, started_at)) = process_group {
        candidates.extend(
            identities
                .iter()
                .filter(|process| {
                    process.process_group_id == group && process.started_at_micros >= started_at
                })
                .map(|process| process.id),
        );
    }
    loop {
        let mut changed = false;
        for process in &identities {
            if candidates.contains(&process.parent_id) {
                changed |= candidates.insert(process.id);
            }
        }
        if !changed {
            break;
        }
    }
    identities
        .into_iter()
        .filter(|process| candidates.contains(&process.id))
        .filter_map(|process| {
            // Preserve path-read failure filtering for every possible member.
            // In particular, an unreadable parent must not supply a new lineage
            // edge. The original observer receives only complete snapshots.
            let executable = resolve_path(process.id)?;
            Some(ProcessSnapshot {
                id: process.id,
                parent_id: process.parent_id,
                process_group_id: process.process_group_id,
                executable,
                started_at_micros: process.started_at_micros,
            })
        })
        .collect()
}
