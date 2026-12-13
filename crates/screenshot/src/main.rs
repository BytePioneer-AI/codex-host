#![deny(unsafe_code)]

//! One-shot Windows desktop display enumeration and capture helper spawned on demand by `codexhost desktop-screenshot`.

use std::env;
use std::io::Write;
use std::process::ExitCode;

use codexhost_platform::{
    DesktopScreenshotCommand, DesktopScreenshotError, parse_desktop_screenshot_args,
};

#[cfg(target_os = "windows")]
fn list_desktop_displays() -> Result<Vec<u8>, DesktopScreenshotError> {
    use codexhost_platform::{
        DesktopDisplay, normalize_display_name, serialize_desktop_displays, sort_desktop_displays,
    };

    windows::check_session()?;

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
    serialize_desktop_displays(&displays)
}

#[cfg(not(target_os = "windows"))]
fn list_desktop_displays() -> Result<Vec<u8>, DesktopScreenshotError> {
    Err(DesktopScreenshotError::Unsupported)
}

#[cfg(target_os = "windows")]
fn capture_desktop(display_id: Option<u32>) -> Result<Vec<u8>, DesktopScreenshotError> {
    use codexhost_platform::{
        LimitedDesktopImage, check_desktop_screenshot_dimensions, select_desktop_index,
    };
    use xcap::image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};

    windows::check_session()?;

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

#[cfg(not(target_os = "windows"))]
fn capture_desktop(_display_id: Option<u32>) -> Result<Vec<u8>, DesktopScreenshotError> {
    Err(DesktopScreenshotError::Unsupported)
}

#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod windows {
    use ::windows::Win32::{
        Foundation::HANDLE,
        System::{
            StationsAndDesktops::{
                CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetThreadDesktop,
                GetUserObjectInformationW, HDESK, OpenInputDesktop, UOI_NAME,
            },
            Threading::GetCurrentThreadId,
        },
        UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext},
    };
    use codexhost_platform::DesktopScreenshotError;

    /// Do not capture a stale thread desktop while the input desktop is locked or secure.
    pub(super) fn check_session() -> Result<(), DesktopScreenshotError> {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let input = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
                .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
            let result = (|| {
                let current = GetThreadDesktop(GetCurrentThreadId())
                    .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
                let name = |desktop: HDESK| {
                    let mut buffer = [0_u16; 256];
                    let mut length = 0_u32;
                    GetUserObjectInformationW(
                        HANDLE(desktop.0),
                        UOI_NAME,
                        Some(buffer.as_mut_ptr().cast()),
                        std::mem::size_of_val(&buffer) as u32,
                        Some(&mut length),
                    )
                    .map_err(|_| DesktopScreenshotError::DisplayUnavailable)?;
                    Ok::<_, DesktopScreenshotError>(buffer)
                };
                if name(input)? != name(current)? {
                    return Err(DesktopScreenshotError::DisplayUnavailable);
                }
                Ok(())
            })();
            let _ = CloseDesktop(input);
            result
        }
    }
}

fn run(arguments: &[String]) -> Result<Vec<u8>, String> {
    match parse_desktop_screenshot_args(arguments)? {
        DesktopScreenshotCommand::ListDisplays => {
            list_desktop_displays().map_err(|error| error.to_string())
        }
        DesktopScreenshotCommand::Capture { display_id } => {
            capture_desktop(display_id).map_err(|error| error.to_string())
        }
    }
}

fn main() -> ExitCode {
    let arguments = env::args().skip(1).collect::<Vec<_>>();
    match run(&arguments) {
        Ok(image) => match std::io::stdout().lock().write_all(&image) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                ExitCode::FAILURE
            }
        },
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::run;

    #[test]
    fn rejects_unexpected_or_invalid_arguments() {
        for arguments in [
            vec!["--output".into(), "untrusted.png".into()],
            vec!["--display".into(), "not-a-number".into()],
            vec!["--display".into()],
            vec!["--list-displays".into(), "--display".into(), "1".into()],
        ] {
            let error = run(&arguments).expect_err("invalid arguments must be rejected");
            assert!(error.contains("desktop-screenshot"), "{error}");
        }
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn reports_unsupported_off_windows() {
        assert_eq!(run(&[]), Err("desktop-screenshot/unsupported".into()));
        assert_eq!(
            run(&["--list-displays".into()]),
            Err("desktop-screenshot/unsupported".into())
        );
        assert_eq!(
            run(&["--display".into(), "1".into()]),
            Err("desktop-screenshot/unsupported".into())
        );
    }
}
