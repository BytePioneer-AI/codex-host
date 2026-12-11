use std::ffi::{OsStr, OsString};

const SERVER: &str = "CODEXHOST_DESKTOP_PROXY_SERVER";
const BYPASS_LIST: &str = "CODEXHOST_DESKTOP_PROXY_BYPASS_LIST";

#[cfg(target_os = "windows")]
pub(crate) fn from_environment() -> Result<Vec<OsString>, String> {
    let server = std::env::var_os(SERVER);
    let bypass_list = std::env::var_os(BYPASS_LIST);
    proxy_arguments(server.as_deref(), bypass_list.as_deref())
}

/// Rebuilds CDP and profile arguments for each attempt before adding the validated proxy settings.
pub(crate) fn append_to_launch_arguments(
    cdp_arguments: &[OsString],
    environment: &[(OsString, OsString)],
    proxy_arguments: &[OsString],
) -> Vec<OsString> {
    let mut arguments = super::desktop_path_overrides::launch_arguments(cdp_arguments, environment);
    arguments.extend_from_slice(proxy_arguments);
    arguments
}

/// Returns a Chromium argument fragment for a new official Desktop. Errors never include input values.
fn proxy_arguments(
    server: Option<&OsStr>,
    bypass_list: Option<&OsStr>,
) -> Result<Vec<OsString>, String> {
    let Some(server) = setting(server, SERVER)? else {
        return Ok(Vec::new());
    };
    let server = parse_server(server).map_err(|reason| format!("{SERVER}: {reason}"))?;
    let mut arguments = vec![OsString::from(format!("--proxy-server={server}"))];
    if let Some(bypass_list) = setting(bypass_list, BYPASS_LIST)? {
        // Chromium splits rules on either delimiter and trims whitespace before matching special rules.
        if bypass_list
            .split([';', ','])
            .any(|rule| rule.trim().eq_ignore_ascii_case("<-loopback>"))
        {
            return Err(format!(
                "{BYPASS_LIST}: remove <-loopback> to preserve local Desktop communication"
            ));
        }
        if bypass_list.contains(['\'', '"', '@']) {
            return Err(format!(
                "{BYPASS_LIST}: use unquoted Chromium bypass rules without user information"
            ));
        }
        arguments.push(OsString::from(format!("--proxy-bypass-list={bypass_list}")));
    }
    Ok(arguments)
}

fn setting<'a>(value: Option<&'a OsStr>, name: &str) -> Result<Option<&'a str>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let value = value
        .to_str()
        .ok_or_else(|| format!("{name}: use valid Unicode text"))?;
    if value.chars().any(char::is_control) {
        return Err(format!("{name}: remove control characters"));
    }
    let value = value.trim_matches(' ');
    Ok((!value.is_empty()).then_some(value))
}

fn parse_server(value: &str) -> Result<String, &'static str> {
    const ADDRESS: &str = "use a single http://host[:port] or https://host[:port] address";
    const PORT: &str = "use a port from 1 to 65535, or omit it";
    let (scheme, authority) = value.split_once("://").ok_or(ADDRESS)?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(ADDRESS);
    }
    // Check the raw authority before URL parsing can normalize paths or discard empty userinfo or ports.
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if authority.contains('@') {
        return Err("remove user information from the proxy address");
    }
    if authority.is_empty()
        || authority.contains(['/', '\\', '?', '#', ',', ';', '=', '%'])
        || authority.chars().any(char::is_whitespace)
    {
        return Err(ADDRESS);
    }
    let port = if authority.starts_with('[') {
        let (_, suffix) = authority.split_once(']').ok_or(ADDRESS)?;
        if suffix.is_empty() {
            None
        } else {
            Some(suffix.strip_prefix(':').ok_or(ADDRESS)?)
        }
    } else {
        authority.split_once(':').map(|(_, port)| port)
    };
    if let Some(port) = port
        && (!port.bytes().all(|byte| byte.is_ascii_digit())
            || !port.parse::<u16>().is_ok_and(|port| port > 0))
    {
        return Err(PORT);
    }
    let url = url::Url::parse(value).map_err(|_| ADDRESS)?;
    if let Some(url::Host::Domain(domain)) = url.host()
        && !domain
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
    {
        return Err(ADDRESS);
    }
    let host = url.host_str().ok_or(ADDRESS)?;
    let mut server = format!("{}://{host}", url.scheme());
    if let Some(port) = url.port() {
        server.push_str(&format!(":{port}"));
    }
    Ok(server)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_proxy_ignores_bypass_list() {
        for server in [None, Some(OsStr::new("")), Some(OsStr::new("   "))] {
            assert!(
                proxy_arguments(server, Some(OsStr::new("<-loopback>\n")))
                    .unwrap()
                    .is_empty()
            );
        }
    }

    #[test]
    fn normalizes_one_http_or_https_proxy() {
        for (input, expected) in [
            (" HTTP://PROXY.example/ ", "http://proxy.example"),
            ("https://proxy.example:443", "https://proxy.example"),
            ("http://127.0.0.1:8080/", "http://127.0.0.1:8080"),
            ("https://[2001:0db8::1]:8443/", "https://[2001:db8::1]:8443"),
            ("http://[::1]", "http://[::1]"),
        ] {
            assert_eq!(
                proxy_arguments(Some(OsStr::new(input)), None).unwrap(),
                [OsString::from(format!("--proxy-server={expected}"))]
            );
        }
    }

    #[test]
    fn keeps_bypass_rules_in_one_argument() {
        let server = Some(OsStr::new("http://proxy.example"));
        assert_eq!(
            proxy_arguments(server, Some(OsStr::new("  "))).unwrap(),
            [OsString::from("--proxy-server=http://proxy.example")]
        );
        assert_eq!(
            proxy_arguments(
                server,
                Some(OsStr::new(
                    "intranet.example; *.lab.example,10.0.0.0/8; <local>"
                ))
            )
            .unwrap(),
            [
                OsString::from("--proxy-server=http://proxy.example"),
                OsString::from(
                    "--proxy-bypass-list=intranet.example; *.lab.example,10.0.0.0/8; <local>"
                ),
            ]
        );
    }

    #[test]
    fn rejects_invalid_server_without_echoing_it() {
        for input in [
            "http://",
            "http:///",
            "http://:80",
            "http://proxy.example:",
            "http://[::1]:",
            "http://proxy.example:0",
            "http://proxy.example:65536",
            "http://proxy.example:+80",
            concat!(
                "http://synthetic-marker:",
                "synthetic-pass",
                "@proxy.example"
            ),
            "http://@proxy.example",
            "http://proxy.example/.",
            "http://proxy.example//",
            "http://proxy.example?",
            "http://proxy.example#",
            "http://proxy.example\n",
            "http://proxy.example\\",
            "http://proxy.example,direct://",
            "http://proxy.example;https://other.example",
            "http=http://proxy.example",
            "direct://",
            "socks5://proxy.example",
        ] {
            let error = proxy_arguments(Some(OsStr::new(input)), None).unwrap_err();
            assert!(error.starts_with(SERVER), "{input:?}");
            assert!(!error.contains("synthetic-marker"));
            assert!(!error.contains("synthetic-pass"));
        }
    }

    #[test]
    fn rejects_unsafe_bypass_rules_without_echoing_them() {
        for input in [
            "<-loopback>",
            "intranet.example, <-LoopBack> ;*.lab.example",
            "synthetic-marker\t",
            "\"synthetic-marker\"",
            "https://synthetic-marker@intranet.example",
        ] {
            let error = proxy_arguments(
                Some(OsStr::new("http://proxy.example")),
                Some(OsStr::new(input)),
            )
            .unwrap_err();
            assert!(error.starts_with(BYPASS_LIST), "{input:?}");
            assert!(!error.contains("synthetic-marker"));
        }
    }

    #[test]
    fn keeps_base_argument_order_and_uses_the_current_cdp_port_on_retry() {
        let profile = std::env::temp_dir().join("synthetic profile");
        let environment = [(
            "CODEX_ELECTRON_USER_DATA_PATH".into(),
            profile.clone().into_os_string(),
        )];
        let mut user_data = OsString::from("--user-data-dir=");
        user_data.push(profile);
        let initial_cdp = OsString::from("--remote-debugging-port=43123");
        let retry_cdp = OsString::from("--remote-debugging-port=43124");
        let bypass_list = Some(OsStr::new("intranet.example; *.lab.example"));
        let disabled = proxy_arguments(None, bypass_list).unwrap();
        assert_eq!(
            append_to_launch_arguments(std::slice::from_ref(&initial_cdp), &environment, &disabled),
            [initial_cdp.clone(), user_data.clone()]
        );

        let enabled =
            proxy_arguments(Some(OsStr::new("http://proxy.example:8080")), bypass_list).unwrap();
        for cdp in [initial_cdp, retry_cdp] {
            assert_eq!(
                append_to_launch_arguments(std::slice::from_ref(&cdp), &environment, &enabled),
                [
                    cdp.clone(),
                    user_data.clone(),
                    OsString::from("--proxy-server=http://proxy.example:8080"),
                    OsString::from("--proxy-bypass-list=intranet.example; *.lab.example"),
                ]
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn reads_only_desktop_proxy_settings_from_environment() {
        use std::process::Command;

        const CHILD: &str = "CODEXHOST_TEST_DESKTOP_PROXY_ENV";
        match std::env::var(CHILD).as_deref() {
            Ok("disabled") => assert!(from_environment().unwrap().is_empty()),
            Ok("enabled") => assert_eq!(
                from_environment().unwrap(),
                [
                    OsString::from("--proxy-server=http://proxy.example:8080"),
                    OsString::from("--proxy-bypass-list=intranet.example; *.lab.example"),
                ]
            ),
            _ => {
                for mode in ["disabled", "enabled"] {
                    let mut child = Command::new(std::env::current_exe().unwrap());
                    child.args([
                        "--exact",
                        "desktop_proxy::tests::reads_only_desktop_proxy_settings_from_environment",
                    ]);
                    child
                        .env(CHILD, mode)
                        .env("HTTPS_PROXY", "http://other.example")
                        .env("NO_PROXY", "other.example");
                    child
                        .env_remove(SERVER)
                        .env(BYPASS_LIST, "intranet.example; *.lab.example");
                    if mode == "enabled" {
                        child.env(SERVER, "http://proxy.example:8080");
                    }
                    assert!(child.status().unwrap().success(), "{mode}");
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn rejects_unpaired_utf16_for_enabled_settings() {
        use std::os::windows::ffi::OsStringExt;

        let invalid = OsString::from_wide(&[0xd800]);
        assert!(
            proxy_arguments(Some(&invalid), None)
                .unwrap_err()
                .starts_with(SERVER)
        );
        assert!(
            proxy_arguments(Some(OsStr::new("http://proxy.example")), Some(&invalid))
                .unwrap_err()
                .starts_with(BYPASS_LIST)
        );
        assert!(proxy_arguments(None, Some(&invalid)).unwrap().is_empty());
    }
}
