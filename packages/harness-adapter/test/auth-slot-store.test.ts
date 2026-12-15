import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import {
  createAuthSlotStore,
  readValidatedQrPngDataUrl,
  validateLoopbackCallbackUrl,
} from "../src/index.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

describe("AuthSlotStore", () => {
  it("preserves refreshed tokens via save-before-switch and swaps multi-file bundles atomically", async () => {
    const root = await makeTempDir("cx-auth-slots-");
    const liveDir = path.join(root, "live");
    const slotsRoot = path.join(root, "auth-slots");
    await mkdir(liveDir, { recursive: true });

    const store = createAuthSlotStore({
      harnessId: harnessIdSchema.parse("kimi-code"),
      authSlotsDir: slotsRoot,
    });

    await store.upsertSlot(
      {
        id: "slot-a",
        label: "Account A",
        authKind: "oauth",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      { setActive: true },
    );
    await store.writeSlotFiles("slot-a", {
      "credentials/oauth.json": JSON.stringify({ refreshToken: "old-a-refresh" }),
      "config.toml": "region = 'global'\n",
    });

    await store.upsertSlot({
      id: "slot-b",
      label: "Account B",
      authKind: "oauth",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await store.writeSlotFiles("slot-b", {
      "credentials/oauth.json": JSON.stringify({ refreshToken: "b-refresh" }),
      "config.toml": "region = 'mainland-cn'\n",
    });

    // Simulate the live CLI rotating slot A's refresh token before switching to slot B.
    let liveFiles: Record<string, Buffer> = {
      "credentials/oauth.json": Buffer.from(JSON.stringify({ refreshToken: "rotated-a-refresh" })),
      "config.toml": Buffer.from("region = 'global'\n"),
    };

    const switched = await store.saveBeforeSwitch({
      targetSlotId: "slot-b",
      captureCurrent: async () => liveFiles,
      saveSlotPayload: (slotId, files) => store.writeSlotFiles(slotId, files),
      loadSlotPayload: (slotId) => store.readSlotFiles(slotId),
      installTarget: async (files) => {
        liveFiles = files;
      },
    });

    expect(switched.changed).toBe(true);
    expect(switched.previousSlotId).toBe("slot-a");
    expect(switched.activeSlot.id).toBe("slot-b");
    expect(JSON.parse(liveFiles["credentials/oauth.json"]!.toString("utf8"))).toEqual({
      refreshToken: "b-refresh",
    });

    // Slot A saved back the rotated refresh token, not the stale original token.
    const savedA = await store.readSlotFiles("slot-a");
    expect(JSON.parse(savedA["credentials/oauth.json"]!.toString("utf8"))).toEqual({
      refreshToken: "rotated-a-refresh",
    });

    if (process.platform !== "win32") {
      const rootStat = await stat(store.rootDir);
      expect(rootStat.mode & 0o077).toBe(0);
      const indexStat = await stat(path.join(store.rootDir, "index.json"));
      expect(indexStat.mode & 0o077).toBe(0);
    }
  });

  it("aborts immediately without overwriting native credentials if captureCurrent throws", async () => {
    const root = await makeTempDir("cx-auth-abort-");
    const store = createAuthSlotStore({
      harnessId: harnessIdSchema.parse("claude-code"),
      authSlotsDir: path.join(root, "auth-slots"),
    });

    await store.upsertSlot(
      { id: "slot-a", label: "A", authKind: "oauth", updatedAt: "2026-01-01T00:00:00.000Z" },
      { setActive: true },
    );
    await store.upsertSlot({
      id: "slot-b",
      label: "B",
      authKind: "oauth",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await store.writeSlotJson("slot-b", { token: "b-token" });

    let liveCredential = "untouched-live-a";
    await expect(
      store.saveBeforeSwitch({
        targetSlotId: "slot-b",
        captureCurrent: async () => {
          throw new Error("Keychain is locked");
        },
        saveSlotPayload: async () => {
          throw new Error("must not save when capture fails");
        },
        loadSlotPayload: (slotId) => store.readSlotJson<{ token: string }>(slotId),
        installTarget: async (payload) => {
          liveCredential = payload.token;
        },
      }),
    ).rejects.toThrow("Keychain is locked");

    expect(liveCredential).toBe("untouched-live-a");
    expect((await store.readIndex()).activeSlotId).toBe("slot-a");
  });

  it("removes slot credential directory and index entry completely on deleteSlot", async () => {
    const root = await makeTempDir("cx-auth-del-");
    const store = createAuthSlotStore({
      harnessId: harnessIdSchema.parse("grok"),
      authSlotsDir: path.join(root, "auth-slots"),
    });

    await store.upsertSlot(
      { id: "slot-1", label: "One", authKind: "device", updatedAt: "2026-01-01T00:00:00.000Z" },
      { setActive: true },
    );
    await store.writeSlotFiles("slot-1", { "auth.json": '{"session":"secret"}' });

    const updated = await store.deleteSlot("slot-1");
    expect(updated.activeSlotId).toBeUndefined();
    expect(updated.slots).toEqual([]);
    await expect(store.readSlotFiles("slot-1")).rejects.toThrow();
    await expect(
      readFile(path.join(store.rootDir, "slots", "slot-1", "auth.json"), "utf8"),
    ).rejects.toThrow();
  });

  it("serializes concurrent operations per harnessId via withLock", async () => {
    const root = await makeTempDir("cx-auth-lock-");
    const slotsRoot = path.join(root, "auth-slots");
    const store1 = createAuthSlotStore({
      harnessId: harnessIdSchema.parse("grok"),
      authSlotsDir: slotsRoot,
    });
    const store2 = createAuthSlotStore({
      harnessId: harnessIdSchema.parse("grok"),
      authSlotsDir: slotsRoot,
    });

    const events: string[] = [];
    const first = store1.withLock(async () => {
      events.push("start-1");
      await new Promise((resolve) => setTimeout(resolve, 40));
      events.push("end-1");
    });
    const second = store2.withLock(async () => {
      events.push("start-2");
      events.push("end-2");
    });
    await Promise.all([first, second]);
    expect(events).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });

  it("supports the native codex harnessId for auth slot storage", async () => {
    const root = await makeTempDir("cx-auth-codex-");
    const slotsRoot = path.join(root, "auth-slots");
    const store = createAuthSlotStore({
      harnessId: harnessIdSchema.parse("codex"),
      authSlotsDir: slotsRoot,
    });

    expect(store.harnessId).toBe("codex");
    expect(store.rootDir).toBe(path.join(slotsRoot, "codex"));

    await store.upsertSlot(
      {
        id: "chatgpt-primary",
        label: "alice@example.com",
        email: "alice@example.com",
        plan: "pro",
        authKind: "chatgpt",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      { setActive: true },
    );
    await store.writeSlotFiles("chatgpt-primary", {
      "auth.json": '{"tokens":{"access_token":"tok"}}\n',
    });

    const index = await store.readIndex();
    expect(index.activeSlotId).toBe("chatgpt-primary");
    expect(index.slots).toHaveLength(1);
    const files = await store.readSlotFiles("chatgpt-primary");
    expect(files["auth.json"]?.toString("utf8")).toBe('{"tokens":{"access_token":"tok"}}\n');
  });

  it.each(["../escape", "/abs/path", "foo/bar", "Invalid_Upper", ".."])(
    "rejects unsafe harnessId %s in createAuthSlotStore",
    async (badHarnessId) => {
      const root = await makeTempDir("cx-auth-bad-id-");
      expect(() =>
        createAuthSlotStore({
          harnessId: harnessIdSchema.parse(badHarnessId),
          authSlotsDir: path.join(root, "auth-slots"),
        }),
      ).toThrow();
    },
  );
});

describe("validateLoopbackCallbackUrl", () => {
  const expected = "http://127.0.0.1:43210/oauth/callback";

  it("accepts matching loopback http callback URLs with query parameters and rewrites host to 127.0.0.1", () => {
    const parsed = validateLoopbackCallbackUrl(
      "http://localhost:43210/oauth/callback?code=abc123&state=xyz",
      expected,
    );
    expect(parsed.hostname).toBe("127.0.0.1");
    expect(parsed.searchParams.get("code")).toBe("abc123");
    expect(parsed.searchParams.get("state")).toBe("xyz");
  });

  it.each([
    ["non-http scheme", "https://127.0.0.1:43210/oauth/callback?code=1"],
    ["remote host SSRF", "http://169.254.169.254:43210/oauth/callback?code=1"],
    ["wrong loopback IP", "http://127.0.0.2:43210/oauth/callback?code=1"],
    ["wrong port", "http://127.0.0.1:9999/oauth/callback?code=1"],
    ["wrong pathname", "http://127.0.0.1:43210/admin?code=1"],
    ["path traversal", "http://127.0.0.1:43210/oauth/callback/../secret?code=1"],
    ["embedded credentials", "http://user:pass@127.0.0.1:43210/oauth/callback?code=1"],
  ])("rejects %s", (_label, candidate) => {
    expect(() => validateLoopbackCallbackUrl(candidate, expected)).toThrow();
  });
});

describe("readValidatedQrPngDataUrl", () => {
  it("reads a valid PNG inside an allowed root and returns a data URL", async () => {
    const allowedDir = await makeTempDir("cx-qr-ok-");
    const qrFile = path.join(allowedDir, "login.png");
    await writeFile(qrFile, VALID_PNG_BYTES);

    const dataUrl = await readValidatedQrPngDataUrl(qrFile, [allowedDir]);
    expect(dataUrl).toBe(`data:image/png;base64,${VALID_PNG_BYTES.toString("base64")}`);
  });

  it("rejects symlink traversal outside allowed roots, invalid magic headers, and oversized files", async () => {
    const allowedDir = await makeTempDir("cx-qr-allowed-");
    const outsideDir = await makeTempDir("cx-qr-outside-");

    const outsidePng = path.join(outsideDir, "secret.png");
    await writeFile(outsidePng, VALID_PNG_BYTES);
    const escapingLink = path.join(allowedDir, "escape.png");
    await symlink(outsidePng, escapingLink);

    const insidePng = path.join(allowedDir, "inside.png");
    await writeFile(insidePng, VALID_PNG_BYTES);
    const sameDirLink = path.join(allowedDir, "same-dir-link.png");
    await symlink(insidePng, sameDirLink);

    await expect(readValidatedQrPngDataUrl(escapingLink, [allowedDir])).rejects.toThrow(
      /regular file/iu,
    );
    await expect(readValidatedQrPngDataUrl(sameDirLink, [allowedDir])).rejects.toThrow(
      /regular file/iu,
    );
    await expect(readValidatedQrPngDataUrl(outsidePng, [allowedDir])).rejects.toThrow(
      /outside allowed directories/iu,
    );

    const fakePng = path.join(allowedDir, "fake.png");
    await writeFile(fakePng, Buffer.from("not-a-png-file-at-all"));
    await expect(readValidatedQrPngDataUrl(fakePng, [allowedDir])).rejects.toThrow(/PNG header/iu);

    const hugePng = path.join(allowedDir, "huge.png");
    await writeFile(hugePng, Buffer.concat([VALID_PNG_BYTES, Buffer.alloc(1024)]));
    await expect(readValidatedQrPngDataUrl(hugePng, [allowedDir], 64)).rejects.toThrow(
      /exceeds maximum size/iu,
    );
  });
});
