#[cfg(any(target_os = "windows", test))]
fn format_windows_user_agent(base: &str, webview_version: Option<&str>) -> String {
    let mut ua = base.to_owned();
    if let Some(version) = webview_version {
        let major = version.split('.').next().unwrap_or_default();
        ua.push_str(&format!(" Chrome/{major}.0.0.0 Safari/537.36"));
    }
    ua
}

pub(crate) fn desktop_shell_user_agent() -> String {
    let base = if cfg!(target_os = "macos") {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"
    } else if cfg!(target_os = "windows") {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)"
    } else {
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)"
    };
    // ProseMirror detects Chromium from the UA to handle IME composition in WebView2.
    #[cfg(target_os = "windows")]
    let base = {
        let version = match tauri::webview_version() {
            Ok(version) => Some(version),
            Err(error) => {
                eprintln!("CodexHost: could not read WebView2 version: {error}");
                None
            }
        };
        format_windows_user_agent(base, version.as_deref())
    };
    format!("{base} CodexHostShell/{}", env!("CARGO_PKG_VERSION"))
}

#[cfg(test)]
mod tests {
    use super::{desktop_shell_user_agent, format_windows_user_agent};

    #[test]
    fn desktop_shell_user_agent_keeps_platform_and_shell_token() {
        let ua = desktop_shell_user_agent();
        assert!(ua.contains(&format!("CodexHostShell/{}", env!("CARGO_PKG_VERSION"))));
        #[cfg(target_os = "macos")]
        assert!(ua.contains("Macintosh"));
        #[cfg(target_os = "windows")]
        {
            assert!(ua.contains("Windows NT"));
            match tauri::webview_version() {
                Ok(version) => {
                    let major = version.split('.').next().unwrap().parse::<u32>().unwrap();
                    assert!(ua.contains(&format!(" Chrome/{major}.0.0.0 Safari/537.36 ")));
                }
                Err(_) => assert_eq!(
                    ua,
                    format!(
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) CodexHostShell/{}",
                        env!("CARGO_PKG_VERSION")
                    )
                ),
            }
        }
        #[cfg(target_os = "linux")]
        assert!(ua.contains("Linux"));
    }

    #[test]
    fn desktop_shell_user_agent_formats_windows_webview_version_and_fallback() {
        let base =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)";
        assert_eq!(
            format_windows_user_agent(base, Some("131.0.2903.86")),
            format!("{base} Chrome/131.0.0.0 Safari/537.36")
        );
        assert_eq!(
            format_windows_user_agent(base, Some("131")),
            format!("{base} Chrome/131.0.0.0 Safari/537.36")
        );
        assert_eq!(format_windows_user_agent(base, None), base);
    }
}
