# CodexHost Privacy Policy

## About CodexHost

CodexHost is an independent, unofficial open-source project. It is not affiliated with or endorsed by OpenAI. It integrates external Agent Harnesses into Codex Desktop, provides a standalone Web interface, and supports remote use through Web access, SSH, and official Codex Desktop Remote Control.

## Local data and Harness integrations

CodexHost stores its own application data locally on the machine running the Host. It does not provide a CodexHost-hosted cloud conversation storage service. Native session history is generally maintained in each Harness's own storage; some CodexHost Adapters also keep local history for integration compatibility. For standalone Web Global Search, `web-server` maintains a separate derived SQLite FTS5 index for each confirmed Codex data directory (`cache/codex-profiles/<scope>/search-index-v1.sqlite` inside the Web data directory, `0600` permissions on POSIX) storing only normalized plain text from opened non-ephemeral, non-hidden main conversations. Reasoning, tool outputs, images, and hidden group member threads are excluded, and removing or resetting a session clears its records from the active index. While the directory is unconfirmed, search uses memory only. The previous unscoped index (`cache/search-index-v1.sqlite`) stays on disk and is no longer read or updated.

CodexHost connects the Desktop interface to your selected Harness, forwarding prompts, generated output, tool status, approvals, and diffs as needed to run and display tasks. Model requests and tool access follow that Harness's configuration and permissions, using your selected services, such as OpenAI, Anthropic, xAI, or other Providers. These services manage their own data under their respective policies; CodexHost does not operate their storage or set their retention rules.

To show which installed Harnesses are available, CodexHost checks them when Codex Desktop starts. Some checks start the Harness's native process, which runs that Harness's own startup behavior, such as loading extensions or connecting to its configured Providers. Where a Harness offers a lighter native command, CodexHost uses it instead; Oh My Pi is checked with `omp models --json`, which starts no session.

For Desktop remote features, task content travels between your computers through SSH or official Codex Desktop Remote Control. The controlled host runs the tasks, while the authorized controller can submit instructions, view results, and respond to approvals. Official Remote Control manages its own pairing and relay transport.

The Web interface can also be reached through a local network, Tailscale, a configured Relay, or a reverse proxy. A Relay normally forwards encrypted bytes, with user TLS terminating on your computer; its operator can see computer and phone IP addresses, hostnames, connection times, and traffic sizes. Control of DNS or the Relay's public TLS entry point can allow another certificate to be issued and used to intercept content. Certificate transparency logs can help detect issuance, not prevent it, and publicly expose Relay hostnames. A proxy that terminates TLS, such as Cloudflare Tunnel, can read content. Web access tokens grant control of the computer and must be protected like passwords. See [Web remote access](product/web-remote-access.md#谁能看到内容) for the trust boundaries.

Account features may query the corresponding service for identity and usage information. Installation and updates use GitHub or your configured package registry. These services receive the connection and request information needed to provide those functions.

## Anonymous product telemetry

On official release builds (`npm` / `installer`), CodexHost sends lightweight **zero-ID, locally deduplicated** aggregate counter increments to `https://ext-stats.chost.dev/v1/telemetry/heartbeat` solely to guide compatibility maintenance and release priorities.

- **Local-only deduplication (zero client ID)**: Daily, weekly, monthly, new-install, and Day-1/Day-7 retention deduplication is computed strictly locally using UTC calendar dates in `$CODEXHOST_DATA_DIR/telemetry-v1.json`. CodexHost never generates, stores, or transmits any `installId`, UUID, hardware identifier, account hash, or client IP address. The server stores only aggregate counters with no per-device table, so requests cannot be correlated to any individual machine or user.
- **Strictly allowlisted fields**: Only stateless period increment booleans (`dailyActive`, `weeklyActive`, `monthlyActive`, `newInstall`, `retainedD1`, `retainedD7`, `remoteAny`), `appVersion`, `codexDesktopVersion` (Desktop mode only), `os`/`arch`, coarse 2-letter `uiLanguage` (`zh`, `en`, `ja`, etc.), active entry `surfaces`, active `remoteAccess` transport categories (such as official vs. self-hosted Relay, Tailscale, LAN, or reverse proxy), and allowlisted official `harnesses` (unknown Harnesses collapse to `"custom"`). On `dailyActive` increments, Cloudflare's coarse 2-letter edge country code is aggregated server-side without logging or storing IP addresses.
- **Never collected**: Prompts, conversation content, code, file paths, repository names, third-party auth files, accounts, credentials, model/provider usage, token counts, installed local extensions, unused remote configurations, private Relay hostnames, or custom Harness names.
- **Auto-disabled & easy to opt out or inspect**: Automatically disabled in local source checkouts (`development` builds) and CI environments. Disable at any time with `CODEXHOST_TELEMETRY=0`, `DO_NOT_TRACK=1`, `CODEXHOST_TELEMETRY_URL=off`, or by setting `"enabled": false` in `$CODEXHOST_DATA_DIR/telemetry-v1.json`. Set `CODEXHOST_TELEMETRY_DEBUG=1` to print every outgoing JSON payload to stderr. See [Product Telemetry](product/product-telemetry.md) for the complete field specification.

## Credentials

Authentication generally uses the selected application's existing credentials and storage. CodexHost backend integrations may read or use credentials for supported account features. Remote connections do not automatically copy Harness credential stores between computers.

With your confirmation, supported Codex or Grok credentials can be copied into Pi's own storage on the same Host. Removing that import does not sign out the source account or revoke service-side authorization. Already running sessions may retain credentials until closed.

## Storage and deletion

CodexHost stores settings, session mappings, diagnostic logs, and some Adapter-maintained conversation history locally. The default Host data directory is `~/.codexhost`, or the directory configured through `CODEXHOST_DATA_DIR`; managed SSH installations normally use `~/.codexhost/remote/data`. Harnesses and Codex Desktop also maintain their own storage.

Host Runtime logs are stored locally and are not automatically uploaded by the logger. They are rotated and cleaned up on a best-effort basis; other stored data has no universal expiration period.

After stopping CodexHost, you can delete its applicable local data. Native Harness history and credentials are managed separately through the corresponding application; service-side data and authorization are managed through the service provider. Archiving or uninstalling does not necessarily erase stored data, and deleting CodexHost's local files does not delete those separately managed records. Remote access can be revoked through official Remote Control or your SSH configuration. For Web access, regenerate the access token or disable the applicable network entry points.

## Contact

For non-sensitive privacy questions, open an issue at [BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host/issues). Do not include credentials, private code, or unredacted logs in public reports.
