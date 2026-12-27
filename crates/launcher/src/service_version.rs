//! Semantic version comparison and downgrade protection for local services.
use std::cmp::Ordering;
use std::error::Error;
use std::fmt::{self, Display, Formatter};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemanticVersion {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<PrereleaseIdentifier>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrereleaseIdentifier {
    Numeric(u64),
    Alphanumeric(String),
}

impl Ord for PrereleaseIdentifier {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(left), Self::Numeric(right)) => left.cmp(right),
            (Self::Numeric(_), Self::Alphanumeric(_)) => Ordering::Less,
            (Self::Alphanumeric(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::Alphanumeric(left), Self::Alphanumeric(right)) => left.cmp(right),
        }
    }
}

impl PartialOrd for PrereleaseIdentifier {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SemanticVersion {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(
                || match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                    (true, true) => Ordering::Equal,
                    (true, false) => Ordering::Greater,
                    (false, true) => Ordering::Less,
                    (false, false) => self.prerelease.cmp(&other.prerelease),
                },
            )
    }
}

impl PartialOrd for SemanticVersion {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_core_number(part: &str) -> Option<u64> {
    if part.is_empty()
        || !part.bytes().all(|byte| byte.is_ascii_digit())
        || (part.len() > 1 && part.starts_with('0'))
    {
        return None;
    }
    part.parse().ok()
}

fn valid_identifier_list(value: &str) -> bool {
    !value.is_empty()
        && value.split('.').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

impl SemanticVersion {
    fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let normalized = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        if normalized.is_empty() {
            return None;
        }
        let (core_and_pre, build) = match normalized.split_once('+') {
            Some((left, right)) => {
                if !valid_identifier_list(right) {
                    return None;
                }
                (left, Some(right))
            }
            None => (normalized, None),
        };
        let _ = build;
        let (core, prerelease_raw) = match core_and_pre.split_once('-') {
            Some((left, right)) => {
                if !valid_identifier_list(right) {
                    return None;
                }
                (left, Some(right))
            }
            None => (core_and_pre, None),
        };
        let mut core_parts = core.split('.');
        let major = parse_core_number(core_parts.next()?)?;
        let minor = parse_core_number(core_parts.next()?)?;
        let patch = parse_core_number(core_parts.next()?)?;
        if core_parts.next().is_some() {
            return None;
        }
        let prerelease = match prerelease_raw {
            Some(pre) => pre
                .split('.')
                .map(|part| {
                    if part.bytes().all(|byte| byte.is_ascii_digit())
                        && let Ok(number) = part.parse::<u64>()
                    {
                        PrereleaseIdentifier::Numeric(number)
                    } else {
                        PrereleaseIdentifier::Alphanumeric(part.to_owned())
                    }
                })
                .collect(),
            None => Vec::new(),
        };
        Some(Self {
            major,
            minor,
            patch,
            prerelease,
        })
    }
}

/// Compares two semantic version strings according to SemVer 2.0.0 precedence.
/// Returns `None` if either string is not a valid semantic version.
pub(crate) fn compare_semantic_versions(left: &str, right: &str) -> Option<Ordering> {
    Some(SemanticVersion::parse(left)?.cmp(&SemanticVersion::parse(right)?))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ServiceDowngradeBlocked {
    pub service: &'static str,
    pub running_version: String,
    pub running_runtime: PathBuf,
    pub current_version: String,
    pub current_runtime: PathBuf,
}

impl Display for ServiceDowngradeBlocked {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "Refusing to downgrade the running CodexHost {} from v{} ({}) to older v{} ({}). Launch the newer installation instead, or uninstall duplicate older installations (for example, an older app bundle or npm install) before retrying.",
            self.service,
            self.running_version,
            self.running_runtime.display(),
            self.current_version,
            self.current_runtime.display(),
        )
    }
}

impl Error for ServiceDowngradeBlocked {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ReplacementPlan {
    pub stop_web: bool,
    pub restart_host: bool,
}

/// Decides whether running Host/Web services should be replaced by this installation.
///
/// Installed releases (`allow_downgrade == false`) refuse to stop or replace a running
/// service that has a strictly higher SemVer version. Source checkouts and `dev_web_ui`
/// runs (`allow_downgrade == true`) may switch freely across versions.
pub(crate) fn plan_service_replacement(
    running_host: Option<(&Path, Option<&str>)>,
    running_web: Option<(&Path, &str, bool)>,
    target_host_runtime: &Path,
    target_web_runtime: &Path,
    current_version: &str,
    settings_changed: bool,
    allow_downgrade: bool,
) -> Result<ReplacementPlan, Box<ServiceDowngradeBlocked>> {
    if !allow_downgrade {
        if let Some((running_runtime, Some(running_version))) = running_host
            && compare_semantic_versions(running_version, current_version)
                == Some(Ordering::Greater)
        {
            return Err(Box::new(ServiceDowngradeBlocked {
                service: "Shared Host",
                running_version: running_version.to_owned(),
                running_runtime: running_runtime.to_path_buf(),
                current_version: current_version.to_owned(),
                current_runtime: target_host_runtime.to_path_buf(),
            }));
        }
        if let Some((running_runtime, running_version, _)) = running_web
            && compare_semantic_versions(running_version, current_version)
                == Some(Ordering::Greater)
        {
            return Err(Box::new(ServiceDowngradeBlocked {
                service: "Web service",
                running_version: running_version.to_owned(),
                running_runtime: running_runtime.to_path_buf(),
                current_version: current_version.to_owned(),
                current_runtime: target_web_runtime.to_path_buf(),
            }));
        }
    }

    let host_mismatched = running_host.is_some_and(|(runtime, version)| {
        runtime != target_host_runtime || version != Some(current_version)
    });
    let web_mismatched = running_web.is_some_and(|(_, _, matches)| !matches);
    Ok(ReplacementPlan {
        stop_web: settings_changed || host_mismatched || web_mismatched,
        restart_host: host_mismatched,
    })
}

#[cfg(test)]
mod tests {
    use std::cmp::Ordering;
    use std::path::Path;

    use super::{ReplacementPlan, compare_semantic_versions, plan_service_replacement};

    #[test]
    fn compares_semver_including_prereleases_build_metadata_and_malformed_strings() {
        assert_eq!(
            compare_semantic_versions("0.64.0", "0.62.2"),
            Some(Ordering::Greater)
        );
        assert_eq!(
            compare_semantic_versions("0.62.2", "0.64.0"),
            Some(Ordering::Less)
        );
        assert_eq!(
            compare_semantic_versions("0.64.0", "0.64.0"),
            Some(Ordering::Equal)
        );
        assert_eq!(
            compare_semantic_versions("v0.64.0", "0.64.0"),
            Some(Ordering::Equal)
        );
        assert_eq!(
            compare_semantic_versions("0.64.0", "0.64.0-beta.1"),
            Some(Ordering::Greater)
        );
        assert_eq!(
            compare_semantic_versions("0.64.0-beta.1", "0.64.0"),
            Some(Ordering::Less)
        );
        assert_eq!(
            compare_semantic_versions("0.64.0-beta.2", "0.64.0-beta.10"),
            Some(Ordering::Less)
        );
        assert_eq!(
            compare_semantic_versions("0.64.0-alpha.1", "0.64.0-beta.1"),
            Some(Ordering::Less)
        );
        assert_eq!(
            compare_semantic_versions("0.64.0-1", "0.64.0-alpha"),
            Some(Ordering::Less)
        );
        assert_eq!(
            compare_semantic_versions("0.64.0-beta.1", "0.64.0-beta.1.0"),
            Some(Ordering::Less)
        );
        assert_eq!(
            compare_semantic_versions("0.64.0+build.1", "0.64.0+build.2"),
            Some(Ordering::Equal)
        );
        for invalid in [
            "",
            "dev",
            "0.64",
            "01.2.3",
            "0.64.0-",
            "0.64.0+",
            "0.64.0..1",
        ] {
            assert_eq!(compare_semantic_versions(invalid, "0.64.0"), None);
            assert_eq!(compare_semantic_versions("0.64.0", invalid), None);
        }
    }

    #[test]
    fn installed_older_release_refuses_to_downgrade_running_newer_host_or_web() {
        let npm_host = Path::new(
            "/opt/homebrew/lib/node_modules/@codexhost/cli-darwin-arm64/app/host-runtime.mjs",
        );
        let npm_web = Path::new(
            "/opt/homebrew/lib/node_modules/@codexhost/cli-darwin-arm64/app/web-server.mjs",
        );
        let dmg_host =
            Path::new("/Applications/codexhost.app/Contents/Resources/app/host-runtime.mjs");
        let dmg_web =
            Path::new("/Applications/codexhost.app/Contents/Resources/app/web-server.mjs");

        let error = plan_service_replacement(
            Some((npm_host, Some("0.64.0"))),
            Some((npm_web, "0.64.0", false)),
            dmg_host,
            dmg_web,
            "0.62.2",
            false,
            false,
        )
        .expect_err("older installed release must refuse to downgrade a newer running Host");
        let rendered = error.to_string();
        assert!(rendered.contains("Shared Host"));
        assert!(rendered.contains("v0.64.0"));
        assert!(rendered.contains(&npm_host.display().to_string()));
        assert!(rendered.contains("v0.62.2"));
        assert!(rendered.contains(&dmg_host.display().to_string()));

        // Prerelease of the same version is strictly lower than the stable release.
        let prerelease_error = plan_service_replacement(
            Some((npm_host, Some("0.64.0"))),
            None,
            dmg_host,
            dmg_web,
            "0.64.0-beta.1",
            false,
            false,
        )
        .expect_err("prerelease build must not downgrade stable release");
        assert!(prerelease_error.to_string().contains("v0.64.0-beta.1"));

        // Even when Host is absent, a strictly newer running Web service is not silently downgraded.
        let web_error = plan_service_replacement(
            None,
            Some((npm_web, "0.64.0", false)),
            dmg_host,
            dmg_web,
            "0.62.2",
            false,
            false,
        )
        .expect_err("older installed release must not downgrade newer running Web");
        assert!(web_error.to_string().contains("Web service"));
        assert!(
            web_error
                .to_string()
                .contains(&npm_web.display().to_string())
        );
    }

    #[test]
    fn installed_release_allows_upgrades_same_version_channel_switches_and_unknown_versions() {
        let npm_host = Path::new("/npm/app/host-runtime.mjs");
        let npm_web = Path::new("/npm/app/web-server.mjs");
        let dmg_host = Path::new("/dmg/app/host-runtime.mjs");
        let dmg_web = Path::new("/dmg/app/web-server.mjs");

        // Upgrade from older running service is allowed.
        assert_eq!(
            plan_service_replacement(
                Some((dmg_host, Some("0.62.2"))),
                Some((dmg_web, "0.62.2", false)),
                npm_host,
                npm_web,
                "0.64.0",
                false,
                false,
            ),
            Ok(ReplacementPlan {
                stop_web: true,
                restart_host: true,
            })
        );

        // Upgrade from prerelease to stable of the same core version is allowed.
        assert_eq!(
            plan_service_replacement(
                Some((dmg_host, Some("0.64.0-beta.1"))),
                None,
                npm_host,
                npm_web,
                "0.64.0",
                false,
                false,
            ),
            Ok(ReplacementPlan {
                stop_web: true,
                restart_host: true,
            })
        );

        // Same version across different installation paths (channel switch) is allowed.
        assert_eq!(
            plan_service_replacement(
                Some((npm_host, Some("0.64.0"))),
                Some((npm_web, "0.64.0", false)),
                dmg_host,
                dmg_web,
                "0.64.0",
                false,
                false,
            ),
            Ok(ReplacementPlan {
                stop_web: true,
                restart_host: true,
            })
        );

        // Missing or unparseable running version preserves existing replacement behavior.
        for unknown in [None, Some("dev-snapshot")] {
            assert_eq!(
                plan_service_replacement(
                    Some((npm_host, unknown)),
                    None,
                    dmg_host,
                    dmg_web,
                    "0.62.2",
                    false,
                    false,
                ),
                Ok(ReplacementPlan {
                    stop_web: true,
                    restart_host: true,
                })
            );
        }

        // Matching version and installation needs no restart unless settings changed.
        assert_eq!(
            plan_service_replacement(
                Some((npm_host, Some("0.64.0"))),
                Some((npm_web, "0.64.0", true)),
                npm_host,
                npm_web,
                "0.64.0",
                false,
                false,
            ),
            Ok(ReplacementPlan {
                stop_web: false,
                restart_host: false,
            })
        );
    }

    #[test]
    fn source_checkout_or_dev_mode_allows_switching_to_an_older_version() {
        let npm_host = Path::new("/npm/app/host-runtime.mjs");
        let npm_web = Path::new("/npm/app/web-server.mjs");
        let dev_host = Path::new("/repo/packages/host-runtime/dist/main.js");
        let dev_web = Path::new("/repo/packages/web-server/dist/main.js");

        assert_eq!(
            plan_service_replacement(
                Some((npm_host, Some("0.64.0"))),
                Some((npm_web, "0.64.0", false)),
                dev_host,
                dev_web,
                "0.62.2",
                false,
                true,
            ),
            Ok(ReplacementPlan {
                stop_web: true,
                restart_host: true,
            })
        );
    }
}
