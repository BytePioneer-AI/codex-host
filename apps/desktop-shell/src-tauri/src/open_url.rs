//! Folder links delivered by macOS Launch Services.

use std::path::Path;
use std::sync::Mutex;

use tauri::AppHandle;
use url::Url;

const NEW_SESSION_PARAM: &str = "newSessionPath";

fn parse_route(url: &Url) -> Result<String, &'static str> {
    if url.scheme() != "codexhost" {
        return Err("unsupported URL scheme");
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err("URLs must not carry credentials or a port");
    }
    if !matches!(
        (url.host_str(), url.path()),
        (Some("new"), "" | "/") | (None, "/new" | "/new/")
    ) {
        return Err("unsupported link action");
    }
    let pairs = url.query_pairs().collect::<Vec<_>>();
    let one = |names: &[&str]| {
        let mut values = pairs
            .iter()
            .filter(|(key, _)| names.contains(&key.as_ref()))
            .map(|(_, value)| value.as_ref());
        let value = values.next();
        if values.next().is_some() {
            return Err("duplicate session parameter");
        }
        Ok(value)
    };
    let value = one(&["path"])?.ok_or("missing path parameter")?;
    let path = Path::new(value);
    if !path.is_absolute() || value.chars().any(char::is_control) || !path.is_dir() {
        return Err(
            "path must name an existing absolute directory and contain no control characters",
        );
    }
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair(NEW_SESSION_PARAM, value);
    for (names, parameter) in [
        (&["harness", "agent"][..], "newSessionHarness"),
        (&["model"][..], "newSessionModel"),
        (&["prompt"][..], "newSessionPrompt"),
    ] {
        if let Some(value) = one(names)? {
            let invalid = if parameter == "newSessionPrompt" {
                value
                    .chars()
                    .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
            } else {
                value.trim().is_empty() || value.chars().any(char::is_control)
            };
            if invalid {
                return Err("invalid session parameter");
            }
            query.append_pair(parameter, value);
        }
    }
    let route = format!("/?{}", query.finish());
    if !crate::navigation::valid_host_route(&route) {
        return Err("folder route exceeds the supported length");
    }
    Ok(route)
}

enum Startup {
    Pending(Option<String>),
    Ready,
}

impl Startup {
    fn receive(&mut self, route: String) -> Option<String> {
        match self {
            Self::Pending(pending) => {
                // The main webview displays the newest requested route.
                *pending = Some(route);
                None
            }
            Self::Ready => Some(route),
        }
    }

    fn finish(&mut self) -> Option<String> {
        match std::mem::replace(self, Self::Ready) {
            Self::Pending(route) => route,
            Self::Ready => None,
        }
    }
}

// Launch Services can deliver Opened before Tauri's setup hook creates main.
static STARTUP: Mutex<Startup> = Mutex::new(Startup::Pending(None));

pub(crate) fn receive(app: &AppHandle, url: &Url) {
    match parse_route(url) {
        Ok(route) => {
            let route = STARTUP.lock().unwrap().receive(route);
            if let Some(route) = route {
                crate::show_main(app, Some(&route));
            }
        }
        Err(reason) => eprintln!("CodexHost: ignored an opened link: {reason}"),
    }
}

pub(crate) fn finish_setup(app: &AppHandle) {
    let route = STARTUP.lock().unwrap().finish();
    if let Some(route) = route {
        crate::show_main(app, Some(&route));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_existing_absolute_folders_and_round_trips_the_route() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("a folder + 猫 & #");
        std::fs::create_dir(&folder).unwrap();
        let mut url = Url::parse("codexhost://new").unwrap();
        url.query_pairs_mut()
            .append_pair("path", folder.to_str().unwrap());
        url.query_pairs_mut()
            .append_pair("agent", "claude-code")
            .append_pair("model", "a/model")
            .append_pair("prompt", "Review this.\nThen summarize + #.");
        let route = parse_route(&url).unwrap();
        let target = Url::parse("http://127.0.0.1/")
            .unwrap()
            .join(&route)
            .unwrap();
        let pairs = target
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(pairs[NEW_SESSION_PARAM], folder.to_str().unwrap());
        assert_eq!(pairs["newSessionHarness"], "claude-code");
        assert_eq!(pairs["newSessionModel"], "a/model");
        assert_eq!(
            pairs["newSessionPrompt"],
            "Review this.\nThen summarize + #."
        );
    }

    #[test]
    fn rejects_invalid_links() {
        for url in [
            "codexhost://new",
            "codexhost://new?path=relative/path",
            "codexhost://new?path=/definitely/not/a/folder",
            "codexhost://new?path=/tmp&path=/",
            "codexhost://new?path=/tmp%00",
            "codexhost://new?path=/tmp&model=a&model=b",
            "codexhost://new?path=/tmp&agent=codex&harness=claude-code",
            "codexhost://new?path=/tmp&prompt=a%00",
            "codexhost://new?path=/tmp&harness=",
            "codexhost://other?path=/tmp",
            "codexhost://new/other?path=/tmp",
            "codexhost://user:secret@new?path=/tmp",
            "codexhost://new:1234?path=/tmp",
            "https://new?path=/tmp",
        ] {
            assert!(parse_route(&Url::parse(url).unwrap()).is_err(), "{url}");
        }
    }

    #[test]
    fn defers_navigation_until_setup_and_takes_the_pending_route_once() {
        let mut startup = Startup::Pending(None);
        let cold_route = "/?newSessionPath=%2Ftmp".to_owned();
        assert_eq!(startup.receive(cold_route.clone()), None);
        assert_eq!(startup.finish(), Some(cold_route));
        assert_eq!(startup.finish(), None);

        let warm_route = "/?newSessionPath=%2F".to_owned();
        assert_eq!(startup.receive(warm_route.clone()), Some(warm_route));
    }
}
