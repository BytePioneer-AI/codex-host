use std::process::Command;

fn internal(arguments: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_codexhost"))
        .arg("internal")
        .args(arguments)
        .output()
        .expect("run codexhost internal")
}

fn json(output: &std::process::Output) -> serde_json::Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("internal command JSON")
}

#[test]
fn process_identity_defaults_to_the_caller_and_accepts_an_explicit_pid() {
    let caller = json(&internal(&["process-identity"]));
    assert_eq!(caller["pid"], std::process::id());
    let started = caller["startedAtMicros"].as_u64().unwrap();
    assert!(started > 0);
    assert!(caller["parentPid"].is_u64());
    let executable = std::env::current_exe().unwrap().canonicalize().unwrap();
    assert_eq!(
        std::path::Path::new(caller["executable"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        executable
    );

    let explicit = json(&internal(&[
        "process-identity",
        "--pid",
        &std::process::id().to_string(),
    ]));
    assert_eq!(explicit, caller);
    assert!(
        !internal(&["process-identity", "--pid", "nope"])
            .status
            .success()
    );
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
#[test]
fn list_fonts_prints_a_sorted_json_string_array() {
    let fonts = json(&internal(&["list-fonts"]));
    let fonts = fonts.as_array().expect("array");
    assert!(!fonts.is_empty());
    assert!(fonts.iter().all(serde_json::Value::is_string));
}
