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

pub(crate) fn restore(window: &WebviewWindow) {
    let Some(path) = state_path(window.app_handle()) else {
        return;
    };
    let state = read(&path);
    if let Some((x, y, width, height)) = state.valid_bounds() {
        let _ = window.set_size(tauri::PhysicalSize::new(width, height));
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    }
    if state.fullscreen {
        let _ = window.set_fullscreen(true);
    } else if state.maximized {
        let _ = window.maximize();
    }
}

pub(crate) fn save(window: &Window) {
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
    use super::WindowState;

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
