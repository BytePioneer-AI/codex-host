# Windows Browser Use and Computer Use compatibility

Two distinct subprocess boundaries matter when Desktop runs through codexhost.

## Native Computer Use auxiliary app-server

Desktop passes its CLI override and launcher environment to its native helpers.
An auxiliary `app-server` invocation therefore used to enter the Host Runtime
again. With the primary runtime already running, it exits with `STORE_LOCKED`
(`Another codexhost process owns Mapping Store`). A helper can surface only
`codex app-server exited before returning response 1`.

On Windows the managed launch tree is `launcher -> Desktop -> shim`. The shim
now recognizes positively observed deeper descendants of the same launcher as
helpers. It sends those calls to the validated official CLI, without acquiring
a local Host Runtime lease or forwarding internal `CODEXHOST_*` environment.
The direct Desktop child still enters the Host Runtime. Missing, stale, reused,
or unresolvable ancestry does not opt a process into helper routing. Remote
Unix listener behavior is unchanged.

## Browser tool networking

The official MCP stdio launcher filters inherited environment variables. A
working main app-server does not prove that `node_repl`, `cua_repl`, or their
auxiliary app-server has the same proxy settings. Browser discovery/navigation
can work while trusted service HTTP requests or later page-state operations
fail. `nodeRepl.fetch request failed` and debugger errors must be diagnosed
separately from actual administrator-policy denials.

The Windows package includes `libexec/codexhost-node-repl.exe`. The launcher uses
Desktop's supported `CODEX_NODE_REPL_PATH` override when the wrapper is present,
unless the user has selected a different custom runtime. Explicit custom values,
including empty values, are forwarded unchanged in the AppX activation environment;
they must not rely on inheritance from the launcher process. The wrapper resolves
the official `node_repl.exe` next to Desktop's `NODE_REPL_NODE_PATH`; it does not
search PATH or modify the official runtime. Arguments, stdio, and exit status
are forwarded, with the child supervised by the existing Windows job mechanism.

The official `node_repl` resolves `CODEX_CLI_PATH` before clearing its kernel
child's environment. When that child calls the Shim's top-level `sandbox`
command without either CLI path override, the Shim discovers and validates the
Desktop-managed official CLI, just as it does for the macOS sandbox callback.
It never searches PATH. Explicit CLI targets remain authoritative, and other
commands without a managed override still fail closed. The official CLI retains
ownership of sandbox policy, authentication, and tool approvals; this callback
does not start a Host Runtime or acquire its owner lease.

The Launcher, the wrapper and the sparse-environment CLI helper path recover the
current user's static Windows proxy configuration through WinHTTP. The Launcher
passes it to Desktop (and so to the Host Runtime and Harness children), the
console, and the Updater, so update checks, downloads and npm installs use the
same proxy as on macOS. Explicit proxy environment
values, including empty values and `NODE_USE_ENV_PROXY=0`, take precedence.
Missing proxy aliases and `NODE_USE_ENV_PROXY=1` are supplied when applicable.
No local ports are hardcoded, no system settings are written, and no policy,
authentication, certificate validation, model check, or tool approval is disabled.

PAC/WPAD is not flattened into a global environment proxy. In those environments,
configure the appropriate explicit MCP proxy environment through normal Codex
configuration. Windows `<local>` (all dotless hosts) cannot be represented
exactly by portable `NO_PROXY`; it is omitted, while localhost and loopback
addresses are retained. Existing bypass entries and domain suffixes are carried
forward using the existing proxy-environment normalization.

## Desktop browser and app-tools MCP bridge

While a Codex Desktop attached to CodexHost is running, its first-party
`cua_repl` browser MCP and `codex_app` app-tools MCP are bridged inside the
Desktop process tree. Their processes inherit Desktop's browser credentials,
while the shared Host's official backend reaches them through the same
authenticated loopback MCP transport used on macOS. Definitions are read from
`codex mcp list --json` and explicit `thread/start`, `thread/resume`, and
`thread/fork` overrides; unknown servers remain on their native transport.

The bridge trusts only these Windows `cua_repl` executables:

- `node_repl.exe` next to the selected Host Node (`process.execPath`).
- `codexhost-node-repl.exe` next to the Launcher, or in the installation's
  `libexec` directory beside the selected Host Runtime.
- The official `cua_node/<hash>/bin/node_repl.exe` referenced by the
  definition's `NODE_REPL_NODE_PATH` under
  `%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node`. `NODE_REPL_NODE_PATH` must
  name `node.exe`, and its sibling `node_repl.exe` must itself resolve inside
  that official installation.

A browser definition is recognized when its trusted services include `browser`
or when it inherits all three Browser Access variables. Windows paths are
compared through `realpathSync`; extended-length `\\?\` prefixes and
case-only differences do not change the result.

The Windows `codex_app` form `cmd.exe /d /s /c call
./scripts/launch_codex_app_tools_mcp.cmd ./server.mjs` is recognized only while
`CODEX_APP_TOOLS_PIPE_PATH` is inherited. The resolved `.cmd` launcher and
`server.mjs` must remain inside
`<CODEX_HOME>/plugins/cache/openai-bundled/codex-app-tools/<version>`. The
bridge launches the system `cmd.exe` with the validated absolute launcher and
entrypoint, not a caller-supplied shell path.

These browser credentials and MCP argument overrides live only in the memory
of the currently attached Desktop connection. An idle official backend is
replaced when a Desktop attaches or disconnects so the next native request uses
the current connection; an active Turn keeps its process, and the last
disconnect removes the browser variables and overrides on the next idle
refresh. Without an attached official Desktop, native browser tools still
report the official unavailable-host error; CodexHost's Web and standalone
desktop projections add a hint pointing to Settings → General → Open official
Codex Desktop.

## Verification

Use a fresh candidate and preserve the current installation for rollback.

1. Confirm the direct Desktop shim still owns the primary Host Runtime and can
   submit a normal turn. Check another Harness and thread resume as appropriate.
2. Inspect only routing/proxy environment keys in the tool process and its CLI
   child. Do not dump complete process environments, credentials, or auth files.
3. Test a trusted service HTTP request through official `node_repl`. Record the
   status/elapsed time, not the authenticated response body. A shell `curl` or an
   untrusted JavaScript `fetch` is not an equivalent end-to-end test.
4. Test in-app browser and Chrome independently: open a public test page, read
   its visible content, click a link, and verify the new page. Opening a tab or
   obtaining its title alone does not prove page-state/control functionality.
5. Test native Computer Use with a returned Calculator window: observe, perform
   a harmless input, and observe again. Preserve all normal app approvals.
6. Confirm the main Host Runtime remains the same healthy owner after tool use.

The regression suite covers direct Desktop versus nested helper routing, lease
non-acquisition, process-identity failures, proxy precedence, runtime discovery,
stdio/exit forwarding, and Windows-only release payload inclusion. Real browser
and native UI tests still require a Desktop restart into the candidate; build
and protocol checks alone are not a claim that all three UI modules passed.
