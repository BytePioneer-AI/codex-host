#![cfg(target_os = "macos")]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command;

#[test]
fn webkit_receives_only_the_dropped_files_after_the_source_disappears() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let work = tempfile::tempdir().unwrap();
    let fixture = work.path().join("file-drop-test");
    let implementation = work.path().join("file-drop.o");
    let warning_flags = ["-Wall", "-Wextra", "-Werror", "-fobjc-arc"];
    assert!(
        Command::new("xcrun")
            .arg("clang")
            .current_dir(&root)
            .args(warning_flags)
            .args([
                "-Dfclonefileat=fixtureCloneFile",
                "-Dpread=fixtureRead",
                "-DCGImageDestinationFinalize=fixtureFinalizeImage",
                "-c",
                "src/macos_file_drop.m",
                "-o",
            ])
            .arg(&implementation)
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("xcrun")
            .arg("clang")
            .current_dir(root)
            .args(warning_flags)
            .args([
                "-framework",
                "AppKit",
                "-framework",
                "WebKit",
                "-framework",
                "ImageIO",
                "-framework",
                "CoreGraphics",
            ])
            .arg("tests/macos_file_drop.m")
            .arg(implementation)
            .arg("-o")
            .arg(&fixture)
            .status()
            .unwrap()
            .success()
    );
    // Use a canonical temporary path for the fixture's isolated home volume.
    let home = tempfile::Builder::new()
        .prefix("codexhost-drop-test-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(work.path().canonicalize().unwrap())
        .unwrap();
    assert!(
        Command::new(fixture)
            .env("HOME", home.path())
            .env("CFFIXED_USER_HOME", home.path())
            .status()
            .unwrap()
            .success()
    );
}
