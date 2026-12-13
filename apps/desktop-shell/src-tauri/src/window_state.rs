use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{WebviewWindow, Window};

const FILE_NAME: &str = "main-window-state.json";
const MIN_WIDTH: u32 = 400;
const MIN_HEIGHT: u32 = 320;
const MAX_DIMENSION: u32 = 20_000;
const MAX_COORDINATE: i32 = 100_000;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowState {
    #[serde(default)]
    x: Option<i32>,
    #[serde(default)]
    y: Option<i32>,
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    maximized: bool,
    #[serde(default)]
    fullscreen: bool,
}

impl WindowState {
    fn valid_bounds(self) -> Option<(i32, i32, u32, u32)> {
        let (Some(x), Some(y), Some(width), Some(height)) =
            (self.x, self.y, self.width, self.height)
        else {
            return None;
        };
        if !(-MAX_COORDINATE..=MAX_COORDINATE).contains(&x)
            || !(-MAX_COORDINATE..=MAX_COORDINATE).contains(&y)
            || !(MIN_WIDTH..=MAX_DIMENSION).contains(&width)
            || !(MIN_HEIGHT..=MAX_DIMENSION).contains(&height)
        {
            return None;
        }
        Some((x, y, width, height))
    }
}

/// Keep any overlap with a work area. If the saved display is gone, use the
/// primary work area, or leave placement to the OS when none are available.
fn restore_position(
    (x, y, width, height): (i32, i32, u32, u32),
    areas: impl Iterator<Item = tauri::PhysicalRect<i32, u32>>,
) -> Option<tauri::PhysicalPosition<i32>> {
    let mut fallback = None;
    for area in areas {
        let left = area.position.x;
        let top = area.position.y;
        if x < left.saturating_add_unsigned(area.size.width)
            && y < top.saturating_add_unsigned(area.size.height)
            && x + width as i32 > left
            && y + height as i32 > top
        {
            return Some(tauri::PhysicalPosition::new(x, y));
        }
        fallback.get_or_insert(area.position);
    }
    fallback
}

const DEBOUNCE: Duration = Duration::from_millis(300);

#[derive(Default)]
struct Pending {
    state: WindowState,
    deadline: Option<Instant>,
}

pub(crate) struct Store {
    data_dir: PathBuf,
    shown: AtomicBool,
    pending: Mutex<Pending>,
    persisted: Mutex<WindowState>,
}

impl Store {
    pub(crate) fn load(data_dir: &Path) -> Arc<Self> {
        let state = fs::read(data_dir.join(FILE_NAME))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Arc::new(Self {
            data_dir: data_dir.to_owned(),
            shown: AtomicBool::new(false),
            pending: Mutex::new(Pending {
                state,
                deadline: None,
            }),
            persisted: Mutex::new(state),
        })
    }

    pub(crate) fn set_shown(&self, shown: bool) {
        self.shown.store(shown, Ordering::Release);
    }

    pub(crate) fn restore(&self, window: &WebviewWindow) {
        let state = self.pending.lock().unwrap().state;
        if let Some(bounds @ (_, _, width, height)) = state.valid_bounds() {
            let primary = window.primary_monitor().ok().flatten();
            let monitors = window.available_monitors().unwrap_or_default();
            let areas = primary.iter().chain(&monitors).map(|m| *m.work_area());
            if let Some(position) = restore_position(bounds, areas) {
                let _ = window.set_position(position);
            }
            // Moving across displays can change DPI. Apply the physical size last.
            let _ = window.set_size(tauri::PhysicalSize::new(width, height));
        }
        if state.fullscreen {
            let _ = window.set_fullscreen(true);
        } else if state.maximized {
            let _ = window.maximize();
        }
    }

    pub(crate) fn capture(self: &Arc<Self>, window: &Window) {
        // Ignore startup geometry and transient Windows minimize coordinates.
        if !self.shown.load(Ordering::Acquire) || window.is_minimized().unwrap_or(true) {
            return;
        }
        let (Ok(fullscreen), Ok(maximized)) = (window.is_fullscreen(), window.is_maximized())
        else {
            return;
        };
        let mut state = self.pending.lock().unwrap().state;
        if !fullscreen && !maximized {
            let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else {
                return;
            };
            state.x = Some(position.x);
            state.y = Some(position.y);
            state.width = Some(size.width);
            state.height = Some(size.height);
            if state.valid_bounds().is_none() {
                return;
            }
        }
        state.fullscreen = fullscreen;
        state.maximized = maximized;
        self.queue(state);
    }

    fn queue(self: &Arc<Self>, state: WindowState) {
        let mut pending = self.pending.lock().unwrap();
        if pending.state == state {
            return;
        }
        pending.state = state;
        if pending
            .deadline
            .replace(Instant::now() + DEBOUNCE)
            .is_some()
        {
            return;
        }
        let store = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            loop {
                let mut pending = store.pending.lock().unwrap();
                let Some(deadline) = pending.deadline else {
                    return;
                };
                if let Some(delay) = deadline.checked_duration_since(Instant::now()) {
                    drop(pending);
                    std::thread::sleep(delay);
                } else {
                    pending.deadline = None;
                    drop(pending);
                    store.flush();
                    return;
                }
            }
        });
    }

    pub(crate) fn flush(&self) {
        // Serialize close/exit with the background writer, without blocking capture on I/O.
        let mut persisted = self.persisted.lock().unwrap();
        let state = self.pending.lock().unwrap().state;
        if state == *persisted {
            return;
        }
        match self.persist(state) {
            Ok(()) => *persisted = state,
            Err(error) => eprintln!("CodexHost: could not save main window state: {error}"),
        }
    }

    fn persist(&self, state: WindowState) -> std::io::Result<()> {
        fs::create_dir_all(&self.data_dir)?;
        let mut file = tempfile::NamedTempFile::new_in(&self.data_dir)?;
        serde_json::to_writer(&mut file, &state)?;
        file.as_file().sync_all()?;
        file.persist(self.data_dir.join(FILE_NAME))
            .map_err(|error| error.error)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_save_persists_the_last_update_without_closing() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::load(dir.path());
        let mut state = WindowState::default();
        for x in 0..100 {
            state.x = Some(x);
            store.queue(state);
        }
        let timeout = Instant::now() + Duration::from_secs(5);
        while *store.persisted.lock().unwrap() != state {
            assert!(Instant::now() < timeout, "background save timed out");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(Store::load(dir.path()).pending.lock().unwrap().state, state);
    }

    #[test]
    fn flush_saves_latest_state_only_in_the_selected_data_dir() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("first");
        let store = Store::load(&dir);
        store.flush();
        assert!(!dir.exists());
        let mut state = WindowState {
            maximized: true,
            ..WindowState::default()
        };
        store.queue(state);
        store.flush();
        assert_eq!(Store::load(&dir).pending.lock().unwrap().state, state);
        state.maximized = false;
        state.fullscreen = true;
        store.queue(WindowState::default());
        store.queue(state);
        store.flush();
        assert_eq!(Store::load(&dir).pending.lock().unwrap().state, state);
        assert_eq!(
            Store::load(&root.path().join("second"))
                .pending
                .lock()
                .unwrap()
                .state,
            WindowState::default()
        );
    }

    #[test]
    fn restores_partial_overlap_and_relocates_disconnected_windows() {
        let main = tauri::PhysicalRect {
            position: tauri::PhysicalPosition::new(0, 40),
            size: tauri::PhysicalSize::new(1920, 1040),
        };
        let secondary = tauri::PhysicalRect {
            position: tauri::PhysicalPosition::new(-1920, 0),
            ..main
        };
        let bounds = (-2000, 80, 1200, 800);
        assert_eq!(
            restore_position(bounds, [main, secondary].into_iter()),
            Some(tauri::PhysicalPosition::new(-2000, 80))
        );
        assert_eq!(
            restore_position(bounds, [main].into_iter()),
            Some(main.position)
        );
        assert_eq!(restore_position(bounds, std::iter::empty()), None);
    }

    #[test]
    fn reads_valid_saved_bounds_and_rejects_unusable_values() {
        let valid = WindowState {
            x: Some(-1200),
            y: Some(80),
            width: Some(1280),
            height: Some(900),
            ..WindowState::default()
        };
        assert_eq!(valid.valid_bounds(), Some((-1200, 80, 1280, 900)));
        assert_eq!(WindowState::default().valid_bounds(), None);
        assert_eq!(
            WindowState {
                width: Some(100),
                ..valid
            }
            .valid_bounds(),
            None
        );
        assert_eq!(
            WindowState {
                x: Some(500_000),
                ..valid
            }
            .valid_bounds(),
            None
        );
    }

    #[test]
    fn fullscreen_and_maximized_state_round_trip() {
        let state = WindowState {
            x: Some(40),
            y: Some(50),
            width: Some(1200),
            height: Some(800),
            maximized: true,
            fullscreen: false,
        };
        let encoded = serde_json::to_vec(&state).unwrap();
        assert_eq!(
            serde_json::from_slice::<WindowState>(&encoded).unwrap(),
            state
        );
    }
}
