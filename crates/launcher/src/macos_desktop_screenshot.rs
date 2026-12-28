//! macOS in-process desktop display enumeration and screenshot capture.
//!
//! Capturing in-process keeps TCC Screen Recording permission attached to the signed launcher
//! bundle, while confining `xcap` and `objc2-core-graphics` to `codexhost-launcher`.

use codexhost_platform::DesktopScreenshotError;
#[cfg(target_os = "macos")]
use codexhost_platform::{
    DesktopDisplay, LimitedDesktopImage, check_desktop_screenshot_dimensions,
    normalize_display_name, open_external_url, select_desktop_index, sort_desktop_displays,
};

/// Enumerate active displays on macOS without capturing pixels or prompting for TCC permission.
#[cfg(target_os = "macos")]
pub(crate) fn list_desktop_displays() -> Result<Vec<DesktopDisplay>, DesktopScreenshotError> {
    let monitors = xcap::Monitor::all().map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
    if monitors.is_empty() {
        return Err(DesktopScreenshotError::DisplayUnavailable);
    }
    let mut displays = Vec::with_capacity(monitors.len());
    for (index, monitor) in monitors.iter().enumerate() {
        let id = monitor
            .id()
            .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
        let width = monitor
            .width()
            .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
        let height = monitor
            .height()
            .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
        let is_primary = monitor
            .is_primary()
            .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
        let raw_name = monitor
            .friendly_name()
            .or_else(|_| monitor.name())
            .unwrap_or_default();
        displays.push(DesktopDisplay {
            id: id.to_string(),
            name: normalize_display_name(&raw_name, index),
            width,
            height,
            is_primary,
        });
    }
    sort_desktop_displays(&mut displays);
    Ok(displays)
}

/// Capture the primary display or a specific display by ID. Callers own timeout and concurrent-request limits.
#[cfg(target_os = "macos")]
pub(crate) fn capture_desktop(display_id: Option<u32>) -> Result<Vec<u8>, DesktopScreenshotError> {
    use xcap::image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};

    macos_capture_permission(
        objc2_core_graphics::CGPreflightScreenCaptureAccess(),
        || objc2_core_graphics::CGRequestScreenCaptureAccess(),
        || {
            let _ = open_external_url(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            );
        },
    )?;

    let monitors = xcap::Monitor::all().map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
    let index = select_desktop_index(
        monitors.iter().map(|monitor| {
            let id = monitor
                .id()
                .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
            let is_primary = monitor
                .is_primary()
                .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
            Ok((id, is_primary))
        }),
        display_id,
    )?;
    let monitor = &monitors[index];
    check_desktop_screenshot_dimensions(
        monitor
            .width()
            .map_err(|_| DesktopScreenshotError::CaptureFailed)?,
        monitor
            .height()
            .map_err(|_| DesktopScreenshotError::CaptureFailed)?,
    )?;
    let image = monitor
        .capture_image()
        .map_err(|_| DesktopScreenshotError::CaptureFailed)?;
    check_desktop_screenshot_dimensions(image.width(), image.height())?;
    let mut output = LimitedDesktopImage::new();
    PngEncoder::new(&mut output)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|_| DesktopScreenshotError::ImageTooLarge)?;
    Ok(output.into_inner())
}

fn macos_capture_permission(
    granted: bool,
    request: impl FnOnce() -> bool,
    open_settings: impl FnOnce(),
) -> Result<(), DesktopScreenshotError> {
    if granted || request() {
        return Ok(());
    }
    // macOS may suppress the permission prompt; opening settings does not grant access.
    open_settings();
    Err(DesktopScreenshotError::PermissionDenied)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_permission_requests_once_and_opens_settings_only_when_still_denied() {
        for (granted, request_grants) in [(true, false), (false, true), (false, false)] {
            let mut requested = false;
            let mut opened = false;
            let result = macos_capture_permission(
                granted,
                || {
                    requested = true;
                    request_grants
                },
                || opened = true,
            );
            assert_eq!(requested, !granted);
            assert_eq!(opened, !granted && !request_grants);
            assert_eq!(
                result,
                if granted || request_grants {
                    Ok(())
                } else {
                    Err(DesktopScreenshotError::PermissionDenied)
                }
            );
        }
    }
}
