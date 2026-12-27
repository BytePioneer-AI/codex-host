import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_ANNOTATIONS_CLOSE,
  ARTIFACT_ANNOTATIONS_OPEN,
  ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
  ARTIFACTS_SHARE_PUBLISH_METHOD,
  ARTIFACTS_WORKSPACE_SYNC_METHOD,
  type ArtifactCommentRecord,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import { buildArtifactExportUrl } from "../src/client/artifacts/artifacts-api.ts";
import {
  publishArtifactShare,
  setShareProviderConfig,
  syncArtifactWorkspace,
} from "../src/client/artifacts/artifacts-api-extra.ts";
import { ArtifactCommentsStore } from "../src/client/artifacts/annotations/artifact-comments-store.ts";
import { stripDuplicateTitlePrefix } from "../src/client/artifacts/library/ArtifactMiniPaper.tsx";
import { promotedUiCardsStore } from "../src/client/artifacts/promote-store.ts";
import { buildPassiveSvgImage } from "../src/client/artifacts/viewer/diagram-utils.ts";
import {
  ARTIFACT_WEB_FRAME_CHANNEL,
  injectArtifactWebHead,
  parseArtifactWebFrameMessage,
  resolveArtifactRelativePath,
} from "../src/client/artifacts/viewer/web-sandbox.ts";

const ARTIFACT_ID = "art_01JXYZ1234567890ABCDEFGHJK";

const SAMPLE_ARTIFACT: ArtifactSummary = {
  id: ARTIFACT_ID,
  kind: "web",
  title: "Pricing Calculator",
  excerpt: "Interactive calculator",
  entryPath: "index.html",
  projectPath: "/repo",
  originThreadId: "thr_1",
  originRoomId: null,
  sourceUiCardId: "card_42",
  workspaceSyncPath: null,
  headVersion: 1,
  fileCount: 2,
  totalBytes: 1024,
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  deletedAt: null,
};

function okRpcResponse(value: unknown): Response {
  return new Response(JSON.stringify({ result: { ok: true, value } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  promotedUiCardsStore.reset();
});

describe("Wave 1 polish & Wave 2 sandbox / diagram / promote", () => {
  it("strips duplicated leading title prefix from mini paper excerpts", () => {
    expect(stripDuplicateTitlePrefix("# Order Machine\nOptimistic locking", "Order Machine")).toBe(
      "Optimistic locking",
    );
    expect(stripDuplicateTitlePrefix("Order Machine: Optimistic locking", "Order Machine")).toBe(
      "Optimistic locking",
    );
    expect(stripDuplicateTitlePrefix("Unrelated summary line", "Order Machine")).toBe(
      "Unrelated summary line",
    );
  });

  it("injects strict CSP and theme variables into Web Artifact HTML head", () => {
    const html =
      "<!doctype html><html><head><title>App</title></head><body><h1>Hi</h1></body></html>";
    const injected = injectArtifactWebHead(html, 7, {
      colorScheme: "dark",
      vars: { "--dsw-alias-bg-base": "#111111" },
    });
    expect(injected).toContain("connect-src 'none'");
    expect(injected).toContain("worker-src 'none'");
    expect(injected).toContain("form-action 'none'");
    expect(injected).toContain("--dsw-alias-bg-base:#111111;");
    expect(injected).toContain('"mountGeneration":7');
  });

  it("resolves safe relative paths and rejects traversal or external URLs", () => {
    expect(resolveArtifactRelativePath("app/index.html", "./main.js?v=1")).toBe("app/main.js");
    expect(resolveArtifactRelativePath("app/pages/home.html", "../styles.css")).toBe(
      "app/styles.css",
    );
    expect(resolveArtifactRelativePath("index.html", "../secret.txt")).toBeNull();
    expect(resolveArtifactRelativePath("index.html", "https://evil.example/a.js")).toBeNull();
    expect(resolveArtifactRelativePath("index.html", "/etc/passwd")).toBeNull();
  });

  it("enforces strict source, origin === 'null', mountGeneration, and allowlist for iframe postMessage", () => {
    const fakeWin = {} as Window;
    const otherWin = {} as Window;

    expect(
      parseArtifactWebFrameMessage(
        {
          source: fakeWin,
          origin: "null",
          data: { channel: ARTIFACT_WEB_FRAME_CHANNEL, mountGeneration: 3, type: "ready" },
        } as unknown as MessageEvent,
        fakeWin,
        3,
      ),
    ).toEqual({ type: "ready" });

    // Wrong origin rejected
    expect(
      parseArtifactWebFrameMessage(
        {
          source: fakeWin,
          origin: "https://evil.example",
          data: { channel: ARTIFACT_WEB_FRAME_CHANNEL, mountGeneration: 3, type: "ready" },
        } as unknown as MessageEvent,
        fakeWin,
        3,
      ),
    ).toBeNull();

    // Wrong source rejected
    expect(
      parseArtifactWebFrameMessage(
        {
          source: otherWin,
          origin: "null",
          data: { channel: ARTIFACT_WEB_FRAME_CHANNEL, mountGeneration: 3, type: "ready" },
        } as unknown as MessageEvent,
        fakeWin,
        3,
      ),
    ).toBeNull();

    // Stale mountGeneration rejected
    expect(
      parseArtifactWebFrameMessage(
        {
          source: fakeWin,
          origin: "null",
          data: { channel: ARTIFACT_WEB_FRAME_CHANNEL, mountGeneration: 2, type: "ready" },
        } as unknown as MessageEvent,
        fakeWin,
        3,
      ),
    ).toBeNull();

    // Unknown type rejected
    expect(
      parseArtifactWebFrameMessage(
        {
          source: fakeWin,
          origin: "null",
          data: { channel: ARTIFACT_WEB_FRAME_CHANNEL, mountGeneration: 3, type: "eval" },
        } as unknown as MessageEvent,
        fakeWin,
        3,
      ),
    ).toBeNull();

    // Valid pick accepted
    expect(
      parseArtifactWebFrameMessage(
        {
          source: fakeWin,
          origin: "null",
          data: {
            channel: ARTIFACT_WEB_FRAME_CHANNEL,
            mountGeneration: 3,
            type: "pick",
            selector: "button.cta",
            tagName: "button",
            textExcerpt: "Buy now",
            rectRatio: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 },
          },
        } as unknown as MessageEvent,
        fakeWin,
        3,
      ),
    ).toEqual({
      type: "pick",
      pick: {
        selector: "button.cta",
        tagName: "button",
        textExcerpt: "Buy now",
        rectRatio: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 },
      },
    });
  });

  it("converts raw SVG to passive Data URL image and supports zip export URL", () => {
    const img = buildPassiveSvgImage(
      '<svg viewBox="0 0 320 180"><rect width="320" height="180"/></svg>',
    );
    expect(img).not.toBeNull();
    expect(img?.src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(img?.width).toBe(320);
    expect(img?.height).toBe(180);

    expect(buildArtifactExportUrl({ artifactId: ARTIFACT_ID, version: 2, format: "zip" })).toBe(
      `api/artifacts/${ARTIFACT_ID}/export?version=2&format=zip`,
    );
  });

  it("promotes HTML UI cards and caches sourceUiCardId mapping", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(okRpcResponse({ created: true, artifact: SAMPLE_ARTIFACT }));
    const result = await promotedUiCardsStore.promote("card_42", "Pricing Calculator");
    expect(result?.id).toBe(ARTIFACT_ID);
    expect(promotedUiCardsStore.getEntry("card_42")?.artifact?.id).toBe(ARTIFACT_ID);
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
    expect(ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD).toBe(
      "codexhost/artifacts/listBySourceUiCards",
    );
  });
});

describe("Wave 3 annotations batching & workspace sync", () => {
  it("isolates draft annotations per scope, formats block, and marks sent only when onSent runs", async () => {
    const store = new ArtifactCommentsStore();
    const threadScope = { hostId: "local", scopeKind: "thread" as const, threadId: "thr_1" };
    const otherScope = { hostId: "local", scopeKind: "thread" as const, threadId: "thr_2" };
    store.setActiveScope(threadScope);

    const draftRecord: ArtifactCommentRecord = {
      id: "cmt_01JXYZ1234567890ABCDEFGHJK",
      artifactId: ARTIFACT_ID,
      anchorVersion: 1,
      anchor: { kind: "diagram_region", filePath: "diagram.mmd", pointRatio: { x: 0.4, y: 0.6 } },
      anchorStatus: "active",
      body: "Split this node into two steps",
      status: "draft",
      targetScope: threadScope,
      sentAt: null,
      resolvedAt: null,
      resolvedBy: null,
      replies: [],
      createdAt: "2026-12-27T01:00:00.000Z",
      updatedAt: "2026-12-27T01:00:00.000Z",
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(okRpcResponse(draftRecord))
      .mockResolvedValueOnce(
        okRpcResponse({
          comments: [{ ...draftRecord, status: "sent", sentAt: "2026-12-27T01:01:00.000Z" }],
        }),
      );

    await store.createDraft({
      artifactId: ARTIFACT_ID,
      anchorVersion: 1,
      anchor: draftRecord.anchor,
      body: draftRecord.body,
    });

    expect(store.getDraftsForScope(threadScope)).toHaveLength(1);
    expect(store.getDraftsForScope(otherScope)).toHaveLength(0);

    const prepared = store.prepareScopeSubmission(threadScope);
    expect(prepared).not.toBeNull();
    expect(prepared!.blockText.startsWith(ARTIFACT_ANNOTATIONS_OPEN)).toBe(true);
    expect(prepared!.blockText.endsWith(ARTIFACT_ANNOTATIONS_CLOSE)).toBe(true);
    expect(prepared!.blockText).toContain("Split this node into two steps");

    // Before onSent (e.g., failed send), drafts remain in capsule for retry.
    expect(store.getDraftsForScope(threadScope)).toHaveLength(1);

    // Calling onSent commits markSent and clears drafts from capsule.
    prepared!.onSent();
    expect(store.getDraftsForScope(threadScope)).toHaveLength(0);
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        `api/${ARTIFACTS_COMMENTS_MARK_SENT_METHOD}`,
        expect.objectContaining({ method: "POST" }),
      );
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("calls workspaceSync RPC with optimistic lock parameters", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      okRpcResponse({
        artifactId: ARTIFACT_ID,
        boundPath: "docs/plan.md",
        state: "synced",
        headVersion: 3,
        artifactSha256: "abc",
        diskSha256: "abc",
        lastSyncedSha256: "abc",
        diskExists: true,
      }),
    );

    const res = await syncArtifactWorkspace({
      artifactId: ARTIFACT_ID,
      action: "push",
      baseVersion: 2,
      expectedDiskSha256: "oldsha",
    });
    expect(res.state).toBe("synced");
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_WORKSPACE_SYNC_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("Wave 4 online sharing & Cloudflare BYO settings", () => {
  it("calls publish and providerConfigSet RPCs with expected payloads", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        okRpcResponse({
          share: {
            artifactId: ARTIFACT_ID,
            provider: "official",
            remoteRef: "shr_1",
            shareUrl: "https://share.example/s/abc",
            accountId: "acc_1",
            titleSnapshot: "Pricing Calculator",
            publishedVersion: 1,
            revision: 1,
            accessMode: "code",
            expiresAt: "2027-01-26T00:00:00.000Z",
            publishedAt: "2026-12-27T00:00:00.000Z",
            updatedAt: "2026-12-27T00:00:00.000Z",
          },
          accessCode: "842910",
        }),
      )
      .mockResolvedValueOnce(
        okRpcResponse({
          configured: true,
          accountIdMasked: "cf_****89",
          tokenMasked: "tok_****xy",
          subdomain: "art.example.com",
          updatedAt: "2026-12-27T00:00:00.000Z",
        }),
      );

    const published = await publishArtifactShare({
      artifactId: ARTIFACT_ID,
      version: 1,
      provider: "official",
      accessMode: "code",
      ttlDays: 30,
    });
    expect(published.accessCode).toBe("842910");
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_SHARE_PUBLISH_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );

    const config = await setShareProviderConfig({
      accountId: "cf_123456789",
      apiToken: "secret_token_xyz",
      subdomain: "art.example.com",
    });
    expect(config.configured).toBe(true);
    expect(config.tokenMasked).toBe("tok_****xy");
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
  });
});
