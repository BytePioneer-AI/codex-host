use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowVisibilityState {
    pub hidden: bool,
    pub revision: u64,
}

#[cfg(test)]
pub(crate) const fn compute_window_hidden(visible: bool, minimized: bool) -> bool {
    compute_window_hidden_with_occlusion(visible, minimized, false)
}

pub(crate) const fn compute_window_hidden_with_occlusion(
    visible: bool,
    minimized: bool,
    occluded: bool,
) -> bool {
    !visible || minimized || occluded
}

#[cfg(target_os = "macos")]
pub(crate) mod macos_occlusion {
    use std::ffi::c_void;

    use tauri::AppHandle;

    type OcclusionCallback = extern "C" fn(ctx: *mut c_void, occluded: i32);

    unsafe extern "C" {
        fn codexhost_macos_window_is_occluded(ns_window_ptr: *mut c_void) -> i32;
        fn codexhost_macos_observe_window_occlusion(
            ns_window_ptr: *mut c_void,
            ctx: *mut c_void,
            callback: OcclusionCallback,
        ) -> *mut c_void;
        fn codexhost_macos_remove_occlusion_observer(observer_ptr: *mut c_void);
    }

    pub(crate) struct OcclusionObserverGuard {
        observer: *mut c_void,
        ctx: *mut c_void,
    }

    // SAFETY: Created and dropped on the macOS main thread (window lifecycle / RunEvent::Exit);
    // Tauri manages Shell state across threads via Mutex<Option<OcclusionObserverGuard>>.
    unsafe impl Send for OcclusionObserverGuard {}

    impl Drop for OcclusionObserverGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.observer.is_null() {
                    codexhost_macos_remove_occlusion_observer(self.observer);
                    self.observer = std::ptr::null_mut();
                }
                if !self.ctx.is_null() {
                    drop(Box::from_raw(self.ctx.cast::<AppHandle>()));
                    self.ctx = std::ptr::null_mut();
                }
            }
        }
    }

    extern "C" fn on_occlusion_change(ctx: *mut c_void, _occluded: i32) {
        if ctx.is_null() {
            return;
        }
        // SAFETY: `ctx` remains valid until `OcclusionObserverGuard::drop` removes the observer.
        let app = unsafe { &*ctx.cast::<AppHandle>() };
        crate::handle_macos_occlusion_change(app);
    }

    pub(crate) fn is_window_occluded(window: &tauri::Window) -> bool {
        let Ok(ns_window) = window.ns_window() else {
            return false;
        };
        unsafe { codexhost_macos_window_is_occluded(ns_window) != 0 }
    }

    pub(crate) fn observe_window(
        window: &tauri::WebviewWindow,
        app: AppHandle,
    ) -> Option<OcclusionObserverGuard> {
        let ns_window = window.ns_window().ok()?;
        let ctx = Box::into_raw(Box::new(app)).cast::<c_void>();
        let observer = unsafe {
            codexhost_macos_observe_window_occlusion(ns_window, ctx, on_occlusion_change)
        };
        if observer.is_null() {
            unsafe {
                drop(Box::from_raw(ctx.cast::<AppHandle>()));
            }
            return None;
        }
        Some(OcclusionObserverGuard { observer, ctx })
    }
}

#[derive(Debug)]
pub(crate) struct WindowVisibility {
    hidden: bool,
    revision: u64,
    reconcile_generation: u64,
}

impl WindowVisibility {
    pub(crate) const fn new(hidden: bool) -> Self {
        Self {
            hidden,
            revision: 0,
            reconcile_generation: 0,
        }
    }

    pub(crate) const fn state(&self) -> WindowVisibilityState {
        WindowVisibilityState {
            hidden: self.hidden,
            revision: self.revision,
        }
    }

    pub(crate) fn update(&mut self, hidden: bool) -> Option<WindowVisibilityState> {
        if self.hidden == hidden {
            return None;
        }
        self.hidden = hidden;
        self.revision = self.revision.saturating_add(1);
        self.reconcile_generation = self.reconcile_generation.saturating_add(1);
        Some(self.state())
    }

    pub(crate) fn set_explicit(&mut self, hidden: bool) -> Option<WindowVisibilityState> {
        self.reconcile_generation = self.reconcile_generation.saturating_add(1);
        self.update(hidden)
    }

    pub(crate) fn begin_reconcile(&mut self) -> u64 {
        self.reconcile_generation = self.reconcile_generation.saturating_add(1);
        self.reconcile_generation
    }

    pub(crate) const fn is_reconcile_current(&self, generation: u64) -> bool {
        self.reconcile_generation == generation
    }

    pub(crate) fn apply_reconciled(
        &mut self,
        generation: u64,
        hidden: bool,
    ) -> Option<WindowVisibilityState> {
        if self.reconcile_generation != generation {
            return None;
        }
        self.update(hidden)
    }
}

pub(crate) fn sync_script(state: WindowVisibilityState) -> String {
    format!(
        "window.__codexhostSetWindowHidden?.({}, {});",
        state.hidden, state.revision
    )
}

#[cfg(test)]
mod tests {
    use super::{
        WindowVisibility, WindowVisibilityState, compute_window_hidden,
        compute_window_hidden_with_occlusion, sync_script,
    };

    #[test]
    fn computes_hidden_only_when_invisible_minimized_or_occluded() {
        assert!(!compute_window_hidden(true, false));
        assert!(compute_window_hidden(true, true));
        assert!(compute_window_hidden(false, false));
        assert!(compute_window_hidden(false, true));
        assert!(!compute_window_hidden_with_occlusion(true, false, false));
        assert!(compute_window_hidden_with_occlusion(true, false, true));
        assert!(compute_window_hidden_with_occlusion(true, true, false));
        assert!(compute_window_hidden_with_occlusion(false, false, false));
    }

    #[test]
    fn updates_only_on_transition_and_increments_revision() {
        let mut tracker = WindowVisibility::new(true);
        assert_eq!(
            tracker.state(),
            WindowVisibilityState {
                hidden: true,
                revision: 0,
            }
        );
        assert_eq!(tracker.update(true), None);

        let shown = tracker
            .update(false)
            .expect("hidden -> visible emits state");
        assert_eq!(
            shown,
            WindowVisibilityState {
                hidden: false,
                revision: 1,
            }
        );
        assert_eq!(tracker.update(false), None);

        let hidden = tracker.update(true).expect("visible -> hidden emits state");
        assert_eq!(
            hidden,
            WindowVisibilityState {
                hidden: true,
                revision: 2,
            }
        );
    }

    #[test]
    fn formats_sync_script_with_boolean_and_revision() {
        assert_eq!(
            sync_script(WindowVisibilityState {
                hidden: true,
                revision: 3,
            }),
            "window.__codexhostSetWindowHidden?.(true, 3);"
        );
        assert_eq!(
            sync_script(WindowVisibilityState {
                hidden: false,
                revision: 4,
            }),
            "window.__codexhostSetWindowHidden?.(false, 4);"
        );
    }

    #[test]
    fn deferred_reconcile_converges_after_minimize_transition_and_drops_stale_generations() {
        let mut tracker = WindowVisibility::new(false);
        let from_command = tracker.begin_reconcile();
        let from_focus_loss = tracker.begin_reconcile();
        assert!(!tracker.is_reconcile_current(from_command));
        assert!(tracker.is_reconcile_current(from_focus_loss));
        assert_eq!(tracker.apply_reconciled(from_command, true), None);

        // During OS minimize animation, is_minimized() may still be false on the first check.
        assert_eq!(
            tracker.apply_reconciled(from_focus_loss, compute_window_hidden(true, false)),
            None
        );
        assert!(tracker.is_reconcile_current(from_focus_loss));

        // Once the OS finishes minimizing, the follow-up check transitions cleanly to hidden.
        let hidden = tracker
            .apply_reconciled(from_focus_loss, compute_window_hidden(true, true))
            .expect("settled minimize must emit hidden=true");
        assert_eq!(
            hidden,
            WindowVisibilityState {
                hidden: true,
                revision: 1,
            }
        );
        // Transitioning invalidates the completed reconcile generation so later retries no-op.
        assert!(!tracker.is_reconcile_current(from_focus_loss));
        assert_eq!(tracker.apply_reconciled(from_focus_loss, false), None);
    }

    #[test]
    fn unfocused_secondary_display_never_pauses_and_explicit_focus_cancels_pending_reconcile() {
        let mut tracker = WindowVisibility::new(false);
        let focus_loss = tracker.begin_reconcile();
        assert_eq!(
            tracker.apply_reconciled(focus_loss, compute_window_hidden(true, false)),
            None
        );
        assert_eq!(
            tracker.apply_reconciled(focus_loss, compute_window_hidden(true, false)),
            None
        );
        assert_eq!(
            tracker.state(),
            WindowVisibilityState {
                hidden: false,
                revision: 0,
            }
        );

        // Explicit focus/show cancels any pending focus-loss reconcile even when already visible.
        assert_eq!(tracker.set_explicit(false), None);
        assert!(!tracker.is_reconcile_current(focus_loss));
        assert_eq!(tracker.apply_reconciled(focus_loss, true), None);
    }
}
