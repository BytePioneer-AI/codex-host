use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::process::Command;

use crate::app_proxy;
#[cfg(target_os = "macos")]
use crate::{SystemProxySettings, system_proxy_settings};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ProxySettings {
    pub(crate) http_proxy: Option<String>,
    pub(crate) https_proxy: Option<String>,
    pub(crate) all_proxy: Option<String>,
    pub(crate) exceptions: Vec<String>,
}

/// Windows Desktop tool servers may retain CODEX_CLI_PATH but discard proxy
/// variables. Restore the current user's static system proxy in that scoped
/// helper path; explicit environment values (including empty) win.
#[cfg(target_os = "windows")]
pub fn desktop_helper_proxy_environment() -> Vec<(OsString, OsString)> {
    helper_variables(proxy_environment())
}

#[cfg(windows)]
fn helper_variables(mut environment: Vec<(OsString, OsString)>) -> Vec<(OsString, OsString)> {
    // The shim has already stripped Host internals before applying this overlay.
    environment.retain(|(key, _)| !key.to_string_lossy().starts_with("CODEXHOST_"));
    environment
}

/// Returns the proxy environment that should be passed to a codexhost child.
///
/// Explicit environment variables always win, followed by the proxy saved in
/// codexhost Settings. Without either, macOS and Windows fill missing variables
/// from the current user's static system proxy configuration; PAC/WPAD is not
/// flattened into a global proxy. Linux does not have one portable system-proxy
/// API, so its environment and TUN-based proxy configurations remain authoritative.
pub fn proxy_environment() -> Vec<(OsString, OsString)> {
    resolve(
        env::vars_os().collect(),
        app_proxy::default_data_directory()
            .and_then(|directory| app_proxy::saved_settings(&directory)),
        system_settings,
    )
}

/// [`proxy_environment`] for a service whose data directory is an argument, not a variable.
pub fn proxy_environment_for(data_directory: &Path) -> Vec<(OsString, OsString)> {
    resolve(
        env::vars_os().collect(),
        app_proxy::saved_settings(data_directory),
        system_settings,
    )
}

/// Keeps a proxy that codexhost injected into this process from reaching `command`, whose
/// provenance markers are dropped and which resolves its own proxy environment.
pub fn remove_applied_app_proxy(command: &mut Command) {
    let inherited = env::vars_os().collect::<Vec<_>>();
    let restored = app_proxy::without_applied(inherited.clone());
    for (name, _) in inherited.iter().filter(|entry| !restored.contains(entry)) {
        command.env_remove(name);
    }
    command.envs(
        restored
            .into_iter()
            .filter(|entry| !inherited.contains(entry)),
    );
}

pub(crate) fn resolve(
    inherited: Vec<(OsString, OsString)>,
    app: Option<ProxySettings>,
    system: impl FnOnce() -> Option<ProxySettings>,
) -> Vec<(OsString, OsString)> {
    let inherited = app_proxy::without_applied(inherited);
    if let Some(app) = app.filter(|_| !app_proxy::names_proxy(&inherited)) {
        let mut environment = proxy_environment_from(inherited.clone(), Some(&app));
        app_proxy::mark_applied(&mut environment, &app, &inherited);
        return environment;
    }
    proxy_environment_from(inherited, system().as_ref())
}

#[cfg(target_os = "macos")]
fn system_settings() -> Option<ProxySettings> {
    match system_proxy_settings() {
        Ok(settings) => {
            if settings.automatic_configuration {
                eprintln!(
                    "codexhost: automatic macOS proxy configuration cannot be represented in child-process environment variables"
                );
            }
            Some(proxy_settings(&settings))
        }
        Err(error) => {
            eprintln!("codexhost: could not read macOS system proxy settings: {error}");
            None
        }
    }
}

#[cfg(target_os = "windows")]
fn system_settings() -> Option<ProxySettings> {
    match crate::windows_proxy::static_proxy_settings() {
        Ok(settings) => settings,
        Err(_) => {
            eprintln!("codexhost: could not read Windows system proxy settings");
            None
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn system_settings() -> Option<ProxySettings> {
    None
}

#[cfg(target_os = "macos")]
fn proxy_settings(settings: &SystemProxySettings) -> ProxySettings {
    ProxySettings {
        http_proxy: settings.http_proxy.clone(),
        https_proxy: settings.https_proxy.clone(),
        all_proxy: settings.all_proxy.clone(),
        exceptions: settings.exceptions.clone(),
    }
}

fn proxy_environment_from(
    inherited: impl IntoIterator<Item = (OsString, OsString)>,
    system: Option<&ProxySettings>,
) -> Vec<(OsString, OsString)> {
    let inherited = inherited.into_iter().collect::<HashMap<_, _>>();
    let mut environment = Vec::new();
    #[cfg(not(windows))]
    let mut system_fallbacks = Vec::new();
    #[cfg(windows)]
    let mut system_fallbacks = ();
    append_proxy_pair(
        &mut environment,
        &mut system_fallbacks,
        &inherited,
        "HTTP_PROXY",
        "http_proxy",
        system.and_then(|settings| settings.http_proxy.as_deref()),
    );
    append_proxy_pair(
        &mut environment,
        &mut system_fallbacks,
        &inherited,
        "HTTPS_PROXY",
        "https_proxy",
        system.and_then(|settings| settings.https_proxy.as_deref()),
    );
    append_proxy_pair(
        &mut environment,
        &mut system_fallbacks,
        &inherited,
        "ALL_PROXY",
        "all_proxy",
        system.and_then(|settings| settings.all_proxy.as_deref()),
    );
    #[cfg(not(windows))]
    if !system_fallbacks.is_empty() {
        environment.push((
            OsString::from("CODEXHOST_SYSTEM_PROXY_FALLBACKS"),
            OsString::from(system_fallbacks.join(",")),
        ));
    }

    let proxy_active = environment.iter().any(|(name, value)| {
        matches!(
            name.to_str(),
            Some("HTTP_PROXY" | "HTTPS_PROXY" | "ALL_PROXY")
        ) && !value.is_empty()
    });
    #[cfg(windows)]
    let inherited_no_proxy = inherited.iter().filter_map(|(name, value)| {
        name.eq_ignore_ascii_case(OsStr::new("NO_PROXY"))
            .then_some(value)
    });
    #[cfg(not(windows))]
    let inherited_no_proxy = ["NO_PROXY", "no_proxy"]
        .into_iter()
        .filter_map(|name| inherited.get(OsStr::new(name)));
    let mut inherited_no_proxy = inherited_no_proxy.peekable();
    let has_no_proxy = inherited_no_proxy.peek().is_some();
    let mut exceptions = inherited_no_proxy
        .flat_map(|value| {
            value
                .to_string_lossy()
                .split(',')
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .chain(
            system
                .into_iter()
                .flat_map(|settings| settings.exceptions.iter().cloned()),
        )
        .chain(["localhost".into(), "127.0.0.1".into(), "::1".into()])
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    exceptions.retain(|value| seen.insert(value.to_ascii_lowercase()));
    if proxy_active || has_no_proxy {
        let value = OsString::from(exceptions.join(","));
        environment.push((OsString::from("NO_PROXY"), value.clone()));
        environment.push((OsString::from("no_proxy"), value));
    }

    if let Some(value) = inherited.get(OsStr::new("NODE_USE_ENV_PROXY")) {
        environment.push((OsString::from("NODE_USE_ENV_PROXY"), value.clone()));
    } else if proxy_active {
        environment.push((OsString::from("NODE_USE_ENV_PROXY"), OsString::from("1")));
    }
    environment
}

fn append_proxy_pair(
    environment: &mut Vec<(OsString, OsString)>,
    #[cfg(not(windows))] system_fallbacks: &mut Vec<String>,
    #[cfg(windows)] _system_fallbacks: &mut (),
    inherited: &HashMap<OsString, OsString>,
    uppercase: &str,
    lowercase: &str,
    system_value: Option<&str>,
) {
    // Windows preserves the original spelling in vars_os, but lookups are case-insensitive.
    #[cfg(windows)]
    if let Some((_, value)) = inherited
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(OsStr::new(uppercase)))
    {
        environment.push((uppercase.into(), value.clone()));
        environment.push((lowercase.into(), value.clone()));
        return;
    }
    match (
        inherited.get(OsStr::new(uppercase)),
        inherited.get(OsStr::new(lowercase)),
    ) {
        (Some(uppercase_value), Some(lowercase_value)) => {
            environment.push((OsString::from(uppercase), uppercase_value.clone()));
            environment.push((OsString::from(lowercase), lowercase_value.clone()));
        }
        (Some(value), None) | (None, Some(value)) => {
            environment.push((OsString::from(uppercase), value.clone()));
            environment.push((OsString::from(lowercase), value.clone()));
        }
        (None, None) => {
            if let Some(value) = system_value {
                // Keep Node's proxy. Mark only this fallback so officialEnvironment
                // can distinguish it from later overrides without copying credentials.
                #[cfg(windows)]
                {
                    use sha2::{Digest, Sha256};
                    environment.push((
                        format!("CODEXHOST_SYSTEM_{uppercase}").into(),
                        format!("{:x}", Sha256::digest(value)).into(),
                    ));
                }
                #[cfg(not(windows))]
                {
                    use sha2::{Digest, Sha256};
                    system_fallbacks.push(format!("{uppercase}={:x}", Sha256::digest(value)));
                }
                environment.push((OsString::from(uppercase), OsString::from(value)));
                environment.push((OsString::from(lowercase), OsString::from(value)));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ProxySettings, proxy_environment_from};
    use std::ffi::OsString;

    #[cfg(windows)]
    #[test]
    fn marks_only_windows_system_proxy_fallbacks() {
        use sha2::{Digest, Sha256};
        let url = "http://127.0.0.1:3128";
        let bypass = proxy_environment_from([("No_Proxy".into(), "example.org".into())], None);
        assert!(bypass.iter().any(
            |(key, value)| key == "NO_PROXY" && value.to_string_lossy().contains("example.org")
        ));
        let system = ProxySettings {
            http_proxy: Some(url.into()),
            https_proxy: Some(url.into()),
            all_proxy: Some(url.into()),
            ..Default::default()
        };
        let vars = proxy_environment_from(
            [
                ("Http_Proxy".into(), url.into()),
                ("all_proxy".into(), "".into()),
            ],
            Some(&system),
        );
        let markers: Vec<_> = vars
            .iter()
            .filter(|(key, _)| key.to_string_lossy().starts_with("CODEXHOST_SYSTEM_"))
            .cloned()
            .collect();
        assert_eq!(
            markers,
            vec![(
                "CODEXHOST_SYSTEM_HTTPS_PROXY".into(),
                format!("{:x}", Sha256::digest(url)).into()
            )]
        );
        assert!(vars.contains(&("HTTPS_PROXY".into(), url.into())));
        assert!(vars.contains(&("ALL_PROXY".into(), "".into())));
        let helper = super::helper_variables(vars);
        assert!(helper.contains(&("HTTPS_PROXY".into(), url.into())));
        assert!(
            !helper
                .iter()
                .any(|(key, _)| key.to_string_lossy().starts_with("CODEXHOST_"))
        );
    }

    #[test]
    fn normalizes_inherited_proxy_variables_without_overriding_them() {
        let environment = proxy_environment_from(
            [
                (
                    OsString::from("HTTP_PROXY"),
                    OsString::from("http://explicit-proxy:3128"),
                ),
                (
                    OsString::from("NO_PROXY"),
                    OsString::from("internal.example,localhost"),
                ),
            ],
            Some(&ProxySettings {
                http_proxy: Some("http://system-proxy:8080".into()),
                https_proxy: Some("http://secure-system-proxy:8443".into()),
                all_proxy: Some("socks5://system-proxy:1080".into()),
                exceptions: vec![".local".into(), "10.0.0.0/8".into()],
            }),
        );
        let value = |name: &str| {
            environment
                .iter()
                .find(|(candidate, _)| candidate == name)
                .map(|(_, value)| value.to_string_lossy().into_owned())
        };

        assert_eq!(
            value("HTTP_PROXY").as_deref(),
            Some("http://explicit-proxy:3128")
        );
        assert_eq!(
            value("http_proxy").as_deref(),
            Some("http://explicit-proxy:3128")
        );
        assert_eq!(
            value("HTTPS_PROXY").as_deref(),
            Some("http://secure-system-proxy:8443")
        );
        assert_eq!(
            value("ALL_PROXY").as_deref(),
            Some("socks5://system-proxy:1080")
        );
        assert_eq!(value("NODE_USE_ENV_PROXY").as_deref(), Some("1"));
        assert_eq!(
            value("NO_PROXY").as_deref(),
            Some("internal.example,localhost,.local,10.0.0.0/8,127.0.0.1,::1")
        );
        assert_eq!(value("no_proxy"), value("NO_PROXY"));
        #[cfg(not(windows))]
        {
            use sha2::{Digest, Sha256};
            let expected = format!(
                "HTTPS_PROXY={:x},ALL_PROXY={:x}",
                Sha256::digest("http://secure-system-proxy:8443"),
                Sha256::digest("socks5://system-proxy:1080"),
            );
            assert_eq!(
                value("CODEXHOST_SYSTEM_PROXY_FALLBACKS").as_deref(),
                Some(expected.as_str())
            );
        }
    }

    #[test]
    fn omits_proxy_variables_when_neither_source_has_one() {
        assert!(proxy_environment_from([], None).is_empty());
    }

    #[test]
    fn explicit_empty_proxy_urls_disable_system_fallbacks() {
        let environment = proxy_environment_from(
            ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]
                .map(|name| (OsString::from(name), OsString::new())),
            Some(&ProxySettings {
                http_proxy: Some("http://system:3128".into()),
                https_proxy: Some("http://system:3128".into()),
                all_proxy: Some("socks5://system:1080".into()),
                exceptions: vec![],
            }),
        );
        for name in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
            assert!(environment.contains(&(OsString::from(name), OsString::new())));
        }
        assert!(
            !environment
                .iter()
                .any(|(name, _)| name == "NODE_USE_ENV_PROXY")
        );
    }

    #[test]
    fn preserves_an_explicit_node_proxy_switch() {
        let environment = proxy_environment_from(
            [
                (
                    OsString::from("HTTPS_PROXY"),
                    OsString::from("http://proxy:8443"),
                ),
                (OsString::from("NODE_USE_ENV_PROXY"), OsString::from("0")),
            ],
            None,
        );

        assert!(
            environment.contains(&(OsString::from("NODE_USE_ENV_PROXY"), OsString::from("0"),))
        );
    }
}
