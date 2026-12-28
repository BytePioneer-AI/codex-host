//! Shared contracts, argument parsing, display selection, and image bounds for desktop screenshots.
//!
//! macOS captures in-process inside `codexhost-launcher` so TCC Screen Recording permission stays
//! attached to the signed launcher bundle. Windows captures in the dedicated `codexhost-screenshot`
//! helper binary.

use std::fmt;
use std::io::{self, Write};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDisplay {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopScreenshotCommand {
    ListDisplays,
    Capture { display_id: Option<u32> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopScreenshotError {
    Unsupported,
    PermissionDenied,
    DisplayUnavailable,
    CaptureFailed,
    ImageTooLarge,
}

impl fmt::Display for DesktopScreenshotError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let code = match self {
            Self::Unsupported => "unsupported",
            Self::PermissionDenied => "permission-denied",
            Self::DisplayUnavailable => "display-unavailable",
            Self::CaptureFailed => "capture-failed",
            Self::ImageTooLarge => "image-too-large",
        };
        write!(formatter, "desktop-screenshot/{code}")
    }
}

impl std::error::Error for DesktopScreenshotError {}

pub fn parse_desktop_display_id(value: &str) -> Result<u32, String> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("desktop-screenshot --display requires a numeric display id".into());
    }
    value
        .parse::<u32>()
        .map_err(|_| "desktop-screenshot --display requires a valid display id".into())
}

pub fn parse_desktop_screenshot_args(
    arguments: &[String],
) -> Result<DesktopScreenshotCommand, String> {
    match arguments {
        [] => Ok(DesktopScreenshotCommand::Capture { display_id: None }),
        [flag] if flag == "--list-displays" => Ok(DesktopScreenshotCommand::ListDisplays),
        [flag] if flag == "--display" => {
            Err("desktop-screenshot --display requires a display id".into())
        }
        [flag, id] if flag == "--display" => Ok(DesktopScreenshotCommand::Capture {
            display_id: Some(parse_desktop_display_id(id)?),
        }),
        _ => Err("desktop-screenshot accepts only --list-displays or --display <id>".into()),
    }
}

#[must_use]
pub fn normalize_display_name(raw: &str, index: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        format!("Display {}", index + 1)
    } else {
        trimmed.to_string()
    }
}

pub fn sort_desktop_displays(displays: &mut [DesktopDisplay]) {
    displays.sort_by_key(|display| !display.is_primary);
}

pub fn serialize_desktop_displays(
    displays: &[DesktopDisplay],
) -> Result<Vec<u8>, DesktopScreenshotError> {
    serde_json::to_vec(displays).map_err(|_| DesktopScreenshotError::CaptureFailed)
}

pub fn select_primary_desktop_index(
    flags: impl IntoIterator<Item = Result<bool, DesktopScreenshotError>>,
) -> Result<usize, DesktopScreenshotError> {
    let mut primary = None;
    for (index, flag) in flags.into_iter().enumerate() {
        if flag? {
            if primary.is_some() {
                return Err(DesktopScreenshotError::DisplayUnavailable);
            }
            primary = Some(index);
        }
    }
    primary.ok_or(DesktopScreenshotError::DisplayUnavailable)
}

pub fn select_desktop_index(
    displays: impl IntoIterator<Item = Result<(u32, bool), DesktopScreenshotError>>,
    display_id: Option<u32>,
) -> Result<usize, DesktopScreenshotError> {
    match display_id {
        None => select_primary_desktop_index(
            displays
                .into_iter()
                .map(|entry| entry.map(|(_, is_primary)| is_primary)),
        ),
        Some(target_id) => {
            let mut matched = None;
            for (index, entry) in displays.into_iter().enumerate() {
                let (id, _) = entry?;
                if id == target_id {
                    if matched.is_some() {
                        return Err(DesktopScreenshotError::DisplayUnavailable);
                    }
                    matched = Some(index);
                }
            }
            matched.ok_or(DesktopScreenshotError::DisplayUnavailable)
        }
    }
}

pub fn check_desktop_screenshot_dimensions(
    width: u32,
    height: u32,
) -> Result<(), DesktopScreenshotError> {
    if width == 0 || height == 0 {
        return Err(DesktopScreenshotError::CaptureFailed);
    }
    if u64::from(width) * u64::from(height) > 64_000_000 {
        return Err(DesktopScreenshotError::ImageTooLarge);
    }
    Ok(())
}

// Matches the Web image limit; encoding aborts before growing an oversized output buffer.
pub const MAX_DESKTOP_SCREENSHOT_BYTES: usize = 50 * 1024 * 1024;

#[derive(Default)]
pub struct LimitedDesktopImage(Vec<u8>);

impl LimitedDesktopImage {
    #[must_use]
    pub fn new() -> Self {
        Self(Vec::new())
    }

    #[must_use]
    pub fn into_inner(self) -> Vec<u8> {
        self.0
    }
}

impl Write for LimitedDesktopImage {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_DESKTOP_SCREENSHOT_BYTES.saturating_sub(self.0.len()) {
            return Err(io::Error::other("desktop image exceeds its byte limit"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primary_selection_never_falls_back_to_an_arbitrary_monitor() {
        assert_eq!(select_primary_desktop_index([Ok(false), Ok(true)]), Ok(1));
        for flags in [vec![], vec![Ok(false)], vec![Ok(true), Ok(true)]] {
            assert_eq!(
                select_primary_desktop_index(flags),
                Err(DesktopScreenshotError::DisplayUnavailable)
            );
        }
        assert_eq!(
            select_primary_desktop_index([
                Ok(true),
                Err(DesktopScreenshotError::DisplayUnavailable)
            ]),
            Err(DesktopScreenshotError::DisplayUnavailable)
        );
    }

    #[test]
    fn image_limits_bound_dimensions_and_encoded_bytes() {
        assert!(check_desktop_screenshot_dimensions(3840, 2160).is_ok());
        assert_eq!(
            check_desktop_screenshot_dimensions(0, 100),
            Err(DesktopScreenshotError::CaptureFailed)
        );
        assert!(check_desktop_screenshot_dimensions(9000, 100).is_ok());
        assert_eq!(
            check_desktop_screenshot_dimensions(8192, 8192),
            Err(DesktopScreenshotError::ImageTooLarge)
        );
        let mut output = LimitedDesktopImage(vec![0; MAX_DESKTOP_SCREENSHOT_BYTES - 1]);
        assert!(output.write_all(&[1]).is_ok());
        assert!(output.write_all(&[2]).is_err());
        assert_eq!(output.into_inner().len(), MAX_DESKTOP_SCREENSHOT_BYTES);
    }

    #[test]
    fn errors_have_stable_codes_without_native_diagnostics() {
        assert_eq!(
            DesktopScreenshotError::PermissionDenied.to_string(),
            "desktop-screenshot/permission-denied"
        );
        assert_eq!(
            DesktopScreenshotError::Unsupported.to_string(),
            "desktop-screenshot/unsupported"
        );
    }

    #[test]
    fn desktop_selection_supports_explicit_display_ids_and_single_monitor() {
        // Single display: default picks primary; explicit ID selects it or rejects missing ID.
        assert_eq!(select_desktop_index([Ok((42, true))], None), Ok(0));
        assert_eq!(select_desktop_index([Ok((42, true))], Some(42)), Ok(0));
        assert_eq!(
            select_desktop_index([Ok((42, true))], Some(99)),
            Err(DesktopScreenshotError::DisplayUnavailable)
        );
        // Multiple displays: default picks primary; explicit ID picks secondary/external display.
        let monitors = [Ok((10, false)), Ok((20, true)), Ok((30, false))];
        assert_eq!(select_desktop_index(monitors, None), Ok(1));
        assert_eq!(select_desktop_index(monitors, Some(10)), Ok(0));
        assert_eq!(select_desktop_index(monitors, Some(20)), Ok(1));
        assert_eq!(select_desktop_index(monitors, Some(30)), Ok(2));
        assert_eq!(
            select_desktop_index(monitors, Some(404)),
            Err(DesktopScreenshotError::DisplayUnavailable)
        );
        // Duplicate IDs or enumeration errors never fall back silently.
        assert_eq!(
            select_desktop_index([Ok((7, true)), Ok((7, false))], Some(7)),
            Err(DesktopScreenshotError::DisplayUnavailable)
        );
        assert_eq!(
            select_desktop_index(
                [
                    Ok((10, true)),
                    Err(DesktopScreenshotError::DisplayUnavailable)
                ],
                Some(10)
            ),
            Err(DesktopScreenshotError::DisplayUnavailable)
        );
    }

    #[test]
    fn parses_valid_and_rejects_invalid_desktop_screenshot_args() {
        assert_eq!(
            parse_desktop_screenshot_args(&[]),
            Ok(DesktopScreenshotCommand::Capture { display_id: None })
        );
        assert_eq!(
            parse_desktop_screenshot_args(&["--list-displays".into()]),
            Ok(DesktopScreenshotCommand::ListDisplays)
        );
        assert_eq!(
            parse_desktop_screenshot_args(&["--display".into(), "69733382".into()]),
            Ok(DesktopScreenshotCommand::Capture {
                display_id: Some(69_733_382)
            })
        );
        for invalid in [
            vec!["--output".into(), "untrusted.png".into()],
            vec!["--display".into()],
            vec!["--display".into(), "".into()],
            vec!["--display".into(), "-1".into()],
            vec!["--display".into(), "+1".into()],
            vec!["--display".into(), "abc".into()],
            vec!["--display".into(), "99999999999".into()],
            vec!["--list-displays".into(), "--display".into(), "1".into()],
            vec!["--display".into(), "1".into(), "--extra".into()],
        ] {
            assert!(
                parse_desktop_screenshot_args(&invalid).is_err(),
                "expected error for {invalid:?}"
            );
        }
    }

    #[test]
    fn display_sorting_places_primary_first_and_normalizes_empty_names() {
        assert_eq!(
            normalize_display_name("  Studio Display  ", 0),
            "Studio Display"
        );
        assert_eq!(normalize_display_name("   ", 1), "Display 2");
        let mut displays = vec![
            DesktopDisplay {
                id: "2".into(),
                name: "External".into(),
                width: 2560,
                height: 1440,
                is_primary: false,
            },
            DesktopDisplay {
                id: "1".into(),
                name: "Built-in".into(),
                width: 1512,
                height: 982,
                is_primary: true,
            },
            DesktopDisplay {
                id: "3".into(),
                name: "Side".into(),
                width: 1920,
                height: 1080,
                is_primary: false,
            },
        ];
        sort_desktop_displays(&mut displays);
        let ids: Vec<&str> = displays.iter().map(|display| display.id.as_str()).collect();
        assert_eq!(ids, vec!["1", "2", "3"]);
        let encoded = serialize_desktop_displays(&displays).expect("serialize displays");
        let decoded: Vec<DesktopDisplay> =
            serde_json::from_slice(&encoded).expect("deserialize displays");
        assert_eq!(decoded, displays);
    }
}
