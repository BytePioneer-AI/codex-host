use super::{ObservedProcessTree, ProcessSnapshot};
#[cfg(target_os = "linux")]
use crate::linux_process_observation::{self as linux, ProcInodes, ProcessImage};
use crate::unix_process_observation::ProcessIdentity;
#[cfg(target_os = "macos")]
use crate::unix_process_observation::resolve_tree_candidates;

fn snapshot(id: u32, parent_id: u32, group: u32, start: u64) -> ProcessSnapshot {
    ProcessSnapshot {
        id,
        parent_id,
        process_group_id: group,
        executable: format!("/fixture/{id}").into(),
        started_at_micros: start,
    }
}

fn identity(process: &ProcessSnapshot) -> ProcessIdentity {
    ProcessIdentity {
        id: process.id,
        parent_id: process.parent_id,
        process_group_id: process.process_group_id,
        started_at_micros: process.started_at_micros,
    }
}

#[cfg(target_os = "linux")]
fn fixture_inode(p: &ProcessSnapshot) -> u64 {
    (u64::from(p.id) << 32) | p.started_at_micros
}

#[cfg(target_os = "linux")]
fn fixture_scan<'a>(
    tree: &ObservedProcessTree,
    frame: impl IntoIterator<Item = &'a ProcessSnapshot>,
    processes: &[ProcessSnapshot],
    mut image: impl FnMut(&ProcessIdentity, ()) -> Result<ProcessImage, crate::PlatformError>,
) -> Result<linux::ProcessScan, crate::PlatformError> {
    let samples = frame.into_iter().map(|p| {
        let parent = processes.iter().rev().find(|other| other.id == p.parent_id);
        Ok((
            identity(p),
            ProcInodes {
                own: fixture_inode(p),
                parent: parent.map(fixture_inode),
                parent_confirmed: true,
                session: None,
            },
            (),
        ))
    });
    linux::resolve_tree_candidates(
        samples,
        &tree.root,
        tree.known.iter().map(|p| p.id),
        tree.process_group_id
            .map(|group| (group, tree.process_group_started_at_micros)),
        |_| Ok(None),
        |p, (), _| image(p, ()),
    )
    .map(|mut scan| {
        scan.locked_registry = true;
        scan
    })
}

fn filtered(
    tree: &ObservedProcessTree,
    processes: &[ProcessSnapshot],
    unreadable: &[u32],
) -> (Vec<ProcessSnapshot>, Vec<u32>) {
    let mut reads = Vec::new();
    let mut resolve = |id| {
        reads.push(id);
        processes
            .iter()
            .find(|p| p.id == id && !unreadable.contains(&id))
            .map(|p| p.executable.clone())
    };
    #[cfg(target_os = "macos")]
    let selected = resolve_tree_candidates(
        processes.iter().map(identity).collect(),
        tree.root.id,
        &tree.known,
        tree.process_group_id
            .map(|group| (group, tree.process_group_started_at_micros)),
        &mut resolve,
    );
    #[cfg(target_os = "linux")]
    let selected = fixture_scan(tree, processes, processes, |p, ()| {
        Ok(resolve(p.id).map_or(ProcessImage::Unavailable, ProcessImage::Live))
    })
    .unwrap()
    .snapshots;
    (selected, reads)
}

fn compare_frame(
    original: &mut ObservedProcessTree,
    optimized: &mut ObservedProcessTree,
    processes: &[ProcessSnapshot],
    unreadable: &[u32],
) -> Vec<u32> {
    let (selected, reads) = filtered(optimized, processes, unreadable);
    let actual = optimized.observe_snapshots(&selected);
    assert_matches_full_frame(original, optimized, processes, unreadable, actual);
    reads
}

fn assert_matches_full_frame(
    original: &mut ObservedProcessTree,
    optimized: &ObservedProcessTree,
    processes: &[ProcessSnapshot],
    unreadable: &[u32],
    actual: Result<Vec<ProcessSnapshot>, crate::PlatformError>,
) {
    let full = processes
        .iter()
        .filter(|process| !unreadable.contains(&process.id))
        .cloned()
        .collect::<Vec<_>>();
    let expected = original
        .observe_snapshots(&full)
        .map_err(|error| error.to_string());
    assert_eq!(
        actual.map_err(|error| error.to_string()),
        expected,
        "full returned snapshots and errors must match"
    );
    assert_eq!(optimized.known, original.known);
    assert_eq!(optimized.root, original.root);
}

#[test]
fn skips_unrelated_paths_but_returns_complete_owned_snapshots() {
    let root = snapshot(10, 1, 10, 100);
    let processes = vec![
        snapshot(1, 0, 1, 1),
        root.clone(),
        snapshot(11, 10, 11, 101),
        snapshot(12, 11, 12, 102),
        snapshot(90, 1, 90, 90),
        snapshot(91, 90, 90, 91),
    ];
    let mut original = ObservedProcessTree::new(root.clone());
    let mut optimized = ObservedProcessTree::new(root);
    assert_eq!(
        compare_frame(&mut original, &mut optimized, &processes, &[]),
        [10, 11, 12]
    );
}

#[cfg(target_os = "linux")]
#[test]
fn retains_an_escaped_child_when_its_parent_exits_during_enumeration() {
    use std::cell::Cell;

    let root = snapshot(10, 1, 10, 100);
    let parent = snapshot(11, 10, 10, 101);
    let leaf = snapshot(12, 11, 12, 102);
    for frame in [[&root, &parent, &leaf], [&leaf, &parent, &root]] {
        let parent_exited = Cell::new(false);
        let samples = frame.into_iter().enumerate().map(|(index, p)| {
            if index == 2 {
                parent_exited.set(true);
            }
            p
        });
        let mut tree = ObservedProcessTree::new(root.clone());
        let all = [root.clone(), parent.clone(), leaf.clone()];
        let selected = fixture_scan(&tree, samples, &all, |p, ()| {
            Ok(if p.id == parent.id && parent_exited.get() {
                ProcessImage::Exited
            } else {
                ProcessImage::Live(format!("/fixture/{}", p.id).into())
            })
        })
        .unwrap();
        tree.observe_linux_scan(selected).unwrap();
        let mut orphan = leaf.clone();
        orphan.parent_id = 1;
        let remaining = tree
            .observe_snapshots(&[root.clone(), orphan.clone()])
            .unwrap();
        assert!(remaining.contains(&orphan));
    }
}

#[cfg(target_os = "linux")]
#[test]
fn retains_a_sampled_escaped_leaf_when_its_parent_exits_before_exe_read() {
    let root = snapshot(10, 1, 10, 100);
    let parent = snapshot(11, 10, 10, 101);
    let leaf = snapshot(12, 11, 12, 102);
    let frame = [leaf.clone(), parent.clone(), root.clone()];
    let mut tree = ObservedProcessTree::new(root.clone());
    let selected = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(if p.id == parent.id {
            ProcessImage::Exited
        } else {
            ProcessImage::Live(format!("/fixture/{}", p.id).into())
        })
    })
    .unwrap();
    let owned = tree.observe_linux_scan(selected).unwrap();
    assert_eq!(owned, [root.clone(), leaf.clone()]);
    assert_eq!(tree.known, owned);
    let mut orphan = leaf;
    orphan.parent_id = 1;
    let owned = tree
        .observe_snapshots(&[root.clone(), orphan.clone()])
        .unwrap();
    assert_eq!(owned, [root, orphan]);
}

#[cfg(target_os = "linux")]
#[test]
fn relays_an_escaped_child_through_an_exited_process_group_leader() {
    let root = snapshot(10, 1, 10, 100);
    let leader = snapshot(11, 10, 11, 101);
    let leaf = snapshot(12, 11, 12, 102);
    let frame = [leaf.clone(), leader.clone(), root.clone()];
    let mut tree = ObservedProcessTree::new(root.clone());
    let scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(if p.id == leader.id {
            ProcessImage::Exited
        } else {
            ProcessImage::Live(format!("/fixture/{}", p.id).into())
        })
    })
    .unwrap();

    let owned = tree.observe_linux_scan(scan).unwrap();
    assert_eq!(owned, [root, leaf]);
    assert_eq!(tree.known, owned);
}

#[cfg(target_os = "linux")]
fn scan_after_known_parent_reuse(
    tree: &mut ObservedProcessTree,
    replacement: &ProcessSnapshot,
    leaf: &ProcessSnapshot,
) -> linux::ProcessScan {
    let init = snapshot(1, 0, 1, 1);
    let root = tree.root.clone();
    let relay = snapshot(9, root.id, root.process_group_id, 100);
    let mut previous = snapshot(11, relay.id, 11, 101);
    let first = [root.clone(), relay, previous.clone()];
    let live_image = |p: &ProcessIdentity| ProcessImage::Live(format!("/fixture/{}", p.id).into());
    let scan = fixture_scan(tree, &first, &first, |p, ()| Ok(live_image(p))).unwrap();
    assert_eq!(tree.observe_linux_scan(scan).unwrap(), first);
    assert_eq!(tree.known, first);

    // The relay exits. The old instance is reparented to init and is read live because it is known.
    // The cursor then sees a child of the replacement with a different parent inode.
    previous.parent_id = init.id;
    let init_inode = fixture_inode(&init);
    let root_inode = fixture_inode(&root);
    let replacement_inode = fixture_inode(replacement) + 1;
    let replacement_parent_inode = if replacement.parent_id == root.id {
        root_inode
    } else {
        init_inode
    };
    let sample = |p: &ProcessSnapshot, own, parent| {
        (
            identity(p),
            ProcInodes {
                own,
                parent,
                parent_confirmed: true,
                session: None,
            },
            (),
        )
    };
    linux::resolve_tree_candidates(
        [
            sample(&init, init_inode, None),
            sample(&root, root_inode, Some(init_inode)),
            sample(&previous, fixture_inode(&previous), Some(init_inode)),
            sample(leaf, fixture_inode(leaf), Some(replacement_inode)),
        ]
        .into_iter()
        .map(Ok),
        &root,
        tree.known.iter().map(|p| p.id),
        Some((root.process_group_id, root.started_at_micros)),
        |id| {
            Ok((id == replacement.id).then(|| {
                sample(
                    replacement,
                    replacement_inode,
                    Some(replacement_parent_inode),
                )
            }))
        },
        |p, (), _| Ok(live_image(p)),
    )
    .unwrap()
}

#[cfg(target_os = "linux")]
#[test]
fn recovers_an_escaped_child_after_a_known_parent_pid_is_reused() {
    let root = snapshot(10, 1, 10, 100);
    let replacement = snapshot(11, 10, 10, 110);
    let leaf = snapshot(12, 11, 12, 111);
    let mut tree = ObservedProcessTree::new(root.clone());
    let scan = scan_after_known_parent_reuse(&mut tree, &replacement, &leaf);

    let owned = tree.observe_linux_scan(scan).unwrap();
    assert_eq!(owned, [root, replacement, leaf]);
    assert_eq!(tree.known, owned);
}

#[cfg(target_os = "linux")]
#[test]
fn unrelated_replacements_do_not_inherit_known_pid_ownership() {
    let root = snapshot(10, 1, 10, 100);
    let leaf = snapshot(12, 11, 12, 111);
    for start in [101, 110] {
        let replacement = snapshot(11, 1, 11, start);
        let mut tree = ObservedProcessTree::new(root.clone());
        let scan = scan_after_known_parent_reuse(&mut tree, &replacement, &leaf);

        let owned = tree.observe_linux_scan(scan).unwrap();
        assert_eq!(
            owned.as_slice(),
            std::slice::from_ref(&root),
            "replacement start: {start}"
        );
        assert_eq!(tree.known, owned, "replacement start: {start}");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn an_unrelated_pid_sample_does_not_hide_the_replacement_parents_escaped_leaf() {
    let init = snapshot(1, 0, 1, 1);
    let unrelated = snapshot(11, 1, 11, 80);
    let root = snapshot(10, 1, 10, 100);
    let replacement = snapshot(11, 10, 10, 101);
    let leaf = snapshot(12, 11, 12, 102);
    let frame = [
        init,
        unrelated,
        root.clone(),
        replacement.clone(),
        leaf.clone(),
    ];
    let mut tree = ObservedProcessTree::new(root.clone());
    let selected = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    })
    .unwrap();
    assert_eq!(
        tree.observe_linux_scan(selected).unwrap(),
        [root, replacement, leaf]
    );
}

#[cfg(target_os = "linux")]
#[test]
fn refreshes_a_skipped_parent_only_for_the_instance_witnessed_by_the_child() {
    let init = snapshot(1, 0, 1, 1);
    let root = snapshot(10, 1, 10, 100);
    let unrelated = snapshot(11, 1, 11, 101);
    let replacement = snapshot(11, 10, 10, 101);
    let leaf = snapshot(12, 11, 12, 101);
    let sample = |p: &ProcessSnapshot, own, parent| {
        (
            identity(p),
            ProcInodes {
                own,
                parent,
                parent_confirmed: true,
                session: None,
            },
            (),
        )
    };
    // The cursor visited PID 11 before reuse. Even the start tick is identical.
    for (parent_inode, expect_leaf) in [(111, true), (211, false)] {
        let mut tree = ObservedProcessTree::new(root.clone());
        let scan = linux::resolve_tree_candidates(
            [
                sample(&init, 1, None),
                sample(&root, 10, Some(1)),
                sample(&unrelated, 11, Some(1)),
                sample(&leaf, 12, Some(parent_inode)),
            ]
            .into_iter()
            .map(Ok),
            &root,
            tree.known.iter().map(|p| p.id),
            Some((10, 100)),
            |id| Ok((id == replacement.id).then(|| sample(&replacement, 111, Some(10)))),
            |p, (), _| Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into())),
        )
        .unwrap();
        let owned = tree.observe_linux_scan(scan).unwrap();
        assert!(owned.contains(&replacement));
        assert_eq!(owned.contains(&leaf), expect_leaf);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn follows_two_replaced_ancestors_after_the_enumeration_cursor_passes() {
    let init = snapshot(1, 0, 1, 1);
    let root = snapshot(10, 1, 10, 100);
    let old_grandparent = snapshot(11, 1, 11, 101);
    let old_parent = snapshot(12, 1, 12, 101);
    let grandparent = snapshot(11, 10, 10, 101);
    let parent = snapshot(12, 11, 12, 101);
    let leaf = snapshot(13, 12, 13, 101);
    let sample = |p: &ProcessSnapshot, own, parent| {
        (
            identity(p),
            ProcInodes {
                own,
                parent,
                parent_confirmed: true,
                session: None,
            },
            (),
        )
    };
    let mut tree = ObservedProcessTree::new(root.clone());
    let scan = linux::resolve_tree_candidates(
        [
            sample(&init, 1, None),
            sample(&root, 10, None),
            sample(&old_grandparent, 11, None),
            sample(&old_parent, 12, None),
            sample(&leaf, 13, Some(112)),
        ]
        .into_iter()
        .map(Ok),
        &root,
        tree.known.iter().map(|p| p.id),
        Some((10, 100)),
        |id| {
            Ok(match id {
                11 => Some(sample(&grandparent, 111, Some(10))),
                12 => Some(sample(&parent, 112, Some(111))),
                _ => None,
            })
        },
        |p, (), _| Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into())),
    )
    .unwrap();
    let owned = tree.observe_linux_scan(scan).unwrap();
    assert!(
        owned.contains(&leaf),
        "escaped leaf lost after both ancestors were replaced"
    );
}

#[test]
fn path_failures_preserve_lineage_filtering_and_group_membership() {
    let root = snapshot(10, 1, 10, 100);
    let processes = vec![
        root.clone(),
        snapshot(11, 10, 11, 101),
        snapshot(12, 11, 12, 102),
        snapshot(13, 11, 10, 103),
        snapshot(90, 1, 90, 90),
    ];
    for unreadable in [
        vec![11],
        vec![10],
        vec![12, 13],
        vec![90],
        vec![10, 11, 12, 13],
    ] {
        let mut original = ObservedProcessTree::new(root.clone());
        let mut optimized = ObservedProcessTree::new(root.clone());
        compare_frame(&mut original, &mut optimized, &processes, &unreadable);
        // A new escaped child cannot be attributed through an unreadable parent.
        if unreadable == [11] {
            assert!(!optimized.known.iter().any(|process| process.id == 12));
            #[cfg(target_os = "macos")]
            assert!(optimized.known.iter().any(|process| process.id == 13));
            #[cfg(target_os = "linux")]
            {
                assert!(!optimized.known.iter().any(|process| process.id == 13));
                let (selected, _) = filtered(&optimized, &processes, &unreadable);
                assert!(matches!(
                    optimized.observe_snapshots(&selected),
                    Err(crate::PlatformError::Invalid(message))
                        if message.contains("unattributed PID 13")
                ));
            }
        }
    }
}

#[test]
fn retains_reparented_descendants_and_forgets_reused_pids() {
    let root = snapshot(10, 1, 10, 100);
    let mut original = ObservedProcessTree::new_following_root_exec(root.clone());
    let mut optimized = ObservedProcessTree::new_following_root_exec(root.clone());
    let mut execed = root.clone();
    execed.executable = "/fixture/execed-root".into();
    let mut execed_child = snapshot(12, 1, 12, 102);
    execed_child.executable = "/fixture/execed-child".into();
    let frames = [
        vec![
            root.clone(),
            snapshot(11, 10, 11, 101),
            snapshot(12, 11, 12, 102),
        ],
        vec![
            root.clone(),
            snapshot(12, 1, 12, 102),
            snapshot(13, 12, 13, 103),
        ],
        vec![execed.clone(), execed_child, snapshot(13, 1, 13, 103)],
        vec![execed, snapshot(12, 1, 12, 900), snapshot(13, 1, 13, 103)],
        vec![snapshot(13, 1, 13, 103), snapshot(14, 13, 14, 104)],
        vec![snapshot(90, 1, 90, 90)],
    ];
    for frame in frames {
        compare_frame(&mut original, &mut optimized, &frame, &[]);
    }
}

#[test]
fn still_rejects_root_pid_reuse_and_strict_root_exec() {
    let root = snapshot(10, 1, 10, 100);
    let mut execed = root.clone();
    execed.executable = "/different".into();
    for changed in [snapshot(10, 1, 10, 999), execed] {
        let mut original = ObservedProcessTree::new(root.clone());
        let mut optimized = ObservedProcessTree::new(root.clone());
        compare_frame(
            &mut original,
            &mut optimized,
            std::slice::from_ref(&changed),
            &[],
        );
        let (selected, reads) = filtered(&optimized, &[changed], &[]);
        assert_eq!(reads, [10]);
        assert!(optimized.observe_snapshots(&selected).is_err());
    }
}

#[test]
fn differential_snapshots_preserve_results_across_topologies_and_read_failures() {
    differential_frames(false, |original, optimized, processes, unreadable| {
        compare_frame(original, optimized, processes, unreadable);
    });
}

#[cfg(target_os = "linux")]
#[test]
fn differential_linux_scans_preserve_results_across_topologies_and_read_failures() {
    differential_frames(true, |original, optimized, processes, unreadable| {
        let actual = fixture_scan(optimized, processes, processes, |p, ()| {
            Ok(if unreadable.contains(&p.id) {
                ProcessImage::Unavailable
            } else {
                ProcessImage::Live(format!("/fixture/{}", p.id).into())
            })
        })
        .and_then(|scan| optimized.observe_linux_scan(scan));
        assert_matches_full_frame(original, optimized, processes, unreadable, actual);
    });
}

fn differential_frames(
    consistent_lineage: bool,
    compare: impl Fn(&mut ObservedProcessTree, &mut ObservedProcessTree, &[ProcessSnapshot], &[u32]),
) {
    // Fixed seed: exercise reversed enumeration, foreign trees, PGIDs, stale
    // identities and missing paths without nondeterministic live-process races.
    let mut random = 0x8723_u64;
    let mut next = || {
        random = random.wrapping_mul(6364136223846793005).wrapping_add(1);
        random >> 32
    };
    for _ in 0..500 {
        let root = snapshot(10, 1, 10, 100);
        let known = vec![snapshot(20, 10, 20, 110), snapshot(30, 1, 30, 120)];
        let group = (next() % 2 == 0).then_some(10);
        let mut original =
            ObservedProcessTree::new_with_owned_processes(root.clone(), group, None, known.clone());
        let mut optimized =
            ObservedProcessTree::new_with_owned_processes(root.clone(), group, None, known);
        for _ in 0..4 {
            let mut processes = vec![root.clone()];
            let mut unreadable = Vec::new();
            for id in 11..70 {
                let mut parent = match next() % 4 {
                    0 => 1,
                    1 => 10,
                    _ => 11 + (next() % 59) as u32,
                };
                let pgid = if next() % 3 == 0 { 10 } else { id };
                let start = if next() % 3 == 0 { 90 } else { id as u64 + 90 };
                // Linux validates parent age. Lower PIDs also keep these fixtures acyclic.
                if consistent_lineage && parent >= 10 && (parent >= id || start < 100) {
                    parent = 1;
                }
                if next() % 5 == 0 {
                    unreadable.push(id);
                }
                if next() % 5 != 0 {
                    processes.push(snapshot(id, parent, pgid, start));
                }
            }
            processes.reverse();
            compare(&mut original, &mut optimized, &processes, &unreadable);
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn pending_parent_cannot_relay_desktop_ownership_to_its_group_member() {
    let root = snapshot(10, 1, 10, 100);
    let parent = snapshot(11, 10, 11, 101);
    let child = snapshot(12, 11, 10, 102);
    let known = snapshot(13, 11, 10, 103);
    let frame = [root.clone(), parent.clone(), child.clone(), known.clone()];
    let mut tree = ObservedProcessTree::new_with_owned_processes(
        root.clone(),
        Some(10),
        Some(100),
        vec![root.clone(), known.clone()],
    );
    tree.set_desktop_instance_id("desktop".into());
    let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    })
    .unwrap();
    scan.set_ownership_markers(parent.id, Some("desktop"), None);
    scan.set_ownership_markers(child.id, None, None);
    scan.set_ownership_markers(known.id, None, None);
    scan.set_unknown_schema_fixture("/fixture/future.json".into(), 99);
    assert_eq!(tree.observe_linux_scan(scan).unwrap(), [root, known]);
    assert_eq!(
        tree.last_pending.iter().map(|p| p.pid).collect::<Vec<_>>(),
        [parent.id, child.id]
    );
}

#[cfg(target_os = "linux")]
#[test]
fn same_group_startup_sibling_with_unbound_service_marker_is_pending() {
    let launcher = snapshot(9, 1, 9, 99);
    let root = snapshot(10, 9, 9, 100);
    let sibling = snapshot(11, 9, 9, 101);
    let frame = [launcher.clone(), root.clone(), sibling.clone()];
    let mut tree = ObservedProcessTree::new_with_owned_processes(
        root.clone(),
        Some(9),
        Some(99),
        frame.to_vec(),
    );
    tree.set_desktop_instance_id("desktop".into());
    let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    })
    .unwrap();
    scan.set_ownership_markers(launcher.id, None, None);
    scan.set_ownership_markers(sibling.id, None, Some("unbound"));
    let owned = tree.observe_linux_scan(scan).unwrap();
    assert!(owned.contains(&launcher) && owned.contains(&root));
    assert!(!owned.contains(&sibling));
    assert_eq!(
        tree.last_pending,
        [super::PendingCandidate {
            pid: sibling.id,
            reason: super::PendingReason::UnverifiedEnvOnly
        }]
    );
    for readable in [false, true] {
        let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
            Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
        })
        .unwrap();
        scan.set_ownership_markers(launcher.id, None, None);
        if readable {
            scan.set_ownership_markers(sibling.id, None, None);
        } else {
            assert!(scan.ownership_markers(sibling.id).is_none());
        }
        let owned = tree.observe_linux_scan(scan).unwrap();
        assert_eq!(owned.contains(&sibling), readable);
        assert_eq!(tree.last_pending.is_empty(), readable);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn future_schema_guards_residual_candidates_without_disabling_live_lineage() {
    let root = snapshot(10, 1, 10, 100);
    let ordinary = snapshot(11, 10, 10, 101);
    let descendant = snapshot(12, 11, 12, 102);
    let residual = snapshot(13, 10, 13, 103);
    let frame = [
        root.clone(),
        ordinary.clone(),
        descendant.clone(),
        residual.clone(),
    ];
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    })
    .unwrap();
    scan.set_ownership_markers(ordinary.id, None, None);
    scan.set_ownership_markers(descendant.id, Some("desktop"), None);
    scan.set_ownership_markers(residual.id, Some("desktop"), None);
    scan.set_unknown_schema_fixture("/fixture/service-registry/future.json".into(), 99);
    assert_eq!(
        tree.observe_linux_scan(scan).unwrap(),
        [root, ordinary, descendant]
    );
    assert_eq!(
        tree.last_pending,
        [super::PendingCandidate {
            pid: residual.id,
            reason: super::PendingReason::UnknownSchemaPresent
        }]
    );
    let warning = serde_json::to_value(&tree.last_unknown_schema_warnings[0]).unwrap();
    assert_eq!(warning["path"], "/fixture/service-registry/future.json");
    assert_eq!(warning["schema_version"], 99);
    assert!(warning["duration_secs"].is_number());
    assert_eq!(warning["affected_pending_count"], 1);
    assert!(warning["recommended_action"].is_string());
    assert!(!tree.transferred.ids().any(|id| id == residual.id));
}

#[cfg(target_os = "linux")]
#[test]
fn prepared_child_is_pending_until_bound_even_when_adopted_and_group_changed() {
    use crate::independent_service::{ProcessInstance, RecordState, ServiceRecord};
    let root = snapshot(10, 1, 10, 100);
    let child = snapshot(12, 10, 12, 102);
    let desktop = snapshot(13, 10, 13, 103);
    let instance = ProcessInstance {
        pid: child.id,
        start_time: child.started_at_micros,
        stat_inode: fixture_inode(&child),
    };
    let supervisor = ProcessInstance {
        pid: 11,
        start_time: 101,
        stat_inode: 11,
    };
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    for (state, marker, expected) in [
        (
            None,
            Some("service"),
            Some(super::PendingReason::UnverifiedEnvOnly),
        ),
        (
            Some(RecordState::Prepared),
            Some("service"),
            Some(super::PendingReason::PreparedUnbound),
        ),
        (Some(RecordState::Committed), None, None),
        (None, None, None),
    ] {
        let frame = [root.clone(), child.clone(), desktop.clone()];
        let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
            Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
        })
        .unwrap();
        scan.set_ownership_markers(child.id, None, marker);
        scan.set_ownership_markers(desktop.id, Some("desktop"), None);
        if let Some(state) = state {
            scan.evidence.registrations.push(ServiceRecord {
                schema_version: 2,
                service_instance_id: "service".into(),
                generation: 1,
                supervisor,
                supervisor_sid: 11,
                supervisor_pgid: 11,
                children: if state == RecordState::Prepared {
                    Vec::new()
                } else {
                    vec![instance]
                },
                state,
                extensions: None,
                is_legacy_v1: false,
                leader_verified: true,
            });
        }
        assert_eq!(
            tree.observe_linux_scan(scan).unwrap(),
            [root.clone(), desktop.clone()]
        );
        assert_eq!(
            tree.last_pending
                .iter()
                .find(|p| p.pid == child.id)
                .map(|p| p.reason),
            expected
        );
        assert_eq!(
            tree.transferred.ids().any(|id| id == child.id),
            expected.is_none()
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn unconfirmed_exited_session_cannot_relay_desktop_cleanup() {
    let root = snapshot(10, 1, 10, 100);
    let session_leader = snapshot(11, 10, 11, 101);
    let worker = snapshot(12, 11, 12, 102);
    for (history, replaced, marker, desktop, expected) in [
        (false, false, None, true, false),
        (false, false, Some("desktop"), true, true),
        (true, false, None, true, true),
        (true, true, None, true, false),
        (false, false, None, false, true), // Host traverses verified exited leaders.
    ] {
        let mut tree = ObservedProcessTree::new(root.clone());
        if desktop {
            tree.set_desktop_instance_id("desktop".into());
        }
        let frame = |live: bool, inode: u64| {
            let all = [&root, &session_leader, &worker];
            let samples = all
                .into_iter()
                .filter(|p| !live || p.id != worker.id)
                .map(|p| {
                    let instance = |p: &ProcessSnapshot| {
                        if p.id == session_leader.id {
                            inode
                        } else {
                            fixture_inode(p)
                        }
                    };
                    Ok((
                        identity(p),
                        ProcInodes {
                            own: instance(p),
                            parent: all
                                .iter()
                                .find(|m| m.id == p.parent_id)
                                .map(|m| instance(m)),
                            parent_confirmed: true,
                            session: Some(if p.id == root.id {
                                root.id
                            } else {
                                session_leader.id
                            }),
                        },
                        (),
                    ))
                });
            linux::resolve_tree_candidates(
                samples,
                &root,
                [root.id],
                Some((10, 100)),
                |_| Ok(None),
                |p, (), _| {
                    Ok(if !live && p.id == session_leader.id {
                        ProcessImage::Exited
                    } else {
                        ProcessImage::Live(format!("/fixture/{}", p.id).into())
                    })
                },
            )
            .unwrap()
        };
        let inode = fixture_inode(&session_leader);
        if history {
            let mut first = frame(true, inode);
            first.set_ownership_markers(session_leader.id, Some("desktop"), None);
            assert!(
                tree.observe_linux_scan(first)
                    .unwrap()
                    .contains(&session_leader)
            );
        }
        let mut scan = frame(false, inode + u64::from(replaced));
        assert!(scan.replaced.is_empty());
        scan.set_ownership_markers(worker.id, marker, None);
        assert_eq!(
            tree.observe_linux_scan(scan).unwrap().contains(&worker),
            expected
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn ownership_interleavings_match_independent_birth_and_binding_model() {
    use crate::independent_service::{ProcessInstance, RecordState, ServiceRecord};
    let root = snapshot(10, 1, 10, 100);
    let child = snapshot(12, 10, 12, 102);
    let desktop = snapshot(13, 10, 13, 103);
    let supervisor = ProcessInstance {
        pid: 11,
        start_time: 101,
        stat_inode: 11,
    };
    let child_instance = ProcessInstance {
        pid: child.id,
        start_time: child.started_at_micros,
        stat_inode: fixture_inode(&child),
    };
    let mut rng = 0x79ac3743_u32;
    let mut next = || {
        rng ^= rng << 13;
        rng ^= rng >> 17;
        rng ^= rng << 5;
        rng
    };
    for _ in 0..256 {
        let mut tree = ObservedProcessTree::new(root.clone());
        tree.set_desktop_instance_id("desktop".into());
        let mut published = true;
        let mut bound = false;
        let mut observed_binding = false;
        let mut leader_alive = true;
        for _ in 0..12 {
            match next() % 5 {
                0 if leader_alive => bound = true,
                1 => leader_alive = false,
                2 if !leader_alive && (!bound || observed_binding) => published = false,
                _ => {}
            }
            let frame = [root.clone(), child.clone(), desktop.clone()];
            let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
                Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
            })
            .unwrap();
            if published {
                scan.evidence.registrations.push(ServiceRecord {
                    schema_version: 2,
                    service_instance_id: "svc".into(),
                    generation: 1 + u64::from(bound),
                    supervisor,
                    supervisor_pgid: 11,
                    supervisor_sid: 11,
                    children: if bound { vec![child_instance] } else { vec![] },
                    state: if bound {
                        RecordState::Committed
                    } else {
                        RecordState::Prepared
                    },
                    extensions: None,
                    is_legacy_v1: false,
                    leader_verified: true,
                });
            }
            scan.set_ownership_markers(child.id, None, (next().is_multiple_of(2)).then_some("svc"));
            scan.set_ownership_markers(desktop.id, Some("desktop"), None);
            observed_binding |= published && bound;
            let owned = tree.observe_linux_scan(scan).unwrap();
            assert_eq!(owned, [root.clone(), desktop.clone()]);
            assert_eq!(
                tree.transferred.ids().any(|pid| pid == child.id),
                observed_binding
            );
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn grandchild_with_lost_parent_edge_needs_prior_transfer_evidence() {
    use crate::independent_service::{ProcessInstance, RecordState, ServiceRecord};
    let root = snapshot(10, 1, 10, 100);
    let child = snapshot(12, 10, 12, 102);
    let grandchild = snapshot(13, 12, 13, 103);
    for (seen_live_edge, marker) in [
        (true, Some("service")),
        (false, Some("service")),
        (false, None),
    ] {
        let mut tree = ObservedProcessTree::new(root.clone());
        tree.set_desktop_instance_id("desktop".into());
        let image =
            |p: &ProcessIdentity, ()| Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()));
        if seen_live_edge {
            let frame = [root.clone(), child.clone(), grandchild.clone()];
            let mut scan = fixture_scan(&tree, &frame, &frame, image).unwrap();
            scan.evidence.registrations.push(ServiceRecord {
                schema_version: 2,
                service_instance_id: "service".into(),
                generation: 2,
                supervisor: ProcessInstance {
                    pid: 11,
                    start_time: 101,
                    stat_inode: 42,
                },
                supervisor_pgid: 11,
                supervisor_sid: 11,
                children: vec![ProcessInstance {
                    pid: child.id,
                    start_time: child.started_at_micros,
                    stat_inode: fixture_inode(&child),
                }],
                state: RecordState::Committed,
                extensions: None,
                is_legacy_v1: false,
                leader_verified: true,
            });
            scan.set_ownership_markers(grandchild.id, None, marker);
            assert_eq!(
                tree.observe_linux_scan(scan).unwrap().as_slice(),
                std::slice::from_ref(&root)
            );
        }
        let adopted = ProcessSnapshot {
            parent_id: root.id,
            ..grandchild.clone()
        };
        let frame = [root.clone(), adopted.clone()];
        let mut scan = fixture_scan(&tree, &frame, &frame, image).unwrap();
        scan.set_ownership_markers(adopted.id, None, marker);
        assert_eq!(
            tree.observe_linux_scan(scan).unwrap().as_slice(),
            std::slice::from_ref(&root)
        );
        assert_eq!(
            tree.transferred.ids().any(|pid| pid == adopted.id),
            seen_live_edge
        );
        let reason = if seen_live_edge {
            None
        } else if marker.is_some() {
            Some(super::PendingReason::UnverifiedEnvOnly)
        } else {
            Some(super::PendingReason::MissingEvidence)
        };
        assert_eq!(
            tree.last_pending.first().map(|candidate| candidate.reason),
            reason
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn legacy_registration_disappearing_at_handoff_guards_adopted_child_until_expiry() {
    use crate::independent_service::{ProcessInstance, RecordState, ServiceRecord};
    let launcher = snapshot(9, 1, 9, 99);
    let root = snapshot(10, 9, 9, 100);
    let leader = snapshot(11, 9, 11, 101);
    let worker = snapshot(12, 10, 12, 102);
    let mut launch_tree = ObservedProcessTree::new(launcher.clone());
    launch_tree.set_desktop_instance_id("desktop".into());
    let image =
        |p: &ProcessIdentity, ()| Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()));
    let frame = [launcher.clone(), leader.clone()];
    let mut scan = fixture_scan(&launch_tree, &frame, &frame, image).unwrap();
    scan.evidence.registrations.push(ServiceRecord {
        schema_version: 1,
        service_instance_id: "v1-11-101".into(),
        generation: 0,
        supervisor: ProcessInstance {
            pid: leader.id,
            start_time: leader.started_at_micros,
            stat_inode: fixture_inode(&leader),
        },
        supervisor_pgid: leader.id,
        supervisor_sid: leader.id,
        children: vec![],
        state: RecordState::Prepared,
        extensions: None,
        is_legacy_v1: true,
        leader_verified: true,
    });
    scan.evidence.v1_ambiguity_present = true;
    assert_eq!(
        launch_tree
            .observe_linux_scan_at(scan, 0)
            .unwrap()
            .as_slice(),
        std::slice::from_ref(&launcher)
    );
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    tree.take_service_observations_from(&mut launch_tree);
    let frame = [root.clone(), worker.clone()];
    let mut scan = fixture_scan(&tree, &frame, &frame, image).unwrap();
    scan.set_ownership_markers(worker.id, Some("desktop"), None);
    assert_eq!(
        tree.observe_linux_scan_at(scan, 1_000).unwrap().as_slice(),
        std::slice::from_ref(&root)
    );
    assert_eq!(
        tree.last_pending,
        [super::PendingCandidate {
            pid: worker.id,
            reason: super::PendingReason::V1AmbiguityWindow
        }]
    );
    assert!(!tree.transferred.ids().any(|pid| pid == worker.id));
    let mut scan = fixture_scan(&tree, &frame, &frame, image).unwrap();
    scan.set_ownership_markers(worker.id, Some("desktop"), None);
    assert_eq!(
        tree.observe_linux_scan_at(scan, 31_000).unwrap(),
        [root, worker]
    );
}

#[cfg(target_os = "linux")]
pub(crate) fn test_legacy_ownership_at(
    evidence: crate::independent_service::CollectedEvidence,
    now: u64,
    pending: bool,
) {
    let root = snapshot(u32::MAX - 1, 1, u32::MAX - 1, 100);
    let worker = snapshot(u32::MAX - 2, root.id, u32::MAX - 2, 102);
    let frame = [root.clone(), worker.clone()];
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    })
    .unwrap();
    scan.set_ownership_markers(worker.id, Some("desktop"), None);
    scan.evidence = evidence;
    let owned = tree.observe_linux_scan_at(scan, now).unwrap();
    if pending {
        assert_eq!(owned.as_slice(), std::slice::from_ref(&root));
        assert_eq!(
            tree.last_pending,
            [super::PendingCandidate {
                pid: worker.id,
                reason: super::PendingReason::V1AmbiguityWindow,
            }]
        );
    } else {
        assert_eq!(owned, frame);
        assert!(tree.last_pending.is_empty());
    }
    assert!(!tree.test_is_transferred(worker.id));
}

#[cfg(target_os = "linux")]
pub(crate) fn test_paused_legacy_sequence<R>(
    before: crate::independent_service::CollectedEvidence,
    now: u64,
    resume: impl FnOnce() -> R,
) where
    R: IntoIterator<Item = (u64, crate::independent_service::CollectedEvidence, bool)>,
{
    let key = before.registrations[0].legacy_key();
    let root = snapshot(u32::MAX - 1, 1, u32::MAX - 1, 100);
    let worker = snapshot(u32::MAX - 2, root.id, u32::MAX - 2, 101);
    let frame = [root.clone(), worker.clone()];
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    let sample = |tree: &ObservedProcessTree, evidence| {
        let mut scan = fixture_scan(tree, &frame, &frame, |p, ()| {
            Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
        })
        .unwrap();
        scan.set_ownership_markers(worker.id, Some("desktop"), None);
        scan.evidence = evidence;
        scan
    };
    let scan = sample(&tree, before);
    assert_eq!(
        tree.observe_linux_scan_at(scan, now).unwrap().as_slice(),
        std::slice::from_ref(&root)
    );
    assert_eq!(tree.observed_v1_services.get(&key), Some(&None));
    for (time, evidence, pending) in resume() {
        let scan = sample(&tree, evidence);
        let owned = tree.observe_linux_scan_at(scan, time).unwrap();
        if pending {
            assert_eq!(owned.as_slice(), std::slice::from_ref(&root), "at {time}");
            assert_eq!(
                tree.last_pending,
                [super::PendingCandidate {
                    pid: worker.id,
                    reason: super::PendingReason::V1AmbiguityWindow,
                }],
                "at {time}"
            );
        } else {
            assert_eq!(owned, frame, "at {time}");
            assert!(!tree.observed_v1_services.contains_key(&key));
            assert!(tree.last_pending.is_empty());
        }
        assert!(!tree.test_is_transferred(worker.id));
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn test_paused_scan_keeps_service_transfer_and_authorizes_desktop(
    evidence: crate::independent_service::CollectedEvidence,
    now: u64,
) {
    let leader = evidence.registrations[0].supervisor;
    assert!(evidence.registrations[0].is_legacy_v1);
    assert!(
        evidence
            .expired_legacy_services
            .contains(&evidence.registrations[0].legacy_key())
    );
    let root = snapshot(u32::MAX - 1, 1, u32::MAX - 1, 100);
    let service_worker = snapshot(u32::MAX - 2, leader.pid, leader.pid, leader.start_time + 1);
    let desktop_worker = snapshot(u32::MAX - 3, root.id, u32::MAX - 3, 102);
    let frame = [&root, &service_worker, &desktop_worker];
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    // Model a child whose registered parent vanished before its PID was sampled.
    // Its sampled parent inode still gives positive service lineage evidence.
    let samples = frame
        .into_iter()
        .zip([None, Some(leader.stat_inode), Some(fixture_inode(&root))])
        .map(|(p, parent)| {
            Ok((
                identity(p),
                ProcInodes {
                    own: fixture_inode(p),
                    parent,
                    parent_confirmed: true,
                    session: None,
                },
                (),
            ))
        });
    let mut scan = linux::resolve_tree_candidates(
        samples,
        &root,
        frame.map(|p| p.id),
        None,
        |_| Ok(None),
        |p, (), _| Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into())),
    )
    .unwrap();
    // The fixture consumes already collected registry evidence; no HOME reread.
    scan.locked_registry = true;
    scan.evidence = evidence;
    scan.set_ownership_markers(desktop_worker.id, Some("desktop"), None);
    assert_eq!(
        tree.observe_linux_scan_at(scan, now).unwrap(),
        [root, desktop_worker.clone()]
    );
    assert!(tree.last_pending.is_empty());
    assert!(tree.test_is_transferred(service_worker.id));
    assert!(!tree.test_is_transferred(desktop_worker.id));
}

#[cfg(target_os = "linux")]
#[test]
fn late_lockless_legacy_transfer_requires_matching_leader_and_parent_instances() {
    use std::fs;
    use std::os::unix::{
        fs::{MetadataExt, PermissionsExt},
        process::CommandExt,
    };
    use std::process::{Command, Stdio};
    const TEST: &str = "process::observation_tests::late_lockless_legacy_transfer_requires_matching_leader_and_parent_instances";
    const CHILD: &str = "CODEXHOST_TEST_LATE_LEGACY";
    if std::env::var_os(CHILD).is_none() {
        linux::tests::run_with_writable_home("codexhost-late-legacy-XXXXXX", |home| {
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST])
                .env("HOME", home)
                .env(CHILD, "1")
                .output()
                .unwrap()
        });
        return;
    }
    let mut leader = Command::new("/bin/cat")
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let raw = crate::process_snapshot(leader.id()).unwrap();
    let pin = fs::File::open(format!("/proc/{}/stat", raw.id)).unwrap();
    let inode = pin.metadata().unwrap().ino();
    let root = snapshot(u32::MAX - 1, 1, u32::MAX - 1, raw.started_at_micros - 1);
    let l = ProcessSnapshot {
        parent_id: root.id,
        ..raw.clone()
    };
    let c = snapshot(u32::MAX - 2, l.id, u32::MAX - 2, l.started_at_micros + 1);
    let d = snapshot(u32::MAX - 3, l.id, root.id, c.started_at_micros);
    let path = std::path::PathBuf::from(std::env::var_os("HOME").unwrap())
        .join(".codexhost/independent-processes");
    fs::create_dir_all(&path).unwrap();
    let record = path.join("late.json");
    let stale = path.join("stale.json");
    let write = |path: &std::path::Path, start, inode| {
        fs::write(
            path,
            serde_json::to_vec(&serde_json::json!({
                "pid": l.id, "started_at_micros": start, "executable": l.executable,
                "stat_inode": inode,
            }))
            .unwrap(),
        )
        .unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    };
    write(&stale, l.started_at_micros - 1, inode);
    let image = |p: &ProcessIdentity, (), _: &mut ProcInodes| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    };
    let frame = [
        (root.clone(), fixture_inode(&root), None),
        (l.clone(), inode, Some(fixture_inode(&root))),
        (c.clone(), fixture_inode(&c), Some(inode)),
        (d.clone(), fixture_inode(&d), Some(inode + 1)),
    ];
    let scan = |frame: &[(ProcessSnapshot, u64, Option<u64>)]| {
        linux::resolve_tree_candidates(
            frame.iter().map(|(p, own, parent)| {
                Ok((
                    identity(p),
                    ProcInodes {
                        own: *own,
                        parent: *parent,
                        parent_confirmed: true,
                        session: None,
                    },
                    (),
                ))
            }),
            &root,
            [root.id, d.id],
            Some((root.id, root.started_at_micros)),
            |_| Ok(None),
            image,
        )
        .unwrap()
    };
    let mut tree = ObservedProcessTree::new_with_owned_processes(
        root.clone(),
        Some(root.id),
        None,
        vec![d.clone()],
    );
    for record_inode in [inode + 1, inode] {
        let frame = scan(&frame);
        assert!(!frame.locked_registry && frame.evidence.registrations.is_empty());
        write(&record, l.started_at_micros, record_inode);
        let owned = tree.observe_linux_scan(frame).unwrap();
        assert!(owned.iter().any(|p| p.id == d.id));
        assert!(!tree.test_is_transferred(d.id));
        for p in [&l, &c] {
            assert_eq!(tree.test_is_transferred(p.id), record_inode == inode);
            assert_eq!(owned.iter().any(|q| q.id == p.id), record_inode != inode);
        }
        assert!(stale.exists());
        fs::remove_file(&record).unwrap();
    }
    drop(leader.stdin.take());
    assert!(leader.wait().unwrap().success());
    fs::remove_file(stale).unwrap();
    let mut session = ObservedProcessTree::new_with_process_group(
        d.clone(),
        Some(root.id),
        Some(root.started_at_micros),
    );
    session.set_desktop_instance_id("desktop".into());
    session.take_service_observations_from(&mut tree);
    let c = ProcessSnapshot {
        parent_id: d.id,
        ..c
    };
    let frame = [d, c.clone()];
    let mut adopted = fixture_scan(&session, &frame, &frame, |p, ()| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    })
    .unwrap();
    adopted.set_ownership_markers(c.id, Some("desktop"), None);
    let owned = session.observe_linux_scan(adopted).unwrap();
    assert!(!owned.iter().any(|p| p.id == c.id));
    assert!(session.test_is_transferred(c.id));
}

#[cfg(target_os = "linux")]
#[test]
fn rediscovered_same_tick_session_leader_replaces_its_old_pin() {
    let root = snapshot(10, 1, 10, 100);
    let leader = snapshot(u32::MAX, root.id, u32::MAX, 101);
    let worker = snapshot(12, leader.id, leader.id, 102);
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    let frame = |inode, exited| {
        let samples = [&root, &leader, &worker]
            .into_iter()
            .filter(|p| exited || p.id != worker.id)
            .map(|p| {
                Ok((
                    identity(p),
                    ProcInodes {
                        own: if p.id == leader.id {
                            inode
                        } else {
                            fixture_inode(p)
                        },
                        parent: if p.id == leader.id {
                            Some(fixture_inode(&root))
                        } else if p.id == worker.id {
                            Some(inode)
                        } else {
                            None
                        },
                        parent_confirmed: true,
                        session: Some(if p.id == root.id { root.id } else { leader.id }),
                    },
                    (),
                ))
            });
        let mut scan = linux::resolve_tree_candidates(
            samples,
            &root,
            [root.id, leader.id],
            Some((root.id, 100)),
            |_| Ok(None),
            |p, (), _| {
                Ok(if p.id == leader.id && exited {
                    ProcessImage::Exited
                } else {
                    ProcessImage::Live(format!("/fixture/{}", p.id).into())
                })
            },
        )
        .unwrap();
        scan.set_ownership_markers(leader.id, Some("desktop"), None);
        scan
    };
    assert!(
        tree.observe_linux_scan(frame(1100, false))
            .unwrap()
            .contains(&leader)
    );
    tree.known_instances.get_mut(&leader.id).unwrap().pin =
        Some(std::fs::File::open("/proc/self/stat").unwrap());
    assert!(
        tree.observe_linux_scan(frame(1101, false))
            .unwrap()
            .contains(&leader)
    );
    let replacement = &tree.known_instances[&leader.id];
    assert_eq!(replacement.inode, 1101);
    assert!(
        replacement.pin.is_none(),
        "synthetic replacement cannot keep the old open file"
    );
    let mut stable = frame(1101, false);
    // No marker rescue: the replacement must still be known in the next scan.
    stable.set_ownership_markers(leader.id, None, None);
    assert!(tree.observe_linux_scan(stable).unwrap().contains(&leader));
    assert!(
        tree.observe_linux_scan(frame(1101, true))
            .unwrap()
            .contains(&worker)
    );
}

#[cfg(target_os = "linux")]
#[test]
fn rediscovered_helper_does_not_authorize_service_only_child() {
    let root = snapshot(10, 1, 10, 100);
    let helper = snapshot(11, 1, 11, 101);
    let worker = snapshot(12, 11, 12, 102);
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    let frame = [root.clone(), helper.clone(), worker.clone()];
    let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    })
    .unwrap();
    scan.set_ownership_markers(helper.id, Some("desktop"), None);
    scan.set_ownership_markers(worker.id, None, Some("unbound-service"));
    assert_eq!(tree.observe_linux_scan(scan).unwrap(), [root, helper]);
    assert_eq!(
        tree.last_pending,
        [super::PendingCandidate {
            pid: worker.id,
            reason: super::PendingReason::UnverifiedEnvOnly
        }]
    );
    assert!(!tree.test_is_transferred(worker.id));
}

#[cfg(target_os = "linux")]
#[test]
fn in_tree_cross_group_child_without_parseable_env_is_pending_without_independent_proof() {
    let root = snapshot(10, 1, 10, 100);
    let parent = snapshot(11, 10, 10, 101);
    let ambiguous = snapshot(12, 11, 12, 102);
    let desktop = snapshot(13, 11, 13, 103);
    let frame = [
        root.clone(),
        parent.clone(),
        ambiguous.clone(),
        desktop.clone(),
    ];
    let mut tree = ObservedProcessTree::new(root.clone());
    tree.set_desktop_instance_id("desktop".into());
    let mut scan = fixture_scan(&tree, &frame, &frame, |p, ()| {
        Ok(ProcessImage::Live(format!("/fixture/{}", p.id).into()))
    })
    .unwrap();
    assert!(scan.ownership_markers(ambiguous.id).is_none());
    scan.set_ownership_markers(parent.id, None, None);
    scan.set_ownership_markers(desktop.id, Some("desktop"), None);
    assert_eq!(
        tree.observe_linux_scan(scan).unwrap(),
        [root, parent, desktop]
    );
    assert_eq!(
        tree.last_pending,
        [super::PendingCandidate {
            pid: ambiguous.id,
            reason: super::PendingReason::MissingEvidence,
        }]
    );
    assert!(!tree.test_is_transferred(ambiguous.id));
}

#[cfg(target_os = "linux")]
#[test]
fn late_lockless_v1_evidence_revokes_residual_cleanup_in_same_round() {
    late_v1_ownership_fixture(
        "late_lockless_v1_evidence_revokes_residual_cleanup_in_same_round",
        false,
    );
}

#[cfg(target_os = "linux")]
#[test]
fn v1_leader_with_desktop_marker_is_env_conflict_in_both_primary_and_late_paths() {
    late_v1_ownership_fixture(
        "v1_leader_with_desktop_marker_is_env_conflict_in_both_primary_and_late_paths",
        true,
    );
}

#[cfg(target_os = "linux")]
fn late_v1_ownership_fixture(test: &str, conflict: bool) {
    use std::fs;
    use std::os::unix::{
        fs::{MetadataExt, PermissionsExt},
        process::CommandExt,
    };
    use std::process::{Command, Stdio};
    const CHILD: &str = "CODEXHOST_TEST_LATE_V1_RESIDUAL";
    if std::env::var_os(CHILD).is_none() {
        linux::tests::run_with_writable_home("codexhost-late-v1-residual-XXXXXX", |home| {
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &format!("process::observation_tests::{test}")])
                .env("HOME", home)
                .env(CHILD, "1")
                .output()
                .unwrap()
        });
        return;
    }
    let mut leader = Command::new("/bin/cat")
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let live = crate::process_snapshot(leader.id()).unwrap();
    let inode = fs::metadata(format!("/proc/{}/stat", live.id))
        .unwrap()
        .ino();
    let root = snapshot(u32::MAX - 1, 1, u32::MAX - 1, live.started_at_micros - 1);
    let worker = snapshot(u32::MAX - 2, root.id, u32::MAX - 2, live.started_at_micros);
    let adopted_leader = ProcessSnapshot {
        parent_id: root.id,
        ..live
    };
    let path = std::path::PathBuf::from(std::env::var_os("HOME").unwrap())
        .join(".codexhost/independent-processes");
    fs::create_dir_all(&path).unwrap();
    let record = path.join("late.json");
    let frame = |live_leader| {
        let frame = [&root, &worker, &adopted_leader];
        let mut scan = linux::resolve_tree_candidates(
            frame
                .into_iter()
                .filter(|p| live_leader || p.id != adopted_leader.id)
                .map(|p| {
                    Ok((
                        identity(p),
                        ProcInodes {
                            own: if p.id == adopted_leader.id {
                                inode
                            } else {
                                fixture_inode(p)
                            },
                            parent: (p.id != root.id).then(|| fixture_inode(&root)),
                            parent_confirmed: true,
                            session: None,
                        },
                        (),
                    ))
                }),
            &root,
            [root.id],
            None,
            |_| Ok(None),
            |p, (), _| {
                let exe = if p.id == adopted_leader.id {
                    adopted_leader.executable.clone()
                } else {
                    format!("/fixture/{}", p.id).into()
                };
                Ok(ProcessImage::Live(exe))
            },
        )
        .unwrap();
        assert!(!scan.locked_registry && scan.evidence.registrations.is_empty());
        scan.set_ownership_markers(worker.id, Some("desktop"), None);
        scan.set_ownership_markers(adopted_leader.id, conflict.then_some("desktop"), None);
        scan
    };
    let publish = || {
        fs::write(
            &record,
            serde_json::to_vec(&serde_json::json!({
                "pid": adopted_leader.id, "started_at_micros": adopted_leader.started_at_micros,
                "executable": adopted_leader.executable, "stat_inode": inode,
            }))
            .unwrap(),
        )
        .unwrap();
        fs::set_permissions(&record, fs::Permissions::from_mode(0o600)).unwrap();
    };
    let check = |live_leader, primary| {
        let mut tree = ObservedProcessTree::new(root.clone());
        tree.set_desktop_instance_id("desktop".into());
        let mut scan = frame(live_leader);
        publish();
        if primary {
            let registry = crate::independent_service::LinuxRegistrationScan::begin().unwrap();
            if !registry.uses_directory_lock() {
                std::process::exit(77);
            }
            scan.locked_registry = true;
            scan.evidence = registry.collect_evidence().unwrap().0;
            assert_eq!(scan.evidence.registrations.len(), 1);
        }
        let owned = tree.observe_linux_scan(scan).unwrap();
        assert_eq!(owned.as_slice(), std::slice::from_ref(&root));
        assert!(!tree.known.iter().any(|p| p.id == worker.id));
        assert!(!tree.known_instances.contains_key(&worker.id));
        assert!(!tree.test_is_transferred(worker.id));
        let leader_conflict = live_leader && conflict;
        assert_eq!(
            tree.test_is_transferred(adopted_leader.id),
            live_leader && !conflict
        );
        let mut expected = vec![super::PendingCandidate {
            pid: worker.id,
            reason: super::PendingReason::V1AmbiguityWindow,
        }];
        if leader_conflict {
            expected.push(super::PendingCandidate {
                pid: adopted_leader.id,
                reason: super::PendingReason::EnvConflict,
            });
        }
        assert_eq!(tree.last_pending, expected);
        fs::remove_file(&record).unwrap();
        if leader_conflict {
            let now = crate::independent_service::now_unix_ms();
            let paused = tree.observe_linux_scan_at(frame(true), now).unwrap();
            assert_eq!(paused.as_slice(), std::slice::from_ref(&root));
            let owned = tree
                .observe_linux_scan_at(frame(true), now + 31_000)
                .unwrap();
            assert!(owned.iter().any(|p| p.id == adopted_leader.id));
            assert!(!tree.test_is_transferred(adopted_leader.id));
        }
    };
    if conflict {
        check(true, true);
    }
    check(true, false);
    drop(leader.stdin.take());
    assert!(leader.wait().unwrap().success());
    if !conflict {
        check(false, false);
    }
}
