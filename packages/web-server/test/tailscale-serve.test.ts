import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { registerAccessTokenRpc } from "../src/access-token-rpc.ts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { DataDir } from "../src/store.ts";
import {
  hasTailscaleCli,
  startTailscaleTrustRefresh,
  tailscaleAddresses,
  tailscaleServeState,
  tailscaleState,
  tailscaleStatus,
} from "../src/tailscale-serve.ts";
import { RpcRegistry } from "../src/transport.ts";
import { nodeCommand } from "./support/node-command.ts";
import { fakeTailscale, RUNNING, serveStatus, SERVE_HOST } from "./support/tailscale.ts";

it("reports installation, backend, HTTPS and root forwarding states using only read commands", async (t) => {
  const cli = fakeTailscale(t);
  const original = process.env.PATH;
  process.env.PATH = cli.environment.PATH;
  t.after(() => {
    process.env.PATH = original;
  });
  const read = () => tailscaleState(4400, ["tailscale"]);
  assert.deepEqual(await read(), { status: "not-running" });
  cli.set({ BackendState: "NeedsLogin" });
  assert.deepEqual(await read(), { status: "not-logged-in" });
  cli.set({ BackendState: "Running", Self: {} });
  assert.deepEqual(await read(), { status: "https-disabled" });
  cli.set(RUNNING);
  assert.deepEqual(await read(), {
    status: "not-serving",
    command: "tailscale serve --bg http://127.0.0.1:4400",
  });
  cli.set(RUNNING, serveStatus(3000));
  assert.deepEqual(await read(), { status: "occupied", target: "http://127.0.0.1:3000" });
  for (const funnel of [false, true]) {
    cli.set(RUNNING, serveStatus(4400, funnel));
    assert.deepEqual(await read(), { status: "serving", url: `https://${SERVE_HOST}/`, funnel });
  }
  const ips = ["100.101.102.103", "fd7a:115c:a1e0::1"];
  cli.set({ ...RUNNING, Self: { ...RUNNING.Self, TailscaleIPs: ips } });
  assert.deepEqual((await tailscaleStatus(4400, ["tailscale"])).addresses, ips);
  assert.deepEqual(await tailscaleAddresses(["tailscale"]), ips);
  // Addresses reported while Tailscale is not running are not this computer's to use.
  cli.set({ BackendState: "Stopped", Self: { TailscaleIPs: ips } });
  assert.deepEqual(await tailscaleAddresses(["tailscale"]), []);
  cli.set(RUNNING, {}, { raw: "not-json" });
  const invalid = await read();
  assert.equal(invalid.status, "error");
  assert.deepEqual(await tailscaleAddresses(["tailscale"]), []);
});

it("tries another CLI only after ENOENT", async (t) => {
  const cli = fakeTailscale(t);
  const fallback = fakeTailscale(t);
  const missing = join(cli.directory, "missing");
  assert.deepEqual(await tailscaleState(4400, [missing, cli.command]), { status: "not-running" });
  cli.set(RUNNING, serveStatus(4400));
  assert.equal((await tailscaleServeState(4400, [missing, cli.command])).status, "serving");
  for (const read of [tailscaleState, tailscaleServeState]) {
    assert.deepEqual(await read(4400, [missing, join(cli.directory, "also-missing")]), {
      status: "not-installed",
    });
    cli.set(RUNNING, {}, { raw: "not-json" });
    assert.equal((await read(4400, [cli.command, fallback.command])).status, "error");
  }
  assert.equal(readFileSync(fallback.log, "utf8"), "");
});

it("reads status from the macOS Tailscale app binary by forcing CLI mode", async () => {
  const cli = nodeCommand(
    "Tailscale",
    `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2).join(" ");
if (args !== "status --json" && args !== "serve status --json") process.exit(99);
if (process.env.TAILSCALE_BE_CLI !== "1") {
  fs.writeSync(1, "The Tailscale GUI failed to start: The operation couldn't be completed. (Tailscale.CLIError error 3.)");
  return;
}
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
fs.writeSync(1, JSON.stringify(args === "status --json" ? fixture.status : fixture.serve));
`,
  );
  writeFileSync(
    join(cli.directory, "fixture.json"),
    JSON.stringify({ status: RUNNING, serve: serveStatus(4400) }),
  );
  assert.deepEqual(await tailscaleState(4400, [cli.command]), {
    status: "serving",
    url: `https://${SERVE_HOST}/`,
    funnel: false,
  });
});

it("recognizes an HTTPS root on 8443 before reporting an occupied 443 root", async (t) => {
  const cli = fakeTailscale(t);
  const occupied = serveStatus(3000);
  for (const funnel of [false, true]) {
    cli.set(RUNNING, {
      TCP: { ...occupied.TCP, "8443": { HTTPS: true } },
      Web: {
        ...occupied.Web,
        [`${SERVE_HOST}:8443`]: { Handlers: { "/": { Proxy: "http://localhost:4400/" } } },
      },
      AllowFunnel: { [`${SERVE_HOST}:8443`]: funnel },
    });
    assert.deepEqual(await tailscaleState(4400, [cli.command]), {
      status: "serving",
      url: `https://${SERVE_HOST}:8443/`,
      funnel,
    });
  }
  cli.set(RUNNING, {
    TCP: { "8443": { HTTPS: true } },
    Web: { [`${SERVE_HOST}:8443`]: { Handlers: { "/": { Proxy: "http://localhost:3000/" } } } },
  });
  assert.equal((await tailscaleServeState(4400, [cli.command])).status, "not-serving");
});

it("reports a command timeout without blocking other access methods", async (t) => {
  const cli = fakeTailscale(t);
  const original = process.env.PATH;
  process.env.PATH = cli.environment.PATH;
  t.after(() => {
    process.env.PATH = original;
  });
  cli.set(RUNNING, {}, { delay: 10_000 });
  const start = Date.now();
  const state = await tailscaleState(4400, ["tailscale"]);
  assert.equal(state.status, "error");
  if (state.status === "error") assert.ok(state.message.length > 0);
  assert.ok(Date.now() - start < 4_000);
});

it("immediately syncs loopback trust on codexhost/tailscaleServeSet success", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-ts-rpc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rpc = new RpcRegistry();
  const tokens = new AccessTokenStore(new DataDir(dir), "local-test-token");
  let trustLoopback = false;
  registerAccessTokenRpc(rpc, tokens, {
    port: () => 4400,
    access: async () => ({
      networkUrls: [],
      tailscale: { status: "not-serving", command: "tailscale serve --bg http://127.0.0.1:4400" },
      relay: { kind: "disabled" },
    }),
    onTailscaleState: (state) => {
      trustLoopback = state.status === "serving";
    },
    setTailscaleServe: async (_port, enabled) =>
      enabled
        ? { state: { status: "serving", url: `https://${SERVE_HOST}/`, funnel: false } }
        : {
            state: {
              status: "not-serving",
              command: "tailscale serve --bg http://127.0.0.1:4400",
            },
          },
  });

  const enabledReply = await rpc.dispatch("codexhost/tailscaleServeSet", {
    args: { enabled: true },
  });
  assert.equal(enabledReply.ok, true);
  assert.equal(trustLoopback, true);

  const disabledReply = await rpc.dispatch("codexhost/tailscaleServeSet", {
    args: { enabled: false },
  });
  assert.equal(disabledReply.ok, true);
  assert.equal(trustLoopback, false);
});

it("skips spawning when Tailscale CLI is absent and refreshes trust on the configured interval when present", async (t) => {
  const cli = fakeTailscale(t);
  const missingDir = mkdtempSync(join(tmpdir(), "codexhost-ts-missing-"));
  t.after(() => rmSync(missingDir, { recursive: true, force: true }));

  assert.equal(await hasTailscaleCli(["tailscale"], missingDir), false);
  assert.equal(await hasTailscaleCli([join(missingDir, "missing-ts")], ""), false);
  assert.equal(await hasTailscaleCli(["tailscale"], cli.environment.PATH), true);
  assert.equal(await hasTailscaleCli([cli.command], ""), true);

  // Uninstalled host: zero serve state probes spawned, trust stays false.
  let probeCalls = 0;
  const uninstalledTrust: boolean[] = [];
  const stopUninstalled = startTailscaleTrustRefresh({
    port: 4400,
    intervalMs: 25,
    candidates: [join(missingDir, "missing-ts")],
    readServeState: async () => {
      probeCalls += 1;
      return { status: "serving", url: `https://${SERVE_HOST}/`, funnel: false };
    },
    onTrustLoopback: (trusted) => uninstalledTrust.push(trusted),
  });
  await new Promise((resolve) => setTimeout(resolve, 90));
  stopUninstalled();
  assert.equal(probeCalls, 0);
  assert.ok(uninstalledTrust.length >= 2);
  assert.ok(uninstalledTrust.every((v) => v === false));

  // Installed host: polls on interval and reflects both enabling and revoking Serve.
  let currentServing = true;
  let installedProbes = 0;
  const installedTrust: boolean[] = [];
  const stopInstalled = startTailscaleTrustRefresh({
    port: 4400,
    intervalMs: 25,
    candidates: [cli.command],
    readServeState: async () => {
      installedProbes += 1;
      return currentServing
        ? { status: "serving", url: `https://${SERVE_HOST}/`, funnel: false }
        : { status: "not-serving", command: "tailscale serve --bg http://127.0.0.1:4400" };
    },
    onTrustLoopback: (trusted) => {
      installedTrust.push(trusted);
      if (trusted) currentServing = false;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 110));
  stopInstalled();
  assert.ok(installedProbes >= 2);
  assert.equal(installedTrust[0], true);
  assert.equal(installedTrust.at(-1), false);
});
