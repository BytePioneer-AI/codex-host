/** Token storage shared by several Web processes, and what a request may claim about itself. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";

import { AccessTokenStore } from "../src/access-tokens.ts";
import { CredentialConnections, FailedSignInLimit } from "../src/auth.ts";
import { ProjectAccess } from "../src/project-access.ts";
import { PushNotifier } from "../src/push.ts";
import {
  isLocalConnection,
  RELAY_V2_BRIDGE_HEADER,
  relayV2BridgeHeaderValue,
  RequestTrust,
} from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { StateVectorTracker } from "../src/state-vector.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";

function dataDir(t: TestContext): DataDir {
  const root = mkdtempSync(join(tmpdir(), "codexhost-access-tokens-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return new DataDir(root);
}

function store(t: TestContext, data: DataDir, options: { token?: string } = {}): AccessTokenStore {
  const tokens = new AccessTokenStore(data, options);
  t.after(() => tokens.close());
  return tokens;
}

function request(
  headers: Record<string, string>,
  socket: { remoteAddress?: string; localAddress?: string; localPort?: number } = {},
): IncomingMessage {
  return {
    headers,
    socket: { remoteAddress: "127.0.0.1", localPort: 4400, ...socket },
  } as unknown as IncomingMessage;
}

it("creates the access token when first viewed and keeps it after reopening the store", (t) => {
  const data = dataDir(t);
  const tokens = store(t, data);
  assert.equal(tokens.resolve("anything"), undefined);
  const { secret, lastUsedAt } = tokens.current();
  assert.equal(lastUsedAt, null);
  assert.equal(Buffer.from(secret, "base64url").length, 32);
  assert.equal(typeof tokens.resolve(secret), "string");
  assert.equal(tokens.resolve("not-a-token"), undefined);
  assert.equal(tokens.current().secret, secret);
  assert.equal(store(t, data).current().secret, secret);
  if (process.platform !== "win32") {
    assert.equal(statSync(data.path("access-token.json")).mode & 0o777, 0o600);
    assert.equal(statSync(data.path("auth.json")).mode & 0o777, 0o600);
  }
});

it("keeps project links distinct and revokes them across processes on disable or rotation", (t) => {
  const data = dataDir(t);
  const owner = store(t, data);
  const web = store(t, data);
  const full = owner.current().secret;
  assert.equal(owner.projectSecret("a"), undefined);
  owner.setProjectSharing(true);
  const a = owner.projectSecret("a")!;
  const b = owner.projectSecret("b")!;
  assert.ok(a && b && a !== b && a !== full);
  assert.equal(web.projectSecret("a"), a);
  assert.deepEqual(web.relaySecrets(), [full, a, b]);
  const id = web.resolve(a)!;
  assert.equal(id, "project:a");
  const revoked: string[] = [];
  web.onRevoked((credential) => revoked.push(credential));
  owner.setProjectSharing(false);
  assert.equal(web.resolve(a), undefined);
  assert.deepEqual(revoked, [id, "project:b"]);
  assert.ok(web.resolve(full));
  owner.setProjectSharing(true);
  const replacement = owner.projectSecret("a")!;
  assert.notEqual(replacement, a);
  assert.ok(web.resolve(replacement));
  owner.regenerate();
  assert.equal(web.resolve(replacement), undefined);
  assert.equal(web.projectSharing, false);
});

it("serializes project link creation with revocation and disabling across Web stores", (t) => {
  const data = dataDir(t);
  const owner = store(t, data);
  const second = new DataDir(data.root);
  const web = store(t, second);
  owner.setProjectSharing(true);
  const secret = owner.projectSecret("first")!;
  const id = owner.projectLinks()[0]!.id;
  // Pause a writer after reading the table, immediately before its atomic replacement.
  const write = second.writeJson.bind(second);
  second.writeJson = (file, value, options) => {
    if (file === "project-links.json") {
      assert.throws(() => owner.revokeProjectLink(id), { code: "project-share/busy" });
      assert.throws(() => owner.setProjectSharing(false), { code: "project-share/busy" });
    }
    write(file, value, options);
  };
  const other = web.projectSecret("second")!;
  second.writeJson = write;
  assert.ok(owner.revokeProjectLink(id));
  assert.ok(web.projectSecret("third"));
  assert.equal(owner.resolve(secret), undefined);
  assert.ok(owner.resolve(other));
  owner.setProjectSharing(false);
  assert.equal(web.projectSecret("fourth"), undefined);
  assert.equal(web.resolve(other), undefined);
});

it("keeps concurrent link activity updates independent across stores", (t) => {
  const data = dataDir(t);
  const a = store(t, data);
  a.setProjectSharing(true);
  a.projectSecret("a");
  a.projectSecret("b");
  const b = store(t, new DataDir(data.root));
  const write = data.writeJson.bind(data);
  data.writeJson = (file, value, options) => {
    b.recordProjectConnection("b", "192.0.2.2");
    write(file, value, options);
  };
  a.recordProjectConnection("a", "192.0.2.1");
  data.writeJson = write;
  assert.deepEqual(
    a.projectLinks().map((link) => link.lastIp),
    ["192.0.2.1", "192.0.2.2"],
  );
});

it("delivers removal only for sessions visible to the project subscription", (t) => {
  const data = dataDir(t);
  const workspaces = new Workspaces(data, data.root);
  const { workspaceId } = workspaces.attachSession("initial", undefined, data.root);
  const project = new ProjectAccess(workspaces, workspaceId);
  const frames: unknown[] = [];
  const events = project.stream(
    "$events",
    {},
    {
      id: "guest",
      closed: false,
      push: (frame) => frames.push(frame),
      end() {},
      fail: assert.fail,
      onClose() {},
    },
  );
  workspaces.attachSession("later", workspaceId, data.root);
  const added = { type: "emit", event: "api-session/added", args: [{ sessionId: "later" }] };
  events.push(added);
  const removed = (id: string) => ({ type: "emit", event: "api-session/removed", args: [id] });
  for (const id of ["initial", "later", "unrelated"]) {
    workspaces.forgetSession(id);
    events.push({ type: "emit", event: "api-session/status", args: [id] });
    events.push(removed(id));
    events.push(removed(id));
  }
  assert.deepEqual(frames, [added, removed("initial"), removed("later")]);
});

it("only cancels approval requests delivered to the shared project", async (t) => {
  const data = dataDir(t);
  const workspaces = new Workspaces(data, data.root);
  const { workspaceId } = workspaces.attachSession("member", undefined, data.root);
  const project = new ProjectAccess(workspaces, workspaceId);
  const hub = new EventHub(data.root, new StateVectorTracker());
  const frames: unknown[] = [];
  const pending = hub.invoke("approval", "member", {});
  const privatePending = hub.invoke("approval", "other", {});
  hub.handler(
    {},
    project.stream(
      "$events",
      {},
      {
        id: "guest",
        closed: false,
        push: (frame) => frames.push(frame),
        end() {},
        fail: assert.fail,
        onClose() {},
      },
    ),
  );
  assert.deepEqual(frames[0], {
    type: "ready",
    clientId: (frames[0] as { clientId: string }).clientId,
    host: { home: "" },
  });
  const live = hub.invoke("approval", "member", {});
  const privateLive = hub.invoke("approval", "other", {});
  for (const request of [pending, privatePending]) {
    hub.settle({ eventId: request.eventId, clientId: "owner", outcome: { kind: "resolved" } });
    await request.result;
  }
  for (const request of [live, privateLive]) {
    request.cancel();
    await assert.rejects(request.result, /cancelled/u);
  }
  assert.deepEqual(
    frames.slice(1).map((frame) => {
      const { type, eventId } = frame as { type: string; eventId: string };
      return [type, eventId];
    }),
    [
      ["waterfall", pending.eventId],
      ["waterfall", live.eventId],
      ["cancel", pending.eventId],
      ["cancel", live.eventId],
    ],
  );
});

it("keeps the existing local token and tightens its file", (t) => {
  const data = dataDir(t);
  writeFileSync(data.path("auth.json"), JSON.stringify({ token: "existing-local-token" }), {
    mode: 0o644,
  });
  const tokens = store(t, data);
  assert.equal(tokens.localToken, "existing-local-token");
  assert.equal(tokens.isLocalToken("existing-local-token"), true);
  assert.equal(tokens.isLocalToken("another-token-value"), false);
  if (process.platform !== "win32") {
    assert.equal(statSync(data.path("auth.json")).mode & 0o777, 0o600);
  }
});

it("sees another process's regeneration immediately and reports it once", (t) => {
  const data = dataDir(t);
  const first = store(t, data);
  const second = store(t, data);
  const revoked: string[] = [];
  first.onRevoked((id) => revoked.push(id));
  const { secret } = first.current();
  const id = first.resolve(secret) as string;
  assert.equal(second.resolve(secret), id);
  const replacement = second.regenerate().secret;
  assert.notEqual(replacement, secret);
  assert.equal(first.resolve(secret), undefined);
  assert.equal(first.has(id), false);
  assert.deepEqual(revoked, [id]);
  assert.equal(first.resolve(secret), undefined);
  assert.deepEqual(revoked, [id]);
  assert.equal(typeof first.resolve(replacement), "string");
  assert.equal(first.current().secret, replacement);
});

it("does not bring a replaced token back from a stale process", (t) => {
  const data = dataDir(t);
  const stale = store(t, data);
  const other = store(t, data);
  const replaced = stale.current().secret;
  assert.equal(typeof other.resolve(replaced), "string");
  const current = other.regenerate().secret;
  // Neither reading the token nor recording a use may restore what `stale` still remembers.
  assert.equal(stale.resolve(replaced), undefined);
  assert.equal(stale.current().secret, current);
  assert.equal(other.resolve(replaced), undefined);
});

it("records use at most once a minute, keeps it out of the token file, and forgets it on regeneration", (t) => {
  const data = dataDir(t);
  const tokens = store(t, data);
  const { secret } = tokens.current();
  const before = readFileSync(data.path("access-token.json"), "utf8");
  const id = tokens.resolve(secret) as string;
  assert.equal(typeof tokens.current().lastUsedAt, "number");
  assert.equal(readFileSync(data.path("access-token.json"), "utf8"), before);
  const usage = readFileSync(data.path("access-token-usage.json"), "utf8");
  tokens.resolve(secret);
  assert.equal(readFileSync(data.path("access-token-usage.json"), "utf8"), usage);
  assert.ok(JSON.parse(usage)[id]);
  assert.equal(tokens.regenerate().lastUsedAt, null);
});

it("treats a request as local only when every signal says so", () => {
  const host = { host: "127.0.0.1:4400" };
  assert.equal(isLocalConnection(request(host)), true);
  assert.equal(isLocalConnection(request({ host: "localhost:4400" })), true);
  assert.equal(isLocalConnection(request(host, { remoteAddress: "::ffff:127.0.0.1" })), true);
  assert.equal(isLocalConnection(request(host, { remoteAddress: "::1" })), true);
  for (const candidate of [
    request(host, { remoteAddress: "192.168.1.2" }),
    request(host, { remoteAddress: "::ffff:100.64.0.1" }),
    request(host, { localPort: 4401 }),
    request({ host: "phone.example:4400" }),
    request({ host: "phone.example" }),
    request({ host: "127.0.0.1:4400.example.com" }),
    request({}),
    request({ ...host, "x-forwarded-for": "127.0.0.1" }),
    request({ ...host, "x-forwarded-host": "127.0.0.1:4400" }),
    request({ ...host, "x-forwarded-proto": "http" }),
    request({ ...host, forwarded: "for=127.0.0.1" }),
  ]) {
    assert.equal(isLocalConnection(candidate), false, JSON.stringify(candidate.headers));
  }
});

it("reads forwarding headers only from a configured proxy", () => {
  const forwarded = {
    host: "127.0.0.1:4400",
    origin: "https://phone.example",
    "x-forwarded-host": "phone.example",
    "x-forwarded-proto": "https",
    "x-forwarded-for": "198.51.100.1, 203.0.113.9",
  };
  const untrusted = new RequestTrust(undefined);
  assert.equal(untrusted.sameOrigin(request(forwarded)), false);
  assert.equal(untrusted.secure(request(forwarded)), false);
  assert.equal(untrusted.clientAddress(request(forwarded)), "127.0.0.1");
  const trusted = new RequestTrust("127.0.0.1, 10.0.0.1");
  assert.equal(trusted.sameOrigin(request(forwarded)), true);
  assert.equal(trusted.secure(request(forwarded)), true);
  assert.equal(trusted.clientAddress(request(forwarded)), "203.0.113.9");
  assert.equal(trusted.connectionIp(request(forwarded)), "203.0.113.9");
  assert.equal(trusted.connectionIp(request({ ...forwarded, "x-forwarded-for": "unknown" })), null);
  assert.equal(
    trusted.connectionIp(
      request({ ...forwarded, [RELAY_V2_BRIDGE_HEADER]: relayV2BridgeHeaderValue() }),
    ),
    null,
  );
  // A different direct peer gains nothing from a neighbouring entry in the list.
  const other = request(forwarded, { remoteAddress: "10.0.0.2" });
  assert.equal(trusted.sameOrigin(other), false);
  assert.equal(trusted.clientAddress(other), "10.0.0.2");
  assert.equal(new RequestTrust(undefined).sameOrigin(request({ origin: "null" })), false);
  assert.equal(new RequestTrust(undefined).sameOrigin(request({})), true);
  assert.throws(() => new RequestTrust("proxy.example"), /not an IP address/u);
});

it("admits internet peers only through a relay, a configured proxy or a public URL", () => {
  const from = (remoteAddress: string | undefined) => request({}, { remoteAddress });
  // The IPv6 proxy is configured in expanded form; Node reports peers in compressed form.
  const lanOnly = new RequestTrust("198.51.100.7, 2001:DB8:0:0:0:0:0:7");
  for (const address of [
    "127.0.0.1",
    "::1",
    "::ffff:192.168.0.14",
    "10.1.2.3",
    "172.31.0.9",
    "169.254.10.1",
    "fd7a:115c:a1e0::1",
    "fe80::1%eth0",
    "198.51.100.7",
    "2001:db8::7",
  ]) {
    assert.equal(lanOnly.admitsPeer(from(address)), true, address);
  }
  // A peer whose address is unknown (for example a connection already reset) fails closed.
  for (const address of [
    "203.0.113.7",
    "::ffff:203.0.113.7",
    "172.32.0.1",
    "240e:3a1::14",
    "2001:db8::8",
    undefined,
  ]) {
    assert.equal(lanOnly.admitsPeer(from(address)), false, String(address));
  }
  // 100.64.0.0/10 is shared with carrier-grade NAT: a peer there is admitted only when it reached
  // this computer's own Tailscale address, as Tailscale reports it.
  const via = (remoteAddress: string, localAddress: string) =>
    lanOnly.admitsPeer(request({}, { remoteAddress, localAddress }));
  assert.equal(via("100.89.178.38", "100.101.102.103"), false);
  lanOnly.tailscaleAddresses = new Set(["100.101.102.103", "fd7a:115c:a1e0::1"]);
  assert.equal(via("100.89.178.38", "100.101.102.103"), true);
  assert.equal(via("::ffff:100.89.178.38", "::ffff:100.101.102.103"), true);
  assert.equal(via("100.89.178.38", "192.168.0.14"), false);
  assert.equal(via("100.80.0.9", "100.80.12.34"), false);
  const relayed = from("203.0.113.7");
  lanOnly.relaySockets.set(relayed.socket as never, {
    address: "203.0.113.7",
    origin: "https://a",
  });
  assert.equal(lanOnly.admitsPeer(relayed), true);
  const relayedV2 = request(
    { [RELAY_V2_BRIDGE_HEADER]: relayV2BridgeHeaderValue() },
    { remoteAddress: "127.0.0.1" },
  );
  assert.equal(lanOnly.isRelay(relayedV2), true);
  assert.equal(lanOnly.admitsPeer(relayedV2), true);
  for (const address of ["203.0.113.7", undefined]) {
    const spoofed = request(
      { [RELAY_V2_BRIDGE_HEADER]: relayV2BridgeHeaderValue() },
      { remoteAddress: address },
    );
    assert.equal(lanOnly.isRelay(spoofed), false, String(address));
    assert.equal(lanOnly.admitsPeer(spoofed), false, String(address));
  }
  const opened = new RequestTrust(undefined, { internetPeers: true });
  assert.equal(opened.admitsPeer(from("203.0.113.7")), true);
});

it("blocks an address for a minute after ten failures in a minute", () => {
  let now = 0;
  const limit = new FailedSignInLimit(() => now);
  for (let failure = 0; failure < 9; failure += 1) limit.fail("a");
  assert.equal(limit.blocked("a"), false);
  limit.fail("a");
  assert.equal(limit.blocked("a"), true);
  assert.equal(limit.blocked("b"), false);
  now = 59_999;
  assert.equal(limit.blocked("a"), true);
  now = 60_000;
  assert.equal(limit.blocked("a"), false);
  limit.fail("a");
  assert.equal(limit.blocked("a"), false);
  // Failures spread over more than a minute never add up to a block.
  limit.fail("c");
  now += 60_000;
  for (let failure = 0; failure < 9; failure += 1) limit.fail("c");
  assert.equal(limit.blocked("c"), false);
});

it("destroys only the revoked credential's connections", () => {
  const connections = new CredentialConnections();
  const connection = () => {
    let close = () => {};
    return {
      destroyed: 0,
      destroy() {
        this.destroyed += 1;
      },
      once(_event: "close", listener: () => void) {
        close = listener;
      },
      closeNow: () => close(),
    };
  };
  const a = connection();
  const finished = connection();
  const released = connection();
  const b = connection();
  connections.track("a", a);
  connections.track("a", finished);
  connections.track("a", released)();
  connections.track("b", b);
  finished.closeNow();
  connections.revoke("a");
  assert.deepEqual(
    [a.destroyed, finished.destroyed, released.destroyed, b.destroyed],
    [1, 0, 0, 0],
  );
});

it("ties push subscriptions to their token and discards ones without a valid owner", async (t) => {
  const data = dataDir(t);
  data.writeJson("push-subscriptions.json", [
    { endpoint: "https://push.test/old", keys: { p256dh: "p", auth: "a" }, createdAt: 1 },
  ]);
  const push = new PushNotifier(data);
  const rpc = new RpcRegistry();
  push.register(rpc);
  const subscribe = (endpoint: string, credential?: string) =>
    rpc.dispatch(
      "codexhost/pushSubscribe",
      { args: { subscription: { endpoint, keys: { p256dh: "p", auth: "a" } } } },
      credential === undefined ? undefined : { credential, local: false, release: () => undefined },
    );
  const owners = () =>
    Object.fromEntries(
      data
        .readJson<Array<{ endpoint: string; owner?: string }>>("push-subscriptions.json", [])
        .map((entry) => [entry.endpoint.slice("https://push.test/".length), entry.owner]),
    );
  await subscribe("https://push.test/a", "token-a");
  await subscribe("https://push.test/b", "token-b");
  await subscribe("https://push.test/open");
  assert.deepEqual(owners(), {
    old: undefined,
    a: "token-a",
    b: "token-b",
    open: undefined,
  });

  push.dropOwner("token-a");
  assert.deepEqual(Object.keys(owners()), ["old", "b", "open"]);

  // Resubmitting after signing in with another token moves the same endpoint to it.
  await subscribe("https://push.test/b", "token-c");
  assert.equal(owners().b, "token-c");

  push.retainOwners((owner) => owner === "token-c");
  assert.deepEqual(owners(), { b: "token-c" });
});
