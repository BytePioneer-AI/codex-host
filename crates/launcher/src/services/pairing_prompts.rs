use std::env;
use std::io::{self, BufRead, IsTerminal, Write};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PairLanguage {
    Chinese,
    English,
    Spanish,
}

fn pair_language_from(explicit: Option<&str>, candidates: &[Option<String>]) -> PairLanguage {
    let tag = explicit
        .into_iter()
        .chain(candidates.iter().flatten().map(String::as_str))
        .map(str::trim)
        .find(|tag| !tag.is_empty())
        .unwrap_or_default();
    match tag
        .split(['-', '_', '.'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "zh" => PairLanguage::Chinese,
        "es" => PairLanguage::Spanish,
        _ => PairLanguage::English,
    }
}

pub(super) fn pair_language(explicit_lang: Option<&str>) -> PairLanguage {
    let candidates = [
        env::var("CODEXHOST_UI_LOCALE").ok(),
        env::var("LC_ALL").ok(),
        env::var("LC_MESSAGES").ok(),
        env::var("LANG").ok(),
    ];
    pair_language_from(explicit_lang, &candidates)
}

pub(super) fn explicit_pair_lang(arguments: &[String]) -> Option<&str> {
    let mut iter = arguments.iter();
    while let Some(arg) = iter.next() {
        if arg == "--lang" {
            return iter.next().map(String::as_str);
        }
    }
    None
}

pub(super) fn is_interactive_tty() -> bool {
    io::stdin().is_terminal()
        && io::stdout().is_terminal()
        && env::var("CI").ok().as_deref() != Some("true")
}

pub(super) fn has_non_interactive_pair_flag(arguments: &[String]) -> bool {
    arguments
        .iter()
        .any(|arg| matches!(arg.as_str(), "--json" | "--non-interactive" | "--yes"))
}

pub(super) fn prompt_headless_pair_wizard(
    input: &mut impl BufRead,
    output: &mut impl Write,
    language: PairLanguage,
) -> io::Result<bool> {
    if language == PairLanguage::Spanish {
        write!(
            output,
            "¿Iniciar ahora el asistente de vinculación remota? [S/n] "
        )?;
    } else if language == PairLanguage::Chinese {
        write!(output, "是否立即进入远程配对向导？[Y/n] ")?;
    } else {
        write!(output, "Launch the remote pairing wizard now? [Y/n] ")?;
    }
    output.flush()?;
    let mut line = String::new();
    let bytes = input.read_line(&mut line)?;
    if bytes == 0 {
        return Ok(false);
    }
    let answer = line.trim().to_lowercase();
    Ok(answer.is_empty()
        || answer == "y"
        || answer == "yes"
        || (language == PairLanguage::Spanish && matches!(answer.as_str(), "s" | "si" | "sí")))
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum VersionMismatchAction {
    RestartWebOnly,
    RestartWebAndHost,
    ContinueRunning,
    Cancel,
}

pub(super) fn prompt_version_mismatch_choice(
    input: &mut impl BufRead,
    output: &mut impl Write,
    language: PairLanguage,
    running_web_version: &str,
    host_mismatched: bool,
) -> io::Result<VersionMismatchAction> {
    let current = env!("CARGO_PKG_VERSION");
    if !host_mismatched {
        if language == PairLanguage::Spanish {
            writeln!(
                output,
                "\nLa versión de Web en segundo plano (v{running_web_version}) difiere de la instalada (v{current}). La versión del Host compartido coincide."
            )?;
            writeln!(
                output,
                "Reiniciar solo Web NO interrumpirá las tareas del Host."
            )?;
            writeln!(
                output,
                "  [1] Reiniciar Web con la versión instalada y vincular (predeterminado)"
            )?;
            writeln!(
                output,
                "  [2] Continuar la vinculación con la versión de Web en ejecución"
            )?;
            writeln!(output, "  [3] Cancelar")?;
            write!(output, "Elige una opción [1-3] (1 por defecto): ")?;
        } else if language == PairLanguage::Chinese {
            writeln!(
                output,
                "\n检测到运行中的后台 Web（v{running_web_version}）与当前安装（v{current}）不一致，但共享 Host 版本一致。"
            )?;
            writeln!(
                output,
                "仅重启 Web 至当前版本不会中断 Host 正在运行的任务。"
            )?;
            writeln!(output, "  [1] 重启 Web 至当前版本并配对（默认）")?;
            writeln!(output, "  [2] 使用当前运行中的 Web 继续配对")?;
            writeln!(output, "  [3] 取消")?;
            write!(output, "请选择 [1-3]（默认 1）: ")?;
        } else {
            writeln!(
                output,
                "\nThe running background Web (v{running_web_version}) differs from this installation (v{current}), while Shared Host matches."
            )?;
            writeln!(
                output,
                "Restarting Web to the current version will NOT interrupt running Host tasks."
            )?;
            writeln!(
                output,
                "  [1] Restart Web to current version and pair (default)"
            )?;
            writeln!(
                output,
                "  [2] Continue pairing with the currently running Web"
            )?;
            writeln!(output, "  [3] Cancel")?;
            write!(output, "Choose [1-3] (default 1): ")?;
        }
        output.flush()?;
        let mut line = String::new();
        if input.read_line(&mut line)? == 0 {
            return Ok(VersionMismatchAction::Cancel);
        }
        return Ok(match line.trim() {
            "" | "1" => VersionMismatchAction::RestartWebOnly,
            "2" => VersionMismatchAction::ContinueRunning,
            _ => VersionMismatchAction::Cancel,
        });
    }

    if language == PairLanguage::Spanish {
        writeln!(
            output,
            "\nAdvertencia: las versiones de Web (v{running_web_version}) y del Host compartido en ejecución difieren de la instalada (v{current})."
        )?;
        writeln!(
            output,
            "Cambiar de versión reiniciará el Host compartido e INTERRUMPIRÁ las tareas en curso."
        )?;
        writeln!(output, "  [1] Cancelar (predeterminado)")?;
        writeln!(
            output,
            "  [2] Continuar la vinculación con la versión de Web en ejecución"
        )?;
        writeln!(
            output,
            "  [3] Reiniciar Web y el Host compartido con la versión instalada (interrumpe las tareas en curso)"
        )?;
        write!(output, "Elige una opción [1-3] (1 por defecto): ")?;
    } else if language == PairLanguage::Chinese {
        writeln!(
            output,
            "\n警告：运行中的后台 Web（v{running_web_version}）和共享 Host 均与当前安装（v{current}）不一致。"
        )?;
        writeln!(
            output,
            "切换到当前版本需要重启共享 Host，将会中断当前正在运行的任务！"
        )?;
        writeln!(output, "  [1] 取消（默认）")?;
        writeln!(output, "  [2] 使用当前运行中的 Web 继续配对")?;
        writeln!(
            output,
            "  [3] 重启 Web 与共享 Host 至当前版本（将中断正在运行的任务）"
        )?;
        write!(output, "请选择 [1-3]（默认 1）: ")?;
    } else {
        writeln!(
            output,
            "\nWarning: Both the running Web (v{running_web_version}) and Shared Host differ from this installation (v{current})."
        )?;
        writeln!(
            output,
            "Switching to this version restarts Shared Host and WILL INTERRUPT currently running tasks."
        )?;
        writeln!(output, "  [1] Cancel (default)")?;
        writeln!(
            output,
            "  [2] Continue pairing with the currently running Web"
        )?;
        writeln!(
            output,
            "  [3] Restart Web and Shared Host to current version (interrupts running tasks)"
        )?;
        write!(output, "Choose [1-3] (default 1): ")?;
    }
    output.flush()?;
    let mut line = String::new();
    if input.read_line(&mut line)? == 0 {
        return Ok(VersionMismatchAction::Cancel);
    }
    match line.trim() {
        "2" => Ok(VersionMismatchAction::ContinueRunning),
        "3" => {
            if language == PairLanguage::Spanish {
                write!(
                    output,
                    "Confirma de nuevo: reiniciar el Host compartido interrumpirá todas las tareas en curso. Escribe 'yes' para continuar o pulsa Intro para cancelar: "
                )?;
            } else if language == PairLanguage::Chinese {
                write!(
                    output,
                    "二次确认：重启共享 Host 将中断所有正在运行的任务。输入 yes 确认切换，直接回车取消: "
                )?;
            } else {
                write!(
                    output,
                    "Confirm again: restarting Shared Host will interrupt all running tasks. Type 'yes' to continue, or press Enter to cancel: "
                )?;
            }
            output.flush()?;
            let mut confirm = String::new();
            if input.read_line(&mut confirm)? == 0 {
                return Ok(VersionMismatchAction::Cancel);
            }
            if confirm.trim().eq_ignore_ascii_case("yes") {
                Ok(VersionMismatchAction::RestartWebAndHost)
            } else {
                Ok(VersionMismatchAction::Cancel)
            }
        }
        _ => Ok(VersionMismatchAction::Cancel),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn locale_detection_prefers_explicit_and_ui_locale() {
        use PairLanguage::*;
        let zh = Some("zh_CN.UTF-8".into());
        let en = Some("en_US.UTF-8".into());
        assert_eq!(
            pair_language_from(Some("zh"), std::slice::from_ref(&en)),
            Chinese
        );
        assert_eq!(
            pair_language_from(Some("en"), std::slice::from_ref(&zh)),
            English
        );
        assert_eq!(
            pair_language_from(Some("es"), std::slice::from_ref(&zh)),
            Spanish
        );
        assert_eq!(
            pair_language_from(None, &[Some("zh-CN".into()), en.clone()]),
            Chinese
        );
        assert_eq!(
            pair_language_from(None, &[None, Some("".into()), Some("zh_TW.UTF-8".into())]),
            Chinese
        );
        assert_eq!(
            pair_language_from(None, &[Some("es_NI.UTF-8".into()), en.clone()]),
            Spanish
        );
        assert_eq!(pair_language_from(None, &[en, zh]), English);
        assert_eq!(pair_language_from(None, &[None, None, None, None]), English);
    }

    #[test]
    fn headless_pair_prompt_defaults_to_yes_and_handles_no_or_eof() {
        for answer in ["s", "SÍ", "sí", "SI"] {
            let mut es = Vec::new();
            assert!(
                prompt_headless_pair_wizard(
                    &mut io::Cursor::new(answer.as_bytes()),
                    &mut es,
                    PairLanguage::Spanish
                )
                .unwrap()
            );
            assert!(String::from_utf8(es).unwrap().contains("[S/n]"));
        }
        let mut out = Vec::new();
        assert!(
            prompt_headless_pair_wizard(
                &mut io::Cursor::new(b"\n"),
                &mut out,
                PairLanguage::Chinese
            )
            .unwrap()
        );
        assert!(String::from_utf8(out).unwrap().contains("[Y/n]"));

        let mut out = Vec::new();
        assert!(
            !prompt_headless_pair_wizard(
                &mut io::Cursor::new(b"n\n"),
                &mut out,
                PairLanguage::English
            )
            .unwrap()
        );
        assert!(String::from_utf8(out).unwrap().contains("[Y/n]"));

        let mut out = Vec::new();
        assert!(
            !prompt_headless_pair_wizard(
                &mut io::Cursor::new(b""),
                &mut out,
                PairLanguage::English
            )
            .unwrap()
        );
    }

    #[test]
    fn version_mismatch_prompt_distinguishes_web_only_and_host_mismatch() {
        // Web-only mismatch defaults to restarting Web only (without interrupting Host).
        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"\n"),
                &mut out,
                PairLanguage::Chinese,
                "0.1.0",
                false
            )
            .unwrap(),
            VersionMismatchAction::RestartWebOnly
        );
        assert!(String::from_utf8(out).unwrap().contains("不会中断"));

        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"2\n"),
                &mut out,
                PairLanguage::English,
                "0.1.0",
                false
            )
            .unwrap(),
            VersionMismatchAction::ContinueRunning
        );

        // Host mismatch defaults to Cancel and requires explicit 'yes' second confirmation for [3].
        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"\n"),
                &mut out,
                PairLanguage::Chinese,
                "0.1.0",
                true
            )
            .unwrap(),
            VersionMismatchAction::Cancel
        );
        assert!(String::from_utf8(out).unwrap().contains("中断"));

        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"3\n\n"),
                &mut out,
                PairLanguage::English,
                "0.1.0",
                true
            )
            .unwrap(),
            VersionMismatchAction::Cancel
        );

        let mut out = Vec::new();
        assert_eq!(
            prompt_version_mismatch_choice(
                &mut io::Cursor::new(b"3\nyes\n"),
                &mut out,
                PairLanguage::English,
                "0.1.0",
                true
            )
            .unwrap(),
            VersionMismatchAction::RestartWebAndHost
        );
    }
}
