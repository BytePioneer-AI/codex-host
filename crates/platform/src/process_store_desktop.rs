//! Classification of Windows process-path probe failures for a running Store desktop.

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum StoreDesktopProbeOutcome {
    /// The process exited after the snapshot was taken; it is safe to skip it.
    Exited,
    /// The path could not be read, so a running packaged Desktop may own it.
    Conflict,
    /// Any other inspection failure is reported as-is.
    Inspect,
}

pub(crate) fn classify_store_desktop_probe_error(
    raw_os_error: Option<i32>,
) -> StoreDesktopProbeOutcome {
    // Windows error codes: 5 = ERROR_ACCESS_DENIED, 87 = ERROR_INVALID_PARAMETER.
    match raw_os_error {
        Some(5) => StoreDesktopProbeOutcome::Conflict,
        Some(87) => StoreDesktopProbeOutcome::Exited,
        _ => StoreDesktopProbeOutcome::Inspect,
    }
}

#[cfg(test)]
mod tests {
    use super::{StoreDesktopProbeOutcome, classify_store_desktop_probe_error};

    #[test]
    fn classifies_store_desktop_probe_errors() {
        // ERROR_INVALID_PARAMETER: the snapshotted process has exited.
        assert_eq!(
            classify_store_desktop_probe_error(Some(87)),
            StoreDesktopProbeOutcome::Exited
        );
        // ERROR_ACCESS_DENIED from an AppX container still means a Desktop may run.
        assert_eq!(
            classify_store_desktop_probe_error(Some(5)),
            StoreDesktopProbeOutcome::Conflict
        );
        for raw in [Some(6), Some(0), None] {
            assert_eq!(
                classify_store_desktop_probe_error(raw),
                StoreDesktopProbeOutcome::Inspect
            );
        }
    }
}
