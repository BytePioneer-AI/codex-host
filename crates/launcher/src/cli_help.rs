pub(crate) fn subcommand_usage(arguments: &[String]) -> Option<&'static str> {
    let (command, options) = arguments.split_first()?;
    let (synopsis, switches): (&str, Option<&[&str]>) = match command.as_str() {
        "web" if is_web_subcommand_options(options, &["pair", "--pair"]) => (
            "codexhost web pair [--lang <zh|en>] [--relay <control-host> | --lan | --public-url <url> [--trusted-proxy <addresses>]] [--json] [--yes] [--non-interactive]\n\
             Alias: codexhost web --pair\n\
             Starts or reuses background Web and Shared Host, then runs the interactive pairing wizard or prints the remote URL and access token.\n\
             --lang selects the terminal wizard language (zh or en).\n\
             --relay supplies a self-hosted relay hostname without replacing an existing relay in non-interactive mode.\n\
             --lan pairs via direct LAN access (enabling 0.0.0.0 listening when needed).\n\
             --public-url configures a custom public URL (with optional --trusted-proxy) and prints pairing credentials.\n\
             --json prints a single-line JSON object with url and token fields.\n\
             --yes / --non-interactive skip interactive prompts.",
            Some(&[
                "pair",
                "--pair",
                "--json",
                "--lan",
                "--yes",
                "--non-interactive",
            ]),
        ),
        "web" if is_web_subcommand_options(options, &["ssh-handshake"]) => (
            "codexhost web ssh-handshake [--data <dir>] [--json]\n\
             Ensures background Web and Shared Host are running on loopback, retrieves the remote access token, verifies it against /api/peer/v1/manifest, and emits a single delimited JSON line.",
            Some(&["ssh-handshake", "--json"]),
        ),
        "web" => (
            "codexhost web [--background] [--connect-devices] [--host <address>] [--port <port>]\n    \
             [--public-url <url>] [--trusted-proxy <addresses>] [--relay <control-host>]\n    \
             [--node <absolute-file>] [--host-runtime <absolute-file>]\n    \
             [--web-runtime <absolute-file>] [--data <absolute-directory>]\n  \
             codexhost web pair [--lang <zh|en>] [--relay <control-host> | --lan | --public-url <url> [--trusted-proxy <addresses>]] [--json] [--yes] [--non-interactive] (alias: web --pair)\n  \
             codexhost web ssh-handshake [--data <dir>] [--json]",
            Some(&["--background", "--connect-devices", "--update-recovery"]),
        ),
        "launch" => (
            "codexhost launch [--shim <absolute-file>] [--node <absolute-file>]\n    \
             [--host-runtime <absolute-file>] [--desktop-controller <absolute-file>]\n    \
             [--renderer <absolute-file>] [--pi <absolute-file>]\n    \
             [--windows-direct | --custom-install <absolute-directory>]\n\
             --windows-direct and --custom-install are Windows-only.",
            Some(&["--windows-direct", "--update-recovery"]),
        ),
        "inspect" => (
            "codexhost inspect [--json] [--custom-install <absolute-directory>]\n\
             --custom-install is Windows-only.",
            Some(&["--json"]),
        ),
        "app" => (
            "codexhost app [--onboarding | --install-runtime [--force]]",
            Some(&[
                "--onboarding",
                "--update-recovery",
                "--install-runtime",
                "--force",
            ]),
        ),
        "stop" => (
            "codexhost stop [--node <absolute-file>] [--host-runtime <absolute-file>]\n    \
             [--web-runtime <absolute-file>]",
            Some(&[]),
        ),
        "stop-for-update" => (
            "codexhost stop-for-update [--node <absolute-file>] [--host-runtime <absolute-file>]\n    \
             [--web-runtime <absolute-file>] [--data <absolute-directory>]",
            Some(&[]),
        ),
        "status" => ("codexhost status", None),
        "autostart" => ("codexhost autostart on|off|status", None),
        "shortcut" => (crate::shortcut::USAGE, None),
        "console" => ("codexhost console", None),
        "update" => ("codexhost update", None),
        "launch-prefs" => (
            "codexhost launch-prefs get --json\n  \
             codexhost launch-prefs set --surface <native-shell|codex-desktop>\n    \
             [--onboarding-completed true|false] [--preserve-running-codex true|false]\n\
             --preserve-running-codex is Windows-only. When enabled, quit an independent Codex Desktop manually before launching.",
            None,
        ),
        "desktop-screenshot" => (
            "codexhost desktop-screenshot [--list-displays | --display <id>]",
            Some(&["--list-displays"]),
        ),
        "open-file" => ("codexhost open-file <file>", None),
        "reveal-file" => ("codexhost reveal-file <absolute-path>", None),
        "file-applications" => ("codexhost file-applications <file>", None),
        "open-file-with" => ("codexhost open-file-with <application-id> <file>", None),
        "open-loopback-url" => (
            "codexhost open-loopback-url\nReads a loopback root URL from stdin.",
            None,
        ),
        "proxy-environment" => ("codexhost proxy-environment", None),
        "web-service" => (
            "codexhost web-service <ensure|stop|serve> --node <absolute-file>\n    \
             --host-node <absolute-file> --web-runtime <absolute-file>\n    \
             --host-runtime <absolute-file> --data <absolute-directory>\n\
             The internal serve action requires --ready-file <absolute-file>.",
            None,
        ),
        _ => return None,
    };
    let help_requested = match switches {
        Some(switches) => has_help_option(options, switches),
        None => options.first().is_some_and(|option| is_help_flag(option)),
    };
    help_requested.then_some(synopsis)
}

fn is_web_subcommand_options(options: &[String], names: &[&str]) -> bool {
    let mut index = 0;
    while index < options.len() {
        let option = options[index].as_str();
        if names.contains(&option) {
            return true;
        }
        match option {
            "--node" | "--host-runtime" | "--web-runtime" => index += 2,
            _ => return false,
        }
    }
    false
}

fn is_help_flag(option: &str) -> bool {
    matches!(option, "--help" | "-h")
}

fn has_help_option(options: &[String], switches: &[&str]) -> bool {
    let mut options = options.iter().map(String::as_str);
    while let Some(option) = options.next() {
        if is_help_flag(option) {
            return true;
        }
        if !switches.contains(&option) {
            if !option.starts_with("--") {
                return false;
            }
            // A help-shaped value belongs to its option, not to the launcher.
            options.next();
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::subcommand_usage;

    #[test]
    fn help_options_do_not_override_values_or_delegated_help() {
        for arguments in [
            ["web", "--host", "--help"].as_slice(),
            [
                "web",
                "--node",
                "/usr/bin/node",
                "pair",
                "--relay",
                "--help",
            ]
            .as_slice(),
            ["inspect", "--custom-install", "-h"].as_slice(),
            ["launch", "--pi", "--help"].as_slice(),
            ["desktop-screenshot", "--display", "--help"].as_slice(),
            ["host", "info", "--help"].as_slice(),
            ["internal", "ssh-askpass", "--help"].as_slice(),
        ] {
            assert!(
                subcommand_usage(
                    &arguments
                        .iter()
                        .map(|arg| (*arg).to_owned())
                        .collect::<Vec<_>>()
                )
                .is_none()
            );
        }
    }

    #[test]
    fn web_pair_help_handles_npm_injected_options_without_value_collision() {
        for action in ["pair", "--pair"] {
            let wrapped = [
                "web",
                "--node",
                "/usr/bin/node",
                "--host-runtime",
                "/opt/host.mjs",
                "--web-runtime",
                "/opt/web.mjs",
                action,
                "--help",
            ]
            .map(String::from);
            let usage = subcommand_usage(&wrapped).expect("wrapped web pair help should match");
            assert!(usage.starts_with("codexhost web pair "));
        }

        let collision = ["web", "--node", "pair", "--help"].map(String::from);
        let usage = subcommand_usage(&collision).expect("generic web help should still match");
        assert!(usage.starts_with("codexhost web [--background]"));
    }
}
