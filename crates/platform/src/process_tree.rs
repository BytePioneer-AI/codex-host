//! Stop an application process together with the helper processes it started.
//!
//! Multi-process applications such as Electron run renderer, GPU, utility and
//! crash-reporter helpers as descendants of the main process. The tree is
//! limited to descendants whose executable lives inside the root's application
//! scope (its innermost `.app` bundle on macOS, otherwise its executable
//! directory), so unrelated programs the application opened, or another
//! application that happens to be a descendant, are never signalled.
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use crate::process::ProcessSnapshot;
use crate::{PlatformError, ProcessIdentity, process_instance, terminate_process_identity};

const POLL: Duration = Duration::from_millis(25);

/// The live root and its in-scope descendants, root first. `None` when the
/// exact root instance is no longer running.
pub fn process_tree(root: &ProcessIdentity) -> Result<Option<Vec<ProcessSnapshot>>, PlatformError> {
    let root = match crate::process_snapshot(root.id) {
        Ok(snapshot) if snapshot.started_at_micros == root.started_at_micros => snapshot,
        Ok(_) | Err(PlatformError::NotFound(_)) => return Ok(None),
        Err(error) => return Err(error),
    };
    let candidates = descendant_candidates(&root)?;
    Ok(Some(select_process_tree(&root, &candidates)))
}

/// Requests the root to exit, waits up to `grace`, then forcibly terminates the
/// root and every in-scope descendant that is still running.
///
/// On Unix the first request is SIGTERM; Windows has no console-independent
/// graceful request, so the root is terminated by exact instance and its
/// helpers get the grace period to exit on their own.
pub fn terminate_process_tree(
    root: &ProcessIdentity,
    grace: Duration,
) -> Result<(), PlatformError> {
    let Some(tree) = process_tree(root)? else {
        return Ok(());
    };
    terminate_process_identity(root, false)?;
    let survivors = wait_for_exit(&tree, grace);
    if survivors.is_empty() {
        return Ok(());
    }
    for process in &survivors {
        // A helper that exits or whose PID is reused between the check and the
        // signal is skipped by the exact-instance termination.
        let _ = terminate_process_identity(&ProcessIdentity::from(process), true);
    }
    let survivors = wait_for_exit(&survivors, grace);
    if survivors.is_empty() {
        return Ok(());
    }
    let ids = survivors
        .iter()
        .map(|process| process.id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    Err(PlatformError::Invalid(format!(
        "processes {ids} did not exit after termination"
    )))
}

fn wait_for_exit(processes: &[ProcessSnapshot], timeout: Duration) -> Vec<ProcessSnapshot> {
    let deadline = Instant::now() + timeout;
    loop {
        let alive = processes
            .iter()
            .filter(|process| process_instance(process.id, process.started_at_micros).is_some())
            .cloned()
            .collect::<Vec<_>>();
        if alive.is_empty() || Instant::now() >= deadline {
            return alive;
        }
        thread::sleep(POLL);
    }
}

/// Selects `root` and its descendants from `snapshots`.
///
/// A child is followed only when it started no earlier than its parent, which
/// rejects processes whose parent PID was reused, and when its executable is
/// inside the root's application scope.
pub(crate) fn select_process_tree(
    root: &ProcessSnapshot,
    snapshots: &[ProcessSnapshot],
) -> Vec<ProcessSnapshot> {
    let scope = application_scope(&root.executable);
    let mut tree = vec![root.clone()];
    let mut index = 0;
    while index < tree.len() {
        let parent = tree[index].clone();
        for candidate in snapshots {
            if candidate.parent_id == parent.id
                && candidate.id != parent.id
                && candidate.started_at_micros >= parent.started_at_micros
                && !tree.iter().any(|member| member.id == candidate.id)
                && scope
                    .as_deref()
                    .is_some_and(|scope| path_within(&candidate.executable, scope))
            {
                tree.push(candidate.clone());
            }
        }
        index += 1;
    }
    tree
}

/// The innermost `.app` bundle containing `executable` on macOS, otherwise the
/// directory that contains it.
pub(crate) fn application_scope(executable: &Path) -> Option<PathBuf> {
    if cfg!(target_os = "macos")
        && let Some(bundle) = executable.ancestors().skip(1).find(|ancestor| {
            ancestor
                .extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("app"))
        })
    {
        return Some(bundle.to_path_buf());
    }
    executable.parent().map(Path::to_path_buf)
}

fn path_within(path: &Path, scope: &Path) -> bool {
    if cfg!(windows) {
        let normalize = |path: &Path| path.to_string_lossy().replace('/', "\\").to_lowercase();
        let (path, scope) = (normalize(path), normalize(scope));
        let scope = scope.trim_end_matches('\\');
        path.strip_prefix(scope)
            .is_some_and(|rest| rest.starts_with('\\'))
    } else {
        path != scope && path.starts_with(scope)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn descendant_candidates(_root: &ProcessSnapshot) -> Result<Vec<ProcessSnapshot>, PlatformError> {
    crate::process_snapshots()
}

#[cfg(target_os = "windows")]
fn descendant_candidates(root: &ProcessSnapshot) -> Result<Vec<ProcessSnapshot>, PlatformError> {
    // Inspect only processes reachable from the root instead of every process.
    let entries = crate::windows_process::process_entries()?;
    let mut reachable = vec![root.id];
    let mut snapshots = Vec::new();
    let mut index = 0;
    while index < reachable.len() {
        let parent = reachable[index];
        for entry in entries
            .iter()
            .filter(|entry| entry.parent_id == parent && entry.id != parent)
        {
            if reachable.contains(&entry.id) {
                continue;
            }
            reachable.push(entry.id);
            if let Ok(snapshot) =
                crate::process::windows_process_snapshot(entry.id, entry.parent_id)
            {
                snapshots.push(snapshot);
            }
        }
        index += 1;
    }
    Ok(snapshots)
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn descendant_candidates(_root: &ProcessSnapshot) -> Result<Vec<ProcessSnapshot>, PlatformError> {
    Err(PlatformError::Unsupported(
        "process trees require Windows, macOS, or Linux",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(windows))]
    fn snapshot(id: u32, parent_id: u32, executable: &str, started: u64) -> ProcessSnapshot {
        ProcessSnapshot {
            id,
            parent_id,
            process_group_id: id,
            executable: PathBuf::from(executable),
            started_at_micros: started,
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn selects_in_scope_descendants_and_skips_foreign_or_reused_parent_processes() {
        let (shell, helper, other) = if cfg!(target_os = "macos") {
            (
                "/A/codexhost.app/Contents/Helpers/CodexHost.app/Contents/MacOS/CodexHost",
                "/A/codexhost.app/Contents/Helpers/CodexHost.app/Contents/Frameworks/CodexHost Helper (GPU).app/Contents/MacOS/CodexHost Helper (GPU)",
                "/A/codexhost.app/Contents/MacOS/codexhost",
            )
        } else {
            (
                "/opt/codexhost/libexec/codexhost-shell/codexhost-shell",
                "/opt/codexhost/libexec/codexhost-shell/chrome_crashpad_handler",
                "/opt/codexhost/bin/codexhost",
            )
        };
        let root = snapshot(10, 1, shell, 100);
        let snapshots = vec![
            root.clone(),
            snapshot(11, 10, shell, 110),
            snapshot(12, 10, helper, 120),
            snapshot(13, 11, shell, 130),
            // A browser the shell opened and its own children stay alive.
            snapshot(
                20,
                10,
                "/Applications/Browser.app/Contents/MacOS/Browser",
                140,
            ),
            snapshot(21, 20, shell, 150),
            // The launcher outside the shell scope stays alive.
            snapshot(22, 10, other, 150),
            // Started before its recorded parent: the parent PID was reused.
            snapshot(30, 10, helper, 90),
            snapshot(40, 1, shell, 100),
        ];
        let ids = select_process_tree(&root, &snapshots)
            .iter()
            .map(|process| process.id)
            .collect::<Vec<_>>();
        assert_eq!(ids, [10, 11, 12, 13]);
    }

    #[test]
    fn scopes_paths_by_bundle_or_directory_without_prefix_collisions() {
        if cfg!(target_os = "macos") {
            assert_eq!(
                application_scope(Path::new(
                    "/x/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper"
                )),
                Some(PathBuf::from(
                    "/x/Electron.app/Contents/Frameworks/Electron Helper.app"
                ))
            );
        }
        assert_eq!(
            application_scope(Path::new("/x/shell/codexhost-shell")),
            Some(PathBuf::from("/x/shell"))
        );
        assert!(path_within(Path::new("/x/shell/a"), Path::new("/x/shell")));
        assert!(!path_within(
            Path::new("/x/shell-other/a"),
            Path::new("/x/shell")
        ));
        assert!(!path_within(Path::new("/x/shell"), Path::new("/x/shell")));
    }

    #[cfg(unix)]
    #[test]
    fn terminates_the_root_and_its_orphaned_helpers() {
        use std::process::Command;

        // `sh` traps TERM and exits, leaving its `sleep` helpers orphaned; both
        // binaries share /bin, which is the scope of a non-bundled root.
        let shell = Path::new("/bin/sh");
        let mut root = Command::new(shell)
            .args([
                "-c",
                "trap 'exit 0' TERM; /bin/sleep 30 & /bin/sleep 30 & wait",
            ])
            .spawn()
            .unwrap();
        let identity = crate::process_identity(root.id()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let helpers = loop {
            let tree = process_tree(&identity).unwrap().unwrap();
            if tree.len() == 3 || Instant::now() > deadline {
                break tree[1..].to_vec();
            }
            thread::sleep(POLL);
        };
        assert_eq!(helpers.len(), 2, "both sleep helpers belong to the tree");
        let reaper = thread::spawn(move || root.wait().unwrap());

        terminate_process_tree(&identity, Duration::from_secs(2)).unwrap();
        reaper.join().unwrap();
        for helper in helpers {
            assert!(process_instance(helper.id, helper.started_at_micros).is_none());
        }
        assert!(process_tree(&identity).unwrap().is_none());
    }
}
