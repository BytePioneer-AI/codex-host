//! The proxy a user saves in codexhost Settings (`<data>/network-proxy-v1.json`).
//!
//! The Host Runtime owns writing the file; this module turns it into proxy
//! variables for codexhost processes and keeps those values distinguishable
//! from ones the user exported, so a restarted service never mistakes an
//! earlier injection for an explicit override.

use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use url::Url;

use crate::proxy_environment::ProxySettings;

const SETTINGS_FILE: &str = "network-proxy-v1.json";
/// Names the saved proxy address behind injected `HTTP_PROXY` / `HTTPS_PROXY` values.
const APPLIED_URL_ENV: &str = "CODEXHOST_APP_PROXY_URL";
/// The saved bypass list behind the injected `NO_PROXY`, so Settings can tell whether it is in use.
const APPLIED_BYPASS_ENV: &str = "CODEXHOST_APP_PROXY_BYPASS_LIST";
/// Carries the `NO_PROXY` list from before the saved bypass list was merged in.
const INHERITED_NO_PROXY_ENV: &str = "CODEXHOST_APP_PROXY_INHERITED_NO_PROXY";
const PROXY_NAMES: [&str; 3] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

type Variables = Vec<(OsString, OsString)>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedSettings {
    version: u32,
    proxy_url: Option<String>,
    #[serde(default)]
    bypass_list: Vec<String>,
}

fn named(name: &OsStr, expected: &str) -> bool {
    name.eq_ignore_ascii_case(expected)
}

/// The Host Runtime's data directory rule: `CODEXHOST_DATA_DIR`, otherwise `~/.codexhost`.
pub(crate) fn default_data_directory() -> Option<PathBuf> {
    let absolute = |name: &str| {
        env::var_os(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    absolute("CODEXHOST_DATA_DIR").or_else(|| {
        absolute(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(|home| home.join(".codexhost"))
    })
}

/// Reads the saved proxy. A damaged file must not block startup, so it is reported and ignored.
pub(crate) fn saved_settings(data_directory: &Path) -> Option<ProxySettings> {
    let text = match fs::read_to_string(data_directory.join(SETTINGS_FILE)) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
        Err(error) => {
            eprintln!("codexhost: could not read {SETTINGS_FILE}: {error}");
            return None;
        }
    };
    let Some(saved) = serde_json::from_str::<SavedSettings>(&text)
        .ok()
        .filter(|saved| saved.version == 1)
    else {
        eprintln!("codexhost: ignored {SETTINGS_FILE} because its content is not supported");
        return None;
    };
    let Some(url) = proxy_address(&saved.proxy_url?) else {
        eprintln!("codexhost: ignored the proxy address in {SETTINGS_FILE}");
        return None;
    };
    Some(ProxySettings {
        http_proxy: Some(url.clone()),
        https_proxy: Some(url),
        all_proxy: None,
        exceptions: saved.bypass_list,
    })
}

/// Accepts and normalizes the same addresses as `networkProxyUrlSchema` in `shared-contracts`,
/// so a hand-edited file means the same to the Launcher and to Settings.
fn proxy_address(value: &str) -> Option<String> {
    let value = value.trim();
    let (scheme, authority) = value.split_once("://")?;
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if !["http", "https"]
        .iter()
        .any(|supported| scheme.eq_ignore_ascii_case(supported))
        || authority.is_empty()
        || authority.contains(|character: char| {
            matches!(character, '/' | '?' | '#' | '@' | '\\') || character.is_whitespace()
        })
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    let port = url.port_or_known_default().filter(|port| *port != 0)?;
    Some(format!("{}://{}:{port}", url.scheme(), url.host_str()?))
}

/// Whether the environment names a proxy itself; an empty value counts as an explicit opt-out.
pub(crate) fn names_proxy(variables: &Variables) -> bool {
    variables
        .iter()
        .any(|(name, _)| PROXY_NAMES.iter().any(|proxy| named(name, proxy)))
}

/// Marks an environment that was filled from the saved proxy.
pub(crate) fn mark_applied(
    environment: &mut Variables,
    settings: &ProxySettings,
    inherited: &Variables,
) {
    // The system-proxy marker hides a value from the official backend, which can read the
    // system settings itself but has no other way to learn about this one.
    environment.retain(|(name, _)| !name.to_string_lossy().starts_with("CODEXHOST_SYSTEM_"));
    if let Some(url) = &settings.http_proxy {
        environment.push((APPLIED_URL_ENV.into(), url.into()));
        environment.push((
            APPLIED_BYPASS_ENV.into(),
            settings.exceptions.join(",").into(),
        ));
    }
    let no_proxy = inherited
        .iter()
        .filter(|(name, _)| named(name, "NO_PROXY"))
        .map(|(_, value)| value.to_string_lossy())
        .collect::<Vec<_>>();
    if !no_proxy.is_empty() {
        environment.push((INHERITED_NO_PROXY_ENV.into(), no_proxy.join(",").into()));
    }
}

/// Undoes an earlier injection. Values changed since then belong to the user and stay.
pub(crate) fn without_applied(mut variables: Variables) -> Variables {
    let marker = |expected: &str| {
        variables
            .iter()
            .find(|(name, _)| named(name, expected))
            .map(|(_, value)| value.clone())
    };
    let applied = marker(APPLIED_URL_ENV);
    let no_proxy = marker(INHERITED_NO_PROXY_ENV);
    variables.retain(|(name, _)| {
        ![APPLIED_URL_ENV, APPLIED_BYPASS_ENV, INHERITED_NO_PROXY_ENV]
            .iter()
            .any(|marker| named(name, marker))
    });
    let Some(applied) = applied else {
        return variables;
    };
    let before = variables.len();
    variables.retain(|(name, value)| {
        *value != applied || !PROXY_NAMES.iter().any(|proxy| named(name, proxy))
    });
    if variables.len() == before {
        return variables;
    }
    variables.retain(|(name, value)| {
        !named(name, "NO_PROXY") && !(named(name, "NODE_USE_ENV_PROXY") && value == "1")
    });
    if let Some(no_proxy) = no_proxy {
        variables.push(("NO_PROXY".into(), no_proxy));
    }
    variables
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy_environment::resolve;

    const URL: &str = "http://127.0.0.1:7890";

    fn variables(entries: &[(&str, &str)]) -> Variables {
        entries
            .iter()
            .map(|(name, value)| (name.into(), value.into()))
            .collect()
    }

    fn value<'a>(environment: &'a Variables, name: &str) -> Option<&'a str> {
        environment
            .iter()
            .find(|(candidate, _)| candidate == name)
            .and_then(|(_, value)| value.to_str())
    }

    fn app(bypass: &[&str]) -> ProxySettings {
        ProxySettings {
            http_proxy: Some(URL.into()),
            https_proxy: Some(URL.into()),
            all_proxy: None,
            exceptions: bypass.iter().map(|entry| (*entry).into()).collect(),
        }
    }

    fn system() -> ProxySettings {
        ProxySettings {
            http_proxy: Some("http://system:3128".into()),
            https_proxy: Some("http://system:3128".into()),
            all_proxy: Some("socks5://system:1080".into()),
            exceptions: vec!["system.example".into()],
        }
    }

    #[test]
    fn saved_proxy_replaces_the_system_proxy_as_a_whole() {
        let environment = resolve(
            variables(&[("NO_PROXY", "mine.example")]),
            Some(app(&["*.corp.example"])),
            || Some(system()),
        );
        for name in ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"] {
            assert_eq!(value(&environment, name), Some(URL));
        }
        assert_eq!(value(&environment, "ALL_PROXY"), None);
        assert_eq!(
            value(&environment, "NO_PROXY"),
            Some("mine.example,*.corp.example,localhost,127.0.0.1,::1")
        );
        assert_eq!(
            value(&environment, APPLIED_BYPASS_ENV),
            Some("*.corp.example")
        );
        assert_eq!(value(&environment, "NODE_USE_ENV_PROXY"), Some("1"));
        assert_eq!(value(&environment, "CODEXHOST_SYSTEM_HTTP_PROXY"), None);
    }

    #[test]
    fn any_explicit_proxy_variable_disables_the_saved_proxy() {
        for explicit in [
            ("HTTPS_PROXY", "http://explicit:3128"),
            ("all_proxy", "socks5://explicit:1080"),
            ("HTTP_PROXY", ""),
        ] {
            let environment = resolve(variables(&[explicit]), Some(app(&["corp.example"])), || {
                None
            });
            assert!(
                environment
                    .iter()
                    .all(|(_, value)| value != URL && value != "corp.example"),
                "{explicit:?}"
            );
            assert_eq!(value(&environment, APPLIED_URL_ENV), None);
        }
    }

    #[test]
    fn a_restarted_service_follows_the_current_settings() {
        let first = resolve(
            variables(&[("NO_PROXY", "mine.example"), ("PATH", "/bin")]),
            Some(app(&["old.example"])),
            || None,
        );

        let mut changed = app(&["new.example"]);
        changed.http_proxy = Some("http://127.0.0.1:8080".into());
        changed.https_proxy = changed.http_proxy.clone();
        let second = resolve(first.clone(), Some(changed), || None);
        assert_eq!(value(&second, "HTTPS_PROXY"), Some("http://127.0.0.1:8080"));
        assert_eq!(
            value(&second, "NO_PROXY"),
            Some("mine.example,new.example,localhost,127.0.0.1,::1")
        );

        let cleared = without_applied(second);
        assert_eq!(cleared, variables(&[("NO_PROXY", "mine.example")]));
    }

    #[test]
    fn keeps_a_proxy_that_replaced_the_injected_one() {
        let kept = variables(&[("HTTPS_PROXY", "http://later:3128"), ("NO_PROXY", "a,b")]);
        let mut inherited = kept.clone();
        inherited.push((APPLIED_URL_ENV.into(), URL.into()));
        assert_eq!(without_applied(inherited), kept);
    }

    #[test]
    fn reads_only_supported_settings_files() {
        let directory = env::temp_dir().join(format!("codexhost-app-proxy-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        assert_eq!(saved_settings(&directory), None);
        let read = |text: &str| {
            fs::write(directory.join(SETTINGS_FILE), text).unwrap();
            saved_settings(&directory)
        };
        assert_eq!(
            read(r#"{"version":1,"proxyUrl":"http://127.0.0.1:7890","bypassList":["a.example"]}"#),
            Some(app(&["a.example"]))
        );
        assert_eq!(
            read(r#"{"version":1,"proxyUrl":" HTTP://127.0.0.1:7890/ ","bypassList":[]}"#),
            Some(app(&[]))
        );
        for (address, expected) in [
            ("http://proxy:80", "http://proxy:80"),
            ("https://proxy", "https://proxy:443"),
            ("https://[::1]:8443", "https://[::1]:8443"),
        ] {
            let text = serde_json::json!({ "version": 1, "proxyUrl": address, "bypassList": [] });
            let proxy = read(&text.to_string()).and_then(|settings| settings.http_proxy);
            assert_eq!(proxy.as_deref(), Some(expected));
        }
        for ignored in [
            "{",
            r#"{"version":2,"proxyUrl":"http://127.0.0.1:7890","bypassList":[]}"#,
            r#"{"version":1,"proxyUrl":null,"bypassList":["a.example"]}"#,
            r#"{"version":1,"proxyUrl":"socks5://127.0.0.1:7890","bypassList":[]}"#,
            r#"{"version":1,"proxyUrl":"http://user:secret@127.0.0.1:7890","bypassList":[]}"#,
        ] {
            assert_eq!(read(ignored), None, "{ignored}");
        }
        for address in [
            "http://:",
            "http://[bad",
            "http://proxy:99999",
            "http://proxy:0",
            "http://proxy:7890/path",
            "http://proxy:7890?x=1",
            "http:proxy:7890",
        ] {
            let text = serde_json::json!({ "version": 1, "proxyUrl": address, "bypassList": [] });
            assert_eq!(read(&text.to_string()), None, "{address}");
        }
        fs::remove_dir_all(directory).unwrap();
    }
}
