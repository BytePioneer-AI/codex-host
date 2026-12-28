import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_EVENT_SOURCE_KIND,
  ARTIFACTS_RESTORE_VERSION_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  ArtifactsApiError,
  buildArtifactExportUrl,
  isArtifactsVersionConflict,
  parseArtifactsChangedEvent,
  restoreArtifactVersion,
  updateArtifactUserEdit,
} from "../src/client/artifacts/artifacts-api.ts";
import { ArtifactsStore } from "../src/client/artifacts/artifacts-store.ts";
import {
  composeArtifactLinkResolver,
  resolveArtifactHref,
} from "../src/client/artifacts/artifact-link-resolver.ts";
import { parseArtifactEventSource } from "../src/client/artifacts/artifact-node.ts";

const VALID_ID = "art_01JXYZ1234567890ABCDEFGHJK";

const SAMPLE_SUMMARY: ArtifactSummary = {
  id: VALID_ID,
  kind: "document",
  title: "Order State Machine",
  excerpt: "Optimistic locking design",
  entryPath: "document.md",
  projectPath: "/repo",
  originThreadId: "thr_1",
  originRoomId: null,
  sourceUiCardId: null,
  workspaceSyncPath: null,
  headVersion: 2,
  fileCount: 1,
  totalBytes: 512,
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T01:00:00.000Z",
  deletedAt: null,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("artifacts-api", () => {
  it("extracts version conflict metadata from RPC errors", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            ok: false,
            error: {
              code: ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
              message: "Version conflict",
              details: { latestVersion: 4 },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    let caught: unknown;
    try {
      await updateArtifactUserEdit({
        artifactId: VALID_ID,
        baseVersion: 2,
        content: "# Updated",
      });
    } catch (error) {
      caught = error;
    }

    expect(isArtifactsVersionConflict(caught)).toBe(true);
    expect((caught as ArtifactsApiError).conflictLatestVersion).toBe(4);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      `api/${ARTIFACTS_UPDATE_USER_EDIT_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("includes required baseVersion when restoring a historical artifact version", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              artifact: { ...SAMPLE_SUMMARY, headVersion: 3 },
              version: {
                version: 3,
                entryPath: "document.md",
                authorKind: "user",
                authorId: null,
                note: null,
                restoredFromVersion: 1,
                fileCount: 1,
                totalBytes: 512,
                createdAt: "2026-12-27T02:00:00.000Z",
              },
              files: [],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const restored = await restoreArtifactVersion(VALID_ID, 1, 2, { hostId: "peer-1" });
    expect(restored.version.version).toBe(3);
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_RESTORE_VERSION_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as {
      payload: { args: Record<string, unknown> };
    };
    expect(body.payload.args).toEqual({
      artifactId: VALID_ID,
      targetVersion: 1,
      baseVersion: 2,
      hostId: "peer-1",
    });
  });

  it("builds export URLs with version, format, and optional remote hostId", () => {
    expect(
      buildArtifactExportUrl({ artifactId: VALID_ID, version: 3, format: "md", hostId: "local" }),
    ).toBe(`api/artifacts/${VALID_ID}/export?version=3&format=md`);

    expect(
      buildArtifactExportUrl({
        artifactId: VALID_ID,
        version: 2,
        format: "html",
        hostId: "peer-1",
      }),
    ).toBe(`api/artifacts/${VALID_ID}/export?version=2&format=html&hostId=peer-1`);
  });

  it("parses artifacts-changed payloads defensively", () => {
    expect(parseArtifactsChangedEvent(null)).toEqual({});
    expect(
      parseArtifactsChangedEvent({
        artifactId: VALID_ID,
        threadId: "thr_1",
        reason: "updated",
      }),
    ).toEqual({
      artifactId: VALID_ID,
      threadId: "thr_1",
      reason: "updated",
    });
  });
});

describe("ArtifactsStore", () => {
  it("routes openArtifact to sidebar presenter when accepted, and falls back to mobile sheet", () => {
    const store = new ArtifactsStore();
    const received: unknown[] = [];

    const off = store.setPresenter((req) => {
      received.push(req);
      return true;
    });

    store.openArtifact({ artifactId: VALID_ID, version: 2, anchor: "lock", mode: "read" });
    expect(received).toHaveLength(1);
    expect(store.getSnapshot().active?.artifactId).toBe(VALID_ID);
    expect(store.getSnapshot().active?.anchor).toBe("lock");
    expect(store.getSnapshot().mobileSheetOpen).toBe(false);

    off();
    store.openArtifact({
      artifactId: VALID_ID,
      version: 2,
      mode: "compare",
      compareFromVersion: 1,
    });
    expect(store.getSnapshot().mobileSheetOpen).toBe(true);
    expect(store.getSnapshot().active?.mode).toBe("compare");

    store.closeMobileSheet();
    expect(store.getSnapshot().mobileSheetOpen).toBe(false);
  });

  it("tracks cached summaries, invalidation revisions, and purged state", () => {
    const store = new ArtifactsStore();
    store.recordSummary(SAMPLE_SUMMARY);
    expect(store.getCachedSummary(VALID_ID)?.summary?.title).toBe("Order State Machine");

    store.openArtifact({ artifactId: VALID_ID });
    store.selectLibraryArtifact(VALID_ID);
    store.notifyMutation(VALID_ID);
    expect(store.getSnapshot().artifactRevisions[VALID_ID]).toBe(1);

    store.markPurged(VALID_ID);
    expect(store.getCachedSummary(VALID_ID)?.status).toBe("not_found");
    expect(store.getSnapshot().active).toBeNull();
    expect(store.getSnapshot().librarySelectedId).toBeNull();
  });
});

describe("artifact-link-resolver & artifact-node", () => {
  it("resolves valid codexhost://artifact links and composes autoLinkPattern", () => {
    const opened: unknown[] = [];
    const resolved = resolveArtifactHref(`codexhost://artifact/${VALID_ID}?v=3#optimistic-lock`, {
      hostId: "peer-a",
      sessionId: "sess_1",
      open: (req) => opened.push(req),
    });

    expect(resolved).toBeDefined();
    resolved?.open();
    expect(opened).toEqual([
      {
        artifactId: VALID_ID,
        version: 3,
        anchor: "optimistic-lock",
        hostId: "peer-a",
        sessionId: "sess_1",
      },
    ]);

    expect(resolveArtifactHref("codexhost://artifact/not-a-ulid")).toBeUndefined();

    const baseOpen = vi.fn();
    const base = Object.assign(
      (href: string) =>
        href === "https://example.com/thread" ? { href, open: baseOpen } : undefined,
      { autoLinkPattern: /https:\/\/example\.com\/thread/gu },
    );
    const composed = composeArtifactLinkResolver(base, { open: (req) => opened.push(req) });
    expect(composed("https://example.com/thread")?.href).toBe("https://example.com/thread");
    expect(composed(`codexhost://artifact/${VALID_ID}`)?.href).toBe(
      `codexhost://artifact/${VALID_ID}`,
    );
    const matches = `See codexhost://artifact/${VALID_ID}#sec and https://example.com/thread`.match(
      composed.autoLinkPattern!,
    );
    expect(matches).toEqual([`codexhost://artifact/${VALID_ID}#sec`, "https://example.com/thread"]);
  });

  it("projects codexhost-artifact-event sources into artifact chat nodes", () => {
    const parsed = parseArtifactEventSource(
      {
        kind: ARTIFACT_EVENT_SOURCE_KIND,
        artifactId: VALID_ID,
        version: 3,
        action: "updated",
        artifactKind: "document",
        title: "Design Doc",
        summary: "Added conflict handling",
      },
      "",
    );
    expect(parsed).toEqual({
      artifactId: VALID_ID,
      version: 3,
      previousVersion: 2,
      action: "updated",
      kind: "document",
      title: "Design Doc",
      summary: "Added conflict handling",
    });
    expect(parseArtifactEventSource({ kind: "other" })).toBeNull();
  });
});
