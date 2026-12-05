# Linux support

codexhost supports x64 and ARM64 Linux through the npm package or a self-contained `.tar.gz` archive. To use Codex Desktop, install the official ChatGPT App matching the current architecture first; Web works without it. On headless servers, run `codexhost web pair` after installing to set up remote access (see [Terminal pairing](../../product/web-remote-access.md#终端配对)).

### npm

```bash
npm install -g @codexhost/cli
codexhost
```

### Archive

Each Release publishes `codexhost-<version>-linux-x64.tar.gz` and `codexhost-<version>-linux-arm64.tar.gz`. The archive bundles its own Node.js runtime, so neither Node.js nor npm is required. Extract it into a directory owned by the current user, link the launcher into `~/.local/bin`, and make sure `~/.local/bin` is on `PATH` (for example, `export PATH="$HOME/.local/bin:$PATH"`):

```bash
mkdir -p ~/.local/share
tar -xzf codexhost-<version>-linux-x64.tar.gz -C ~/.local/share
mv ~/.local/share/codexhost-<version>-linux-x64 ~/.local/share/codexhost
mkdir -p ~/.local/bin
ln -sf ~/.local/share/codexhost/bin/codexhost ~/.local/bin/codexhost
codexhost
```

`codexhost update` and the in-app updater download the matching archive from GitHub Releases, verify its SHA-256, extract and verify it beside the installation, and then swap it into place as a whole; if replacement or post-swap verification fails, the previous directory is restored (failures before the swap leave the existing installation untouched, while post-swap restart failures do not roll back the replaced files). Both the installation directory and its parent must therefore be writable by the user running codexhost, so do not install the archive as root into system directories. Use one installation method at a time: before switching between npm and the archive, run `codexhost stop` and remove the other installation. `codexhost autostart on` registers the launcher of the installation that runs it.

## Supported environment

The Linux release supports the official ChatGPT `.deb` and `.rpm` packages on x86-64 and ARM64. The codexhost Linux native binaries use glibc 2.28 as their release baseline, matching the official Node.js 22 and 24 Linux binaries (including the one bundled in the archive), and can load on systems with glibc 2.28 or newer, including RHEL 8-family distributions used as Remote SSH hosts; the official ChatGPT App's distribution support remains defined by OpenAI's documentation. codexhost verifies the production package metadata, native ELF architecture, and these packaged entry points:

- launcher: `/usr/bin/chatgpt`
- installation: `/usr/lib/chatgpt`
- Desktop executable: `/usr/lib/chatgpt/ChatGPT`

The runtime requires a mounted `/proc` and Linux `pidfd` support. Snap, Flatpak, AppImage, local or relocated ChatGPT installations, wrapper or `alternatives` launchers, and cross-architecture execution are not supported. musl-based distributions such as Alpine are not supported. codexhost does not publish `.deb` or `.rpm` packages.

Host and Web service startup requires `HOME` to be set to an absolute path, including when `XDG_RUNTIME_DIR` and a custom data directory are set. Service ownership records and npm update state live under `$HOME/.codexhost`.

## Renderer compatibility

Renderer integration failures are recovered in the background and do not display compatibility dialogs or write local warning acknowledgements. While an external Agent integration is unavailable, the managed Desktop remains usable with official Codex routing. The initial Controller handshake still fails closed on malformed or unsupported readiness output.

## Process ownership

Host and Web supervisors publish schema-2 ownership records in `~/.codexhost/service-registry/`. Each registration also publishes a unique per-instance v1 compatibility mirror (`v1-<service_instance_id>.json`) in the sibling `independent-processes/` directory. Both files are published atomically before managed children start. The compatibility mirror requires an atomic no-replace rename or a hard link. Startup fails if either publication fails, including when a registration or legacy fixed-name record already exists for this supervisor. A registration starts as `Prepared`, becomes `Committed` when direct children are bound to verified process identities, and becomes `HandoffOnly` only on an orderly supervisor exit that leaves a bound child alive. A crash leaves the last published state unchanged.

Scans use the stable `service-registry/.lock` inode on ext2/3/4, XFS, Btrfs, F2FS, tmpfs and overlayfs. They sample `/proc` before reading the registry. Garbage collection checks that the supervisor exited, rereads the newest generation, and removes a record only after its recorded children have also exited. Before removing a stale v1 registration, the registry publishes the confirmed exit time. Observers share a 30-second grace period measured from that time. The registry retains the timestamp for 24 hours so a paused observer can recognize an expired deadline. Legacy fixed-name files (`<pid>-<start>.json`) are not unlinked while any live process shares that PID and start time, or until `CLOCK_BOOTTIME` (sampled before `/proc` inspection) has passed 30 seconds beyond that start time, while their exit witness is still published immediately. If a previously observed registration disappears without an exit record, the observer starts one local 30-second interval. Unknown schema versions are preserved and cause uncertain candidates to be skipped, not ordinary descendants with a verified live parent. All other filesystems, including NFS, FUSE, ZFS and 9p, use the lockless path with a deletion grace period; atomic rename and visibility depend on the mount configuration. Both directories must be used by only one host, one PID namespace, and one time namespace.

On the local filesystems listed above, registration serializes duplicate detection, orphan-mirror recovery, and publication with an exclusive `flock` on the stable `service-registry` directory inode. Bind mounts and parent-directory aliases work when they resolve to that inode. On other filesystems the supervisor registers itself and serializes concurrent registrations for its own PID inside the process. Both protocols support private `/tmp` mounts.

Internal birth-time markers help distinguish Desktop and service descendants after reparenting. A service marker alone never proves a transfer. Desktop skips processes with pending ownership, including descendants whose only link to Desktop passes through a pending parent. A member of the launcher process group remains pending when its service marker is unverified or its ownership markers cannot be read. The Desktop session retains transfers confirmed during startup. If the final rollback scan fails, Desktop rechecks helpers confirmed by the last successful scan. It signals a helper only after verifying its process identity and current ownership, and skips pending or transferred processes. Desktop attempts to reap its direct launcher and reports both the launch error and the failed scan. If checking, killing, or waiting for the launcher fails, the report also includes that cleanup error. Each observer pins stat files for up to 128 confirmed transfers; if pins are unavailable, it retains confirmed PID/start-time identities until exit or replacement is verified. If identity cannot be inspected, cleanup remains conservative. A persisted child stat inode can change after its supervisor exits; without earlier confirmation, an inode mismatch at the same PID and start time is pending rather than a proven transfer.

codexhost refuses to take over an independently running ChatGPT App. Quit ChatGPT completely before launching codexhost. A managed launch starts the verified Desktop executable directly and supervises it through `/proc`; stock ChatGPT launches still use the official launcher. Shutdown signals are sent only after PID, start time, and executable identity are revalidated.

When an active Wayland session is detected (such as when `WAYLAND_DISPLAY` is present), managed launches automatically append `--ozone-platform=wayland`, `--enable-wayland-ime`, and `--wayland-text-input-version=3` so IME candidate windows (such as Fcitx5) render with native Wayland transparency instead of opaque black borders under XWayland. To opt out, set `CODEXHOST_DISABLE_WAYLAND=1` (for example, `CODEXHOST_DISABLE_WAYLAND=1 codexhost`).

## Diagnosis

```bash
codexhost inspect
codexhost --version
```

`inspect` reports the recognized package identity, version, launcher, executable, and running process IDs. After a ChatGPT App update, use it to confirm that codexhost still recognizes the installed Desktop. Renderer integration retries automatically when a supported surface is temporarily unavailable.
