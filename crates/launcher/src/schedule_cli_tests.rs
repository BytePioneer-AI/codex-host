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
            | "ui"
    )
}

#[cfg(test)]
mod tests {
    use super::is_delegation_cli_command;
    use crate::USAGE;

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
    fn ui_dispatches_to_delegation_cli() {
        assert!(is_delegation_cli_command("ui"));
        assert!(USAGE.contains("codexhost ui decide|render|withdraw ..."));
        let cases: &[&[&str]] = &[
            &["ui", "--help"],
            &["ui", "decide", "--file", "-"],
            &[
                "ui", "render", "--mode", "html", "--title", "Preview", "--file", "-",
            ],
            &["ui", "withdraw", "card-1"],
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
}
