pub(crate) fn is_delegation_cli_command(command: &str) -> bool {
    matches!(
        command,
        "project"
            | "harness"
            | "delegate"
            | "thread"
            | "client"
            | "events"
            | "group"
            | "role"
            | "schedule"
            | "browser"
            | "ui"
            | "artifact"
            | "computer"
    )
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;
    use std::path::Path;

    use super::is_delegation_cli_command;
    use crate::USAGE;

    #[test]
    fn computer_calls_receive_the_native_launcher_path() {
        let launcher = std::env::current_exe().unwrap();
        let args: [String; 3] = ["computer".into(), "call".into(), "get_desktop_state".into()];
        assert!(is_delegation_cli_command(&args[0]));
        let command = crate::delegation_cli_command(
            Path::new("node"),
            Path::new("host-runtime.js"),
            &launcher,
            &args,
        );
        let env = command
            .get_envs()
            .collect::<std::collections::BTreeMap<_, _>>();
        for name in [
            crate::CODEXHOST_CLI_PATH_ENV,
            crate::LAUNCHER_EXECUTABLE_ENV,
        ] {
            assert_eq!(env[OsStr::new(name)], Some(launcher.as_os_str()));
        }
    }

    #[test]
    fn schedule_dispatches_to_delegation_cli() {
        assert!(is_delegation_cli_command("schedule"));
        assert!(!is_delegation_cli_command("broker"));
        assert!(USAGE.contains(
            "codexhost schedule list|get|runs|create|update|pause|resume|delete|run|reset-binding ..."
        ));
        let cases: &[&[&str]] = &[
            &["schedule", "--help"],
            &["schedule", "list", "--format", "text"],
            &[
                "schedule",
                "create",
                "--name",
                "Daily check",
                "--every",
                "30m",
            ],
        ];
        for raw_args in cases {
            let args = raw_args
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect::<Vec<_>>();
            assert!(
                crate::cli_help::subcommand_usage(&args).is_none(),
                "launcher must not intercept {args:?}"
            );
        }
    }

    #[test]
    fn is_delegation_cli_command_recognizes_schedule() {
        assert!(is_delegation_cli_command("schedule"));
    }

    #[test]
    fn browser_dispatches_to_delegation_cli() {
        assert!(is_delegation_cli_command("browser"));
        assert!(!is_delegation_cli_command("broker"));
        assert!(USAGE.contains(
            "codexhost browser tabs|open|snapshot|run|console|network|screenshot|run-code|close|status ..."
        ));
        let cases: &[&[&str]] = &[
            &["browser", "--help"],
            &["browser", "open", "http://localhost:3000"],
            &["browser", "tabs", "--json"],
            &["browser", "run-code", "--help"],
        ];
        for raw_args in cases {
            let args = raw_args
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect::<Vec<_>>();
            assert!(
                crate::cli_help::subcommand_usage(&args).is_none(),
                "launcher must not intercept {args:?}"
            );
            assert!(is_delegation_cli_command(&args[0]));
            let command = crate::delegation_cli_command(
                Path::new("/bin/node"),
                Path::new("/opt/codexhost/host-runtime.js"),
                Path::new("/opt/codexhost/codexhost"),
                &args,
            );
            let forwarded = command
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            let mut expected = vec![
                "/opt/codexhost/host-runtime.js".to_owned(),
                "--codexhost-delegation-cli".to_owned(),
            ];
            expected.extend(args);
            assert_eq!(forwarded, expected);
            let launcher = Some(OsStr::new("/opt/codexhost/codexhost"));
            assert_eq!(
                command.get_envs().collect::<Vec<_>>(),
                vec![
                    (OsStr::new(crate::CODEXHOST_CLI_PATH_ENV), launcher),
                    (OsStr::new(crate::LAUNCHER_EXECUTABLE_ENV), launcher)
                ]
            );
        }
    }

    #[test]
    fn ui_dispatches_to_delegation_cli() {
        assert!(is_delegation_cli_command("ui"));
        assert!(USAGE.contains("codexhost ui decide|render ..."));
        let cases: &[&[&str]] = &[
            &["ui", "--help"],
            &["ui", "decide", "--file", "-"],
            &[
                "ui", "render", "--mode", "html", "--title", "Preview", "--file", "-",
            ],
            &["ui", "render", "--mode", "spec", "--file", "-"],
        ];
        for raw_args in cases {
            let args = raw_args
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect::<Vec<_>>();
            assert!(
                crate::cli_help::subcommand_usage(&args).is_none(),
                "launcher must not intercept {args:?}"
            );
        }
    }

    #[test]
    fn artifact_dispatches_to_delegation_cli() {
        assert!(is_delegation_cli_command("artifact"));
        assert!(USAGE.contains("codexhost artifact create|update|read|list|versions|restore ..."));
        let cases: &[&[&str]] = &[
            &["artifact", "--help"],
            &["artifact", "create", "--title", "Spec", "--file", "-"],
            &[
                "artifact",
                "update",
                "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
                "--base-version",
                "1",
                "--patch-file",
                "document.md",
                "--old",
                "a",
                "--new",
                "b",
            ],
            &["artifact", "list", "--json"],
            &["artifact", "versions", "art_01ARZ3NDEKTSV4RRFFQ69G5FAV"],
        ];
        for raw_args in cases {
            let args = raw_args
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect::<Vec<_>>();
            assert!(
                crate::cli_help::subcommand_usage(&args).is_none(),
                "launcher must not intercept {args:?}"
            );
            assert!(is_delegation_cli_command(&args[0]));
        }
    }
}
