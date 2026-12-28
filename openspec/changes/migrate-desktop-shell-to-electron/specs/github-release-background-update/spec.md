# Spec Delta

## MODIFIED Requirements

### Requirement: Update starts once and stops the managed Desktop process tree
Host SHALL serialize update starts across current Host processes. After successful preparation it SHALL respond to the initiating Renderer. On Windows it SHALL start the temporary Updater; on macOS the Launcher SHALL start that helper from the prepared request. The Launcher and Windows pre-install helper SHALL then stop the owned Desktop process tree — including the managed CodexHost desktop shell's entire Chromium/helper process tree and any processes executing from the desktop shell installation subdirectory — without invoking Electron `app.quit()` on official Codex Desktop. The helper SHALL install only after the exact Launcher and managed shell processes exit.

#### Scenario: User starts the current candidate
- **WHEN** no update operation is active and the current candidate remains the latest stable Release
- **THEN** exactly one helper SHALL start and stop the owned Desktop and managed desktop shell process trees after that helper is waiting for exit

#### Scenario: Windows installer overwrites a running multi-process desktop shell
- **WHEN** the Windows installer or Updater runs `prepare-install` while the managed desktop shell has active main, GPU, renderer, or crashpad helper processes inside the installation directory
- **THEN** all processes executing from the installation root (including the desktop shell subdirectory) SHALL exit cleanly before file replacement so directory rename and rollback never fail with file-in-use errors

#### Scenario: User clicks update repeatedly
- **WHEN** a prepared or active operation already exists
- **THEN** Host SHALL return its bounded current status and SHALL NOT prepare another artifact or start another helper

#### Scenario: Launcher does not exit
- **WHEN** the managed Launcher remains alive past the Updater wait timeout
- **THEN** the helper SHALL record failure and SHALL NOT modify the installed distribution

### Requirement: Release installation remains platform-specific
The existing background manager and native helper SHALL continue to use exact-version npm installation, per-user silent Inno Setup, and same-filesystem macOS App replacement with installed distribution verification and relaunch. macOS App bundles containing nested desktop shell frameworks and helper bundles SHALL pass strict deep signature and notarization verification before distribution, and Windows/macOS update recovery SHALL relaunch the desktop shell from its updated layout when it was running before the update. Permission or platform-policy failure SHALL be reported without automatic elevation.

#### Scenario: macOS bundle with nested desktop shell passes strict verification and replaces cleanly
- **WHEN** a macOS release update replaces `codexhost.app` containing the nested desktop shell bundle and its frameworks/helpers
- **THEN** the staged bundle passes strict deep code-signature checks and update recovery relaunches the updated desktop shell without losing user session data

#### Scenario: macOS parent directory is not writable
- **WHEN** the Updater cannot stage or replace the App in its current parent directory
- **THEN** it SHALL preserve or restore the prior App and record a permission failure without invoking hidden privilege escalation

## ADDED Requirements

### Requirement: npm background update reuses compatible cached desktop runtime
When an npm installation updates `@codexhost/cli` to a newer version whose runtime manifest specifies the same desktop shell runtime version already cached on disk, the update and post-update relaunch SHALL reuse the existing verified desktop runtime cache without re-downloading the runtime archive. When the newer version upgrades the required desktop runtime version, post-update desktop shell launch SHALL automatically fetch and verify the new runtime archive while preserving previous cache integrity until atomic switch-over completes.

#### Scenario: Patch update via npm skips runtime re-download
- **WHEN** an npm user updates from one patch release to another that shares the same pinned desktop runtime version
- **THEN** the npm update installs only the lightweight packages and relaunches the desktop shell immediately using the existing cached runtime

#### Scenario: Major runtime upgrade via npm switches atomically
- **WHEN** an npm user updates to a release requiring a newer desktop runtime version
- **THEN** the next desktop shell launch downloads and verifies the new runtime version into a sibling cache directory before switching over, leaving no partially extracted runtime usable
