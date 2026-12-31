import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ARTIFACTS_CHANGED_WEB_EVENT,
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_SHARES_LIST_METHOD,
  ARTIFACTS_SHARES_REMOVE_METHOD,
  ARTIFACTS_SHARES_UPSERT_METHOD,
  ARTIFACTS_SHARE_LIST_METHOD,
  ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_CLEAR_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_GET_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
  ARTIFACTS_SHARE_PUBLISH_METHOD,
  ARTIFACTS_SHARE_REVOKE_METHOD,
  ARTIFACTS_SHARE_STATUS_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
  ARTIFACTS_SHARE_UPDATE_METHOD,
  ARTIFACTS_WEB_SHARE_RPC_METHODS,
  ARTIFACT_ERROR_CODES,
  type ArtifactDetail,
  type ArtifactManifest,
  type ArtifactShareOfficialProfile,
  type ArtifactSharePublishResult,
  type ArtifactShareRecord,
  type ArtifactShareStatusResult,
} from "@codexhost/shared-contracts";
import { AccountClient } from "../src/account-client.ts";
import { AccountSessionStore } from "../src/account-store.ts";
import { packArtifactForShare } from "../src/artifacts/bundle-pack.ts";
import { computeCloudflareAssetHash } from "../src/artifacts/provider-cloudflare.ts";
import type { ArtifactsHostClient } from "../src/artifacts/rpc.ts";
import { ARTIFACT_SHARING_PROVIDER_FILENAME } from "../src/artifacts/sharing-credentials.ts";
import { createWebArtifactsSharing } from "../src/artifacts/sharing-service.ts";
import type { RequestAuth } from "../src/auth.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";

const ARTIFACT_DOC_ID = "art_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ARTIFACT_WEB_ID = "art_01ARZ3NDEKTSV4RRFFQ69G5FBW";
const NOW_ISO = "2026-12-27T10:00:00.000Z";

function makeTempDataDir(): { dir: string; data: DataDir; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-art-share-test-"));
  return {
    dir,
    data: new DataDir(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "test-k1" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.fakesig`;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeFakeAuth(): RequestAuth {
  return {
    credential: "local",
    local: true,
    release: () => undefined,
  };
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

interface MockArtifactEntry {
  kind: "document" | "diagram" | "web";
  title: string;
  version: number;
  entryPath: string;
  files: Record<string, { mediaType: string; content: string }>;
}

function createMockHost(artifacts: Record<string, MockArtifactEntry>) {
  const shares = new Map<string, ArtifactShareRecord>();
  const shareKey = (artifactId: string, provider: string) => `${artifactId}\0${provider}`;

  const host: ArtifactsHostClient = {
    request: (async (method: string, rawParams: unknown) => {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      if (method === ARTIFACTS_GET_METHOD) {
        const art = artifacts[String(params.artifactId)];
        if (!art) throw new Error("not found");
        const fileEntries = Object.entries(art.files).map(([path, f]) => ({
          path,
          sha256: sha256Hex(f.content),
          mediaType: f.mediaType,
          byteLength: Buffer.byteLength(f.content),
        }));
        const totalBytes = fileEntries.reduce((sum, f) => sum + f.byteLength, 0);
        const detail: ArtifactDetail = {
          artifact: {
            id: String(params.artifactId),
            kind: art.kind,
            title: art.title,
            excerpt: art.title,
            entryPath: art.entryPath,
            projectPath: null,
            originThreadId: null,
            originRoomId: null,
            sourceUiCardId: null,
            workspaceSyncPath: null,
            headVersion: art.version,
            fileCount: fileEntries.length,
            totalBytes,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
          version: {
            version: typeof params.version === "number" ? params.version : art.version,
            authorKind: "agent",
            authorId: null,
            note: null,
            restoredFromVersion: null,
            fileCount: fileEntries.length,
            totalBytes,
            createdAt: NOW_ISO,
          },
          files: fileEntries,
        };
        return detail;
      }

      if (method === ARTIFACTS_GET_MANIFEST_METHOD) {
        const art = artifacts[String(params.artifactId)];
        if (!art) throw new Error("not found");
        const fileEntries = Object.entries(art.files).map(([path, f]) => ({
          path,
          sha256: sha256Hex(f.content),
          mediaType: f.mediaType,
          byteLength: Buffer.byteLength(f.content),
        }));
        const manifest: ArtifactManifest = {
          artifactId: String(params.artifactId),
          version: typeof params.version === "number" ? params.version : art.version,
          entryPath: art.entryPath,
          files: fileEntries,
          totalBytes: fileEntries.reduce((sum, f) => sum + f.byteLength, 0),
        };
        return manifest;
      }

      if (method === ARTIFACTS_READ_FILE_METHOD) {
        const art = artifacts[String(params.artifactId)];
        if (!art) throw new Error("not found");
        const relPath = typeof params.path === "string" ? params.path : art.entryPath;
        const file = art.files[relPath];
        if (!file) throw new Error(`missing file ${relPath}`);
        const buf = Buffer.from(file.content, "utf8");
        const encoding = params.encoding === "base64" ? "base64" : "utf8";
        return {
          artifactId: String(params.artifactId),
          version: typeof params.version === "number" ? params.version : art.version,
          path: relPath,
          sha256: sha256Hex(buf),
          mediaType: file.mediaType,
          byteLength: buf.byteLength,
          encoding,
          content: encoding === "base64" ? buf.toString("base64") : file.content,
          truncated: false,
        };
      }

      if (method === ARTIFACTS_SHARES_LIST_METHOD) {
        const result = [...shares.values()].filter((s) => {
          if (params.artifactId && s.artifactId !== params.artifactId) return false;
          if (params.provider && s.provider !== params.provider) return false;
          return true;
        });
        return { shares: result };
      }

      if (method === ARTIFACTS_SHARES_UPSERT_METHOD) {
        const share = params.share as ArtifactShareRecord;
        shares.set(shareKey(share.artifactId, share.provider), share);
        return { share };
      }

      if (method === ARTIFACTS_SHARES_REMOVE_METHOD) {
        shares.delete(shareKey(String(params.artifactId), String(params.provider)));
        return { removed: true };
      }

      throw new Error(`Unexpected host method: ${method}`);
    }) as ArtifactsHostClient["request"],
  };

  return { host, shares };
}

describe("WebArtifactsSharing dual-channel public sharing", () => {
  it("rejects all 11 share RPC methods with SHARE_DISABLED when unauthenticated (--no-auth)", async () => {
    const tmp = makeTempDataDir();
    try {
      const { host } = createMockHost({});
      const events = { emit: () => undefined };
      const rpc = new RpcRegistry();
      const sharing = createWebArtifactsSharing({ host, events, data: tmp.data });
      sharing.register(rpc);

      for (const method of ARTIFACTS_WEB_SHARE_RPC_METHODS) {
        assert.equal(rpc.has(method), true, `missing handler for ${method}`);
        const res = await rpc.dispatch(method, { args: {} }, undefined);
        assert.equal(res.ok, false, `expected ${method} to fail without auth`);
        if (!res.ok) {
          assert.equal(res.error.code, ARTIFACT_ERROR_CODES.SHARE_DISABLED);
        }
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("persists Cloudflare credentials at 0600 and never leaks plaintext tokens in RPC responses", async () => {
    const tmp = makeTempDataDir();
    try {
      const { host } = createMockHost({});
      const events = { emit: () => undefined };
      const rpc = new RpcRegistry();
      const sharing = createWebArtifactsSharing({ host, events, data: tmp.data });
      sharing.register(rpc);

      const auth = makeFakeAuth();
      const secretToken = "cf_live_super_secret_token_9876543210";
      const secretAccount = "acct_0123456789abcdef0123456789";

      const setRes = await rpc.dispatch(
        ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
        {
          args: {
            provider: "cloudflare_byo",
            accountId: secretAccount,
            apiToken: secretToken,
            subdomain: "my-team.workers.dev",
          },
        },
        auth,
      );
      assert.equal(setRes.ok, true);
      const serializedSet = JSON.stringify(setRes);
      assert.equal(serializedSet.includes(secretToken), false);
      assert.equal(serializedSet.includes(secretAccount), false);
      if (setRes.ok) {
        const summary = setRes.value as {
          configured: boolean;
          accountIdMasked: string;
          tokenMasked: string;
          subdomain: string;
        };
        assert.equal(summary.configured, true);
        assert.equal(summary.subdomain, "my-team");
        assert.equal(summary.tokenMasked, "cf_l…3210");
        assert.equal(summary.accountIdMasked, "acct…6789");
      }

      if (process.platform !== "win32") {
        const mode = statSync(tmp.data.path(ARTIFACT_SHARING_PROVIDER_FILENAME)).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const getRes = await rpc.dispatch(
        ARTIFACTS_SHARE_PROVIDER_CONFIG_GET_METHOD,
        { args: {} },
        auth,
      );
      assert.equal(getRes.ok, true);
      assert.equal(JSON.stringify(getRes).includes(secretToken), false);

      const statusRes = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(statusRes.ok, true);
      assert.equal(JSON.stringify(statusRes).includes(secretToken), false);
      if (statusRes.ok) {
        const status = statusRes.value as ArtifactShareStatusResult;
        assert.equal(status.cloudflareConfigured, true);
        assert.equal(status.cloudflareConfig.tokenMasked, "cf_l…3210");
      }

      const clearRes = await rpc.dispatch(
        ARTIFACTS_SHARE_PROVIDER_CONFIG_CLEAR_METHOD,
        { args: {} },
        auth,
      );
      assert.equal(clearRes.ok, true);
      if (clearRes.ok) {
        const summary = clearRes.value as { configured: boolean; tokenMasked: string | null };
        assert.equal(summary.configured, false);
        assert.equal(summary.tokenMasked, null);
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("executes official channel publish, in-place update with code reset, and revoke via AccountClient.requestShareToken", async () => {
    const tmp = makeTempDataDir();
    const shareTokenRequests: string[] = [];
    const officialRequests: Array<{ method: string; url: string; auth: string; body: unknown }> =
      [];
    let currentRevision = 0;

    // Mock Account service (/v1/auth/refresh + /v1/share-token) & Official Share Worker (/v1/shares)
    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const rawBody = await readBodyBuffer(req);
      const parsedBody = rawBody.length > 0 ? JSON.parse(rawBody.toString("utf8")) : {};

      if (req.method === "POST" && url === "/v1/auth/refresh") {
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({ sub: "usr_alice", iat: nowSec, exp: nowSec + 900 }),
          refreshToken: "rt-refreshed-1",
          user: {
            id: "usr_alice",
            displayName: "Alice",
            email: "alice@example.test",
            avatarUrl: null,
            tier: "free",
            providers: ["github"],
          },
        });
        return;
      }

      if (req.method === "POST" && url === "/v1/share-token") {
        shareTokenRequests.push(req.headers.authorization ?? "");
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          ok: true,
          shareToken: makeFakeJwt({
            iss: "https://account.chost.dev",
            aud: "codexhost-artifacts-share",
            sub: "usr_alice",
            iat: nowSec,
            exp: nowSec + 900,
          }),
          expiresAt: (nowSec + 900) * 1000,
        });
        return;
      }

      if (url === "/v1/shares" && req.method === "POST") {
        currentRevision = 1;
        officialRequests.push({
          method: "POST",
          url,
          auth: req.headers.authorization ?? "",
          body: parsedBody,
        });
        sendJson(res, 201, {
          ok: true,
          slug: "abc234def5",
          shareUrl: "https://abc234def5.chost.page/",
          revision: currentRevision,
          accessMode: parsedBody.accessMode,
          expiresAt: "2027-01-03T10:00:00.000Z",
          ...(parsedBody.accessMode === "code" ? { accessCode: "A3K7M9P2" } : {}),
        });
        return;
      }

      if (url === "/v1/shares/abc234def5" && req.method === "PUT") {
        currentRevision += 1;
        officialRequests.push({
          method: "PUT",
          url,
          auth: req.headers.authorization ?? "",
          body: parsedBody,
        });
        sendJson(res, 200, {
          ok: true,
          slug: "abc234def5",
          shareUrl: "https://abc234def5.chost.page/",
          revision: currentRevision,
          accessMode: parsedBody.accessMode ?? "code",
          expiresAt: "2027-01-26T10:00:00.000Z",
          ...(parsedBody.resetAccessCode ? { accessCode: "Z8W4N6Q5" } : {}),
        });
        return;
      }

      if (url === "/v1/shares/abc234def5" && req.method === "DELETE") {
        officialRequests.push({
          method: "DELETE",
          url,
          auth: req.headers.authorization ?? "",
          body: null,
        });
        sendJson(res, 200, { ok: true, slug: "abc234def5", revoked: true });
        return;
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    try {
      // Seed signed-in AccountClient session
      const sessionStore = new AccountSessionStore(tmp.data);
      sessionStore.save({
        version: 1,
        serviceUrl: baseUrl,
        refreshToken: "rt-initial-1",
        user: {
          id: "usr_alice",
          displayName: "Alice",
          email: "alice@example.test",
          avatarUrl: null,
          tier: "free",
          providers: ["github"],
        },
        syncConfig: {
          enabled: false,
          backend: "official",
          domains: { preferences: true, roles: true, skills: false },
        },
      });
      const accountClient = new AccountClient({ data: tmp.data, serviceUrl: baseUrl });

      const artifacts: Record<string, MockArtifactEntry> = {
        [ARTIFACT_DOC_ID]: {
          kind: "document",
          title: "Release Notes",
          version: 1,
          entryPath: "doc.md",
          files: {
            "doc.md": { mediaType: "text/markdown", content: "# Release v1\n\nHello **world**!" },
          },
        },
      };
      const { host, shares } = createMockHost(artifacts);
      const emitted: Array<{ event: string; payload: unknown }> = [];
      const rpc = new RpcRegistry();
      const sharing = createWebArtifactsSharing({
        host,
        events: { emit: (event, payload) => emitted.push({ event, payload }) },
        data: tmp.data,
        accountClient,
        officialApiUrl: baseUrl,
      });
      sharing.register(rpc);
      const auth = makeFakeAuth();

      // 1. Publish code-protected official share
      const pubRes = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            provider: "official",
            accessMode: "code",
            ttlDays: 7,
          },
        },
        auth,
      );
      assert.equal(pubRes.ok, true);
      if (!pubRes.ok) throw new Error("unexpected failure");
      const published = pubRes.value as ArtifactSharePublishResult;
      assert.equal(published.share.remoteRef, "abc234def5");
      assert.equal(published.share.shareUrl, "https://abc234def5.chost.page/");
      assert.equal(published.share.accessMode, "code");
      assert.equal(published.share.revision, 1);
      assert.equal(published.accessCode, "A3K7M9P2");
      assert.equal(shares.size, 1);
      assert.equal(shareTokenRequests.length, 1);

      // Verify document markdown was compiled to clean no-script offline index.html
      const postedBody = officialRequests[0]!.body as {
        files: Array<{ path: string; content: string }>;
      };
      assert.equal(postedBody.files.length, 1);
      assert.equal(postedBody.files[0]!.path, "index.html");
      const html = Buffer.from(postedBody.files[0]!.content, "base64").toString("utf8");
      assert.ok(html.includes("<h1>Release v1</h1>"));
      assert.equal(html.includes("<script"), false);

      // 2. Update in-place to v2 with access code reset
      artifacts[ARTIFACT_DOC_ID]!.version = 2;
      artifacts[ARTIFACT_DOC_ID]!.files["doc.md"]!.content = "# Release v2\n\nUpdated!";
      const updRes = await rpc.dispatch(
        ARTIFACTS_SHARE_UPDATE_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            provider: "official",
            accessMode: "code",
            resetAccessCode: true,
            ttlDays: 30,
          },
        },
        auth,
      );
      assert.equal(updRes.ok, true);
      if (!updRes.ok) throw new Error("unexpected failure");
      const updated = updRes.value as ArtifactSharePublishResult;
      assert.equal(updated.share.remoteRef, "abc234def5");
      assert.equal(updated.share.shareUrl, "https://abc234def5.chost.page/");
      assert.equal(updated.share.publishedVersion, 2);
      assert.equal(updated.share.revision, 2);
      assert.equal(updated.accessCode, "Z8W4N6Q5");

      // 3. List shares
      const listRes = await rpc.dispatch(
        ARTIFACTS_SHARE_LIST_METHOD,
        { args: { artifactId: ARTIFACT_DOC_ID } },
        auth,
      );
      assert.equal(listRes.ok, true);
      if (listRes.ok) {
        assert.equal((listRes.value as { shares: ArtifactShareRecord[] }).shares.length, 1);
      }

      // 4. Revoke removes remote share & host ledger record
      const revRes = await rpc.dispatch(
        ARTIFACTS_SHARE_REVOKE_METHOD,
        { args: { artifactId: ARTIFACT_DOC_ID, provider: "official" } },
        auth,
      );
      assert.equal(revRes.ok, true);
      assert.equal(shares.size, 0);
      assert.equal(officialRequests[2]!.method, "DELETE");
      assert.equal(emitted.filter((e) => e.event === ARTIFACTS_CHANGED_WEB_EVENT).length, 3);

      accountClient.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("executes Cloudflare BYO Direct Upload with /-prefixed keys, 32-char lowercase hex hashes, same-URL update, and V1 option guards", async () => {
    const tmp = makeTempDataDir();
    const cfAccountId = "cf_acct_1234567890abcdef";
    const cfApiToken = "cf_token_secret_abcdef0123456789";

    const recordedManifests: Array<Record<string, { hash: string; size: number }>> = [];
    const deployedScripts: string[] = [];
    const deletedScripts: string[] = [];
    let subdomainLookups = 0;
    let uploadedAssetBuckets = 0;

    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const bodyBuf = await readBodyBuffer(req);

      if (req.method === "GET" && url === `/accounts/${cfAccountId}/workers/subdomain`) {
        subdomainLookups += 1;
        sendJson(res, 200, { success: true, result: { subdomain: "alice-pages" } });
        return;
      }

      const sessionMatch = new RegExp(
        `^/accounts/${cfAccountId}/workers/scripts/([^/]+)/assets-upload-session$`,
      ).exec(url);
      if (req.method === "POST" && sessionMatch) {
        const parsed = JSON.parse(bodyBuf.toString("utf8")) as {
          manifest: Record<string, { hash: string; size: number }>;
        };
        recordedManifests.push(parsed.manifest);
        const allHashes = Object.values(parsed.manifest).map((entry) => entry.hash);
        sendJson(res, 200, {
          success: true,
          result: {
            jwt: "cf-upload-jwt-1",
            buckets: [allHashes],
          },
        });
        return;
      }

      if (
        req.method === "POST" &&
        url === `/accounts/${cfAccountId}/workers/assets/upload?base64=true`
      ) {
        assert.equal(req.headers.authorization, "Bearer cf-upload-jwt-1");
        uploadedAssetBuckets += 1;
        sendJson(res, 200, {
          success: true,
          result: { jwt: `cf-completion-jwt-${String(uploadedAssetBuckets)}` },
        });
        return;
      }

      const scriptMatch = new RegExp(`^/accounts/${cfAccountId}/workers/scripts/([^/]+)$`).exec(
        url,
      );
      if (req.method === "PUT" && scriptMatch) {
        const bodyText = bodyBuf.toString("utf8");
        assert.ok(bodyText.includes("cf-completion-jwt-"));
        deployedScripts.push(scriptMatch[1]!);
        sendJson(res, 200, { success: true, result: { id: scriptMatch[1] } });
        return;
      }
      if (req.method === "DELETE" && scriptMatch) {
        deletedScripts.push(scriptMatch[1]!);
        sendJson(res, 200, { success: true, result: null });
        return;
      }

      const enableMatch = new RegExp(
        `^/accounts/${cfAccountId}/workers/scripts/([^/]+)/subdomain$`,
      ).exec(url);
      if (req.method === "POST" && enableMatch) {
        sendJson(res, 200, { success: true, result: { enabled: true } });
        return;
      }

      sendJson(res, 404, {
        success: false,
        errors: [{ message: `unexpected ${req.method} ${url}` }],
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const cfApiBase = `http://127.0.0.1:${String(port)}`;

    try {
      const indexHtml = "<!doctype html><script src='/assets/app.js'></script>";
      const appJs = "console.log('hello');";
      const artifacts: Record<string, MockArtifactEntry> = {
        [ARTIFACT_WEB_ID]: {
          kind: "web",
          title: "Interactive Demo",
          version: 1,
          entryPath: "index.html",
          files: {
            "index.html": { mediaType: "text/html; charset=utf-8", content: indexHtml },
            "assets/app.js": { mediaType: "application/javascript", content: appJs },
            "assets/app.js.map": { mediaType: "application/json", content: "{}" },
            _headers: { mediaType: "text/plain", content: "/*\n  X-Test: 1" },
            "wrangler.toml": { mediaType: "text/plain", content: "name='evil'" },
          },
        },
      };
      const { host, shares } = createMockHost(artifacts);
      const rpc = new RpcRegistry();
      const sharing = createWebArtifactsSharing({
        host,
        events: { emit: () => undefined },
        data: tmp.data,
        cloudflareApiBaseUrl: cfApiBase,
      });
      sharing.register(rpc);
      const auth = makeFakeAuth();

      // Configure BYO credentials (without subdomain so first publish auto-discovers it)
      await rpc.dispatch(
        ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
        {
          args: {
            provider: "cloudflare_byo",
            accountId: cfAccountId,
            apiToken: cfApiToken,
          },
        },
        auth,
      );

      // V1 guard: code mode & ttlDays must throw SHARE_UNSUPPORTED_OPTION
      const codeRejected = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_WEB_ID,
            provider: "cloudflare_byo",
            accessMode: "code",
          },
        },
        auth,
      );
      assert.equal(codeRejected.ok, false);
      if (!codeRejected.ok) {
        assert.equal(codeRejected.error.code, ARTIFACT_ERROR_CODES.SHARE_UNSUPPORTED_OPTION);
      }

      const ttlRejected = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_WEB_ID,
            provider: "cloudflare_byo",
            accessMode: "public",
            ttlDays: 7,
          },
        },
        auth,
      );
      assert.equal(ttlRejected.ok, false);
      if (!ttlRejected.ok) {
        assert.equal(ttlRejected.error.code, ARTIFACT_ERROR_CODES.SHARE_UNSUPPORTED_OPTION);
      }

      // Publish via Cloudflare BYO
      const pubRes = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_WEB_ID,
            provider: "cloudflare_byo",
            accessMode: "public",
          },
        },
        auth,
      );
      assert.equal(pubRes.ok, true);
      if (!pubRes.ok) throw new Error("expected publish to succeed");
      const published = pubRes.value as ArtifactSharePublishResult;
      assert.match(published.share.remoteRef, /^chost-art-[2-9a-hjkmnp-z]{10}$/);
      assert.equal(
        published.share.shareUrl,
        `https://${published.share.remoteRef}.alice-pages.workers.dev/`,
      );
      assert.equal(subdomainLookups, 1);

      // Verify Direct Upload manifest contract:
      // 1. Excluded .map and deployment control files (_headers, wrangler.toml) are stripped
      // 2. Every key starts with `/`
      // 3. Every hash is strictly 32 lowercase hex chars matching sha256(base64 + ext).slice(0, 32)
      const manifest = recordedManifests[0]!;
      assert.deepEqual(Object.keys(manifest).sort(), ["/assets/app.js", "/index.html"]);
      for (const [key, entry] of Object.entries(manifest)) {
        assert.ok(key.startsWith("/"), `manifest key must start with /: ${key}`);
        assert.match(entry.hash, /^[0-9a-f]{32}$/, `hash must be 32 lowercase hex: ${entry.hash}`);
        assert.notEqual(entry.hash.length, 64);
      }
      assert.equal(
        manifest["/index.html"]!.hash,
        computeCloudflareAssetHash(Buffer.from(indexHtml, "utf8"), "index.html"),
      );
      assert.equal(
        manifest["/assets/app.js"]!.hash,
        computeCloudflareAssetHash(Buffer.from(appJs, "utf8"), "assets/app.js"),
      );

      // Update in-place preserves exact script name & workers.dev URL (and reuses cached subdomain)
      artifacts[ARTIFACT_WEB_ID]!.version = 2;
      artifacts[ARTIFACT_WEB_ID]!.files["index.html"]!.content = "<!doctype html><h1>v2</h1>";
      const updRes = await rpc.dispatch(
        ARTIFACTS_SHARE_UPDATE_METHOD,
        {
          args: {
            artifactId: ARTIFACT_WEB_ID,
            provider: "cloudflare_byo",
          },
        },
        auth,
      );
      assert.equal(updRes.ok, true);
      if (!updRes.ok) throw new Error("expected update to succeed");
      const updated = updRes.value as ArtifactSharePublishResult;
      assert.equal(updated.share.remoteRef, published.share.remoteRef);
      assert.equal(updated.share.shareUrl, published.share.shareUrl);
      assert.equal(updated.share.revision, 2);
      assert.equal(subdomainLookups, 1); // Subdomain persisted from first publish!
      assert.equal(deployedScripts.length, 2);
      assert.equal(deployedScripts[0], deployedScripts[1]);

      // Revoke deletes the Worker script and clears host ledger
      const revRes = await rpc.dispatch(
        ARTIFACTS_SHARE_REVOKE_METHOD,
        { args: { artifactId: ARTIFACT_WEB_ID, provider: "cloudflare_byo" } },
        auth,
      );
      assert.equal(revRes.ok, true);
      assert.deepEqual(deletedScripts, [published.share.remoteRef]);
      assert.equal(shares.size, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("wires officialProfile, subdomainClaim, subdomainRelease, customSubdomain/customPath publish forwarding, and 409/429 error details", async () => {
    const tmp = makeTempDataDir();
    let failProfile = false;
    const claimedSubdomains: string[] = [];
    const publishBodies: Array<Record<string, unknown>> = [];

    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const rawBody = await readBodyBuffer(req);
      const parsedBody =
        rawBody.length > 0 ? (JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>) : {};

      if (req.method === "POST" && url === "/v1/auth/refresh") {
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({ sub: "usr_alice", iat: nowSec, exp: nowSec + 900 }),
          refreshToken: "rt-refreshed-2",
          user: {
            id: "usr_alice",
            displayName: "Alice",
            email: "alice@example.test",
            avatarUrl: null,
            tier: "free",
            providers: ["github"],
          },
        });
        return;
      }

      if (req.method === "POST" && url === "/v1/share-token") {
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          ok: true,
          shareToken: makeFakeJwt({
            iss: "https://account.chost.dev",
            aud: "codexhost-artifacts-share",
            sub: "usr_alice",
            iat: nowSec,
            exp: nowSec + 900,
          }),
          expiresAt: (nowSec + 900) * 1000,
        });
        return;
      }

      if (req.method === "GET" && url === "/v1/profile") {
        if (failProfile) {
          sendJson(res, 500, { ok: false, error: "internal_error" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          subdomains: [...claimedSubdomains],
          maxSubdomains: 3,
          activeShares: 1,
          maxShares: 50,
          usedBytes: 4096,
          quotaBytes: 104_857_600,
          baseDomain: "chost.page",
        });
        return;
      }

      if (req.method === "POST" && url === "/v1/subdomains") {
        const sub = String(parsedBody.subdomain ?? "");
        if (sub === "taken-name") {
          sendJson(res, 409, { ok: false, error: "subdomain_taken" });
          return;
        }
        if (sub === "quota-hit") {
          sendJson(res, 429, { ok: false, error: "too_many_subdomains" });
          return;
        }
        if (!claimedSubdomains.includes(sub)) claimedSubdomains.push(sub);
        sendJson(res, 201, { ok: true, subdomain: sub, subdomains: [...claimedSubdomains] });
        return;
      }

      if (req.method === "DELETE" && url.startsWith("/v1/subdomains/")) {
        const sub = decodeURIComponent(url.slice("/v1/subdomains/".length));
        if (sub === "busy-sub") {
          sendJson(res, 409, { ok: false, error: "subdomain_in_use" });
          return;
        }
        const idx = claimedSubdomains.indexOf(sub);
        if (idx >= 0) claimedSubdomains.splice(idx, 1);
        sendJson(res, 200, { ok: true, subdomain: sub, subdomains: [...claimedSubdomains] });
        return;
      }

      if (req.method === "POST" && url === "/v1/shares") {
        publishBodies.push(parsedBody);
        if (parsedBody.customPath === "conflict-path") {
          sendJson(res, 409, { ok: false, error: "custom_path_taken" });
          return;
        }
        const customSubdomain =
          typeof parsedBody.customSubdomain === "string" ? parsedBody.customSubdomain : null;
        const customPath = typeof parsedBody.customPath === "string" ? parsedBody.customPath : "";
        const shareUrl = customSubdomain
          ? customPath
            ? `https://${customSubdomain}.chost.page/${customPath}/`
            : `https://${customSubdomain}.chost.page/`
          : "https://xyz234def5.chost.page/";
        sendJson(res, 201, {
          ok: true,
          slug: "xyz234def5",
          shareUrl,
          customSubdomain,
          customPath: customSubdomain ? customPath : null,
          revision: 1,
          accessMode: parsedBody.accessMode ?? "public",
          expiresAt: "2027-01-26T10:00:00.000Z",
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    try {
      const sessionStore = new AccountSessionStore(tmp.data);
      sessionStore.save({
        version: 1,
        serviceUrl: baseUrl,
        refreshToken: "rt-initial-2",
        user: {
          id: "usr_alice",
          displayName: "Alice",
          email: "alice@example.test",
          avatarUrl: null,
          tier: "free",
          providers: ["github"],
        },
        syncConfig: {
          enabled: false,
          backend: "official",
          domains: { preferences: true, roles: true, skills: false },
        },
      });
      const accountClient = new AccountClient({ data: tmp.data, serviceUrl: baseUrl });

      const artifacts: Record<string, MockArtifactEntry> = {
        [ARTIFACT_DOC_ID]: {
          kind: "document",
          title: "Quota Calculator",
          version: 1,
          entryPath: "doc.md",
          files: { "doc.md": { mediaType: "text/markdown", content: "# Calc" } },
        },
      };
      const { host } = createMockHost(artifacts);
      const rpc = new RpcRegistry();
      const sharing = createWebArtifactsSharing({
        host,
        events: { emit: () => undefined },
        data: tmp.data,
        accountClient,
        officialApiUrl: baseUrl,
      });
      sharing.register(rpc);
      const auth = makeFakeAuth();

      // 1. Claim subdomain
      const claimRes = await rpc.dispatch(
        ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
        { args: { subdomain: "ChongWen" } },
        auth,
      );
      assert.equal(claimRes.ok, true);
      if (claimRes.ok) {
        assert.deepEqual(claimRes.value, { subdomain: "chongwen", subdomains: ["chongwen"] });
      }

      // 2. Cold-start status gracefully degrades officialProfile to null on worker failure
      failProfile = true;
      const degradedStatusRes = await rpc.dispatch(
        ARTIFACTS_SHARE_STATUS_METHOD,
        { args: {} },
        auth,
      );
      assert.equal(degradedStatusRes.ok, true);
      if (degradedStatusRes.ok) {
        const status = degradedStatusRes.value as ArtifactShareStatusResult;
        assert.equal(status.officialLoggedIn, true);
        assert.equal(status.officialProfile, null);
      }
      failProfile = false;

      // 3. Official profile RPC & status RPC include officialProfile
      const profileRes = await rpc.dispatch(
        ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD,
        { args: {} },
        auth,
      );
      assert.equal(profileRes.ok, true);
      if (profileRes.ok) {
        const profile = profileRes.value as ArtifactShareOfficialProfile;
        assert.deepEqual(profile.subdomains, ["chongwen"]);
        assert.equal(profile.maxSubdomains, 3);
        assert.equal(profile.baseDomain, "chost.page");
      }

      const statusRes = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(statusRes.ok, true);
      if (statusRes.ok) {
        const status = statusRes.value as ArtifactShareStatusResult;
        assert.equal(status.officialLoggedIn, true);
        assert.deepEqual(status.officialProfile?.subdomains, ["chongwen"]);
      }

      // 4. 409 subdomain_taken, 429 too_many_subdomains, 409 subdomain_in_use map details.reason
      const takenRes = await rpc.dispatch(
        ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
        { args: { subdomain: "taken-name" } },
        auth,
      );
      assert.equal(takenRes.ok, false);
      if (!takenRes.ok) {
        assert.equal(takenRes.error.code, ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR);
        assert.equal(takenRes.error.details?.reason, "subdomain_taken");
        assert.equal(takenRes.error.details?.status, 409);
      }

      const limitRes = await rpc.dispatch(
        ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
        { args: { subdomain: "quota-hit" } },
        auth,
      );
      assert.equal(limitRes.ok, false);
      if (!limitRes.ok) {
        assert.equal(limitRes.error.code, ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR);
        assert.equal(limitRes.error.details?.reason, "too_many_subdomains");
        assert.equal(limitRes.error.details?.status, 429);
      }

      const inUseRes = await rpc.dispatch(
        ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
        { args: { subdomain: "busy-sub" } },
        auth,
      );
      assert.equal(inUseRes.ok, false);
      if (!inUseRes.ok) {
        assert.equal(inUseRes.error.code, ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR);
        assert.equal(inUseRes.error.details?.reason, "subdomain_in_use");
        assert.equal(inUseRes.error.details?.status, 409);
      }

      // 5. Publish forwards customSubdomain/customPath and maps 409 custom_path_taken
      const conflictPub = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            provider: "official",
            customSubdomain: "chongwen",
            customPath: "/conflict-path/",
          },
        },
        auth,
      );
      assert.equal(conflictPub.ok, false);
      if (!conflictPub.ok) {
        assert.equal(conflictPub.error.code, ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR);
        assert.equal(conflictPub.error.details?.reason, "custom_path_taken");
        assert.equal(conflictPub.error.details?.status, 409);
      }

      const okPub = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            provider: "official",
            customSubdomain: "ChongWen",
            customPath: "/Quota-Calc/",
          },
        },
        auth,
      );
      assert.equal(okPub.ok, true);
      if (okPub.ok) {
        const result = okPub.value as ArtifactSharePublishResult;
        assert.equal(result.share.shareUrl, "https://chongwen.chost.page/quota-calc/");
      }
      assert.equal(publishBodies.at(-1)?.customSubdomain, "chongwen");
      assert.equal(publishBodies.at(-1)?.customPath, "quota-calc");

      // 6. Cloudflare BYO rejects customSubdomain / customPath
      const cfCustomRejected = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            provider: "cloudflare_byo",
            customSubdomain: "chongwen",
          },
        },
        auth,
      );
      assert.equal(cfCustomRejected.ok, false);
      if (!cfCustomRejected.ok) {
        assert.equal(cfCustomRejected.error.code, ARTIFACT_ERROR_CODES.SHARE_UNSUPPORTED_OPTION);
      }

      // 7. Release subdomain succeeds
      const releaseRes = await rpc.dispatch(
        ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
        { args: { subdomain: "chongwen" } },
        auth,
      );
      assert.equal(releaseRes.ok, true);
      if (releaseRes.ok) {
        assert.deepEqual(releaseRes.value, { subdomain: "chongwen", subdomains: [] });
      }

      accountClient.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("compiles TSX and inline-JSX web artifacts and redirects nested HTML entries when packing share bundles", async () => {
    const mockRuntime = Buffer.from("/* mock-react-runtime */", "utf8");

    // 1. App.tsx entry with modern TS/JSX syntax, re-exports, and JSON compiles to runnable index.html + artifact-react-runtime.js
    const { host: tsxHost } = createMockHost({
      [ARTIFACT_WEB_ID]: {
        kind: "web",
        title: "TSX App",
        version: 1,
        entryPath: "App.tsx",
        files: {
          "data.json": {
            mediaType: "application/json",
            content: JSON.stringify({ label: "ShareMetrics" }),
          },
          "utils.ts": {
            mediaType: "text/typescript",
            content: `export const ITEMS = [1, 2, 3] as const satisfies readonly number[];\nexport function sum(xs: readonly number[]): number { let total = 0\n for (const x of xs) total += x\n return total; }`,
          },
          "barrel.ts": {
            mediaType: "text/typescript",
            content: `export * from "./utils";`,
          },
          "App.tsx": {
            mediaType: "text/tsx",
            content: `import React, { useState } from "react";\nimport data from "./data.json";\nimport { ITEMS, sum } from "./barrel";\nexport default function App() { const [cfg] = useState<Record<string, number>>({ total: sum(ITEMS) })\n const keys: string[] = [];\n for (let k in cfg) keys.push(k);\n return <div>{data.label}:{cfg.total}:{keys.join(",")}</div>; }`,
          },
        },
      },
    });
    const tsxBundle = await packArtifactForShare(tsxHost, {
      artifactId: ARTIFACT_WEB_ID,
      reactRuntimeBytes: mockRuntime,
    });
    assert.deepEqual(tsxBundle.files.map((f) => f.path).sort(), [
      "artifact-react-runtime.js",
      "data.json",
      "index.html",
    ]);
    const tsxHtml = tsxBundle.files.find((f) => f.path === "index.html")!.bytes.toString("utf8");
    assert.ok(tsxHtml.includes("./artifact-react-runtime.js"));
    assert.ok(tsxHtml.includes('require("react/jsx-runtime")'));
    assert.ok(tsxHtml.includes("__module.exports = "));
    assert.ok(tsxHtml.includes("for (const x of xs)"));
    assert.ok(tsxHtml.includes("for (let k in cfg)"));
    assert.equal(tsxHtml.includes(": number"), false);
    assert.equal(tsxHtml.includes("satisfies"), false);

    // 2. Nested HTML entry pages/main.html generates root redirect index.html preserving pages/ base URL
    const { host: nestedHost } = createMockHost({
      [ARTIFACT_WEB_ID]: {
        kind: "web",
        title: "Nested Web",
        version: 1,
        entryPath: "pages/main.html",
        files: {
          "pages/main.html": {
            mediaType: "text/html",
            content: '<!doctype html><html><body><script src="./app.js"></script></body></html>',
          },
          "pages/app.js": {
            mediaType: "application/javascript",
            content: "console.log('ok');",
          },
        },
      },
    });
    const nestedBundle = await packArtifactForShare(nestedHost, { artifactId: ARTIFACT_WEB_ID });
    const rootIndex = nestedBundle.files
      .find((f) => f.path === "index.html")!
      .bytes.toString("utf8");
    assert.ok(rootIndex.includes("./pages/main.html"));
    assert.equal(rootIndex.includes("./app.js"), false);
  });

  it("compensates remote publish on Host upsert failure and blocks revoke under a mismatched account", async () => {
    const tmp = makeTempDataDir();
    const deletedRefs: string[] = [];
    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "POST" && url === "/v1/auth/refresh") {
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({ sub: "usr_bob", iat: nowSec, exp: nowSec + 900 }),
          refreshToken: "rt-bob",
          user: {
            id: "usr_bob",
            displayName: "Bob",
            email: "bob@example.test",
            avatarUrl: null,
            tier: "free",
            providers: ["github"],
          },
        });
        return;
      }
      if (req.method === "POST" && url === "/v1/share-token") {
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          ok: true,
          shareToken: makeFakeJwt({
            iss: "https://account.chost.dev",
            aud: "codexhost-artifacts-share",
            sub: "usr_bob",
            iat: nowSec,
            exp: nowSec + 900,
          }),
          expiresAt: (nowSec + 900) * 1000,
        });
        return;
      }
      if (req.method === "POST" && url === "/v1/shares") {
        sendJson(res, 201, {
          ok: true,
          slug: "orphan1234",
          shareUrl: "https://orphan1234.chost.page/",
          revision: 1,
          accessMode: "public",
          expiresAt: "2026-07-01T00:00:00.000Z",
        });
        return;
      }
      if (req.method === "DELETE" && url.startsWith("/v1/shares/")) {
        deletedRefs.push(url.slice("/v1/shares/".length));
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    try {
      const sessionStore = new AccountSessionStore(tmp.data);
      sessionStore.save({
        version: 1,
        serviceUrl: baseUrl,
        refreshToken: "rt-bob",
        user: {
          id: "usr_bob",
          displayName: "Bob",
          email: "bob@example.test",
          avatarUrl: null,
          tier: "free",
          providers: ["github"],
        },
        syncConfig: {
          enabled: false,
          backend: "official",
          domains: { preferences: true, roles: true, skills: false },
        },
      });
      const accountClient = new AccountClient({ data: tmp.data, serviceUrl: baseUrl });
      const rpc = new RpcRegistry();
      const { host: baseHost, shares } = createMockHost({
        [ARTIFACT_DOC_ID]: {
          kind: "document",
          title: "Doc",
          version: 1,
          entryPath: "doc.md",
          files: { "doc.md": { mediaType: "text/markdown", content: "# hi\n" } },
        },
      });
      let failUpsert = true;
      let removeCalls = 0;
      const host = {
        request: (async (method: string, params: Record<string, unknown>) => {
          if (method === ARTIFACTS_SHARES_UPSERT_METHOD && failUpsert) {
            throw new Error("host disconnected");
          }
          if (method === ARTIFACTS_SHARES_REMOVE_METHOD) {
            removeCalls += 1;
          }
          return baseHost.request(method, params);
        }) as ArtifactsHostClient["request"],
      };

      const sharing = createWebArtifactsSharing({
        host,
        events: { emit: () => {} },
        data: tmp.data,
        accountClient,
        officialApiUrl: baseUrl,
      });
      sharing.register(rpc);
      const auth: RequestAuth = { userId: "u1", sessionId: "s1", source: "local" };

      // 1. Initial publish fails host upsert -> compensating DELETE revokes orphan1234
      const pubRes = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        { args: { artifactId: ARTIFACT_DOC_ID, provider: "official" } },
        auth,
      );
      assert.equal(pubRes.ok, false);
      assert.deepEqual(deletedRefs, ["orphan1234"]);

      // 2. Revoking a share owned by usr_alice while signed in as usr_bob fails and preserves local ledger
      failUpsert = false;
      shares.set(`${ARTIFACT_DOC_ID}:official`, {
        artifactId: ARTIFACT_DOC_ID,
        provider: "official",
        remoteRef: "alice_share_1",
        shareUrl: "https://alice_share_1.chost.page/",
        accountId: "usr_alice",
        titleSnapshot: "Doc",
        publishedVersion: 1,
        revision: 1,
        accessMode: "public",
        expiresAt: null,
        publishedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      });
      const revRes = await rpc.dispatch(
        ARTIFACTS_SHARE_REVOKE_METHOD,
        { args: { artifactId: ARTIFACT_DOC_ID, provider: "official" } },
        auth,
      );
      assert.equal(revRes.ok, false);
      if (!revRes.ok) {
        assert.equal(revRes.error.code, ARTIFACT_ERROR_CODES.SHARE_AUTH_REQUIRED);
      }
      assert.equal(removeCalls, 0);
      assert.deepEqual(deletedRefs, ["orphan1234"]);

      accountClient.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("validates and forwards custom accessCode on official publish/update and rejects accessCode on cloudflare_byo", async () => {
    const tmp = makeTempDataDir();
    const officialRequests: Array<{ method: string; url: string; body: Record<string, unknown> }> =
      [];

    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const rawBody = (await readBodyBuffer(req)).toString("utf8");
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (req.method === "POST" && url === "/v1/auth/refresh") {
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({ sub: "usr_alice", iat: nowSec, exp: nowSec + 900 }),
          refreshToken: "rt-alice-code",
          user: {
            id: "usr_alice",
            displayName: "Alice",
            email: "alice@example.test",
            avatarUrl: null,
            tier: "free",
            providers: ["github"],
          },
        });
        return;
      }
      if (req.method === "POST" && url === "/v1/share-token") {
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          ok: true,
          shareToken: makeFakeJwt({
            iss: "https://account.chost.dev",
            aud: "codexhost-artifacts-share",
            sub: "usr_alice",
            iat: nowSec,
            exp: nowSec + 900,
          }),
          expiresAt: (nowSec + 900) * 1000,
        });
        return;
      }
      if (req.method === "POST" && url === "/v1/shares") {
        officialRequests.push({ method: "POST", url, body: parsedBody });
        sendJson(res, 201, {
          ok: true,
          slug: "code1234ab",
          shareUrl: "https://code1234ab.chost.page/",
          revision: 1,
          accessMode: parsedBody.accessMode ?? "code",
          expiresAt: "2027-01-26T10:00:00.000Z",
          ...(typeof parsedBody.accessCode === "string"
            ? { accessCode: parsedBody.accessCode }
            : {}),
        });
        return;
      }
      if (req.method === "PUT" && url === "/v1/shares/code1234ab") {
        officialRequests.push({ method: "PUT", url, body: parsedBody });
        sendJson(res, 200, {
          ok: true,
          slug: "code1234ab",
          shareUrl: "https://code1234ab.chost.page/",
          revision: 1,
          accessMode: parsedBody.accessMode ?? "code",
          expiresAt: "2027-01-26T10:00:00.000Z",
          ...(typeof parsedBody.accessCode === "string"
            ? { accessCode: parsedBody.accessCode }
            : {}),
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    let accountClient: AccountClient | undefined;
    try {
      const sessionStore = new AccountSessionStore(tmp.data);
      sessionStore.save({
        version: 1,
        serviceUrl: baseUrl,
        refreshToken: "rt-alice-code",
        user: {
          id: "usr_alice",
          displayName: "Alice",
          email: "alice@example.test",
          avatarUrl: null,
          tier: "free",
          providers: ["github"],
        },
        syncConfig: {
          enabled: false,
          backend: "official",
          domains: { preferences: true, roles: true, skills: false },
        },
      });
      accountClient = new AccountClient({ data: tmp.data, serviceUrl: baseUrl });
      const { host } = createMockHost({
        [ARTIFACT_DOC_ID]: {
          kind: "document",
          title: "Protected Doc",
          version: 1,
          entryPath: "doc.md",
          files: { "doc.md": { mediaType: "text/markdown", content: "# Secret" } },
        },
      });
      const rpc = new RpcRegistry();
      const sharing = createWebArtifactsSharing({
        host,
        events: { emit: () => undefined },
        data: tmp.data,
        accountClient,
        officialApiUrl: baseUrl,
      });
      sharing.register(rpc);
      const auth = makeFakeAuth();

      // 1. Invalid accessCode fails locally before hitting worker
      const badPub = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            provider: "official",
            accessMode: "code",
            accessCode: "ab",
          },
        },
        auth,
      );
      assert.equal(badPub.ok, false);
      if (!badPub.ok) {
        assert.equal(badPub.error.code, ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR);
        assert.equal(badPub.error.details?.reason, "invalid_access_code");
      }
      assert.equal(officialRequests.length, 0);

      // 2. Cloudflare BYO rejects accessCode
      const cfBad = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            provider: "cloudflare_byo",
            accessCode: "k6sh",
          },
        },
        auth,
      );
      assert.equal(cfBad.ok, false);
      if (!cfBad.ok) {
        assert.equal(cfBad.error.code, ARTIFACT_ERROR_CODES.SHARE_UNSUPPORTED_OPTION);
      }

      // 3. Official publish normalizes and forwards custom accessCode
      const pubRes = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            version: 1,
            provider: "official",
            accessMode: "code",
            accessCode: " K6-SH ",
          },
        },
        auth,
      );
      assert.equal(pubRes.ok, true);
      if (pubRes.ok) {
        const val = pubRes.value as ArtifactSharePublishResult;
        assert.equal(val.accessCode, "k6sh");
      }
      assert.equal(officialRequests[0]?.body.accessCode, "k6sh");

      // 4. Online access update at same publishedVersion skips re-uploading files and forwards accessCode
      const updCodeRes = await rpc.dispatch(
        ARTIFACTS_SHARE_UPDATE_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            version: 1,
            provider: "official",
            accessMode: "code",
            accessCode: "M8PQ",
          },
        },
        auth,
      );
      assert.equal(updCodeRes.ok, true);
      if (updCodeRes.ok) {
        const val = updCodeRes.value as ArtifactSharePublishResult;
        assert.equal(val.accessCode, "m8pq");
      }
      assert.equal(officialRequests[1]?.method, "PUT");
      assert.equal(officialRequests[1]?.body.accessCode, "m8pq");
      assert.equal(officialRequests[1]?.body.files, undefined);

      // 5. Switch back to public at same publishedVersion
      const updPubRes = await rpc.dispatch(
        ARTIFACTS_SHARE_UPDATE_METHOD,
        {
          args: {
            artifactId: ARTIFACT_DOC_ID,
            version: 1,
            provider: "official",
            accessMode: "public",
          },
        },
        auth,
      );
      assert.equal(updPubRes.ok, true);
      if (updPubRes.ok) {
        const val = updPubRes.value as ArtifactSharePublishResult;
        assert.equal(val.share.accessMode, "public");
        assert.equal(val.accessCode, undefined);
      }
      assert.equal(officialRequests[2]?.body.accessMode, "public");
      assert.equal(officialRequests[2]?.body.accessCode, undefined);
    } finally {
      accountClient?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("caches officialProfile with 5-minute SWR, deduplicates background refresh, invalidates on mutations, and isolates accounts", async () => {
    const tmp = makeTempDataDir();
    let nowMs = 1_780_000_000_000;
    let profileFetchCount = 0;
    let activeUserId: string | null = "usr_alice";
    let activeUserEmail: string | null = "alice@example.test";
    let currentSubdomains = ["alice"];
    let currentActiveShares = 1;
    let releaseBackgroundProfile: (() => void) | null = null;
    let pauseNextProfileFetch = false;

    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const rawBody = (await readBodyBuffer(req)).toString("utf8");
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (req.method === "GET" && url === "/v1/profile") {
        profileFetchCount += 1;
        if (pauseNextProfileFetch) {
          pauseNextProfileFetch = false;
          await new Promise<void>((resolve) => {
            releaseBackgroundProfile = resolve;
          });
        }
        sendJson(res, 200, {
          ok: true,
          subdomains: [...currentSubdomains],
          maxSubdomains: 3,
          activeShares: currentActiveShares,
          maxShares: 50,
          usedBytes: 1024,
          quotaBytes: 100 * 1024 * 1024,
          baseDomain: "chost.page",
        });
        return;
      }
      if (req.method === "POST" && url === "/v1/subdomains") {
        const sub = String(parsedBody.subdomain);
        currentSubdomains = [...currentSubdomains, sub];
        sendJson(res, 201, { ok: true, subdomain: sub, subdomains: [...currentSubdomains] });
        return;
      }
      if (req.method === "DELETE" && url.startsWith("/v1/subdomains/")) {
        const sub = decodeURIComponent(url.slice("/v1/subdomains/".length));
        currentSubdomains = currentSubdomains.filter((s) => s !== sub);
        sendJson(res, 200, { ok: true, subdomain: sub, subdomains: [...currentSubdomains] });
        return;
      }
      if (req.method === "POST" && url === "/v1/shares") {
        currentActiveShares += 1;
        sendJson(res, 201, {
          ok: true,
          slug: "swrslug123",
          shareUrl: "https://alice.chost.page/doc/",
          revision: 1,
          accessMode: "public",
          expiresAt: "2027-01-26T10:00:00.000Z",
        });
        return;
      }
      if (req.method === "PUT" && url === "/v1/shares/swrslug123") {
        sendJson(res, 200, {
          ok: true,
          slug: "swrslug123",
          shareUrl: "https://alice.chost.page/doc/",
          revision: 1,
          accessMode: parsedBody.accessMode ?? "public",
          expiresAt: "2027-01-26T10:00:00.000Z",
        });
        return;
      }
      if (req.method === "DELETE" && url === "/v1/shares/swrslug123") {
        currentActiveShares = Math.max(0, currentActiveShares - 1);
        sendJson(res, 200, { ok: true, slug: "swrslug123", revoked: true });
        return;
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    try {
      const mockAccountClient: Pick<AccountClient, "status" | "requestShareToken"> = {
        status: () =>
          activeUserId !== null
            ? {
                state: "signed-in",
                serviceUrl: baseUrl,
                user: {
                  id: activeUserId,
                  displayName: activeUserId,
                  email: activeUserEmail,
                  avatarUrl: null,
                  tier: "free",
                  providers: ["github"],
                },
                syncConfig: {
                  enabled: false,
                  backend: "official",
                  domains: { preferences: true, roles: true, skills: false },
                },
                lastSyncAt: null,
                lastError: null,
              }
            : {
                state: "signed-out",
                serviceUrl: baseUrl,
                user: null,
                syncConfig: {
                  enabled: false,
                  backend: "official",
                  domains: { preferences: true, roles: true, skills: false },
                },
                lastSyncAt: null,
                lastError: null,
              },
        requestShareToken: async () => ({
          shareToken: makeFakeJwt({ sub: activeUserId ?? "anon" }),
          expiresAt: nowMs + 900_000,
        }),
      };

      const { host } = createMockHost({
        [ARTIFACT_DOC_ID]: {
          kind: "document",
          title: "SWR Doc",
          version: 1,
          entryPath: "doc.md",
          files: { "doc.md": { mediaType: "text/markdown", content: "# SWR" } },
        },
      });
      const rpc = new RpcRegistry();
      const sharing = createWebArtifactsSharing({
        host,
        events: { emit: () => undefined },
        data: tmp.data,
        accountClient: mockAccountClient,
        officialApiUrl: baseUrl,
        now: () => nowMs,
      });
      sharing.register(rpc);
      const auth = makeFakeAuth();

      // 1. Cold start fetches /v1/profile once and caches it
      const s1 = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(s1.ok, true);
      assert.equal(profileFetchCount, 1);
      if (s1.ok) {
        assert.equal((s1.value as ArtifactShareStatusResult).officialProfile?.activeShares, 1);
      }

      // 2. Subsequent call within 5 minutes hits fresh cache with 0 network requests
      nowMs += 60_000;
      currentActiveShares = 99;
      const s2 = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(s2.ok, true);
      assert.equal(profileFetchCount, 1);
      if (s2.ok) {
        assert.equal((s2.value as ArtifactShareStatusResult).officialProfile?.activeShares, 1);
      }

      // 3. After 5-minute TTL, SWR returns stale value immediately and dedupes background refresh
      nowMs += 5 * 60_000;
      pauseNextProfileFetch = true;
      const [stale1, stale2] = await Promise.all([
        rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth),
        rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth),
      ]);
      assert.equal(stale1.ok, true);
      assert.equal(stale2.ok, true);
      if (stale1.ok) {
        assert.equal((stale1.value as ArtifactShareStatusResult).officialProfile?.activeShares, 1);
      }
      // Wait a tick for the background fetch to reach the mock server gate
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(profileFetchCount, 2);
      releaseBackgroundProfile?.();
      await new Promise((r) => setTimeout(r, 20));

      // Next call sees refreshed cache without another fetch
      const afterSwr = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(afterSwr.ok, true);
      assert.equal(profileFetchCount, 2);
      if (afterSwr.ok) {
        assert.equal(
          (afterSwr.value as ArtifactShareStatusResult).officialProfile?.activeShares,
          99,
        );
      }

      // 4. handleOfficialProfile always fetches fresh and updates cache
      currentActiveShares = 5;
      const explicitProfile = await rpc.dispatch(
        ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD,
        { args: {} },
        auth,
      );
      assert.equal(explicitProfile.ok, true);
      assert.equal(profileFetchCount, 3);
      if (explicitProfile.ok) {
        assert.equal((explicitProfile.value as ArtifactShareOfficialProfile).activeShares, 5);
      }
      const afterExplicit = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(profileFetchCount, 3);
      if (afterExplicit.ok) {
        assert.equal(
          (afterExplicit.value as ArtifactShareStatusResult).officialProfile?.activeShares,
          5,
        );
      }

      // 5. Subdomain claim/release & publish/update/revoke invalidate cache
      assert.equal(
        (
          await rpc.dispatch(
            ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
            { args: { subdomain: "studio" } },
            auth,
          )
        ).ok,
        true,
      );
      const afterClaim = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(profileFetchCount, 4);
      if (afterClaim.ok) {
        assert.deepEqual(
          (afterClaim.value as ArtifactShareStatusResult).officialProfile?.subdomains,
          ["alice", "studio"],
        );
      }

      assert.equal(
        (
          await rpc.dispatch(
            ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
            { args: { subdomain: "studio" } },
            auth,
          )
        ).ok,
        true,
      );
      await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(profileFetchCount, 5);

      assert.equal(
        (
          await rpc.dispatch(
            ARTIFACTS_SHARE_PUBLISH_METHOD,
            { args: { artifactId: ARTIFACT_DOC_ID, version: 1, provider: "official" } },
            auth,
          )
        ).ok,
        true,
      );
      await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(profileFetchCount, 6);

      assert.equal(
        (
          await rpc.dispatch(
            ARTIFACTS_SHARE_UPDATE_METHOD,
            {
              args: {
                artifactId: ARTIFACT_DOC_ID,
                version: 1,
                provider: "official",
                accessMode: "public",
              },
            },
            auth,
          )
        ).ok,
        true,
      );
      await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(profileFetchCount, 7);

      assert.equal(
        (
          await rpc.dispatch(
            ARTIFACTS_SHARE_REVOKE_METHOD,
            { args: { artifactId: ARTIFACT_DOC_ID, provider: "official" } },
            auth,
          )
        ).ok,
        true,
      );
      await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(profileFetchCount, 8);

      // 6. Switching accountId invalidates cache and isolates accounts
      activeUserId = "usr_bob";
      activeUserEmail = "bob@example.test";
      currentSubdomains = ["bob"];
      const bobStatus = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(profileFetchCount, 9);
      if (bobStatus.ok) {
        assert.deepEqual(
          (bobStatus.value as ArtifactShareStatusResult).officialProfile?.subdomains,
          ["bob"],
        );
      }

      // 7. Signing out clears cache and returns null officialProfile
      activeUserId = null;
      activeUserEmail = null;
      const signedOutStatus = await rpc.dispatch(ARTIFACTS_SHARE_STATUS_METHOD, { args: {} }, auth);
      assert.equal(profileFetchCount, 9);
      if (signedOutStatus.ok) {
        assert.equal((signedOutStatus.value as ArtifactShareStatusResult).officialLoggedIn, false);
        assert.equal((signedOutStatus.value as ArtifactShareStatusResult).officialProfile, null);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });
});
