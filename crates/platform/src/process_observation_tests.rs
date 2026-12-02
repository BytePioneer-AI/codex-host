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
