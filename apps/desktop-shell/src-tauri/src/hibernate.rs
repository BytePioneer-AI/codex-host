use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::Duration;

use tauri::{AppHandle, Manager};

use crate::{MAIN, Page, Shell, preview_window, session_window};

const HIDDEN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
pub(super) struct IdleTimer {
    generation: u64,
    // Dropping the sender releases the sleeping worker immediately. The generation
    // also invalidates timeouts already queued on the main thread.
    cancel: Option<Sender<()>>,
}

#[derive(Default)]
struct Blockers {
    visible: bool,
    stopping: bool,
    notifications: bool,
    downloads: bool,
    preview: bool,
    session_window: bool,
    sidebar: bool,
    memory_draft: bool,
    remote: bool,
}

#[derive(Debug, PartialEq)]
enum Action {
    Cancel,
    Retry,
    Destroy,
}

impl IdleTimer {
    pub(super) fn cancel(&mut self) {
        self.generation += 1;
        self.cancel = None;
    }

    fn expire(&mut self, generation: u64, page: &mut Page, blockers: Blockers) -> Action {
        if generation != self.generation || self.cancel.is_none() {
            return Action::Cancel;
        }
        if blockers.visible || blockers.stopping || !page.accepts_web_events() {
            self.cancel();
            return Action::Cancel;
        }
        if !matches!(page, Page::Web)
            || blockers.notifications
            || blockers.downloads
            || blockers.preview
            || blockers.session_window
            || blockers.sidebar
            || blockers.memory_draft
            || blockers.remote
        {
            return Action::Retry;
        }
        self.cancel();
        *page = Page::Hibernated;
        Action::Destroy
    }

    fn arm(&mut self) -> (u64, mpsc::Receiver<()>) {
        self.cancel();
        let (tx, rx) = mpsc::channel();
        self.cancel = Some(tx);
        (self.generation, rx)
    }

    fn schedule(&mut self, app: &AppHandle) {
        let (generation, rx) = self.arm();
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(RecvTimeoutError::Timeout) = rx.recv_timeout(HIDDEN_TIMEOUT) {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || expire(&handle, generation));
            }
        });
    }
}

// Only explicit hide starts the clock. Minimized and occluded windows still
// belong to the user's workspace and must not be destroyed.
pub(super) fn visibility_changed(app: &AppHandle, visible: bool) {
    let shell = app.state::<Shell>();
    let mut view = shell.view.lock().unwrap();
    if visible || !view.page.accepts_web_events() {
        view.idle.cancel();
    } else {
        view.idle.schedule(app);
    }
}

pub(super) fn navigation_started(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let mut view = shell.view.lock().unwrap();
    view.memory_draft = false;
    if view.idle.cancel.is_some() {
        view.idle.schedule(app);
    }
}

fn expire(app: &AppHandle, generation: u64) {
    let shell = app.state::<Shell>();
    let Some(window) = app.get_window(MAIN) else {
        return;
    };
    let visible = window.is_visible().unwrap_or(true);
    let preview = preview_window::has_open_preview_windows(app);
    let session = session_window::has_open_session_windows(app);
    {
        let mut view = shell.view.lock().unwrap();
        let view = &mut *view;
        let blockers = Blockers {
            visible,
            stopping: shell.launcher.is_stopping(),
            notifications: shell.notifications.lock().unwrap().enabled(),
            downloads: shell.downloads.has_active_downloads(),
            preview,
            session_window: session,
            sidebar: shell.sidebar_browser.has_active_tab(),
            memory_draft: view.memory_draft,
            remote: view.active_origin.is_some()
                || view
                    .pending_switch
                    .as_ref()
                    .is_some_and(|pending| !pending.is_home),
        };
        match view.idle.expire(generation, &mut view.page, blockers) {
            Action::Cancel => return,
            Action::Retry => return view.idle.schedule(app),
            Action::Destroy => (),
        }
    }
    shell.sidebar_browser.close_all(app);
    #[cfg(target_os = "macos")]
    let (observer, traffic_lights, nav_failure) = (
        shell.occlusion_observer.lock().unwrap().take(),
        shell.traffic_lights_guard.lock().unwrap().take(),
        shell.navigation_failure_guard.lock().unwrap().take(),
    );
    if let Err(error) = window.destroy() {
        eprintln!("CodexHost: could not destroy hidden desktop window: {error}");
        #[cfg(target_os = "macos")]
        {
            *shell.occlusion_observer.lock().unwrap() = observer;
            *shell.traffic_lights_guard.lock().unwrap() = traffic_lights;
            *shell.navigation_failure_guard.lock().unwrap() = nav_failure;
        }
        let mut view = shell.view.lock().unwrap();
        view.page = Page::Web;
        view.idle.schedule(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Status;

    #[test]
    fn only_the_latest_hidden_web_timeout_can_hibernate() {
        let mut timer = IdleTimer::default();
        let mut page = Page::Web;
        let (old, _) = timer.arm();
        let (current, _) = timer.arm();
        assert_eq!(
            timer.expire(old, &mut page, Blockers::default()),
            Action::Cancel
        );
        assert!(matches!(page, Page::Web));
        for blockers in [
            Blockers {
                notifications: true,
                ..Blockers::default()
            },
            Blockers {
                downloads: true,
                ..Blockers::default()
            },
            Blockers {
                preview: true,
                ..Blockers::default()
            },
            Blockers {
                session_window: true,
                ..Blockers::default()
            },
            Blockers {
                sidebar: true,
                ..Blockers::default()
            },
            Blockers {
                memory_draft: true,
                ..Blockers::default()
            },
            Blockers {
                remote: true,
                ..Blockers::default()
            },
        ] {
            assert_eq!(timer.expire(current, &mut page, blockers), Action::Retry);
            assert!(matches!(page, Page::Web));
        }
        let mut loading = Page::Loading(Status::Starting, None);
        assert_eq!(
            timer.expire(current, &mut loading, Blockers::default()),
            Action::Retry
        );
        assert_eq!(
            timer.expire(current, &mut page, Blockers::default()),
            Action::Destroy
        );
        assert!(matches!(page, Page::Hibernated));
        assert!(!page.relaunch_shows_chooser());
        assert!(!page.accepts_web_events());
    }

    #[test]
    fn visible_stopping_and_non_web_windows_are_not_destroyed() {
        for (mut page, blockers) in [
            (
                Page::Web,
                Blockers {
                    visible: true,
                    ..Default::default()
                },
            ),
            (
                Page::Web,
                Blockers {
                    stopping: true,
                    ..Default::default()
                },
            ),
            (Page::Onboarding, Blockers::default()),
            (Page::Dormant, Blockers::default()),
        ] {
            let mut timer = IdleTimer::default();
            let (generation, _) = timer.arm();
            assert_eq!(
                timer.expire(generation, &mut page, blockers),
                Action::Cancel
            );
            assert!(!matches!(page, Page::Hibernated));
        }
    }
}
