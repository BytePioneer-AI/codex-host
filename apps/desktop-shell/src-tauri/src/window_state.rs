use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewWindow, Window};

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

fn state_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|directory| directory.join(FILE_NAME))
}

fn read(path: &PathBuf) -> WindowState {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Keep any overlap with a work area. If the saved display is gone, use the
/// first work area, or leave placement to the OS when none are available.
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

pub(crate) fn restore(window: &WebviewWindow) {
    let Some(path) = state_path(window.app_handle()) else {
        return;
    };
    let state = read(&path);
    if let Some(bounds @ (_, _, width, height)) = state.valid_bounds() {
        let _ = window.set_size(tauri::PhysicalSize::new(width, height));
        if let Ok(monitors) = window.available_monitors()
            && let Some(position) =
                restore_position(bounds, monitors.iter().map(|m| *m.work_area()))
        {
            let _ = window.set_position(position);
        }
    }
    if state.fullscreen {
        let _ = window.set_fullscreen(true);
    } else if state.maximized {
        let _ = window.maximize();
    }
}

pub(crate) fn save(window: &Window) {
    // Minimize events can report temporary bounds and clear the previous mode.
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let Some(path) = state_path(window.app_handle()) else {
        return;
    };
    let mut state = read(&path);
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    if !fullscreen
        && !maximized
        && let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size())
    {
        state.x = Some(position.x);
        state.y = Some(position.y);
        state.width = Some(size.width);
        state.height = Some(size.height);
    }
    state.fullscreen = fullscreen;
    state.maximized = maximized;
    let result = path
        .parent()
        .map(fs::create_dir_all)
        .transpose()
        .and_then(|_| {
            serde_json::to_vec(&state)
                .map_err(std::io::Error::other)
                .and_then(|bytes| fs::write(path, bytes))
        });
    if let Err(error) = result {
        eprintln!("CodexHost: could not save main window state: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::{WindowState, restore_position};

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
