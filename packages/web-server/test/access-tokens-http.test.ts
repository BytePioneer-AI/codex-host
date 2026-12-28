/** Named tokens through the real Web entry point: sign-in, local access, and immediate revocation. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it, type TestContext } from "node:test";

import WebSocket from "ws";
import type { WebProjectLink } from "@codexhost/shared-contracts";

import { FakeChHost, startFakeChDebugger } from "./support/ch-host.ts";
import { PNG } from "./support/image.ts";
import { startServer } from "./support/server.ts";
import type { WorkspaceView } from "../src/workspaces.ts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { DataDir } from "../src/store.ts";

const LOCAL_TOKEN = "local-token-for-http-tests";

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** `fetch` cannot set Host, which is exactly what these checks vary. */
function send(
  base: URL,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((done, fail) => {
    const request = httpRequest(
      new URL(path, base),
      // `agent: false` connects directly, so no proxy configured on the machine sees LAN addresses.
      { method: options.method ?? "GET", headers: options.headers ?? {}, agent: false },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () =>
          done({ status: response.statusCode ?? 0, headers: response.headers, body }),
        );
      },
    );
    request.on("error", fail);
    request.end(options.body);
  });
}

function rpcCall(
  base: URL,
  method: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<Reply> {
  return send(base, `/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ type: "client-request", rpcId: "t", method, payload: { args } }),
  });
}

interface RpcResult {
  ok: boolean;
  value?: Record<string, never>;
  error?: { code: string; details: { url?: string } };
}

const resultOf = (reply: Reply): RpcResult =>
  (JSON.parse(reply.body) as { result: RpcResult }).result;

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

async function start(
  t: TestContext,
  args: string[] = [],
  environment?: NodeJS.ProcessEnv,
  localToken = LOCAL_TOKEN,
): Promise<{ base: URL; data: string; access(): Promise<AccessState> }> {
  const data = mkdtempSync(join(tmpdir(), "codexhost-auth-http-"));
  const url = await startServer(
    t,
    resolve(import.meta.dirname, ".."),
    ["--import", "tsx", "src/main.ts"],
    ["--data", data, "--token", localToken, ...args],
    { authenticated: true, ...(environment === undefined ? {} : { environment }) },
  );
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const base = new URL(url);
  base.search = "";
  return {
    base,
    data,
    access: async () => {
      const result = resultOf(
        await rpcCall(base, "codexhost/accessTokenGet", {}, bearer(localToken)),
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.value as unknown as AccessState;
    },
  };
}

interface AccessState {
  projectLinks: WebProjectLink[];
  secret: string;
  lastUsedAt: number | null;
  networkUrls: Array<{ kind: string; url: string }>;
}

it("issues a local project's own link only after enabling sharing on a configured route", async (t) => {
  const host = new FakeChHost();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>) =>
    method === "codexhost/groups/list" ? ({ rooms: [] } as T) : request<T>(method, params);
  const fixture = mkdtempSync(join(tmpdir(), "codexhost-project-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const directory = join(fixture, "project");
  const second = join(fixture, "second");
  const worktree = join(fixture, "worktree");
  for (const folder of [directory, second, worktree]) {
    mkdirSync(folder);
    writeFileSync(join(folder, "clip.mp4"), "clip");
  }
  const image = join(directory, "image.png");
  const linked = [image, join(second, "linked.png"), join(worktree, "reply.png")];
  for (const path of [...linked, join(directory, "other.png")])
    writeFileSync(path, Buffer.from(PNG, "base64"));
  // Other projects must not consume the first 20 matches of an unpaginated search.
  for (let i = 0; i < 20; i++) host.add(`private-${i}`, join(tmpdir(), `private-${i}`));
  const alpha = host.add("alpha", worktree);
  host.projectSnapshot.projects.find((p) => p.id === "project-alpha")!.rootPaths = [
    directory,
    second,
  ];
  alpha.turns[0]!.items.push({
    id: "images",
    type: "agentMessage",
    text: [
      `![chart](${encodeURI(image.replaceAll("\\", "/"))})`,
      `![diagram](<${linked[1]!.replaceAll("\\", "/")}> 'diagram')`,
      '![chart](./reply.png "chart")',
      `[ordinary link](${encodeURI(join(directory, "other.png").replaceAll("\\", "/"))})`,
    ].join("\n"),
  });
  host.add("private", join(tmpdir(), "private"));
  const debug = await startFakeChDebugger(host);
  t.after(() => debug.close());
  const { base, access, data } = await start(t, [
    "--ch-cdp",
    debug.endpoint,
    "--public-url",
    "https://example.org",
  ]);
  const machine = await access();
  const call = async (method: string, args: Record<string, unknown> = {}, token = LOCAL_TOKEN) =>
    resultOf(await rpcCall(base, method, args, bearer(token)));
  const openStream = async (
    token: string,
    endpoint: string,
    args: Record<string, unknown> = {},
  ) => {
    const socket = new WebSocket(new URL("/api/remote.mux", base), { headers: bearer(token) });
    t.after(() => socket.terminate());
    const signal = AbortSignal.timeout(5000);
    await once(socket, "open", { signal });
    const message = once(socket, "message", { signal });
    socket.send(JSON.stringify({ type: "open", streamId: "ws", endpoint, payload: { args } }));
    const frame = JSON.parse(String((await message)[0])) as {
      value: { value: { items: WorkspaceView[]; projections: Record<string, unknown> } };
      error?: { code: string };
    };
    return { socket, frame };
  };
  assert.ok((await call("session/list")).ok);
  const { items } = (await openStream(LOCAL_TOKEN, "workspace/follow")).frame.value.value;
  const target = items.find((item) => item.sessionIds.includes("alpha"));
  const other = items.find((item) => item.sessionIds.includes("private"));
  assert.ok(target && other);
  const workspaceId = target.workspaceId;
  const copy = () => call("codexhost/projectLink", { workspaceId });
  assert.equal((await copy()).ok, false);
  assert.equal(
    (await call("codexhost/projectSharingSet", { enabled: true }, machine.secret)).ok,
    false,
  );
  assert.ok((await call("codexhost/projectSharingSet", { enabled: true })).ok);
  assert.equal((await call("codexhost/projectLink", { workspaceId: "missing" })).ok, false);
  const reply = await copy();
  assert.ok(reply.ok, reply.error?.code);
  const url = new URL(String(reply.value?.url));
  assert.equal(url.origin, "https://example.org");
  const secret = new URLSearchParams(url.hash.slice(1)).get("token");
  assert.ok(secret && secret !== machine.secret);
  const links = async () => (await access()).projectLinks;
  const [link] = await links();
  assert.ok(link);
  assert.equal(link.workspaceId, workspaceId);
  assert.equal(link.lastConnectedAt, null);
  assert.equal(link.lastIp, null);
  assert.equal(JSON.stringify(link).includes(secret), false);
  assert.equal(
    (await call("codexhost/accessTokenGet", {}, machine.secret)).value?.projectLinks,
    undefined,
  );
  const peer = await call("codexhost/projectLink", { workspaceId: other.workspaceId });
  const peerUrl = new URL(String(peer.value?.url));
  const peerSecret = new URLSearchParams(peerUrl.hash.slice(1)).get("token");
  assert.ok(peerSecret);
  assert.equal((await links()).length, 2);
  const login = await send(base, "/api/auth/login", {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.77" },
    body: JSON.stringify({ token: secret }),
  });
  assert.equal(login.status, 200);
  const used = (await links()).find((item) => item.id === link.id);
  assert.ok(used?.lastConnectedAt);
  assert.equal(used.lastIp, "127.0.0.1");
  const guest = await openStream(secret, "workspace/follow");
  const guestPage = await send(base, "/?extensions=on", { headers: bearer(secret) });
  assert.equal(guestPage.status, 200);
  const builtInPage = await send(base, "/?extensions=off", { headers: bearer(machine.secret) });
  assert.equal(guestPage.body, builtInPage.body);
  for (const path of ["/extensions", "/plugins/events"])
    assert.equal((await send(base, path, { headers: bearer(secret) })).status, 403);
  assert.equal((await send(base, "/extensions", { headers: bearer(machine.secret) })).status, 200);
  for (const path of [
    "/group-avatars/custom/team.png",
    "/role-avatars/custom/person.png",
    "/role-avatars/peer/test/avatar.png",
  ]) {
    for (const method of ["GET", "HEAD"]) {
      assert.equal((await send(base, path, { method, headers: bearer(secret) })).status, 403);
    }
  }
  assert.deepEqual(
    guest.frame.value.value.items.map((item) => item.workspaceId),
    [workspaceId],
  );
  const scoped = (method: string, request: Record<string, unknown> = {}) =>
    call(method, { request }, secret);
  const list = await scoped("session/list");
  assert.ok(list.ok);
  assert.match(JSON.stringify(list), /alpha/u);
  assert.doesNotMatch(JSON.stringify(list), /private/u);
  assert.match(JSON.stringify(await call("session/list", {}, machine.secret)), /private/u);
  const search = await scoped("session/search", { query: "" });
  assert.ok(search.ok, JSON.stringify(search.error));
  assert.match(JSON.stringify(search), /alpha/u);
  assert.doesNotMatch(JSON.stringify(search), /private/u);
  assert.equal(search.value?.hasMore, false);
  for (const sessionId of ["alpha", ...Array.from({ length: 20 }, (_, i) => `private-${i}`)]) {
    assert.ok((await call("session/projections", { request: { sessionId } })).ok);
  }
  const messages = await scoped("session/search", { query: "earlier question", scope: "messages" });
  assert.match(JSON.stringify(messages), /alpha/u);
  assert.doesNotMatch(JSON.stringify(messages), /private/u);
  assert.equal(messages.value?.hasMore, false);
  const outside = join(data, "outside.png");
  writeFileSync(outside, Buffer.from(PNG, "base64"));
  assert.equal(
    (
      await send(base, `/api/file?sessionId=alpha&path=${encodeURIComponent(outside)}`, {
        headers: bearer(secret),
      })
    ).status,
    403,
  );
  const imageUrl = `/api/file?path=${encodeURIComponent(image)}`;
  for (const path of ["/api/codexhost/groups/avatar", "/api/codexhost/groups/upload"]) {
    assert.equal((await send(base, path, { method: "POST", headers: bearer(secret) })).status, 403);
  }
  const readImage = (suffix: string) => send(base, imageUrl + suffix, { headers: bearer(secret) });
  assert.equal((await readImage("")).status, 403);
  assert.equal((await readImage("&sessionId=private")).status, 403);
  assert.equal((await readImage("&sessionId=alpha")).status, 200);
  const asset = (route: string, path: string) =>
    send(base, `/api/${route}?sessionId=alpha&path=${encodeURIComponent(path)}`, {
      headers: bearer(secret),
    });
  assert.equal((await asset("file", join(directory, "other.png"))).status, 403);
  for (const path of linked) assert.equal((await asset("file", path)).status, 200, path);
  for (const folder of [directory, second, worktree]) {
    assert.equal((await asset("workspace-file/media", join(folder, "clip.mp4"))).status, 200);
  }
  writeFileSync(join(data, "external.mp4"), "external");
  symlinkSync(data, join(worktree, "link"), "junction");
  assert.equal((await asset("workspace-file/media", join(data, "external.mp4"))).status, 403);
  assert.equal((await asset("workspace-file/video", "link/external.mp4")).status, 403);
  const ticketFor = (sessionId: string, path = image) =>
    send(base, "/api/workspace-file/download-ticket", {
      method: "POST",
      headers: bearer(secret),
      body: JSON.stringify({ sessionId, path }),
    });
  assert.equal((await ticketFor("private")).status, 403);
  assert.equal((await ticketFor("alpha", "link/external.mp4")).status, 403);
  assert.equal((await asset("workspace-file/download", join(data, "external.mp4"))).status, 403);
  const ticket = await ticketFor("alpha");
  assert.equal(ticket.status, 200);
  const download = () =>
    send(base, "/api/workspace-file/download?ticket=" + JSON.parse(ticket.body).ticket);
  assert.equal((await download()).status, 200);
  const blocked = await openStream(secret, "session/follow", { address: { sessionId: "private" } });
  assert.equal(blocked.frame.error?.code, "project-share/forbidden");
  assert.equal((await scoped("session/projections", { sessionId: "private" })).ok, false);
  assert.equal((await scoped("codexhost/accessTokenGet")).ok, false);
  assert.equal((await scoped("workspace/create", { path: tmpdir() })).ok, false);
  assert.equal(
    (await scoped("workspace/openDirectory", { workspaceId })).error?.code,
    "project-share/forbidden",
  );
  assert.deepEqual(await scoped("session/modelCatalog"), await call("session/modelCatalog"));
  const unrelated = await call("session/create", { request: { workspaceId: other.workspaceId } });
  assert.ok(unrelated.ok && unrelated.value?.sessionId);
  const created = await scoped("session/create");
  assert.ok(created.ok, created.error?.code);
  assert.ok(created.value?.sessionId);
  assert.ok((await scoped("session/projections", { sessionId: created.value?.sessionId })).ok);
  const control = await openStream(secret, "session/control");
  const { projections } = control.frame.value.value;
  assert.ok(Object.hasOwn(projections, created.value.sessionId));
  assert.equal(Object.hasOwn(projections, unrelated.value.sessionId), false);
  // Pause a ticket-only download so the response is still open when the link is revoked.
  const large = join(directory, "large.bin");
  writeFileSync(large, "");
  truncateSync(large, 32 * 1024 * 1024);
  const largeTicket = JSON.parse((await ticketFor("alpha", large)).body).ticket;
  const ongoing = await new Promise<IncomingMessage>((resolve, reject) => {
    const url = new URL("/api/workspace-file/download?ticket=" + largeTicket, base);
    httpRequest(url, { agent: false }, resolve).on("error", reject).end();
  });
  t.after(() => {
    ongoing.destroy();
  });
  assert.equal(ongoing.statusCode, 200);
  const ended = new Promise<void>((resolve) => ongoing.once("close", resolve));
  ongoing.on("error", () => {}); // Revocation interrupts the body.
  const closed = once(guest.socket, "close", { signal: AbortSignal.timeout(5000) });
  const revoke = (token = LOCAL_TOKEN) =>
    call("codexhost/projectLinkRevoke", { id: link.id }, token);
  assert.equal((await revoke(machine.secret)).ok, false);
  assert.equal((await revoke(peerSecret)).ok, false);
  assert.ok((await revoke()).ok);
  await closed;
  ongoing.resume();
  await ended;
  assert.equal(ongoing.complete, false);
  assert.equal((await download()).status, 401);
  assert.equal((await send(base, "/api/auth/status", { headers: bearer(secret) })).status, 401);
  assert.equal((await links()).length, 1);
  assert.equal((await send(base, "/api/auth/status", { headers: bearer(peerSecret) })).status, 200);
  assert.equal(
    (await send(base, "/api/auth/status", { headers: bearer(machine.secret) })).status,
    200,
  );
  const replacement = await copy();
  assert.ok(replacement.ok);
  const nextSecret = new URLSearchParams(new URL(String(replacement.value?.url)).hash.slice(1)).get(
    "token",
  );
  assert.ok(nextSecret);
  assert.equal((await revoke()).ok, false);
  assert.equal(
    (await links()).find((item) => item.workspaceId === workspaceId)?.lastConnectedAt,
    null,
  );
  const otherGuest = await openStream(peerSecret, "workspace/follow");
  const nextTicket = await send(base, "/api/workspace-file/download-ticket", {
    method: "POST",
    headers: bearer(nextSecret),
    body: JSON.stringify({ sessionId: "alpha", path: image }),
  });
  assert.equal(nextTicket.status, 200);
  const owner = new AccessTokenStore(new DataDir(data));
  t.after(() => owner.close());
  const current = owner.projectLinks().find((item) => item.workspaceId === workspaceId)!;
  assert.ok(owner.revokeProjectLink(current.id));
  assert.ok(owner.projectSecret(workspaceId));
  assert.equal(
    (await send(base, "/api/workspace-file/download?ticket=" + JSON.parse(nextTicket.body).ticket))
      .status,
    401,
  );
  const disconnected = once(otherGuest.socket, "close", { signal: AbortSignal.timeout(5000) });
  assert.ok((await call("codexhost/projectSharingSet", { enabled: false })).ok);
  await disconnected;
  assert.equal((await send(base, "/api/auth/status", { headers: bearer(peerSecret) })).status, 401);
});

it("signs in with links, cookies, and bearer tokens, keeping the access token out of URLs", async (t) => {
  const { base, access } = await start(t);
  const { secret } = await access();
  const remote = { host: "phone.example" };

  const anonymous = await send(base, "/");
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.body, /Access token/u);
  assert.match(anonymous.body, /#token=/u);
  assert.match(
    anonymous.body,
    /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png">/u,
  );
  assert.match(anonymous.body, /<link rel="manifest" href="\/manifest\.webmanifest">/u);
  assert.match(
    anonymous.body,
    /<link rel="icon" type="image\/png" sizes="32x32" href="\/favicon-32\.png">/u,
  );
  assert.equal(anonymous.headers["set-cookie"], undefined);
  assert.equal(anonymous.headers["x-content-type-options"], "nosniff");
  assert.equal(anonymous.headers["content-security-policy"], "frame-ancestors 'self'");
  assert.match(
    (await send(base, "/", { headers: { "accept-language": "zh-CN" } })).body,
    /访问令牌/u,
  );
  assert.equal((await send(base, "/api/auth/status")).status, 401);
  const manifestRes = await send(base, "/manifest.webmanifest");
  assert.equal(manifestRes.status, 200);
  assert.match(String(manifestRes.headers["content-type"]), /^application\/manifest\+json/u);
  for (const iconPath of [
    "/favicon-32.png",
    "/apple-touch-icon.png",
    "/apple-touch-icon-precomposed.png",
    "/apple-touch-icon-180x180.png",
    "/apple-touch-icon-180x180-precomposed.png",
    "/icon-192.png",
    "/icon-512.png",
  ]) {
    const iconRes = await fetch(new URL(iconPath, base));
    assert.equal(iconRes.status, 200, `${iconPath} must be served unauthenticated`);
    assert.equal(iconRes.headers.get("content-type"), "image/png");
    const iconBytes = Buffer.from(await iconRes.arrayBuffer());
    assert.deepEqual(
      iconBytes.subarray(0, 8),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      `${iconPath} must be a valid PNG`,
    );
  }
  const faviconIco = await fetch(new URL("/favicon.ico", base));
  assert.equal(faviconIco.status, 200);
  assert.equal(faviconIco.headers.get("content-type"), "image/x-icon");

  // Local link: the local token signs in through the query string, on this computer only.
  const local = await send(base, `/?token=${LOCAL_TOKEN}&session=s`);
  assert.equal(local.status, 302);
  assert.equal(local.headers.location, "/?session=s");
  assert.match(String(local.headers["set-cookie"]), /HttpOnly; SameSite=Lax/u);
  assert.doesNotMatch(String(local.headers["set-cookie"]), /Secure/u);

  // The local token is an invalid token anywhere else.
  for (const headers of [remote, { "x-forwarded-for": "198.51.100.1" }]) {
    const link = await send(base, `/?token=${LOCAL_TOKEN}`, { headers });
    assert.equal(link.status, 401);
    assert.equal(link.headers["set-cookie"], undefined);
    assert.equal(
      (await send(base, "/api/auth/status", { headers: { ...bearer(LOCAL_TOKEN), ...headers } }))
        .status,
      401,
    );
    const login = await send(base, "/api/auth/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: LOCAL_TOKEN }),
    });
    assert.equal(login.status, 401);
  }

  // The access token also works through `?token=` from both LAN/remote and loopback addresses.
  for (const headers of [remote, {}]) {
    const queried = await send(base, `/?token=${secret}&session=s`, { headers });
    assert.equal(queried.status, 302);
    assert.equal(queried.headers.location, "/?session=s");
    const queriedCookie = String(queried.headers["set-cookie"]);
    assert.match(queriedCookie, /HttpOnly; SameSite=Lax/u);
    const queriedStatus = await send(base, "/api/auth/status", {
      headers: { cookie: queriedCookie.split(";")[0] as string, ...headers },
    });
    assert.deepEqual(JSON.parse(queriedStatus.body), { authenticated: true, local: false });
  }
  const invalidQueried = await send(base, "/?token=not-a-token");
  assert.equal(invalidQueried.status, 401);
  assert.equal(invalidQueried.headers["set-cookie"], undefined);
  assert.match(invalidQueried.body, /not valid/u);
  assert.doesNotMatch(invalidQueried.body, /codexhost web pair/u);

  // Login from any address, with the cookie then good for documents and the status probe.
  const login = await send(base, "/api/auth/login", {
    method: "POST",
    headers: remote,
    body: JSON.stringify({ token: secret }),
  });
  assert.equal(login.status, 200);
  const cookie = String(login.headers["set-cookie"]);
  assert.match(cookie, /HttpOnly; SameSite=Lax/u);
  const cookieHeader = { cookie: cookie.split(";")[0] as string };
  const home = await send(base, "/", { headers: { ...cookieHeader, ...remote } });
  assert.equal(home.status, 200);
  assert.match(home.body, /<head><script>.*#token=/su);
  assert.equal(home.headers["x-content-type-options"], "nosniff");
  const status = await send(base, "/api/auth/status", { headers: { ...cookieHeader, ...remote } });
  assert.deepEqual(JSON.parse(status.body), { authenticated: true, local: false });
  // A remote access token never gains local management privileges, even over loopback (e.g. SSH -L tunnel).
  assert.deepEqual(
    JSON.parse((await send(base, "/api/auth/status", { headers: bearer(secret) })).body),
    { authenticated: true, local: false },
  );
  assert.deepEqual(
    JSON.parse((await send(base, "/api/auth/status", { headers: bearer(LOCAL_TOKEN) })).body),
    { authenticated: true, local: true },
  );

  const rejected = await send(base, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ token: "not-a-token" }),
  });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers["set-cookie"], undefined);
  const crossOrigin = await send(base, "/api/auth/login", {
    method: "POST",
    headers: { origin: "https://elsewhere.example" },
    body: JSON.stringify({ token: secret }),
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(
    (
      await send(base, "/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ token: "x".repeat(8192) }),
      })
    ).status,
    413,
  );

  // Signing out clears this browser's cookie and leaves the token itself valid.
  const signedOut = await send(base, "/api/auth/logout", { method: "POST", headers: remote });
  assert.equal(signedOut.status, 200);
  assert.match(String(signedOut.headers["set-cookie"]), /codexhost_token=; .*Max-Age=0/u);
  assert.equal((await send(base, "/api/auth/status", { headers: bearer(secret) })).status, 200);
  const crossOriginSignOut = await send(base, "/api/auth/logout", {
    method: "POST",
    headers: { origin: "https://elsewhere.example" },
  });
  assert.equal(crossOriginSignOut.status, 403);
  assert.equal(crossOriginSignOut.headers["set-cookie"], undefined);

  // A cookie that stopped being valid is cleared so it is not counted again.
  const expired = await send(base, "/", { headers: { cookie: "codexhost_token=gone" } });
  assert.equal(expired.status, 401);
  assert.match(String(expired.headers["set-cookie"]), /codexhost_token=; .*Max-Age=0/u);
  assert.equal(
    (await send(base, "/assets/missing.js", { headers: { cookie: "codexhost_token=gone" } }))
      .headers["set-cookie"],
    undefined,
  );
});

it("offers terminal pairing when a token is rejected at a LAN address or remapped port", async (t) => {
  const { base } = await start(t);
  const remappedPort = base.port === "4400" ? "4401" : "4400";
  for (const host of ["phone.example", `127.0.0.1:${remappedPort}`]) {
    const link = await send(base, `/?token=${LOCAL_TOKEN}`, { headers: { host } });
    assert.equal(link.status, 401);
    assert.equal(link.headers["set-cookie"], undefined);
    assert.match(link.body, /role="alert">[^<]*codexhost web pair/u);

    const api = await send(base, "/api/auth/status", {
      headers: { ...bearer(LOCAL_TOKEN), host, "accept-language": "zh-CN" },
    });
    assert.equal(api.status, 401);
    assert.equal(api.headers["content-type"], "text/plain; charset=utf-8");
    assert.match(api.body, /codexhost web pair/u);

    const signIn = (token: string) =>
      send(base, "/api/auth/login", {
        method: "POST",
        headers: { host, "accept-language": "zh-CN" },
        body: JSON.stringify({ token }),
      });
    const login = await signIn(LOCAL_TOKEN);
    assert.equal(login.status, 401);
    assert.match(login.body, /本机令牌仅适用于[^"\n]+codexhost web pair/u);
    assert.equal(login.body, (await signIn("not-a-token")).body);
  }
});

it("allows remote token reads and rotates the caller cookie on remote regeneration", async (t) => {
  const { base, access } = await start(t);
  const { secret } = await access();
  const get = (headers: Record<string, string>) =>
    rpcCall(base, "codexhost/accessTokenGet", {}, headers);

  for (const headers of [
    { ...bearer(secret), host: "phone.example" },
    { ...bearer(secret), "x-forwarded-for": "198.51.100.1" },
    { ...bearer(secret), "x-forwarded-host": "127.0.0.1" },
  ]) {
    const reply = await get(headers);
    const result = resultOf(reply);
    assert.equal(result.ok, true);
    assert.equal((result.value as unknown as AccessState).secret, secret);
    assert.equal((await send(base, "/api/auth/status", { headers })).status, 200);
    assert.deepEqual(JSON.parse((await send(base, "/api/auth/status", { headers })).body), {
      authenticated: true,
      local: false,
    });
  }
  assert.equal((await access()).secret, secret);

  // Remote browser signed in via cookie keeps its session after regenerating via Set-Cookie.
  const remoteLogin = await send(base, "/api/auth/login", {
    method: "POST",
    headers: { host: "phone.example" },
    body: JSON.stringify({ token: secret }),
  });
  assert.equal(remoteLogin.status, 200);
  const remoteCookie = String(remoteLogin.headers["set-cookie"]).split(";")[0] ?? "";
  assert.match(remoteCookie, /^codexhost_token=/u);

  const viaCookie = await rpcCall(
    base,
    "codexhost/accessTokenRegenerate",
    {},
    {
      host: "phone.example",
      cookie: remoteCookie,
    },
  );
  assert.equal(Object.hasOwn(resultOf(viaCookie).value ?? {}, "activeRoutes"), false);
  const second = (resultOf(viaCookie).value as unknown as AccessState).secret;
  assert.notEqual(second, secret);
  const rotatedHeader = String(viaCookie.headers["set-cookie"] ?? "");
  assert.match(rotatedHeader, /^codexhost_token=/u);
  const rotatedCookie = rotatedHeader.split(";")[0] ?? "";
  assert.notEqual(rotatedCookie, remoteCookie);
  assert.equal(
    (
      await send(base, "/api/auth/status", {
        headers: { host: "phone.example", cookie: remoteCookie },
      })
    ).status,
    401,
  );
  assert.deepEqual(
    JSON.parse(
      (
        await send(base, "/api/auth/status", {
          headers: { host: "phone.example", cookie: rotatedCookie },
        })
      ).body,
    ),
    { authenticated: true, local: false },
  );

  // Bearer callers get the new token in JSON without a cookie, and the old Bearer fails immediately.
  const viaBearer = await rpcCall(
    base,
    "codexhost/accessTokenRegenerate",
    {},
    { ...bearer(second), host: "phone.example" },
  );
  assert.equal(viaBearer.headers["set-cookie"], undefined);
  const third = (resultOf(viaBearer).value as unknown as AccessState).secret;
  assert.notEqual(third, second);
  assert.equal((await send(base, "/api/auth/status", { headers: bearer(second) })).status, 401);
  assert.equal(
    (
      await send(base, "/api/auth/status", {
        headers: { host: "phone.example", cookie: rotatedCookie },
      })
    ).status,
    401,
  );
  assert.equal((await send(base, "/api/auth/status", { headers: bearer(third) })).status, 200);
});

it("gives network addresses without any token only when listening on the network", async (t) => {
  const networked = await start(t, ["--host", "0.0.0.0"]);
  const { secret, networkUrls } = await networked.access();
  for (const { url } of networkUrls) assert.match(url, /^https?:\/\/[^/]+\/$/u);
  assert.equal(JSON.stringify(networkUrls).includes("token"), false);

  // Through a real network address (when this machine has one) nothing counts as local.
  const address = networkUrls[0]?.url;
  if (address !== undefined) {
    const lan = new URL(address);
    assert.deepEqual(
      JSON.parse((await send(lan, "/api/auth/status", { headers: bearer(secret) })).body),
      { authenticated: true, local: false },
    );
    assert.equal(
      (await send(lan, "/api/auth/status", { headers: bearer(LOCAL_TOKEN) })).status,
      401,
    );
    assert.equal(
      (
        resultOf(await rpcCall(lan, "codexhost/accessTokenGet", {}, bearer(secret))).value as
          AccessState | undefined
      )?.secret,
      secret,
    );
  }

  const loopback = await start(t);
  assert.deepEqual((await loopback.access()).networkUrls, []);
  assert.equal(
    resultOf(
      await rpcCall(
        loopback.base,
        "codexhost/projectSharingSet",
        { enabled: true },
        bearer(LOCAL_TOKEN),
      ),
    ).error?.code,
    "project-share/unavailable",
  );
});

it("trusts forwarding headers only from a configured proxy", async (t) => {
  const forged = {
    origin: "https://phone.example",
    "x-forwarded-host": "phone.example",
    "x-forwarded-proto": "https",
  };
  const untrusted = await start(t);
  const { secret } = await untrusted.access();
  assert.equal(
    (
      await send(untrusted.base, "/api/auth/login", {
        method: "POST",
        headers: forged,
        body: JSON.stringify({ token: secret }),
      })
    ).status,
    403,
  );

  const proxied = await start(t, ["--trusted-proxy", "127.0.0.1", "--public-url", forged.origin]);
  const named = await proxied.access();
  // Old Desktop and Console clients strictly validate both token responses.
  assert.equal(Object.hasOwn(named, "activeRoutes"), false);
  const routes = async () =>
    resultOf(await rpcCall(proxied.base, "codexhost/accessRoutesGet", {}, bearer(LOCAL_TOKEN)))
      .value;
  const socket = new WebSocket(new URL("/api/remote.mux", proxied.base), {
    headers: { ...forged, ...bearer(named.secret) },
  });
  t.after(() => socket.terminate());
  await once(socket, "open");
  assert.deepEqual(await routes(), ["public"]);
  socket.close();
  await once(socket, "close");
  assert.deepEqual(await routes(), []);
  const login = await send(proxied.base, "/api/auth/login", {
    method: "POST",
    headers: forged,
    body: JSON.stringify({ token: named.secret }),
  });
  assert.equal(login.status, 200);
  assert.match(String(login.headers["set-cookie"]), /^__Host-codexhost_token=.*; Secure$/u);
  const secureCookie = String(login.headers["set-cookie"]).split(";")[0] as string;
  assert.equal(
    (await send(proxied.base, "/api/auth/status", { headers: { ...forged, cookie: secureCookie } }))
      .status,
    200,
  );
  assert.equal(
    (
      await send(proxied.base, "/api/auth/status", {
        headers: { ...forged, cookie: `codexhost_token=${named.secret}` },
      })
    ).status,
    401,
  );
  assert.equal(
    (await send(proxied.base, "/api/auth/status", { headers: { cookie: secureCookie } })).status,
    401,
  );
  // Trusting a proxy does not make what it forwards local, even when token reads are allowed.
  assert.deepEqual(
    JSON.parse(
      (
        await send(proxied.base, "/api/auth/status", {
          headers: { ...bearer(named.secret), "x-forwarded-for": "198.51.100.1" },
        })
      ).body,
    ),
    { authenticated: true, local: false },
  );
  assert.equal(
    (
      await send(proxied.base, "/api/auth/status", {
        headers: { ...bearer(LOCAL_TOKEN), "x-forwarded-for": "198.51.100.9" },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      resultOf(
        await rpcCall(
          proxied.base,
          "codexhost/accessTokenGet",
          {},
          { ...bearer(named.secret), "x-forwarded-for": "198.51.100.1" },
        ),
      ).value as unknown as AccessState
    ).secret,
    named.secret,
  );

  // Failures count per forwarded client, so one client cannot lock out another.
  const attempt = (client: string, token = "wrong-token") =>
    send(proxied.base, "/api/auth/login", {
      method: "POST",
      headers: { "x-forwarded-for": client },
      body: JSON.stringify({ token }),
    });
  for (let failure = 0; failure < 10; failure += 1)
    assert.equal((await attempt("198.51.100.1")).status, 401);
  assert.equal((await attempt("198.51.100.1")).status, 429);
  assert.equal((await attempt("198.51.100.1", named.secret)).status, 429);
  assert.equal((await attempt("198.51.100.2", named.secret)).status, 200);
});

it("limits failed tokens by address without affecting signed-in devices", async (t) => {
  const { base, access } = await start(t);
  const { secret } = await access();
  const wrong = { cookie: "codexhost_token=wrong" };
  // Public assets neither count nor get limited.
  for (let request = 0; request < 12; request += 1) {
    assert.equal((await send(base, "/manifest.webmanifest", { headers: wrong })).status, 200);
  }
  for (let failure = 0; failure < 9; failure += 1) {
    assert.equal((await send(base, "/api/auth/status", { headers: bearer("wrong") })).status, 401);
  }
  const upgradeStatus = async (): Promise<number> => {
    const socket = new WebSocket(new URL("/api/remote.mux", base), { headers: bearer("wrong") });
    socket.on("error", () => undefined);
    const [, refused] = (await once(socket, "unexpected-response")) as [
      unknown,
      { statusCode: number },
    ];
    socket.terminate();
    return refused.statusCode;
  };
  assert.equal(await upgradeStatus(), 401);

  const login = await send(base, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ token: "wrong" }),
  });
  assert.equal(login.status, 429);
  assert.equal(JSON.parse(login.body).error.code, "auth/rate-limited");
  assert.equal((await send(base, "/api/auth/status", { headers: bearer("wrong") })).status, 429);
  const page = await send(base, "/", { headers: wrong });
  assert.equal(page.status, 429);
  assert.match(page.body, /Too many attempts/u);
  assert.match(String(page.headers["set-cookie"]), /Max-Age=0/u);
  assert.equal(await upgradeStatus(), 429);

  // Valid credentials are never limited, and neither is simply not being signed in yet.
  assert.equal((await send(base, "/api/auth/status", { headers: bearer(secret) })).status, 200);
  assert.equal(
    (await send(base, "/api/auth/status", { headers: bearer(LOCAL_TOKEN) })).status,
    200,
  );
  assert.equal((await send(base, "/")).status, 401);
});

it("limits concurrent failed logins whose bodies arrive after all headers", async (t) => {
  const { base } = await start(t);
  const body = JSON.stringify({ token: "wrong" });
  const continued = "HTTP/1.1 100 Continue\r\n\r\n";
  const attempts = Array.from({ length: 30 }, () => {
    const socket = createConnection({ host: base.hostname, port: Number(base.port) });
    t.after(() => socket.destroy());
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => socket.destroy(new Error("Delayed login timed out")));
    let response = "";
    const ready = new Promise<void>((done, fail) => {
      socket.on("data", (chunk) => {
        response += chunk;
        if (response.startsWith(continued)) done();
      });
      socket.once("error", fail);
      socket.once("end", () => fail(new Error("Login ended before 100 Continue")));
    });
    socket.write(
      [
        "POST /api/auth/login HTTP/1.1",
        `Host: ${base.host}`,
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "Expect: 100-continue",
        "Connection: close",
        "\r\n",
      ].join("\r\n"),
    );
    return { socket, ready, response: () => response.slice(continued.length) };
  });

  // The server has accepted every header, but no login can finish until we send the bodies.
  await Promise.all(attempts.map(({ ready }) => ready));
  const replies = await Promise.all(
    attempts.map(async ({ socket, response }) => {
      const ended = once(socket, "end");
      socket.write(body);
      await ended;
      return response();
    }),
  );
  assert.deepEqual(
    {
      unauthorized: replies.filter((reply) => reply.startsWith("HTTP/1.1 401 ")).length,
      limited: replies.filter((reply) => reply.startsWith("HTTP/1.1 429 ")).length,
    },
    { unauthorized: 10, limited: 20 },
  );
  for (const reply of replies) {
    assert.match(
      reply,
      reply.startsWith("HTTP/1.1 429 ") ? /"auth\/rate-limited"/u : /"auth\/invalid-token"/u,
    );
    assert.doesNotMatch(reply, /\r\nset-cookie:/iu);
  }
});

it("refuses management and keeps push subscriptions working with authentication off", async (t) => {
  const debug = await startFakeChDebugger(new FakeChHost());
  t.after(() => debug.close());
  const url = await startServer(
    t,
    resolve(import.meta.dirname, ".."),
    ["--import", "tsx", "src/main.ts"],
    ["--ch-cdp", debug.endpoint],
  );
  const base = new URL(url);
  assert.equal(
    resultOf(await rpcCall(base, "codexhost/accessTokenGet", {}, {})).error?.code,
    "auth/disabled",
  );
  assert.equal(
    resultOf(await rpcCall(base, "codexhost/accessRoutesGet", {}, {})).error?.code,
    "auth/disabled",
  );
  const subscribed = resultOf(
    await rpcCall(
      base,
      "codexhost/pushSubscribe",
      { subscription: { endpoint: "https://push.test/a", keys: { p256dh: "p", auth: "a" } } },
      {},
    ),
  );
  assert.equal(subscribed.ok, true, JSON.stringify(subscribed));
  assert.equal((await send(base, "/")).body.includes("#token="), false);
});

it("serves only raster images from local files", async (t) => {
  const { base } = await start(t);
  const directory = mkdtempSync(join(tmpdir(), "codexhost-auth-files-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const png = join(directory, "image.png");
  writeFileSync(png, Buffer.from(PNG, "base64"));
  const file = (path: string) =>
    send(base, `/api/file?path=${encodeURIComponent(path)}`, { headers: bearer(LOCAL_TOKEN) });
  const image = await file(png);
  assert.equal(image.status, 200);
  assert.equal(image.headers["x-content-type-options"], "nosniff");
  assert.equal(image.headers["content-type"], "image/png");
  for (const [name, content] of [
    ["page.html", "<script>alert(1)</script>"],
    ["image.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    // A misleading name does not make a document an image.
    ["page.png", "<html><script>alert(1)</script></html>"],
  ] as const) {
    const path = join(directory, name);
    writeFileSync(path, content);
    const reply = await file(path);
    assert.equal(reply.status, 404, name);
    assert.equal(reply.body.includes("<script>"), false, name);
  }
});

it("isolates loopback cookies across SSH tunnel ports without breaking legacy sessions", async (t) => {
  const localHost = await start(t, [], undefined, "local-host-a-token-for-cookie-test");
  const remoteHost = await start(t, [], undefined, "remote-host-b-token-for-cookie-test");
  const remoteAccess = await remoteHost.access();

  // RFC 6265 host-scoped browser cookie jar shared across all ports on 127.0.0.1.
  const jar = new Map<string, string>();
  const applySetCookies = (header: string | string[] | undefined): void => {
    const entries = header === undefined ? [] : Array.isArray(header) ? header : [header];
    for (const entry of entries) {
      const [pair, ...attrs] = entry.split(";").map((part) => part.trim());
      const eq = pair?.indexOf("=") ?? -1;
      if (!pair || eq <= 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const expired = attrs.some((attr) => attr.toLowerCase() === "max-age=0");
      if (expired || value === "") jar.delete(name);
      else jar.set(name, value);
    }
  };
  const cookieHeader = (): Record<string, string> =>
    jar.size === 0
      ? {}
      : { cookie: [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ") };

  // 1. Sign into local host A on 127.0.0.1:<localPort>.
  const localSignIn = await send(localHost.base, "/?token=local-host-a-token-for-cookie-test");
  assert.equal(localSignIn.status, 302);
  applySetCookies(localSignIn.headers["set-cookie"]);
  assert.equal(jar.size, 1);
  const [localCookieName] = [...jar.keys()];
  assert.match(localCookieName ?? "", /^codexhost_token_[0-9a-f]{12}$/u);

  // 2. Switch to SSH peer B on 127.0.0.1:<sshTunnelPort> and sign in via /api/auth/login.
  const sshTunnelHost = `127.0.0.1:${Number(remoteHost.base.port) + 1}`;
  const remoteLogin = await send(remoteHost.base, "/api/auth/login", {
    method: "POST",
    headers: { ...cookieHeader(), host: sshTunnelHost },
    body: JSON.stringify({ token: remoteAccess.secret }),
  });
  assert.equal(remoteLogin.status, 200);
  applySetCookies(remoteLogin.headers["set-cookie"]);
  assert.equal(jar.size, 2);
  const remoteCookieName = [...jar.keys()].find((name) => name !== localCookieName);
  assert.match(remoteCookieName ?? "", /^codexhost_token_[0-9a-f]{12}$/u);

  // 3. Switch back to local host A — local cookie was never overwritten.
  const backToLocal = await send(localHost.base, "/api/auth/status", { headers: cookieHeader() });
  assert.equal(backToLocal.status, 200);
  assert.deepEqual(JSON.parse(backToLocal.body), { authenticated: true, local: true });

  // Remote host B also stays signed in even if the SSH tunnel later rebinds to another port.
  const remoteStatus = await send(remoteHost.base, "/api/auth/status", {
    headers: { ...cookieHeader(), host: `127.0.0.1:${Number(remoteHost.base.port) + 2}` },
  });
  assert.equal(remoteStatus.status, 200);
  assert.deepEqual(JSON.parse(remoteStatus.body), { authenticated: true, local: false });

  // 4. Even an older remote host writing legacy `codexhost_token=` cannot log out local host A.
  jar.set("codexhost_token", "older-remote-token");
  const localWithOlderRemote = await send(localHost.base, "/api/auth/status", {
    headers: cookieHeader(),
  });
  assert.equal(localWithOlderRemote.status, 200);
  assert.deepEqual(JSON.parse(localWithOlderRemote.body), { authenticated: true, local: true });

  // 5. Logging out of local host A clears only A's cookie and keeps remote host B intact.
  const localLogout = await send(localHost.base, "/api/auth/logout", {
    method: "POST",
    headers: cookieHeader(),
  });
  assert.equal(localLogout.status, 200);
  applySetCookies(localLogout.headers["set-cookie"]);
  assert.equal(jar.has(localCookieName!), false);
  const remoteStillAlive = await send(remoteHost.base, "/api/auth/status", {
    headers: { ...cookieHeader(), host: sshTunnelHost },
  });
  assert.equal(remoteStillAlive.status, 200);

  // 6. Legacy single-machine browser cookie still authenticates and migrates to the scoped cookie.
  jar.clear();
  jar.set("codexhost_token", "local-host-a-token-for-cookie-test");
  const legacyRes = await send(localHost.base, "/api/auth/status", { headers: cookieHeader() });
  assert.equal(legacyRes.status, 200);
  applySetCookies(legacyRes.headers["set-cookie"]);
  assert.equal(jar.has(localCookieName!), true);

  // 7. Non-loopback LAN hosts with an explicit port keep the standard `codexhost_token` cookie
  // for existing Android/mobile clients, while still accepting any previously scoped cookie.
  const lanLogin = await send(remoteHost.base, "/api/auth/login", {
    method: "POST",
    headers: { host: "192.168.1.5:4400" },
    body: JSON.stringify({ token: remoteAccess.secret }),
  });
  assert.equal(lanLogin.status, 200);
  const lanCookie = String(lanLogin.headers["set-cookie"]);
  assert.match(lanCookie, /^codexhost_token=/u);

  // A stale standard cookie must not shadow a valid instance-scoped fallback cookie on LAN HTTP.
  const lanFallbackRes = await send(remoteHost.base, "/api/auth/status", {
    headers: {
      host: "192.168.1.5:4400",
      cookie: `codexhost_token=stale-invalid-token; ${remoteCookieName}=${encodeURIComponent(remoteAccess.secret)}`,
    },
  });
  assert.equal(lanFallbackRes.status, 200);
  assert.deepEqual(JSON.parse(lanFallbackRes.body), { authenticated: true, local: false });
  assert.match(String(lanFallbackRes.headers["set-cookie"]), /^codexhost_token=/u);
});

it("reports unchanged only when /api/auth/login matches an already-valid session cookie", async (t) => {
  const { base, access } = await start(t);
  const { secret } = await access();

  // 1. Fresh login with no cookie does not mark session as unchanged.
  const firstLogin = await send(base, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ token: secret }),
  });
  assert.equal(firstLogin.status, 200);
  assert.deepEqual(JSON.parse(firstLogin.body), { ok: true });
  const remoteCookie = String(firstLogin.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  assert.ok(remoteCookie.length > 0);

  // 2. Re-submitting the same valid token with its matching cookie returns unchanged: true.
  const sameSession = await send(base, "/api/auth/login", {
    method: "POST",
    headers: { cookie: remoteCookie },
    body: JSON.stringify({ token: secret }),
  });
  assert.equal(sameSession.status, 200);
  assert.deepEqual(JSON.parse(sameSession.body), { ok: true, unchanged: true });
  assert.ok(String(sameSession.headers["set-cookie"] ?? "").length > 0);

  // 3. Switching to a different valid credential (remote access token -> local token) is NOT unchanged.
  const switchToLocal = await send(base, "/api/auth/login", {
    method: "POST",
    headers: { cookie: remoteCookie },
    body: JSON.stringify({ token: LOCAL_TOKEN }),
  });
  assert.equal(switchToLocal.status, 200);
  assert.deepEqual(JSON.parse(switchToLocal.body), { ok: true });
  const localCookie = String(switchToLocal.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  assert.notEqual(localCookie, remoteCookie);

  // 4. Re-submitting the local token with the local cookie is unchanged: true.
  const sameLocal = await send(base, "/api/auth/login", {
    method: "POST",
    headers: { cookie: localCookie },
    body: JSON.stringify({ token: LOCAL_TOKEN }),
  });
  assert.equal(sameLocal.status, 200);
  assert.deepEqual(JSON.parse(sameLocal.body), { ok: true, unchanged: true });

  // 5. Invalid token with a valid cookie is still rejected without leaking cookie state.
  const invalidWithValidCookie = await send(base, "/api/auth/login", {
    method: "POST",
    headers: { cookie: localCookie },
    body: JSON.stringify({ token: "not-a-valid-token" }),
  });
  assert.equal(invalidWithValidCookie.status, 401);
  assert.equal(invalidWithValidCookie.headers["set-cookie"], undefined);
  assert.equal("unchanged" in JSON.parse(invalidWithValidCookie.body), false);

  // 6. Switching back to a newly regenerated access token with the old cookie is NOT unchanged.
  const regen = resultOf(
    await rpcCall(base, "codexhost/accessTokenRegenerate", {}, bearer(LOCAL_TOKEN)),
  );
  assert.equal(regen.ok, true);
  const rotatedSecret = (regen.value as unknown as AccessState).secret;
  const loginWithOldCookie = await send(base, "/api/auth/login", {
    method: "POST",
    headers: { cookie: remoteCookie },
    body: JSON.stringify({ token: rotatedSecret }),
  });
  assert.equal(loginWithOldCookie.status, 200);
  assert.deepEqual(JSON.parse(loginWithOldCookie.body), { ok: true });
});
