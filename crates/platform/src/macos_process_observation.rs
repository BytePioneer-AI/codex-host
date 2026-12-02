//! Narrow full-system identity scans to possible tree members before resolving paths.
//! This is an observation optimization, not an ownership decision: the existing tree
//! algorithm still validates root identity, retires reused PIDs and attributes members.

use std::path::PathBuf;

use libproc::libproc::bsd_info::BSDInfo;
use libproc::libproc::proc_pid::{pidinfo, pidpath};
use libproc::processes::{ProcFilter, pids_by_type};

use super::{PlatformError, ProcessSnapshot};

use super::unix_process_observation::{ProcessIdentity, resolve_tree_candidates};

pub(super) fn tree_snapshots(
    root_id: u32,
    known: &[ProcessSnapshot],
    process_group: Option<(u32, u64)>,
) -> Result<Vec<ProcessSnapshot>, PlatformError> {
    // Without root, BSDInfo is readable only for the caller's own processes.
    let user = nix::unistd::geteuid();
    let readable = if user.is_root() {
        ProcFilter::All
    } else {
        ProcFilter::ByUID { uid: user.as_raw() }
    };
    let identities = pids_by_type(readable)?
        .into_iter()
        .filter_map(|id| {
            let native_id = i32::try_from(id).ok()?;
            let info = pidinfo::<BSDInfo>(native_id, 0).ok()?;
            Some(ProcessIdentity {
                id: info.pbi_pid,
                parent_id: info.pbi_ppid,
                process_group_id: info.pbi_pgid,
                started_at_micros: info
                    .pbi_start_tvsec
                    .saturating_mul(1_000_000)
                    .saturating_add(info.pbi_start_tvusec),
            })
        })
        .collect::<Vec<_>>();
    Ok(resolve_tree_candidates(
        identities,
        root_id,
        known,
        process_group,
        |id| pidpath(i32::try_from(id).ok()?).ok().map(PathBuf::from),
    ))
}
