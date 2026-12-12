use std::fs::{self, OpenOptions};
use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use url::Url;

const MAX_FILE_BYTES: u64 = 256 * 1024;
const MAX_INPUT_BYTES: usize = 16 * 1024;
const MAX_FIELD_CHARS: usize = 2048;
const REDACTED: &str = "[redacted]";
static LOG_WRITE: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Kind {
    Error,
    ResourceError,
    UnhandledRejection,
}

#[derive(Deserialize)]
pub(crate) struct Diagnostic {
    kind: Kind,
    page: String,
    source: String,
    message: String,
    stack: String,
    line: Option<u32>,
    column: Option<u32>,
}

fn sanitize_url(value: &str) -> String {
    if value.is_empty() {
        return String::new();
    }
    if value.len() > MAX_INPUT_BYTES {
        return REDACTED.into();
    }
    match Url::parse(value) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => limit(&format!(
            "{}{}",
            url.origin().ascii_serialization(),
            url.path()
        )),
        _ => REDACTED.into(),
    }
}

fn limit(value: &str) -> String {
    value
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_FIELD_CHARS)
        .collect()
}

fn sanitize_text(value: &str) -> String {
    if value.len() > MAX_INPUT_BYTES {
        return REDACTED.into();
    }
    let normalized: String = value.chars().filter(|ch| !ch.is_control()).collect();
    let mut clean = String::new();
    for word in normalized.split_whitespace() {
        if !clean.is_empty() {
            clean.push(' ');
        }
        if let Some(slash) = word.find("//") {
            let prefix = &word[..slash];
            let scheme = prefix.trim_start_matches(['(', '[', '{', '"', '\'']);
            if scheme.eq_ignore_ascii_case("http:") || scheme.eq_ignore_ascii_case("https:") {
                let wrapper_len = prefix.len() - scheme.len();
                clean.push_str(&word[..wrapper_len]);
                clean.push_str(&sanitize_url(&word[wrapper_len..]));
            } else {
                clean.push_str(REDACTED);
            }
        } else if let Some(end) = word.find(['?', '#']) {
            clean.push_str(&word[..end]);
        } else {
            clean.push_str(word);
        }
    }
    let credential_check: String = clean
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    if ["token=", "token%3d", "bearer"]
        .iter()
        .any(|marker| credential_check.contains(&marker.to_ascii_lowercase()))
    {
        return REDACTED.into();
    }
    limit(&clean)
}

pub(crate) fn record(data_dir: &Path, diagnostic: Diagnostic) -> io::Result<()> {
    let timestamp_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_millis();
    let entry = serde_json::json!({
        "timestampMs": timestamp_ms,
        "kind": diagnostic.kind,
        "page": sanitize_url(&diagnostic.page),
        "source": sanitize_url(&diagnostic.source),
        "message": sanitize_text(&diagnostic.message),
        "stack": sanitize_text(&diagnostic.stack),
        "line": diagnostic.line,
        "column": diagnostic.column,
    });
    let line = format!("{entry}\n");
    let result = append(data_dir, &line);
    eprintln!("{entry}");
    result
}

fn append(data_dir: &Path, line: &str) -> io::Result<()> {
    let _guard = LOG_WRITE
        .lock()
        .map_err(|_| io::Error::other("desktop startup log lock poisoned"))?;
    let dir = data_dir.join("logs");
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("desktop-shell-{}.log", std::process::id()));
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path)?;
    let metadata = file.metadata()?;
    #[cfg(unix)]
    if metadata.permissions().mode() & 0o777 != 0o600 {
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    if metadata.len().saturating_add(line.len() as u64) <= MAX_FILE_BYTES {
        file.write_all(line.as_bytes())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use super::*;

    fn log_path(data_dir: &Path) -> PathBuf {
        data_dir
            .join("logs")
            .join(format!("desktop-shell-{}.log", std::process::id()))
    }

    fn diagnostic() -> Diagnostic {
        Diagnostic {
            kind: Kind::Error,
            page: "http://127.0.0.1:4400/?token=secret".into(),
            source: "http://127.0.0.1:4400/assets/app.js?token=secret".into(),
            message: "Uncaught Error: boom".into(),
            stack:
                "Error: boom\n    at load (http://127.0.0.1:4400/assets/app.js?token=secret:12:34)"
                    .into(),
            line: Some(12),
            column: Some(34),
        }
    }

    fn read_entries(data_dir: &Path) -> Vec<serde_json::Value> {
        fs::read_to_string(log_path(data_dir))
            .expect("startup log file")
            .lines()
            .map(|line| serde_json::from_str(line).expect("each written line is JSON"))
            .collect()
    }

    #[test]
    fn records_one_json_line_per_diagnostic() {
        let dir = tempfile::tempdir().unwrap();

        record(dir.path(), diagnostic()).unwrap();
        record(dir.path(), diagnostic()).unwrap();

        let entries = read_entries(dir.path());
        assert_eq!(entries.len(), 2);

        let entry = &entries[0];
        assert!(entry["timestampMs"].as_u64().unwrap() > 0);
        assert_eq!(entry["kind"], "error");
        assert_eq!(entry["page"], "http://127.0.0.1:4400/");
        assert_eq!(entry["source"], "http://127.0.0.1:4400/assets/app.js");
        assert_eq!(entry["message"], "Uncaught Error: boom");
        assert_eq!(entry["line"], 12);
        assert_eq!(entry["column"], 34);
        let stack = entry["stack"].as_str().unwrap();
        assert!(stack.contains("Error: boom"), "{stack}");
        assert!(
            stack.contains("http://127.0.0.1:4400/assets/app.js"),
            "{stack}"
        );
        assert!(!stack.contains("secret"), "{stack}");
    }

    #[test]
    fn records_every_kind_and_omits_missing_positions() {
        let dir = tempfile::tempdir().unwrap();
        for (kind, expected) in [
            (Kind::Error, "error"),
            (Kind::ResourceError, "resource-error"),
            (Kind::UnhandledRejection, "unhandled-rejection"),
        ] {
            record(
                dir.path(),
                Diagnostic {
                    kind,
                    line: None,
                    column: None,
                    ..diagnostic()
                },
            )
            .unwrap();
            let entry = read_entries(dir.path()).pop().unwrap();
            assert_eq!(entry["kind"], expected);
            assert!(entry["line"].is_null() && entry["column"].is_null());
        }
    }

    #[test]
    fn keeps_only_http_scheme_host_and_path() {
        assert_eq!(
            sanitize_url("http://127.0.0.1:4400/?token=secret"),
            "http://127.0.0.1:4400/"
        );
        assert_eq!(
            sanitize_url("https://example.com/a/b?x=1#fragment"),
            "https://example.com/a/b"
        );
        assert_eq!(
            sanitize_url("http://user:pass@127.0.0.1:4400/session/1?x=1#y"),
            "http://127.0.0.1:4400/session/1"
        );
        assert_eq!(sanitize_url(""), "");
        for unsafe_value in [
            "tauri://localhost/loading.html",
            "about:blank",
            "file:///etc/passwd",
            "blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "data:text/html,<script>alert(1)</script>",
            "not a url",
        ] {
            assert_eq!(sanitize_url(unsafe_value), REDACTED, "{unsafe_value}");
        }
        assert_eq!(
            sanitize_url(&format!(
                "http://127.0.0.1:4400/{}",
                "a".repeat(MAX_INPUT_BYTES)
            )),
            REDACTED
        );
    }

    #[test]
    fn strips_url_credentials_but_keeps_the_error_text_and_safe_frames() {
        assert_eq!(
            sanitize_text("Failed to fetch http://127.0.0.1:4400/assets/app.js?token=secret"),
            "Failed to fetch http://127.0.0.1:4400/assets/app.js"
        );

        let stack = sanitize_text(
            "Error: boom at load (http://127.0.0.1:4400/assets/app.js?token=secret:12:34) at run {\"https://example.com/b.js?token=secret\"}",
        );
        assert!(stack.starts_with("Error: boom"), "{stack}");
        assert!(stack.contains("at load"), "{stack}");
        assert!(
            stack.contains("http://127.0.0.1:4400/assets/app.js"),
            "{stack}"
        );
        assert!(stack.contains("https://example.com/b.js"), "{stack}");
        assert!(!stack.contains("secret"), "{stack}");
    }

    #[test]
    fn redacts_text_that_still_carries_bare_credentials() {
        for value in [
            "token=abc",
            "retry with token=abc failed",
            "Authorization: Bearer abc123",
            "value token%3dabc",
        ] {
            assert_eq!(sanitize_text(value), REDACTED, "{value}");
        }
    }

    #[test]
    fn drops_control_characters_and_bounds_each_field() {
        assert_eq!(sanitize_text("boom\u{0}\u{7}text"), "boomtext");
        assert_eq!(sanitize_text("line1\nline2"), "line1line2");
        assert_eq!(sanitize_text(&"a".repeat(MAX_INPUT_BYTES + 1)), REDACTED);

        let unicode = sanitize_text(&"汉".repeat(3000));
        assert_eq!(unicode.chars().count(), MAX_FIELD_CHARS);
        assert!(unicode.chars().all(|ch| ch == '汉'), "{unicode}");
    }

    #[test]
    fn stops_appending_at_the_file_ceiling_without_failing() {
        let dir = tempfile::tempdir().unwrap();
        let path = log_path(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "x".repeat(MAX_FILE_BYTES as usize)).unwrap();

        record(dir.path(), diagnostic()).expect("a full log must not surface an error");
        assert_eq!(fs::metadata(&path).unwrap().len(), MAX_FILE_BYTES);
    }

    #[cfg(unix)]
    #[test]
    fn restricts_the_log_file_to_the_owner() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = log_path(dir.path());
        record(dir.path(), diagnostic()).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        record(dir.path(), diagnostic()).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn surfaces_an_error_when_the_log_directory_cannot_be_created() {
        let dir = tempfile::tempdir().unwrap();
        let blocked = dir.path().join("blocked");
        fs::write(&blocked, "not a directory").unwrap();

        assert!(record(&blocked, diagnostic()).is_err());
        assert!(!blocked.join("logs").exists());
    }
}
