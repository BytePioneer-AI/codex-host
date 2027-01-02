// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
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
import {
  ARTIFACTS_CREATE_USER_METHOD,
  createUserArtifact,
  DEFAULT_BLANK_EXCALIDRAW_CONTENT,
  DEFAULT_BLANK_MARKDOWN_CONTENT,
} from "../src/client/artifacts/artifacts-api-extra.ts";
import { ArtifactsStore, artifactsStore } from "../src/client/artifacts/artifacts-store.ts";
import type { ArtifactsLocaleKey, ArtifactsTranslate } from "../src/client/artifacts/locales.ts";
import zhLocale from "../src/client/artifacts/locales/zh.json";
import {
  ArtifactCreatePopover,
  buildKindDraftPrompt,
} from "../src/client/artifacts/library/ArtifactCreatePopover.tsx";
import { buildBlankArtifactDraft } from "../src/client/artifacts/library/ArtifactsLibraryPage.tsx";
import {
  shouldUseLightweightWebThumbnail,
  subscribeLightweightWebThumbnail,
} from "../src/client/artifacts/library/ArtifactMiniPaper.tsx";
import {
  clearArtifactThumbnailCache,
  DOCUMENT_THUMBNAIL_MAX_BYTES,
  getCachedArtifactImageBytes,
  getCachedArtifactThumbnail,
  loadArtifactThumbnail,
  setCachedArtifactImageBytes,
} from "../src/client/artifacts/library/artifact-thumbnail-cache.ts";
import {
  appendLibraryCachePage,
  applyDeleteToLibraryCache,
  applyPurgeToLibraryCache,
  applyRenameToLibraryCache,
  applyRestoreToLibraryCache,
  createEmptyLibraryCacheState,
  resolveLibraryView,
  upsertLibraryCachePage,
} from "../src/client/artifacts/library/library-cache.ts";
import {
  ARTIFACTS_LAST_VISIT_STORAGE_KEY,
  ARTIFACTS_LAYOUT_STORAGE_KEY,
  ARTIFACTS_TEMPLATES_DISMISSED_STORAGE_KEY,
  countActiveLibraryFilters,
  EMPTY_LIBRARY_FILTERS,
  extractLibraryProjects,
  filterLibraryItems,
  isArtifactUpdatedSince,
  projectDisplayName,
  readLastVisitAt,
  readLibraryLayout,
  readTemplatesDismissed,
  writeLastVisitAt,
  writeLibraryLayout,
  writeTemplatesDismissed,
} from "../src/client/artifacts/library/library-filters.ts";
import { artifactFormatExtensionBadge } from "../src/client/artifacts/artifact-format.ts";
import {
  composeArtifactLinkResolver,
  resolveArtifactHref,
} from "../src/client/artifacts/artifact-link-resolver.ts";
import { parseArtifactEventSource } from "../src/client/artifacts/artifact-node.ts";
import { resolveArtifactEntryPath } from "../src/client/artifacts/entry/ArtifactChatNode.tsx";
import { shouldLoadTextContent } from "../src/client/artifacts/viewer/use-artifact-viewer.ts";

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
  vi.unstubAllGlobals();
  clearArtifactThumbnailCache();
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

  it("creates user-authored blank documents and whiteboards via createUser RPC", async () => {
    const parsedBoard = JSON.parse(DEFAULT_BLANK_EXCALIDRAW_CONTENT) as {
      type: string;
      version: number;
      source: string;
      elements: unknown[];
      appState: Record<string, unknown>;
      files: Record<string, unknown>;
    };
    expect(parsedBoard.type).toBe("excalidraw");
    expect(parsedBoard.version).toBe(2);
    expect(parsedBoard.source).toBe("codexhost");
    expect(parsedBoard.elements).toEqual([]);
    expect(parsedBoard.files).toEqual({});
    expect(DEFAULT_BLANK_MARKDOWN_CONTENT).toContain("# ");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              artifact: { ...SAMPLE_SUMMARY, kind: "diagram", entryPath: "whiteboard.excalidraw" },
              version: {
                version: 1,
                entryPath: "whiteboard.excalidraw",
                authorKind: "user",
                authorId: null,
                note: null,
                restoredFromVersion: null,
                fileCount: 1,
                totalBytes: DEFAULT_BLANK_EXCALIDRAW_CONTENT.length,
                createdAt: "2026-12-28T00:00:00.000Z",
              },
              files: [],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const created = await createUserArtifact(
      {
        kind: "diagram",
        title: "  Untitled whiteboard  ",
        entryPath: "whiteboard.excalidraw",
        content: DEFAULT_BLANK_EXCALIDRAW_CONTENT,
        projectPath: "/repo",
      },
      { hostId: "peer-2" },
    );

    expect(created.artifact.entryPath).toBe("whiteboard.excalidraw");
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_CREATE_USER_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as {
      payload: { args: Record<string, unknown> };
    };
    expect(body.payload.args).toEqual({
      kind: "diagram",
      title: "Untitled whiteboard",
      entryPath: "whiteboard.excalidraw",
      content: DEFAULT_BLANK_EXCALIDRAW_CONTENT,
      projectPath: "/repo",
      hostId: "peer-2",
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

  it("batches multiple summary updates into a single listener notification", () => {
    const store = new ArtifactsStore();
    const listener = vi.fn();
    store.subscribe(listener);

    const second: ArtifactSummary = {
      ...SAMPLE_SUMMARY,
      id: "art_01JXYZ1234567890ABCDEFGHJM",
      kind: "web",
      title: "Interactive Dashboard",
    };

    store.recordSummaries([SAMPLE_SUMMARY, second]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getCachedSummary(VALID_ID)?.summary?.title).toBe("Order State Machine");
    expect(store.getCachedSummary(second.id)?.summary?.title).toBe("Interactive Dashboard");

    // Recording identical summaries again is a no-op.
    store.recordSummaries([SAMPLE_SUMMARY, second]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("dispatches openOriginThread to the registered handler and trims whitespace", () => {
    const store = new ArtifactsStore();
    const openedThreads: string[] = [];

    expect(store.openOriginThread("thr_1")).toBe(false);

    const off = store.setOpenOriginThreadHandler((threadId) => {
      openedThreads.push(threadId);
      return true;
    });

    expect(store.openOriginThread("  thr_origin_42  ")).toBe(true);
    expect(store.openOriginThread("   ")).toBe(false);
    expect(openedThreads).toEqual(["thr_origin_42"]);

    off();
    expect(store.openOriginThread("thr_origin_42")).toBe(false);
  });
});

describe("artifacts library-filters & visit tracking", () => {
  const SHARED_ITEM: ArtifactSummary = {
    ...SAMPLE_SUMMARY,
    id: "art_01JXYZ1234567890ABCDEFGHJM",
    projectPath: "/Users/dev/codex-host/",
    sentCommentCount: 2,
    updatedAt: "2026-12-28T06:00:00.000Z",
  };
  const OTHER_PROJECT_ITEM: ArtifactSummary = {
    ...SAMPLE_SUMMARY,
    id: "art_01JXYZ1234567890ABCDEFGHJN",
    projectPath: "C:\\work\\alpha-app\\",
    sentCommentCount: 0,
    updatedAt: "2026-12-26T12:00:00.000Z",
  };
  const NO_PROJECT_ITEM: ArtifactSummary = {
    ...SAMPLE_SUMMARY,
    id: "art_01JXYZ1234567890ABCDEFGHJP",
    projectPath: null,
    sentCommentCount: 1,
    updatedAt: "2026-12-28T07:30:00.000Z",
  };

  it("extracts sorted project display names and filters by project, status, and changed set", () => {
    expect(projectDisplayName("/Users/dev/codex-host/")).toBe("codex-host");
    expect(projectDisplayName("C:\\work\\alpha-app\\")).toBe("alpha-app");

    const items = [SHARED_ITEM, OTHER_PROJECT_ITEM, NO_PROJECT_ITEM];
    expect(extractLibraryProjects(items)).toEqual([
      { path: "C:\\work\\alpha-app\\", label: "alpha-app" },
      { path: "/Users/dev/codex-host/", label: "codex-host" },
    ]);

    expect(countActiveLibraryFilters(EMPTY_LIBRARY_FILTERS)).toBe(0);
    expect(
      countActiveLibraryFilters({
        projects: ["/Users/dev/codex-host/"],
        hasComments: true,
        hasShares: true,
      }),
    ).toBe(3);

    const activeShareIds = new Set([SHARED_ITEM.id]);
    expect(
      filterLibraryItems(items, {
        filters: {
          projects: ["/Users/dev/codex-host/"],
          hasComments: true,
          hasShares: true,
        },
        activeShareArtifactIds: activeShareIds,
      }).map((item) => item.id),
    ).toEqual([SHARED_ITEM.id]);

    expect(
      filterLibraryItems(items, {
        filters: { projects: [], hasComments: true, hasShares: false },
        showChangedOnly: true,
        changedIds: new Set([NO_PROJECT_ITEM.id]),
      }).map((item) => item.id),
    ).toEqual([NO_PROJECT_ITEM.id]);
  });

  it("persists and compares last-visit timestamps defensively", () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    };

    expect(readLastVisitAt(storage)).toBeNull();
    expect(isArtifactUpdatedSince(SHARED_ITEM.updatedAt, null)).toBe(false);

    const visitMs = Date.parse("2026-12-28T05:00:00.000Z");
    writeLastVisitAt(visitMs, storage);
    expect(backing.get(ARTIFACTS_LAST_VISIT_STORAGE_KEY)).toBe("2026-12-28T05:00:00.000Z");

    const readBack = readLastVisitAt(storage);
    expect(readBack).toBe(visitMs);
    expect(isArtifactUpdatedSince(SHARED_ITEM.updatedAt, readBack)).toBe(true);
    expect(isArtifactUpdatedSince(OTHER_PROJECT_ITEM.updatedAt, readBack)).toBe(false);

    backing.set(ARTIFACTS_LAST_VISIT_STORAGE_KEY, "not-a-timestamp");
    expect(readLastVisitAt(storage)).toBeNull();
  });

  it("persists library layout mode and starter templates dismissed preference", () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    };

    expect(readLibraryLayout(storage)).toBe("grid");
    writeLibraryLayout("list", storage);
    expect(backing.get(ARTIFACTS_LAYOUT_STORAGE_KEY)).toBe("list");
    expect(readLibraryLayout(storage)).toBe("list");
    writeLibraryLayout("grid", storage);
    expect(readLibraryLayout(storage)).toBe("grid");

    expect(readTemplatesDismissed(storage)).toBe(false);
    writeTemplatesDismissed(true, storage);
    expect(backing.get(ARTIFACTS_TEMPLATES_DISMISSED_STORAGE_KEY)).toBe("1");
    expect(readTemplatesDismissed(storage)).toBe(true);
    writeTemplatesDismissed(false, storage);
    expect(readTemplatesDismissed(storage)).toBe(false);
  });
});

describe("artifacts library-cache", () => {
  const DOC_ITEM: ArtifactSummary = SAMPLE_SUMMARY;
  const WEB_ITEM: ArtifactSummary = {
    ...SAMPLE_SUMMARY,
    id: "art_01JXYZ1234567890ABCDEFGHJM",
    kind: "web",
    title: "Pricing Page",
  };
  const DIAGRAM_ITEM: ArtifactSummary = {
    ...SAMPLE_SUMMARY,
    id: "art_01JXYZ1234567890ABCDEFGHJN",
    kind: "diagram",
    title: "Auth Flow",
  };

  it("derives kind tabs synchronously from a complete all-tab cache without refetching", () => {
    let state = createEmptyLibraryCacheState();
    expect(resolveLibraryView(state, { tab: "all", query: "", currentRevision: 0 })).toEqual({
      status: "miss",
      items: [],
      nextCursor: null,
      needsFetch: true,
    });

    state = upsertLibraryCachePage(state, "all", "", {
      items: [DOC_ITEM, WEB_ITEM],
      nextCursor: null,
      revision: 0,
    });

    // Matching kind tab hits synchronously with exact items and no extra fetch.
    expect(resolveLibraryView(state, { tab: "document", query: "", currentRevision: 0 })).toEqual({
      status: "hit",
      items: [DOC_ITEM],
      nextCursor: null,
      needsFetch: false,
    });

    // Empty kind tab also hits synchronously (prevents skeleton flash when switching to empty tab).
    expect(resolveLibraryView(state, { tab: "diagram", query: "", currentRevision: 0 })).toEqual({
      status: "hit",
      items: [],
      nextCursor: null,
      needsFetch: false,
    });

    // Typing a search query on a derived kind tab preserves current tab items while fetching.
    expect(
      resolveLibraryView(state, { tab: "document", query: "Order", currentRevision: 0 }),
    ).toEqual({
      status: "hit",
      items: [DOC_ITEM],
      nextCursor: null,
      needsFetch: true,
    });

    // Trash never reuses non-trash items.
    expect(resolveLibraryView(state, { tab: "trash", query: "", currentRevision: 0 })).toEqual({
      status: "miss",
      items: [],
      nextCursor: null,
      needsFetch: true,
    });
  });

  it("avoids false empty states for paginated all-tab caches and revalidates on revision bump", () => {
    let state = createEmptyLibraryCacheState();
    state = upsertLibraryCachePage(state, "all", "", {
      items: [DOC_ITEM],
      nextCursor: "cursor-page-2",
      revision: 1,
    });

    // Non-empty derived slice renders immediately and revalidates in the background.
    expect(resolveLibraryView(state, { tab: "document", query: "", currentRevision: 1 })).toEqual({
      status: "hit",
      items: [DOC_ITEM],
      nextCursor: null,
      needsFetch: true,
    });

    // Empty derived slice under pagination stays miss so it won't falsely flash empty state.
    expect(resolveLibraryView(state, { tab: "diagram", query: "", currentRevision: 1 })).toEqual({
      status: "miss",
      items: [],
      nextCursor: null,
      needsFetch: true,
    });

    // Once revision increments, cached view remains visible while triggering background refresh.
    expect(resolveLibraryView(state, { tab: "all", query: "", currentRevision: 2 })).toEqual({
      status: "hit",
      items: [DOC_ITEM],
      nextCursor: "cursor-page-2",
      needsFetch: true,
    });
  });

  it("updates cached pages consistently across load-more and card mutations", () => {
    let state = createEmptyLibraryCacheState();
    state = upsertLibraryCachePage(state, "all", "", {
      items: [DOC_ITEM],
      nextCursor: "cursor-2",
      revision: 0,
    });
    state = appendLibraryCachePage(state, "all", "", [DOC_ITEM, DIAGRAM_ITEM], null, 0);
    expect(
      resolveLibraryView(state, { tab: "all", query: "", currentRevision: 0 }).items.map(
        (item) => item.id,
      ),
    ).toEqual([DOC_ITEM.id, DIAGRAM_ITEM.id]);

    const renamed = { ...DOC_ITEM, title: "Updated Order Machine" };
    state = applyRenameToLibraryCache(state, renamed);
    expect(
      resolveLibraryView(state, { tab: "document", query: "", currentRevision: 0 }).items[0]?.title,
    ).toBe("Updated Order Machine");

    state = upsertLibraryCachePage(state, "trash", "", {
      items: [WEB_ITEM],
      nextCursor: null,
      revision: 0,
    });
    state = applyDeleteToLibraryCache(state, DOC_ITEM.id);
    expect(
      resolveLibraryView(state, { tab: "all", query: "", currentRevision: 0 }).items.map(
        (item) => item.id,
      ),
    ).toEqual([DIAGRAM_ITEM.id]);
    // Deleting invalidates stale trash cache so switching to Trash fetches freshly deleted item.
    expect(resolveLibraryView(state, { tab: "trash", query: "", currentRevision: 0 }).status).toBe(
      "miss",
    );

    state = upsertLibraryCachePage(state, "trash", "", {
      items: [DOC_ITEM, WEB_ITEM],
      nextCursor: null,
      revision: 1,
    });
    state = applyRestoreToLibraryCache(state, DOC_ITEM.id);
    expect(
      resolveLibraryView(state, { tab: "trash", query: "", currentRevision: 1 }).items.map(
        (item) => item.id,
      ),
    ).toEqual([WEB_ITEM.id]);

    state = applyPurgeToLibraryCache(state, WEB_ITEM.id);
    expect(
      resolveLibraryView(state, { tab: "trash", query: "", currentRevision: 1 }).items,
    ).toEqual([]);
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

  it("resolves chat preview entryPath from live summary or falls back by artifact kind", () => {
    expect(resolveArtifactEntryPath("document", "notes/spec.md")).toBe("notes/spec.md");
    expect(resolveArtifactEntryPath("diagram", "  arch.svg  ")).toBe("arch.svg");
    expect(resolveArtifactEntryPath("document", undefined)).toBe("document.md");
    expect(resolveArtifactEntryPath("diagram", null)).toBe("diagram.mmd");
    expect(resolveArtifactEntryPath("web", "   ")).toBe("index.html");
    expect(resolveArtifactEntryPath("data", undefined)).toBe("data.csv");
    expect(resolveArtifactEntryPath("image", null)).toBe("image.png");
  });

  it("maps notable entry extensions to format badges and skips UTF-8 content loading for binaries", () => {
    expect(artifactFormatExtensionBadge("report.pdf")).toBe("PDF");
    expect(artifactFormatExtensionBadge("spec.docx")).toBe("DOCX");
    expect(artifactFormatExtensionBadge("deck.pptx")).toBe("PPTX");
    expect(artifactFormatExtensionBadge("metrics.xlsx")).toBe("XLSX");
    expect(artifactFormatExtensionBadge("table.csv")).toBe("CSV");
    expect(artifactFormatExtensionBadge("config.yaml")).toBe("YAML");
    expect(artifactFormatExtensionBadge("board.excalidraw")).toBe("EXCALIDRAW");
    expect(artifactFormatExtensionBadge("App.tsx")).toBe("REACT");
    expect(artifactFormatExtensionBadge("document.md")).toBeNull();
    expect(artifactFormatExtensionBadge("index.html")).toBeNull();

    expect(shouldLoadTextContent("document", "notes.md")).toBe(true);
    expect(shouldLoadTextContent("document", "report.pdf")).toBe(false);
    expect(shouldLoadTextContent("document", "spec.docx")).toBe(false);
    expect(shouldLoadTextContent("diagram", "board.excalidraw")).toBe(true);
    expect(shouldLoadTextContent("data", "metrics.csv")).toBe(true);
    expect(shouldLoadTextContent("data", "config.json")).toBe(true);
    expect(shouldLoadTextContent("data", "book.xlsx")).toBe(false);
    expect(shouldLoadTextContent("image", "shot.png")).toBe(false);
    expect(shouldLoadTextContent("web", "index.html")).toBe(false);
  });
});

describe("artifact-thumbnail-cache", () => {
  function stubTemplateDocument(
    elements: ReadonlyArray<{
      readonly localName: "script" | "link";
      readonly attrs: Readonly<Record<string, string>>;
    }> = [],
  ) {
    vi.stubGlobal("document", {
      createElement(tag: string) {
        if (tag !== "template") throw new Error(`Unexpected tag: ${tag}`);
        return {
          innerHTML: "",
          content: {
            querySelector: () => null,
            querySelectorAll: () =>
              elements.map((entry) => ({
                localName: entry.localName,
                getAttribute: (name: string) => entry.attrs[name] ?? null,
              })),
          },
        };
      },
    });
  }

  it("packs web artifact HTML and relative assets with a valid AbortSignal into a cached srcDoc", async () => {
    stubTemplateDocument([
      { localName: "link", attrs: { rel: "stylesheet", href: "./styles.css" } },
    ]);

    const html =
      '<!doctype html><html><head><link rel="stylesheet" href="./styles.css"></head><body><h1>Dashboard</h1></body></html>';
    const cssText = "body { margin: 0; }";

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        payload: { args: { path?: string } };
      };
      const filePath = body.payload.args.path ?? "index.html";
      const content = filePath === "styles.css" ? cssText : html;
      const mediaType = filePath === "styles.css" ? "text/css" : "text/html";
      return new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              path: filePath,
              mediaType,
              encoding: "utf-8",
              content,
              byteLength: content.length,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const lightPayload = await loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 3,
      kind: "web",
      entryPath: "index.html",
      dark: false,
    });

    expect(lightPayload).not.toBeNull();
    expect(lightPayload?.kind).toBe("web");
    if (lightPayload?.kind === "web") {
      expect(lightPayload.srcDoc).toContain("<!doctype html>");
      expect(lightPayload.srcDoc).toContain("document.write(html)");
    }
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(
      getCachedArtifactThumbnail({
        artifactId: VALID_ID,
        version: 3,
        kind: "web",
        entryPath: "index.html",
        dark: false,
      }),
    ).toEqual(lightPayload);

    // Dark theme uses a distinct cache entry and injects dark color-scheme.
    const darkPayload = await loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 3,
      kind: "web",
      entryPath: "index.html",
      dark: true,
    });
    expect(darkPayload?.kind).toBe("web");
    if (darkPayload?.kind === "web" && lightPayload?.kind === "web") {
      expect(darkPayload.srcDoc).not.toBe(lightPayload.srcDoc);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it("loads SVG diagram thumbnails using MermaidImage.src", async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><rect width="320" height="200"/></svg>';
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              path: "arch.svg",
              mediaType: "image/svg+xml",
              encoding: "utf-8",
              content: svg,
              byteLength: svg.length,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const payload = await loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "diagram",
      entryPath: "arch.svg",
      dark: false,
    });

    expect(payload?.kind).toBe("diagram");
    if (payload?.kind === "diagram") {
      expect(payload.image.src).toContain("data:image/svg+xml");
      expect(payload.image.width).toBe(320);
      expect(payload.image.height).toBe(200);
    }
  });

  it("renders rich thumbnails for binary documents, spreadsheets, CSV/JSON data, and Excalidraw without leaking raw binary bytes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const pdfPayload = await loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "document",
      entryPath: "reports/q4.pdf",
      dark: false,
    });
    expect(pdfPayload).toEqual({
      kind: "document_binary",
      format: "pdf",
      fileName: "q4.pdf",
    });

    const xlsxPayload = await loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "data",
      entryPath: "sheets/budget.xlsx",
      dark: false,
    });
    expect(xlsxPayload).toEqual({
      kind: "data_spreadsheet",
      format: "xlsx",
      fileName: "budget.xlsx",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              path: "metrics.csv",
              mediaType: "text/csv",
              encoding: "utf8",
              content: "region,revenue\nUS,120\nEU,95",
              byteLength: 28,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const csvPayload = await loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 2,
      kind: "data",
      entryPath: "metrics.csv",
      dark: false,
    });
    expect(csvPayload?.kind).toBe("data_table");
    if (csvPayload?.kind === "data_table") {
      expect(csvPayload.headers).toEqual(["region", "revenue"]);
      expect(csvPayload.rows).toEqual([
        ["US", "120"],
        ["EU", "95"],
      ]);
    }

    const excalidrawJson = JSON.stringify({
      type: "excalidraw",
      version: 2,
      elements: [
        {
          id: "rect-1",
          type: "rectangle",
          x: 10,
          y: 20,
          width: 140,
          height: 60,
        },
      ],
    });
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              path: "board.excalidraw",
              mediaType: "application/vnd.excalidraw+json",
              encoding: "utf8",
              content: excalidrawJson,
              byteLength: excalidrawJson.length,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const excalidrawPayload = await loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "diagram",
      entryPath: "board.excalidraw",
      dark: false,
    });
    expect(excalidrawPayload?.kind).toBe("diagram");
    if (excalidrawPayload?.kind === "diagram") {
      expect(excalidrawPayload.image.src).toContain("data:image/svg+xml");
    }
  });

  it("selects lightweight web thumbnail on compact/coarse viewports and notifies subscribers on viewport or media changes", () => {
    expect(shouldUseLightweightWebThumbnail(true)).toBe(true);
    expect(shouldUseLightweightWebThumbnail(false)).toBe(false);

    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    const mediaListeners = new Map<string, Set<() => void>>();
    let coarseMatches = false;
    let compactMatches = false;
    try {
      window.matchMedia = vi.fn((query: string) => {
        let set = mediaListeners.get(query);
        if (set === undefined) {
          set = new Set<() => void>();
          mediaListeners.set(query, set);
        }
        return {
          get matches() {
            if (query.includes("pointer: coarse")) return coarseMatches;
            if (query.includes("max-width")) return compactMatches;
            return false;
          },
          addEventListener: (_event: string, fn: () => void) => set.add(fn),
          removeEventListener: (_event: string, fn: () => void) => set.delete(fn),
        } as unknown as MediaQueryList;
      });

      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
      expect(shouldUseLightweightWebThumbnail()).toBe(false);

      const onChange = vi.fn();
      const unsubscribe = subscribeLightweightWebThumbnail(onChange);

      // Narrowing viewport switches default mode to lightweight and notifies subscriber on resize.
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      window.dispatchEvent(new Event("resize"));
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(shouldUseLightweightWebThumbnail()).toBe(true);

      // Widening back above 640px restores live preview mode.
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
      window.dispatchEvent(new Event("resize"));
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(shouldUseLightweightWebThumbnail()).toBe(false);

      // Switching pointer media query to coarse notifies subscribers even on wide viewports.
      coarseMatches = true;
      for (const [query, set] of mediaListeners) {
        if (query.includes("pointer: coarse")) {
          for (const fn of set) fn();
        }
      }
      expect(onChange).toHaveBeenCalledTimes(3);
      expect(shouldUseLightweightWebThumbnail()).toBe(true);

      // Unsubscribing last listener detaches window and matchMedia listeners cleanly.
      unsubscribe();
      coarseMatches = false;
      window.dispatchEvent(new Event("resize"));
      expect(onChange).toHaveBeenCalledTimes(3);
      for (const set of mediaListeners.values()) {
        expect(set.size).toBe(0);
      }
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
      window.matchMedia = origMatchMedia;
    }
  });

  it("shares complete raw image bytes in LRU cache, downsamples large/GIF thumbnails, and clears on reset", async () => {
    const rawPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const rawGif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2]);
    const rawGifBase64 = btoa(String.fromCharCode(...rawGif));

    // Truncated bytes must never enter the shared cache.
    setCachedArtifactImageBytes({
      artifactId: VALID_ID,
      version: 1,
      path: "partial.png",
      bytes: rawPng,
      mediaType: "image/png",
      truncated: true,
    });
    expect(
      getCachedArtifactImageBytes({ artifactId: VALID_ID, version: 1, path: "partial.png" }),
    ).toBeNull();

    // Complete bytes are stored and retrieved until clearArtifactThumbnailCache().
    setCachedArtifactImageBytes({
      artifactId: VALID_ID,
      version: 1,
      path: "full.png",
      bytes: rawPng,
      mediaType: "image/png",
    });
    expect(
      getCachedArtifactImageBytes({ artifactId: VALID_ID, version: 1, path: "full.png" })?.bytes,
    ).toEqual(rawPng);

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const next = `blob:thumb-${String(createdUrls.length + 1)}`;
      createdUrls.push(next);
      return next;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    const drawnSizes: Array<{ width: number; height: number }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
      if (tagName.toLowerCase() === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext: (kind: string) =>
            kind === "2d"
              ? {
                  drawImage: (_src: unknown, _x: number, _y: number, w: number, h: number) => {
                    drawnSizes.push({ width: w, height: h });
                  },
                }
              : null,
          toBlob: (cb: (blob: Blob | null) => void, type?: string) => {
            cb(new Blob([new Uint8Array([9, 9, 9])], { type: type ?? "image/webp" }));
          },
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tagName);
    }) as typeof document.createElement);

    const bitmapClosed = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({
        width: 1280,
        height: 640,
        close: bitmapClosed,
      })),
    );

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              artifactId: VALID_ID,
              version: 4,
              path: "anim.gif",
              sha256: "0".repeat(64),
              mediaType: "image/gif",
              byteLength: rawGif.byteLength,
              encoding: "base64",
              content: rawGifBase64,
              truncated: false,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    try {
      const thumb = await loadArtifactThumbnail({
        artifactId: VALID_ID,
        version: 4,
        kind: "image",
        entryPath: "anim.gif",
        dark: false,
      });

      expect(thumb?.kind).toBe("image");
      if (thumb?.kind === "image") {
        expect(thumb.mediaType).toBe("image/webp");
        expect(thumb.objectUrl).toBe("blob:thumb-1");
      }
      expect(drawnSizes).toEqual([{ width: 640, height: 320 }]);
      expect(bitmapClosed).toHaveBeenCalledTimes(1);

      // Original animated GIF bytes remain intact in shared byte cache for full-resolution Viewer playback.
      const cachedGif = getCachedArtifactImageBytes({
        artifactId: VALID_ID,
        version: 4,
        path: "anim.gif",
      });
      expect(cachedGif?.mediaType).toBe("image/gif");
      expect(cachedGif?.bytes).toEqual(rawGif);

      // Resetting artifactsStore automatically clears both thumbnail URLs and shared raw image bytes.
      artifactsStore.reset();
      expect(
        getCachedArtifactImageBytes({ artifactId: VALID_ID, version: 4, path: "anim.gif" }),
      ).toBeNull();
      expect(
        getCachedArtifactImageBytes({ artifactId: VALID_ID, version: 1, path: "full.png" }),
      ).toBeNull();
      expect(revokedUrls).toEqual(["blob:thumb-1"]);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("passes DOCUMENT_THUMBNAIL_MAX_BYTES limit when fetching Markdown thumbnails", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              path: "spec.md",
              mediaType: "text/markdown",
              encoding: "utf8",
              content: "# Spec\n\nSummary body",
              byteLength: 20,
              truncated: false,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const payload = await loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "document",
      entryPath: "spec.md",
      dark: false,
    });

    expect(payload).toEqual({ kind: "document", markdown: "# Spec\n\nSummary body" });
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as {
      payload: { args: Record<string, unknown> };
    };
    expect(body.payload.args.limit).toBe(DOCUMENT_THUMBNAIL_MAX_BYTES);
  });

  it("supports AbortSignal cancellation for queued, shared multi-subscriber, and sole in-flight thumbnail loads", async () => {
    const pendingFetches = new Map<
      string,
      {
        readonly resolve: (res: Response) => void;
        readonly signal: AbortSignal | null | undefined;
      }
    >();

    const makeDocResponse = (path: string) =>
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              path,
              mediaType: "text/markdown",
              encoding: "utf8",
              content: `# ${path}`,
              byteLength: path.length + 2,
              truncated: false,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const body = JSON.parse(String(init?.body)) as { payload: { args: { path: string } } };
      const filePath = body.payload.args.path;
      return new Promise<Response>((resolve, reject) => {
        pendingFetches.set(filePath, { resolve, signal: init?.signal });
        init?.signal?.addEventListener(
          "abort",
          () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
      });
    });

    // Occupy all 3 concurrency slots.
    const c1 = new AbortController();
    const p1 = loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "document",
      entryPath: "doc1.md",
      dark: false,
      signal: c1.signal,
    });
    const p2 = loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "document",
      entryPath: "doc2.md",
      dark: false,
    });
    const p3 = loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "document",
      entryPath: "doc3.md",
      dark: false,
    });

    // 4th request sits in waitQueue -> aborting it removes it from waitQueue without consuming a slot.
    const queuedAbort = new AbortController();
    const pQueued = loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "document",
      entryPath: "queued.md",
      dark: false,
      signal: queuedAbort.signal,
    });
    // 5th request waits behind 4th and should run immediately once slot 1 frees.
    const pFifth = loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "document",
      entryPath: "fifth.md",
      dark: false,
    });

    await vi.waitFor(() => expect(pendingFetches.size).toBe(3));
    queuedAbort.abort();
    await expect(pQueued).resolves.toBeNull();

    // Sole subscriber on doc1 aborts -> underlying fetch signal aborts and frees slot for fifth.md.
    const doc1Signal = pendingFetches.get("doc1.md")?.signal;
    expect(doc1Signal?.aborted).toBe(false);
    c1.abort();
    await expect(p1).resolves.toBeNull();
    expect(doc1Signal?.aborted).toBe(true);

    await vi.waitFor(() => expect(pendingFetches.has("fifth.md")).toBe(true));
    expect(pendingFetches.has("queued.md")).toBe(false);

    // Multi-subscriber on doc2: aborting subscriber A does NOT abort doc2 for subscriber B.
    const sharedAbortA = new AbortController();
    const sharedA = loadArtifactThumbnail({
      artifactId: VALID_ID,
      version: 1,
      kind: "document",
      entryPath: "doc2.md",
      dark: false,
      signal: sharedAbortA.signal,
    });
    sharedAbortA.abort();
    await expect(sharedA).resolves.toBeNull();
    expect(pendingFetches.get("doc2.md")?.signal?.aborted).toBe(false);

    pendingFetches.get("doc2.md")?.resolve(makeDocResponse("doc2.md"));
    pendingFetches.get("doc3.md")?.resolve(makeDocResponse("doc3.md"));
    pendingFetches.get("fifth.md")?.resolve(makeDocResponse("fifth.md"));

    await expect(p2).resolves.toEqual({ kind: "document", markdown: "# doc2.md" });
    await expect(p3).resolves.toEqual({ kind: "document", markdown: "# doc3.md" });
    await expect(pFifth).resolves.toEqual({ kind: "document", markdown: "# fifth.md" });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });
});

describe("ArtifactCreatePopover & blank draft helpers", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  const activeRoots: Array<{ readonly root: Root; readonly host: HTMLElement }> = [];

  const t: ArtifactsTranslate = (
    key: ArtifactsLocaleKey,
    params?: Record<string, string | number>,
  ) => {
    let template: string = zhLocale[key] ?? key;
    if (params !== undefined) {
      for (const [paramKey, value] of Object.entries(params)) {
        template = template.replaceAll(`{${paramKey}}`, String(value));
      }
    }
    return template;
  };

  function mountNode(node: ReturnType<typeof createElement>): HTMLElement {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(node);
    });
    activeRoots.push({ root, host });
    return host;
  }

  function mountPopover(props: {
    readonly creatingManual?: boolean;
    readonly templatesDismissed?: boolean;
    readonly onShowTemplates?: () => void;
    readonly onCreateBlank: (kind: "document" | "diagram", customTitle?: string) => void;
    readonly onCreateDraft: (prompt: string) => void;
  }): HTMLElement {
    const host = mountNode(createElement(ArtifactCreatePopover, { ...props, open: true, t }));
    return host;
  }

  function setInputValue(input: HTMLInputElement, value: string): void {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      valueSetter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  afterEach(() => {
    while (activeRoots.length > 0) {
      const entry = activeRoots.pop()!;
      act(() => {
        entry.root.unmount();
      });
      entry.host.remove();
    }
    document.body.innerHTML = "";
  });

  it("renders popover prompt bar and 6 grouped creation actions, submitting trimmed text on Enter and click", () => {
    const onCreateBlank = vi.fn();
    const onCreateDraft = vi.fn();
    mountPopover({ onCreateBlank, onCreateDraft });

    const kindButtons = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>("[data-create-kind]"),
    );
    expect(kindButtons.map((btn) => btn.dataset.createKind)).toEqual([
      "document",
      "whiteboard",
      "diagram",
      "web",
      "data",
      "image",
    ]);

    const input = document.body.querySelector<HTMLInputElement>("[data-artifacts-composer-input]")!;
    const submitBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-artifacts-composer-submit]",
    )!;
    expect(submitBtn.disabled).toBe(true);

    // Whitespace-only input keeps submit disabled and ignores Enter.
    setInputValue(input, "   ");
    expect(submitBtn.disabled).toBe(true);
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onCreateDraft).not.toHaveBeenCalled();

    // Non-empty input submits on Enter and clears composer.
    setInputValue(input, "  对比三种缓存架构  ");
    expect(submitBtn.disabled).toBe(false);
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onCreateDraft).toHaveBeenCalledTimes(1);
    expect(onCreateDraft).toHaveBeenLastCalledWith("对比三种缓存架构");
    expect(input.value).toBe("");
    expect(submitBtn.disabled).toBe(true);

    // Clicking the submit button submits trimmed text and clears composer.
    setInputValue(input, "  季度营收看板  ");
    act(() => {
      submitBtn.click();
    });
    expect(onCreateDraft).toHaveBeenCalledTimes(2);
    expect(onCreateDraft).toHaveBeenLastCalledWith("季度营收看板");
    expect(input.value).toBe("");
  });

  it("guards Enter submission during CJK IME composition and late closing Enter", () => {
    const onCreateBlank = vi.fn();
    const onCreateDraft = vi.fn();
    mountPopover({ onCreateBlank, onCreateDraft });
    const input = document.body.querySelector<HTMLInputElement>("[data-artifacts-composer-input]")!;

    setInputValue(input, "架构设计");

    // Enter while composing is ignored.
    act(() => {
      input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }),
      );
    });
    expect(onCreateDraft).not.toHaveBeenCalled();
    expect(input.value).toBe("架构设计");

    // Late Enter right after compositionend before keyup is also guarded by observeComposition.
    act(() => {
      input.dispatchEvent(new Event("compositionend", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onCreateDraft).not.toHaveBeenCalled();
    expect(input.value).toBe("架构设计");

    // keyCode 229 fallback guard.
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
      const imeEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(imeEvent, "keyCode", { value: 229 });
      input.dispatchEvent(imeEvent);
    });
    expect(onCreateDraft).not.toHaveBeenCalled();

    // Normal Enter after composition finishes submits cleanly.
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onCreateDraft).toHaveBeenCalledTimes(1);
    expect(onCreateDraft).toHaveBeenCalledWith("架构设计");
    expect(input.value).toBe("");
  });

  it("creates blank document/whiteboard directly and links popover input as custom title", () => {
    const onCreateBlank = vi.fn();
    const onCreateDraft = vi.fn();
    mountPopover({ onCreateBlank, onCreateDraft });
    const input = document.body.querySelector<HTMLInputElement>("[data-artifacts-composer-input]")!;
    const docBtn = document.body.querySelector<HTMLButtonElement>('[data-create-kind="document"]')!;
    const wbBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-create-kind="whiteboard"]',
    )!;

    // Empty input creates untitled blank artifacts.
    act(() => {
      docBtn.click();
    });
    expect(onCreateBlank).toHaveBeenLastCalledWith("document", undefined);

    act(() => {
      wbBtn.click();
    });
    expect(onCreateBlank).toHaveBeenLastCalledWith("diagram", undefined);

    // Non-empty input passes trimmed text as title and clears input.
    setInputValue(input, "  支付链路设计文档  ");
    act(() => {
      docBtn.click();
    });
    expect(onCreateBlank).toHaveBeenLastCalledWith("document", "支付链路设计文档");
    expect(input.value).toBe("");

    setInputValue(input, "  微服务拓扑白板  ");
    act(() => {
      wbBtn.click();
    });
    expect(onCreateBlank).toHaveBeenLastCalledWith("diagram", "微服务拓扑白板");
    expect(input.value).toBe("");
    expect(onCreateDraft).not.toHaveBeenCalled();
  });

  it("launches agent drafts for diagram/web/data/image with optional popover input", () => {
    const onCreateBlank = vi.fn();
    const onCreateDraft = vi.fn();
    mountPopover({ onCreateBlank, onCreateDraft });
    const input = document.body.querySelector<HTMLInputElement>("[data-artifacts-composer-input]")!;

    const cases: ReadonlyArray<{
      readonly kind: "diagram" | "web" | "data" | "image";
      readonly basePrompt: string;
      readonly topic: string;
    }> = [
      { kind: "diagram", basePrompt: zhLocale["library.createDiagramPrompt"], topic: "订单状态机" },
      { kind: "web", basePrompt: zhLocale["library.createWebPrompt"], topic: "产品定价计算器" },
      { kind: "data", basePrompt: zhLocale["library.createDataPrompt"], topic: "云厂商价格对比" },
      { kind: "image", basePrompt: zhLocale["library.createImagePrompt"], topic: "产品发布封面" },
    ];

    for (const entry of cases) {
      const btn = document.body.querySelector<HTMLButtonElement>(
        `[data-create-kind="${entry.kind}"]`,
      )!;

      // Without input: sends starter prompt.
      act(() => {
        btn.click();
      });
      expect(onCreateDraft).toHaveBeenLastCalledWith(entry.basePrompt);

      // With input: combines starter prompt + user topic and clears input.
      setInputValue(input, `  ${entry.topic}  `);
      act(() => {
        btn.click();
      });
      expect(onCreateDraft).toHaveBeenLastCalledWith(
        buildKindDraftPrompt(entry.basePrompt, entry.topic),
      );
      expect(input.value).toBe("");
    }

    expect(onCreateBlank).not.toHaveBeenCalled();
  });

  it("builds blank document and whiteboard payloads with custom title truncation and defaults", () => {
    expect(
      buildBlankArtifactDraft({
        kind: "document",
        untitledDocument: "未命名文档",
        untitledWhiteboard: "未命名白板",
      }),
    ).toEqual({
      kind: "document",
      title: "未命名文档",
      entryPath: "document.md",
      content: "# 未命名文档\n\n",
    });

    const longTitle = "A".repeat(80);
    const customDoc = buildBlankArtifactDraft({
      kind: "document",
      customTitle: `  ${longTitle}  `,
      untitledDocument: "未命名文档",
      untitledWhiteboard: "未命名白板",
    });
    expect(customDoc.title).toBe("A".repeat(60));
    expect(customDoc.content).toBe(`# ${longTitle}\n\n`);

    const customBoard = buildBlankArtifactDraft({
      kind: "diagram",
      customTitle: "  核心架构白板  ",
      untitledDocument: "未命名文档",
      untitledWhiteboard: "未命名白板",
    });
    expect(customBoard).toEqual({
      kind: "diagram",
      title: "核心架构白板",
      entryPath: "whiteboard.excalidraw",
      content: DEFAULT_BLANK_EXCALIDRAW_CONTENT,
    });
  });
});
