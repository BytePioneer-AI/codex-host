import assert from "node:assert/strict";
import { it } from "node:test";
import { readServiceOptions } from "../src/background-service.ts";
import { connectServer } from "./support/connect-devices.ts";
import { fakeServe } from "./support/serve-control.ts";
import { networkAccessUrls } from "../src/network-urls.ts";

it("hot-swaps LAN listener in-process without exiting 42, and calls the Launcher's autostart contract", async (t) => {
  const cli = fakeServe(t);
  const server = await connectServer(
    t,
    { ...cli.environment, CODEXHOST_NPM_NODE_PATH: "/n", CODEXHOST_NPM_LAUNCHER_PATH: "/w" },
    true,
  );
  assert.deepEqual((await server.access()).background, {
    lan: false,
    autostart: { status: "off" },
  });
  const initial = await server.access();
  assert.deepEqual(initial.networkUrls, []);
  assert.deepEqual(initial.directCandidates, networkAccessUrls("0.0.0.0", 4474));
  const secret = (await server.access()).secret;
  for (const method of ["codexhost/lanSet", "codexhost/autostartSet"] as const) {
    assert.equal((await server.call(method, { enabled: "true" })).ok, false);
  }
  assert.equal(server.autostart(), "off");
  assert.equal(readServiceOptions(server.data).host, "127.0.0.1");
  assert.deepEqual(
    (
      await server.call(
        "codexhost/autostartSet",
        { enabled: true },
        { authorization: `Bearer ${secret}`, host: "phone.example" },
      )
    ).value,
    { status: "on" },
  );
  assert.equal(server.autostart(), "on");
  // Only registration gets npm's entrypoint; the Web environment terminals inherit does not.
  assert.deepEqual(server.launcherEnv("on"), { node: "/n", wrapper: "/w" });
  assert.deepEqual(server.launcherEnv("status"), {});
  assert.deepEqual(
    (
      await server.call(
        "codexhost/autostartSet",
        { enabled: false },
        { authorization: `Bearer ${secret}`, "x-forwarded-for": "198.51.100.1" },
      )
    ).value,
    { status: "off" },
  );
  server.setAutostart("invalid executable missing");
  assert.deepEqual((await server.access()).background?.autostart, {
    status: "invalid",
    reason: "executable missing",
  });
  server.failAutostart("systemd user service unavailable");
  const failed = await server.call("codexhost/autostartSet", { enabled: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.message, "systemd user service unavailable");
  server.setAutostart("off");
  const initialPid = server.pid();
  assert.ok(typeof initialPid === "number" && initialPid > 0);
  assert.deepEqual(
    (
      await server.call(
        "codexhost/lanSet",
        { enabled: false },
        { authorization: `Bearer ${secret}`, host: "phone.example" },
      )
    ).value,
    { changed: false, restarting: false },
  );
  assert.deepEqual(server.exits, []);
  assert.deepEqual(
    (
      await server.call(
        "codexhost/lanSet",
        { enabled: true },
        { authorization: `Bearer ${secret}`, "x-forwarded-for": "198.51.100.1" },
      )
    ).value,
    { changed: true, restarting: false },
  );
  assert.equal(readServiceOptions(server.data).host, "0.0.0.0");
  assert.equal(server.restarted(), undefined);
  assert.deepEqual(server.exits, []);
  assert.equal(server.pid(), initialPid);
  assert.equal((await server.access()).background?.lan, true);
  assert.deepEqual((await server.access()).networkUrls, initial.directCandidates);
  assert.equal((await server.access()).secret, secret);

  // Toggling LAN back off also hot-swaps back to 127.0.0.1 in-process.
  assert.deepEqual(
    (
      await server.call(
        "codexhost/lanSet",
        { enabled: false },
        { authorization: `Bearer ${secret}` },
      )
    ).value,
    { changed: true, restarting: false },
  );
  assert.equal(readServiceOptions(server.data).host, "127.0.0.1");
  assert.equal(server.restarted(), undefined);
  assert.deepEqual(server.exits, []);
  assert.equal(server.pid(), initialPid);
  assert.equal((await server.access()).background?.lan, false);
  assert.deepEqual((await server.access()).networkUrls, []);
  assert.deepEqual(cli.mutations(), []);
});

it("restricts codexhost/publicUrlSet and publicUrlGet to direct local access and restarts on change", async (t) => {
  const cli = fakeServe(t);
  const server = await connectServer(t, cli.environment, true);
  const secret = (await server.access()).secret;

  // Remote access token and forwarded headers must be rejected.
  assert.equal(
    (await server.call("codexhost/publicUrlGet", {}, { authorization: `Bearer ${secret}` })).error
      .code,
    "auth/local-required",
  );
  assert.equal(
    (
      await server.call(
        "codexhost/publicUrlSet",
        { publicUrl: "https://code.example.test" },
        { authorization: `Bearer ${secret}` },
      )
    ).error.code,
    "auth/local-required",
  );
  assert.equal(
    (
      await server.call("codexhost/publicUrlSet", {
        publicUrl: "https://code.example.test/with-path",
      })
    ).error.code,
    "web/invalid-public-url",
  );
  assert.equal(
    (
      await server.call("codexhost/publicUrlSet", {
        publicUrl: "https://code.example.test",
        trustedProxies: "not-an-ip",
      })
    ).error.code,
    "web/invalid-public-url",
  );
  assert.equal(readServiceOptions(server.data).publicUrl, undefined);

  assert.deepEqual((await server.call("codexhost/publicUrlGet")).value, {});
  const updated = await server.call("codexhost/publicUrlSet", {
    publicUrl: "https://code.example.test",
    trustedProxies: "127.0.0.1",
  });
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.value, {
    changed: true,
    publicUrl: "https://code.example.test/",
    trustedProxies: "127.0.0.1",
  });
  for (let i = 0; !server.restarted() && i < 100; i++)
    await new Promise((done) => setTimeout(done, 50));
  assert.ok(server.restarted());
  await server.restarted();
  assert.deepEqual(server.exits, [42]);
  assert.deepEqual((await server.call("codexhost/publicUrlGet")).value, {
    publicUrl: "https://code.example.test/",
    trustedProxies: "127.0.0.1",
  });
  assert.equal((await server.access()).networkUrls[0]?.url, "https://code.example.test/");
  assert.equal((await server.access()).secret, secret);

  // Re-submitting the same values does not restart Web.
  const unchanged = await server.call("codexhost/publicUrlSet", {
    publicUrl: "https://code.example.test",
    trustedProxies: "127.0.0.1",
  });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.value.changed, false);
  assert.deepEqual(server.exits, [42]);
});

it("does not expose background controls in foreground mode", async (t) => {
  const cli = fakeServe(t);
  const server = await connectServer(t, cli.environment);
  assert.equal((await server.access()).background, undefined);
  assert.equal((await server.access()).directCandidates, undefined);
  for (const method of ["codexhost/lanSet", "codexhost/autostartSet"] as const)
    assert.equal(
      (await server.call(method, { enabled: true })).error.code,
      "web/background-required",
    );
  assert.equal(
    (await server.call("codexhost/publicUrlSet", { publicUrl: "https://code.example.test" })).error
      .code,
    "web/background-required",
  );
  assert.equal(readServiceOptions(server.data).host, "127.0.0.1");
  assert.equal(server.autostart(), "off");
});
