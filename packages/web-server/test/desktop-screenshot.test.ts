import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import { DesktopScreenshots } from "../src/desktop-screenshot.ts";
import { PNG } from "./support/image.ts";
import { startServer } from "./support/server.ts";

const output = `process.stdout.write(Buffer.from(${JSON.stringify(PNG)}, 'base64'));`;

async function fixture(t: TestContext, script: string, timeout = 2000) {
  const directory = mkdtempSync(join(tmpdir(), "codexhost-capture-test-"));
  const path = join(directory, "capture.cjs");
  const started = join(directory, "started");
  writeFileSync(
    path,
    `const fs=require('node:fs');
    const started=${JSON.stringify(started)};
    if(process.argv[2]!=='desktop-screenshot') process.exit(99);
    const args=process.argv.slice(3);
    ${script}`,
  );
  const capture = new DesktopScreenshots([process.execPath, path], timeout);
  const server = createServer((request, response) => {
    if (request.url === "/displays") void capture.serveDisplays(request, response);
    else void capture.serve(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    capture.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const { port } = server.address() as AddressInfo;
  const take = (signal?: AbortSignal, body?: string) =>
    fetch(`http://127.0.0.1:${String(port)}/`, {
      method: "POST",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body }),
      signal: signal ?? null,
    });
  const listDisplays = (signal?: AbortSignal) =>
    fetch(`http://127.0.0.1:${String(port)}/displays`, { method: "POST", signal: signal ?? null });
  const waitStarted = async () => {
    for (let index = 0; index < 100 && !existsSync(started); index++) await delay(10);
    assert.ok(existsSync(started), "native fixture started");
  };
  return { take, listDisplays, waitStarted, capture, started };
}

it("returns one binary PNG with a fresh capture time and no cache", async (t) => {
  const { take } = await fixture(t, output);
  const response = await take();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.match(response.headers.get("cache-control") ?? "", /no-store/u);
  assert.ok(Number.isFinite(Date.parse(response.headers.get("x-codexhost-captured-at") ?? "")));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(PNG, "base64"));
});

it("maps native failures without exposing diagnostics, and rejects malformed images", async (t) => {
  for (const [code, status] of [
    ["unsupported", 501],
    ["permission-denied", 403],
    ["display-unavailable", 409],
    ["image-too-large", 413],
  ] as const) {
    const { take } = await fixture(
      t,
      `process.stderr.write('private-machine-details desktop-screenshot/${code}');process.exit(1);`,
    );
    const response = await take();
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: code });
  }
  const { take } = await fixture(t, "process.stdout.write('not an image');");
  assert.deepEqual(await (await take()).json(), { error: "capture-failed" });
});

it("terminates a timed-out capture before allowing another", async (t) => {
  const timed = await fixture(
    t,
    `if(fs.existsSync(started)){${output}}else{fs.writeFileSync(started,'');setInterval(()=>{},1000);}`,
    300,
  );
  assert.deepEqual(await (await timed.take()).json(), { error: "timeout" });
  assert.equal((await timed.take()).status, 200);
});

it("rejects concurrent requests and closes the capture process on service shutdown", async (t) => {
  const { take, waitStarted, capture } = await fixture(
    t,
    "fs.writeFileSync(started,'');setInterval(()=>{},1000);",
  );
  const first = take();
  await waitStarted();
  const busy = await take();
  assert.equal(busy.status, 429);
  assert.deepEqual(await busy.json(), { error: "busy" });
  capture.close();
  assert.deepEqual(await (await first).json(), { error: "capture-failed" });
  assert.deepEqual(await (await take()).json(), { error: "unavailable" });
});

it("cancels a disconnected viewer's process and releases its concurrency lease", async (t) => {
  const { take, waitStarted } = await fixture(
    t,
    `if(fs.existsSync(started)){${output}}else{fs.writeFileSync(started,'');setInterval(()=>{},1000);}`,
  );
  const controller = new AbortController();
  const first = take(controller.signal);
  await waitStarted();
  controller.abort();
  await assert.rejects(first);
  let next: Response | undefined;
  for (let index = 0; index < 100; index++) {
    next = await take();
    if (next.status !== 429) break;
    await next.text();
    await delay(10);
  }
  assert.equal(next?.status, 200);
});

it("lists validated displays and forwards a strictly validated numeric displayId", async (t) => {
  const displays = [
    { id: "1", name: "Built-in Retina Display", width: 1512, height: 982, isPrimary: true },
    { id: "69733382", name: "Studio Display", width: 2560, height: 1440, isPrimary: false },
  ];
  const { take, listDisplays } = await fixture(
    t,
    `if(args.length===1 && args[0]==='--list-displays'){
       process.stdout.write(${JSON.stringify(JSON.stringify(displays))});
     } else if(args.length===2 && args[0]==='--display' && args[1]==='69733382'){
       ${output}
     } else if(args.length===0){
       ${output}
     } else {
       process.stderr.write('desktop-screenshot/display-unavailable');
       process.exit(1);
     }`,
  );
  const listed = await listDisplays();
  assert.equal(listed.status, 200);
  assert.match(listed.headers.get("cache-control") ?? "", /no-store/u);
  assert.deepEqual(await listed.json(), { displays });

  const capturedExternal = await take(undefined, JSON.stringify({ displayId: "69733382" }));
  assert.equal(capturedExternal.status, 200);
  assert.equal(capturedExternal.headers.get("content-type"), "image/png");

  const capturedMissing = await take(undefined, JSON.stringify({ displayId: "404" }));
  assert.equal(capturedMissing.status, 409);
  assert.deepEqual(await capturedMissing.json(), { error: "display-unavailable" });
});

it("rejects invalid displayId payloads with 400 invalid-display without spawning native launcher", async (t) => {
  const { take, started } = await fixture(t, `fs.writeFileSync(started,'1');${output}`);
  for (const body of [
    "not-json",
    "[]",
    JSON.stringify({ displayId: "../etc/passwd" }),
    JSON.stringify({ displayId: "--output" }),
    JSON.stringify({ displayId: "-1" }),
    JSON.stringify({ displayId: "01" }),
    JSON.stringify({ displayId: "4294967296" }),
    JSON.stringify({ displayId: 1 }),
    JSON.stringify({ displayId: "1", extra: true }),
    JSON.stringify({ displayId: "1".repeat(5000) }),
  ]) {
    const response = await take(undefined, body);
    assert.equal(response.status, 400, `body=${body.slice(0, 64)}`);
    assert.deepEqual(await response.json(), { error: "invalid-display" });
  }
  assert.equal(existsSync(started), false, "invalid request must never spawn native launcher");
});

it("maps native display-list errors and rejects malformed display-list output", async (t) => {
  const empty = await fixture(t, "process.stdout.write('[]');");
  const emptyResponse = await empty.listDisplays();
  assert.equal(emptyResponse.status, 409);
  assert.deepEqual(await emptyResponse.json(), { error: "display-unavailable" });

  const malformed = await fixture(t, 'process.stdout.write(\'[{"id":"bad"}]\');');
  const malformedResponse = await malformed.listDisplays();
  assert.equal(malformedResponse.status, 502);
  assert.deepEqual(await malformedResponse.json(), { error: "capture-failed" });

  const unsupported = await fixture(
    t,
    "process.stderr.write('desktop-screenshot/unsupported');process.exit(1);",
  );
  const unsupportedResponse = await unsupported.listDisplays();
  assert.equal(unsupportedResponse.status, 501);
  assert.deepEqual(await unsupportedResponse.json(), { error: "unsupported" });
});

it(
  "gates the real screenshot HTTP routes with Web authentication and same origin",
  { timeout: 20_000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "codexhost-capture-auth-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const url = await startServer(
      t,
      resolve(import.meta.dirname, ".."),
      ["--import", "tsx", "src/main.ts"],
      ["--ch-launcher", join(directory, "missing-native-launcher")],
      { authenticated: true },
    );
    const token = new URL(url).searchParams.get("token");
    assert.ok(token);
    for (const path of ["api/desktop/screenshot", "api/desktop/screenshot/displays"]) {
      const address = new URL(path, url);
      assert.equal((await fetch(address, { method: "POST" })).status, 401, path);
      const headers = { authorization: `Bearer ${token}`, origin: "https://untrusted.example" };
      assert.equal((await fetch(address, { method: "POST", headers })).status, 403, path);
      headers.origin = address.origin;
      const allowed = await fetch(address, { method: "POST", headers });
      assert.equal(allowed.status, 503, path);
      assert.deepEqual(await allowed.json(), { error: "unavailable" });
    }
  },
);
