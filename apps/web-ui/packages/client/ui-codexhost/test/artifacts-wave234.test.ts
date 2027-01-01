import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_ANNOTATIONS_CLOSE,
  ARTIFACT_ANNOTATIONS_OPEN,
  ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
  ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
  ARTIFACTS_SHARE_PUBLISH_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
  ARTIFACTS_SHARE_UPDATE_METHOD,
  ARTIFACTS_WORKSPACE_SYNC_METHOD,
  generateArtifactShareAccessCode,
  normalizeArtifactShareAccessCode,
  type ArtifactCommentRecord,
  type ArtifactShareOfficialProfile,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  ArtifactsApiError,
  buildArtifactExportUrl,
} from "../src/client/artifacts/artifacts-api.ts";
import {
  ARTIFACTS_OPEN_LOCAL_METHOD,
  ARTIFACT_LOCAL_OPEN_UNAVAILABLE_CODE,
  canOpenArtifactLocally,
  claimOfficialShareSubdomain,
  getOfficialShareProfile,
  isLocalOpenUnavailableError,
  listArtifactComments,
  openArtifactLocal,
  publishArtifactShare,
  releaseOfficialShareSubdomain,
  setShareProviderConfig,
  syncArtifactWorkspace,
  updateArtifactShare,
} from "../src/client/artifacts/artifacts-api-extra.ts";
import {
  NEW_SUBDOMAIN_OPTION_VALUE,
  buildOfficialCustomShareUrl,
  resolveOfficialCustomAddressDraft,
  suggestCustomPathFromTitle,
  suggestDefaultSharePath,
  validateOfficialShareCustomPathInput,
  validateOfficialShareSubdomainInput,
} from "../src/client/artifacts/share/share-custom-address.ts";
import { ArtifactCommentsStore } from "../src/client/artifacts/annotations/artifact-comments-store.ts";
import { stripDuplicateTitlePrefix } from "../src/client/artifacts/library/ArtifactMiniPaper.tsx";
import { promotedUiCardsStore } from "../src/client/artifacts/promote-store.ts";
import { buildPassiveSvgImage } from "../src/client/artifacts/viewer/diagram-utils.ts";
import {
  buildDocumentEditorialMetaItems,
  extractProjectName,
  splitLeadingDocumentHeading,
} from "../src/client/artifacts/viewer/document-editorial.ts";
import {
  buildExportMenuItems,
  buildOverflowMenuItems,
  buildVersionMenuItems,
} from "../src/client/artifacts/viewer/viewer-bar-menus.ts";
import {
  buildWorkspaceMergePrompt,
  isValidWorkspaceSyncPathForKind,
  suggestWorkspacePath,
} from "../src/client/artifacts/viewer/WorkspaceSyncBar.tsx";
import { buildEditorConflictMergePrompt } from "../src/client/artifacts/viewer/ArtifactDocumentEditor.tsx";
import {
  DOCUMENT_ZOOM_DEFAULT,
  DOCUMENT_ZOOM_MAX,
  DOCUMENT_ZOOM_MIN,
  DOCUMENT_ZOOM_STORAGE_KEY,
  buildAskAgentPrompt,
  clampDocumentZoomPercent,
  collectAnnotatedHeadingIds,
  filterOutlineHeadings,
  readStoredDocumentZoom,
  stepDocumentZoomPercent,
  writeStoredDocumentZoom,
} from "../src/client/artifacts/viewer/viewer-reading-helpers.ts";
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
    expect(injected).toContain("installOpaqueSandboxShims");
    expect(injected).toContain("replaceState");
    expect(injected).toContain("localStorage");
    expect(injected).toContain('document,"cookie"');

    const standalone = injectArtifactWebHead(html, null, { colorScheme: "light", vars: {} });
    expect(standalone).toContain("connect-src 'none'");
    expect(standalone).toContain("localStorage");
    expect(standalone).not.toContain("parent.postMessage");
    expect(standalone).not.toContain("codexhost-artifact-host");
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

  it("calls workspaceSync RPC with relPath and optimistic lock parameters", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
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
      )
      .mockResolvedValueOnce(okRpcResponse({ comments: [] }));

    const res = await syncArtifactWorkspace({
      artifactId: ARTIFACT_ID,
      action: "bind",
      path: "docs/plan.md",
      baseVersion: 2,
      expectedDiskSha256: "oldsha",
    });
    expect(res.state).toBe("synced");
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_WORKSPACE_SYNC_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
    const syncBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as {
      payload: { args: Record<string, unknown> };
    };
    expect(syncBody.payload.args).toEqual({
      artifactId: ARTIFACT_ID,
      action: "bind",
      relPath: "docs/plan.md",
      baseVersion: 2,
      expectedDiskSha256: "oldsha",
    });

    await listArtifactComments({
      status: "draft",
      targetScope: { hostId: "local", scopeKind: "thread", threadId: "thr_9" },
    });
    const listBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body)) as {
      payload: { args: Record<string, unknown> };
    };
    expect(listBody.payload.args).toEqual({
      status: "draft",
      scopeKind: "thread",
      threadId: "thr_9",
    });
  });

  it("integrates workspace .md bind action and format suffixes into export, version, and overflow menus", () => {
    const t = ((key: string, params?: Record<string, unknown>) =>
      params?.version !== undefined ? `v${String(params.version)}` : key) as unknown as Parameters<
      typeof buildExportMenuItems
    >[3];

    const unboundDocExport = buildExportMenuItems("document", "document.md", false, t, {
      showBindWorkspace: true,
      projectName: "codex-host",
    });
    expect(unboundDocExport.map((item) => item.id)).toEqual([
      "export-heading",
      "export-docx",
      "export-pdf",
      "export-md",
      "export-html",
      "sep-export-actions",
      "bind-workspace",
      "copy-md",
    ]);
    expect(unboundDocExport.map((item) => ("value" in item ? item.value : undefined))).toEqual([
      undefined,
      ".docx",
      ".pdf",
      ".md",
      ".html",
      undefined,
      "codex-host",
      undefined,
    ]);

    const boundDocExport = buildExportMenuItems("document", "document.md", false, t, {
      showBindWorkspace: false,
    });
    expect(boundDocExport.map((item) => item.id)).toEqual([
      "export-heading",
      "export-docx",
      "export-pdf",
      "export-md",
      "export-html",
      "sep-export-actions",
      "copy-md",
    ]);

    const diagramExport = buildExportMenuItems("diagram", "flow.mmd", false, t, {
      showBindWorkspace: true,
      projectName: "codex-host",
    });
    expect(diagramExport.map((item) => item.id)).toEqual([
      "export-heading",
      "export-mmd",
      "export-svg",
      "export-png",
      "export-html",
      "sep-export-actions",
      "bind-workspace",
    ]);
    expect(diagramExport.map((item) => ("value" in item ? item.value : undefined))).toEqual([
      undefined,
      ".mmd",
      ".svg",
      ".png",
      ".html",
      undefined,
      "codex-host",
    ]);

    const diagramExportUnboundHidden = buildExportMenuItems("diagram", "flow.mmd", false, t, {
      showBindWorkspace: false,
    });
    expect(diagramExportUnboundHidden.some((item) => item.id === "bind-workspace")).toBe(false);

    const webExport = buildExportMenuItems("web", "index.html", false, t);
    expect(webExport.map((item) => ("value" in item ? item.value : undefined))).toEqual([
      undefined,
      ".html",
      ".zip",
    ]);

    const webExportBindable = buildExportMenuItems("web", "index.html", false, t, {
      showBindWorkspace: true,
      projectName: "codex-host",
    });
    expect(webExportBindable.map((item) => item.id)).toEqual([
      "export-heading",
      "export-html",
      "export-zip",
      "sep-export-actions",
      "bind-workspace",
    ]);

    expect(suggestWorkspacePath("Architecture Spec", "document", "document.md")).toBe(
      "docs/architecture-spec.md",
    );
    expect(suggestWorkspacePath("Quarterly Report", "document", "q4.pdf")).toBe(
      "docs/quarterly-report.pdf",
    );
    expect(suggestWorkspacePath("Order Flow", "diagram", "flow.mmd")).toBe("docs/order-flow.mmd");
    expect(suggestWorkspacePath("System Map", "diagram", "map.svg")).toBe("docs/system-map.svg");
    expect(suggestWorkspacePath("Whiteboard", "diagram", "board.excalidraw")).toBe(
      "docs/whiteboard.excalidraw",
    );
    expect(suggestWorkspacePath("Pricing Demo", "web", "index.html")).toBe(
      "reports/pricing-demo.html",
    );
    expect(suggestWorkspacePath("Sales Metrics", "data", "sales.xlsx")).toBe(
      "data/sales-metrics.xlsx",
    );
    expect(suggestWorkspacePath("Hero Banner", "image", "hero.webp")).toBe(
      "assets/hero-banner.webp",
    );

    expect(isValidWorkspaceSyncPathForKind("docs/report.pdf", "document")).toBe(true);
    expect(isValidWorkspaceSyncPathForKind("data/metrics.xlsx", "data")).toBe(true);
    expect(isValidWorkspaceSyncPathForKind("assets/hero.png", "image")).toBe(true);
    expect(isValidWorkspaceSyncPathForKind("docs/board.excalidraw", "diagram")).toBe(true);
    expect(isValidWorkspaceSyncPathForKind("docs/report.png", "document")).toBe(false);

    const pdfExport = buildExportMenuItems("document", "report.pdf", false, t);
    expect(pdfExport.map((item) => item.id)).toEqual(["export-heading", "download-original"]);
    const csvExport = buildExportMenuItems("data", "metrics.csv", false, t);
    expect(csvExport.map((item) => item.id)).toEqual([
      "export-heading",
      "download-original",
      "export-html",
    ]);
    const imgExport = buildExportMenuItems("image", "shot.png", false, t);
    expect(imgExport.map((item) => item.id)).toEqual([
      "export-heading",
      "download-original",
      "export-jpg",
    ]);
    expect(
      buildExportMenuItems("image", "photo.jpeg", true, t).find((item) => item.id === "export-png"),
    ).toMatchObject({ value: ".png", disabled: true });
    expect(buildExportMenuItems("image", "motion.gif", false, t).map((item) => item.id)).toEqual([
      "export-heading",
      "download-original",
    ]);
    const excalidrawExport = buildExportMenuItems("diagram", "board.excalidraw", false, t);
    expect(excalidrawExport.map((item) => item.id)).toEqual([
      "export-heading",
      "download-original",
      "export-svg",
      "export-png",
      "export-html",
    ]);

    const mergePrompt = buildWorkspaceMergePrompt({
      artifactId: ARTIFACT_ID,
      title: "Architecture Spec",
      headVersion: 4,
      boundPath: "docs/architecture-spec.md",
      diffResult: {
        artifactId: ARTIFACT_ID,
        boundPath: "docs/architecture-spec.md",
        state: "diverged",
        headVersion: 4,
        artifactSha256: "aaa",
        diskSha256: "bbb",
        lastSyncedSha256: "000",
        diskExists: true,
        oldText: "# Disk version",
        newText: "# Artifact version",
      },
    });
    expect(mergePrompt).toContain(`codexhost://artifact/${ARTIFACT_ID}?v=4`);
    expect(mergePrompt).toContain("docs/architecture-spec.md");
    expect(mergePrompt).toContain("# Disk version");
    expect(mergePrompt).toContain("# Artifact version");

    const editorMergePrompt = buildEditorConflictMergePrompt({
      artifactId: ARTIFACT_ID,
      title: "Architecture Spec",
      entryPath: "document.md",
      latestVersion: 5,
      draftContent: "# My local draft",
      latestContent: "# Remote latest",
    });
    expect(editorMergePrompt).toContain(`codexhost://artifact/${ARTIFACT_ID}?v=5`);
    expect(editorMergePrompt).toContain("# My local draft");
    expect(editorMergePrompt).toContain("# Remote latest");

    const versionMenu = buildVersionMenuItems([], 2, t, { includeHistoryAction: true });
    expect(versionMenu.map((item) => item.id)).toEqual([
      "2",
      "sep-version-history",
      "open-history",
    ]);

    const compareVersionMenu = buildVersionMenuItems([], 2, t, { includeHistoryAction: false });
    expect(compareVersionMenu.map((item) => item.id)).toEqual(["2"]);

    const desktopOverflow = buildOverflowMenuItems({
      isNarrow: false,
      isDeleted: false,
      showOutlineToggle: true,
      commentsCount: 0,
      exportItems: unboundDocExport,
      t,
    });
    expect(desktopOverflow.map((item) => item.id)).toEqual([
      "history",
      "rename",
      "sep-danger",
      "delete",
    ]);

    const narrowOverflow = buildOverflowMenuItems({
      isNarrow: true,
      isDeleted: false,
      showOutlineToggle: true,
      commentsCount: 0,
      exportItems: unboundDocExport,
      t,
    });
    expect(narrowOverflow.filter((item) => item.id === "bind-workspace")).toHaveLength(1);
  });

  it("extracts editorial document heading and metadata without duplicating leading H1", () => {
    expect(splitLeadingDocumentHeading("# Design Spec\n\nBody text")).toEqual({
      heading: "Design Spec",
      hasLeadingH1: true,
      body: "Body text",
    });

    expect(splitLeadingDocumentHeading("# Spec for `codexhost`\n\nBody")).toEqual({
      heading: null,
      hasLeadingH1: true,
      body: "# Spec for `codexhost`\n\nBody",
    });

    expect(splitLeadingDocumentHeading("## Section 1\n\nParagraph")).toEqual({
      heading: null,
      hasLeadingH1: false,
      body: "## Section 1\n\nParagraph",
    });

    expect(extractProjectName("/Users/dev/work/codex-host/")).toBe("codex-host");
    expect(extractProjectName("C:\\repo\\my-app\\")).toBe("my-app");
    expect(extractProjectName(null)).toBeNull();

    const t = ((key: string, params?: Record<string, unknown>) => {
      if (key === "version.label") return `v${String(params?.version)}`;
      if (key === "time.daysAgo") return `${String(params?.count)}d ago`;
      return key;
    }) as unknown as Parameters<typeof buildDocumentEditorialMetaItems>[0]["t"];

    expect(
      buildDocumentEditorialMetaItems({
        authorKind: "agent",
        projectPath: "/Users/dev/codex-host",
        version: 3,
        timestamp: "2026-12-25T00:00:00.000Z",
        nowMs: Date.parse("2026-12-28T00:00:00.000Z"),
        t,
      }),
    ).toEqual(["author.agent", "codex-host", "v3", "3d ago"]);
  });

  it("clamps/persists document text zoom, formats ask-agent prompts, and filters annotated outline headings", () => {
    expect(clampDocumentZoomPercent(40)).toBe(DOCUMENT_ZOOM_MIN);
    expect(clampDocumentZoomPercent(180)).toBe(DOCUMENT_ZOOM_MAX);
    expect(clampDocumentZoomPercent(Number.NaN)).toBe(DOCUMENT_ZOOM_DEFAULT);
    expect(stepDocumentZoomPercent(100, 1)).toBe(105);
    expect(stepDocumentZoomPercent(85, -1)).toBe(85);
    expect(stepDocumentZoomPercent(130, 1)).toBe(130);

    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    };
    vi.stubGlobal("window", { localStorage: fakeStorage });
    try {
      expect(readStoredDocumentZoom()).toBe(100);
      writeStoredDocumentZoom(115);
      expect(backing.get(DOCUMENT_ZOOM_STORAGE_KEY)).toBe("115");
      expect(readStoredDocumentZoom()).toBe(115);
      backing.set(DOCUMENT_ZOOM_STORAGE_KEY, "999");
      expect(readStoredDocumentZoom()).toBe(DOCUMENT_ZOOM_MAX);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(
      buildAskAgentPrompt({
        artifactId: ARTIFACT_ID,
        title: "Design [v2] Spec",
        version: 4,
        instruction: "  Tighten the migration checklist  ",
      }),
    ).toBe(
      `[Design (v2) Spec](codexhost://artifact/${ARTIFACT_ID}?v=4)\nTighten the migration checklist`,
    );
    expect(
      buildAskAgentPrompt({
        artifactId: ARTIFACT_ID,
        title: "Design Spec",
        version: 2,
        instruction: "   ",
      }),
    ).toBe("");

    const makeComment = (
      id: string,
      status: ArtifactCommentRecord["status"],
      anchor: ArtifactCommentRecord["anchor"],
    ): ArtifactCommentRecord => ({
      id,
      artifactId: ARTIFACT_ID,
      anchorVersion: 1,
      anchor,
      anchorStatus: "active",
      body: "Note",
      status,
      targetScope: null,
      sentAt: null,
      resolvedAt: status === "resolved" ? "2026-12-28T00:00:00.000Z" : null,
      resolvedBy: status === "resolved" ? "user" : null,
      replies: [],
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    });

    const annotatedIds = collectAnnotatedHeadingIds([
      makeComment("c1", "draft", {
        kind: "document_text",
        filePath: "doc.md",
        headingSlug: "Architecture",
        quote: "Layered boundaries",
      }),
      makeComment("c2", "resolved", {
        kind: "document_text",
        filePath: "doc.md",
        headingSlug: "Resolved-Section",
        quote: "Done",
      }),
      makeComment("c3", "sent", { kind: "general" }),
    ]);
    expect(Array.from(annotatedIds)).toEqual(["architecture"]);

    const headings = [
      { id: "overview", text: "Overview", depth: 2, index: 0 },
      { id: "architecture", text: "Architecture", depth: 2, index: 1 },
      { id: "resolved-section", text: "Resolved Section", depth: 2, index: 2 },
    ];
    expect(filterOutlineHeadings(headings, "", "all", annotatedIds).map((h) => h.id)).toEqual([
      "overview",
      "architecture",
      "resolved-section",
    ]);
    expect(filterOutlineHeadings(headings, "", "annotated", annotatedIds).map((h) => h.id)).toEqual(
      ["architecture"],
    );
    expect(
      filterOutlineHeadings(headings, "arch", "annotated", annotatedIds).map((h) => h.id),
    ).toEqual(["architecture"]);
    expect(
      filterOutlineHeadings(headings, "over", "annotated", annotatedIds).map((h) => h.id),
    ).toEqual([]);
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
    const configBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body)) as {
      payload: { args: Record<string, unknown> };
    };
    expect(configBody.payload.args).toEqual({
      provider: "cloudflare_byo",
      accountId: "cf_123456789",
      apiToken: "secret_token_xyz",
      subdomain: "art.example.com",
    });
  });

  it("calls official profile, subdomain claim/release, and custom publish/update RPCs", async () => {
    const profile: ArtifactShareOfficialProfile = {
      subdomains: ["alice"],
      maxSubdomains: 3,
      activeShares: 2,
      maxShares: 50,
      usedBytes: 4096,
      quotaBytes: 100 * 1024 * 1024,
      baseDomain: "chost.page",
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(okRpcResponse(profile))
      .mockResolvedValueOnce(
        okRpcResponse({ profile: { ...profile, subdomains: ["alice", "studio"] } }),
      )
      .mockResolvedValueOnce(okRpcResponse({ released: true }))
      .mockResolvedValueOnce(
        okRpcResponse({
          share: {
            artifactId: ARTIFACT_ID,
            provider: "official",
            remoteRef: "shr_custom",
            shareUrl: "https://alice.chost.page/pricing-calc/",
            accountId: "acc_1",
            titleSnapshot: "Pricing Calculator",
            publishedVersion: 1,
            revision: 1,
            accessMode: "public",
            expiresAt: "2027-01-26T00:00:00.000Z",
            publishedAt: "2026-12-27T00:00:00.000Z",
            updatedAt: "2026-12-27T00:00:00.000Z",
          },
        }),
      )
      .mockResolvedValueOnce(
        okRpcResponse({
          share: {
            artifactId: ARTIFACT_ID,
            provider: "official",
            remoteRef: "shr_custom",
            shareUrl: "https://alice.chost.page/",
            accountId: "acc_1",
            titleSnapshot: "Pricing Calculator",
            publishedVersion: 2,
            revision: 2,
            accessMode: "public",
            expiresAt: "2027-01-26T00:00:00.000Z",
            publishedAt: "2026-12-27T00:00:00.000Z",
            updatedAt: "2026-12-27T01:00:00.000Z",
          },
        }),
      );

    const loaded = await getOfficialShareProfile();
    expect(loaded.subdomains).toEqual(["alice"]);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      `api/${ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );

    const claimed = await claimOfficialShareSubdomain("  Studio ");
    expect(claimed?.subdomains).toEqual(["alice", "studio"]);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      `api/${ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD}`,
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"subdomain":"studio"'),
      }),
    );

    const released = await releaseOfficialShareSubdomain("Studio");
    expect(released).toBeNull();
    expect(fetchSpy).toHaveBeenNthCalledWith(
      3,
      `api/${ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD}`,
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"subdomain":"studio"'),
      }),
    );

    const published = await publishArtifactShare({
      artifactId: ARTIFACT_ID,
      version: 1,
      provider: "official",
      accessMode: "code",
      accessCode: "k6sh",
      ttlDays: 30,
      customSubdomain: "alice",
      customPath: "pricing-calc",
    });
    expect(published.share.shareUrl).toBe("https://alice.chost.page/pricing-calc/");
    expect(fetchSpy).toHaveBeenNthCalledWith(
      4,
      `api/${ARTIFACTS_SHARE_PUBLISH_METHOD}`,
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"accessCode":"k6sh"'),
      }),
    );

    const updated = await updateArtifactShare({
      artifactId: ARTIFACT_ID,
      version: 2,
      provider: "official",
      remoteRef: "shr_custom",
      accessMode: "code",
      accessCode: "m8pq",
      customSubdomain: "alice",
      customPath: "",
    });
    expect(updated.share.publishedVersion).toBe(2);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      5,
      `api/${ARTIFACTS_SHARE_UPDATE_METHOD}`,
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"accessCode":"m8pq"'),
      }),
    );

    const generated = generateArtifactShareAccessCode();
    expect(generated).toMatch(/^[2-9a-hjkmnp-z]{4}$/u);
    expect(normalizeArtifactShareAccessCode(" K6-SH ")).toBe("k6sh");
    expect(normalizeArtifactShareAccessCode("team2026")).toBe("team2026");
    expect(normalizeArtifactShareAccessCode("ab")).toBeNull();
    expect(normalizeArtifactShareAccessCode("bad!code")).toBeNull();
    expect(normalizeArtifactShareAccessCode("12345678901234567")).toBeNull();
  });

  it("validates custom subdomains, paths, title slugs, and URL previews", () => {
    expect(validateOfficialShareSubdomainInput("")).toEqual({ normalized: null, issue: "empty" });
    expect(validateOfficialShareSubdomainInput("API")).toEqual({
      normalized: null,
      issue: "reserved",
    });
    expect(validateOfficialShareSubdomainInput("-bad")).toEqual({
      normalized: null,
      issue: "invalid",
    });
    expect(validateOfficialShareSubdomainInput("Alice", ["alice"])).toEqual({
      normalized: "alice",
      issue: "already_claimed",
    });
    expect(validateOfficialShareSubdomainInput("  My-Site  ", ["alice"])).toEqual({
      normalized: "my-site",
      issue: null,
    });

    expect(validateOfficialShareCustomPathInput("")).toEqual({ normalized: "", issue: null });
    expect(validateOfficialShareCustomPathInput("/Docs/Q4/")).toEqual({
      normalized: "docs/q4",
      issue: null,
    });
    expect(validateOfficialShareCustomPathInput("a/b/c/d")).toEqual({
      normalized: null,
      issue: "invalid",
    });
    expect(validateOfficialShareCustomPathInput("../secret")).toEqual({
      normalized: null,
      issue: "invalid",
    });

    expect(suggestCustomPathFromTitle("Q4 Pricing Calculator!")).toBe("q4-pricing-calculator");
    expect(suggestCustomPathFromTitle("纯中文标题")).toBe("");

    expect(suggestDefaultSharePath("Q4 Pricing Calculator!", ARTIFACT_ID)).toBe(
      "q4-pricing-calculator",
    );
    const zhDefaultA = suggestDefaultSharePath("纯中文标题", "art_zh_alpha");
    const zhDefaultB = suggestDefaultSharePath("纯中文标题", "art_zh_beta");
    expect(zhDefaultA).toMatch(/^[a-hjkmnp-z2-9]{6}$/u);
    expect(zhDefaultB).toMatch(/^[a-hjkmnp-z2-9]{6}$/u);
    expect(zhDefaultA).toBe(suggestDefaultSharePath("", "art_zh_alpha"));
    expect(zhDefaultA).not.toBe(zhDefaultB);
    expect(validateOfficialShareCustomPathInput(zhDefaultA)).toEqual({
      normalized: zhDefaultA,
      issue: null,
    });
    const randomFallback = suggestDefaultSharePath("");
    expect(randomFallback).toMatch(/^[a-hjkmnp-z2-9]{6}$/u);
    expect(validateOfficialShareCustomPathInput(randomFallback)).toEqual({
      normalized: randomFallback,
      issue: null,
    });

    expect(buildOfficialCustomShareUrl("alice", "", "chost.page")).toBe(
      "https://alice.chost.page/",
    );
    expect(buildOfficialCustomShareUrl("alice", "team/demo", "chost.page")).toBe(
      "https://alice.chost.page/team/demo/",
    );

    // Unclaimed user must enter a valid personal domain before publishing.
    const unclaimedEmptyDraft = resolveOfficialCustomAddressDraft({
      claimedSubdomains: [],
      maxSubdomains: 1,
      selectedSubdomain: NEW_SUBDOMAIN_OPTION_VALUE,
      newSubdomainInput: "",
      customPathInput: "q1-plan",
    });
    expect(unclaimedEmptyDraft.usingNewSubdomain).toBe(true);
    expect(unclaimedEmptyDraft.subdomainIssue).toBe("empty");
    expect(unclaimedEmptyDraft.effectivePath).toBe("q1-plan");
    expect(unclaimedEmptyDraft.previewUrl).toBeNull();
    expect(unclaimedEmptyDraft.canPublish).toBe(false);
    expect(unclaimedEmptyDraft.publishParams).toEqual({});

    // First-time publish auto-claims a valid new subdomain with root path.
    const firstClaimDraft = resolveOfficialCustomAddressDraft({
      claimedSubdomains: [],
      maxSubdomains: 3,
      selectedSubdomain: NEW_SUBDOMAIN_OPTION_VALUE,
      newSubdomainInput: "Team-Alpha",
      customPathInput: "",
    });
    expect(firstClaimDraft.usingNewSubdomain).toBe(true);
    expect(firstClaimDraft.canPublish).toBe(true);
    expect(firstClaimDraft.previewUrl).toBe("https://team-alpha.chost.page/");
    expect(firstClaimDraft.publishParams).toEqual({
      customSubdomain: "team-alpha",
      customPath: "",
    });

    // Claimed single subdomain defaults directly to personal domain + prefilled path.
    const claimedDefaultDraft = resolveOfficialCustomAddressDraft({
      claimedSubdomains: ["alice"],
      maxSubdomains: 1,
      selectedSubdomain: "alice",
      newSubdomainInput: "",
      customPathInput: zhDefaultA,
    });
    expect(claimedDefaultDraft.usingNewSubdomain).toBe(false);
    expect(claimedDefaultDraft.canClaimMore).toBe(false);
    expect(claimedDefaultDraft.canPublish).toBe(true);
    expect(claimedDefaultDraft.previewUrl).toBe(`https://alice.chost.page/${zhDefaultA}/`);
    expect(claimedDefaultDraft.publishParams).toEqual({
      customSubdomain: "alice",
      customPath: zhDefaultA,
    });

    // Existing subdomain selected with invalid path blocks publish.
    const invalidPathDraft = resolveOfficialCustomAddressDraft({
      claimedSubdomains: ["alice", "bob"],
      maxSubdomains: 3,
      selectedSubdomain: "bob",
      newSubdomainInput: "",
      customPathInput: "__chost_unlock",
    });
    expect(invalidPathDraft.usingNewSubdomain).toBe(false);
    expect(invalidPathDraft.pathIssue).toBe("invalid");
    expect(invalidPathDraft.canPublish).toBe(false);
  });
});

describe("Wave 13B local open detection & export menu", () => {
  it("detects local open capability across loopback, file protocol, remote hostId, and public hosts", () => {
    try {
      vi.stubGlobal("window", { location: { protocol: "http:", hostname: "localhost" } });
      expect(canOpenArtifactLocally()).toBe(true);
      expect(canOpenArtifactLocally("local")).toBe(true);
      expect(canOpenArtifactLocally("peer-remote-1")).toBe(false);

      vi.stubGlobal("window", { location: { protocol: "http:", hostname: "127.0.0.1" } });
      expect(canOpenArtifactLocally()).toBe(true);
      expect(canOpenArtifactLocally("peer-office")).toBe(false);

      vi.stubGlobal("window", { location: { protocol: "http:", hostname: "[::1]" } });
      expect(canOpenArtifactLocally()).toBe(true);

      vi.stubGlobal("window", { location: { protocol: "file:", hostname: "" } });
      expect(canOpenArtifactLocally()).toBe(true);

      vi.stubGlobal("window", { location: { protocol: "https:", hostname: "app.chost.dev" } });
      expect(canOpenArtifactLocally()).toBe(false);

      vi.stubGlobal("window", { location: { protocol: "http:", hostname: "192.168.1.42" } });
      expect(canOpenArtifactLocally()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("calls codexhost/artifacts/openLocal RPC and recognizes unavailable errors for fallback", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      okRpcResponse({
        opened: true,
        mode: "reveal",
        source: "workspace",
        path: "/repo/docs/spec.pdf",
      }),
    );

    const res = await openArtifactLocal(ARTIFACT_ID, {
      version: 2,
      path: "docs/spec.pdf",
      mode: "reveal",
    });
    expect(res).toEqual({
      opened: true,
      mode: "reveal",
      source: "workspace",
      path: "/repo/docs/spec.pdf",
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      `api/${ARTIFACTS_OPEN_LOCAL_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as {
      payload: { args: Record<string, unknown> };
    };
    expect(body.payload.args).toEqual({
      artifactId: ARTIFACT_ID,
      version: 2,
      path: "docs/spec.pdf",
      mode: "reveal",
    });

    expect(
      isLocalOpenUnavailableError(
        new ArtifactsApiError("Remote access", ARTIFACT_LOCAL_OPEN_UNAVAILABLE_CODE),
      ),
    ).toBe(true);
    expect(
      isLocalOpenUnavailableError(new ArtifactsApiError("Unknown method", "METHOD_NOT_FOUND")),
    ).toBe(true);
    expect(
      isLocalOpenUnavailableError(new ArtifactsApiError("HTTP 404", "gateway/http-error")),
    ).toBe(true);
    expect(isLocalOpenUnavailableError(new ArtifactsApiError("Disk busy", "INTERNAL_ERROR"))).toBe(
      false,
    );
  });

  it("shows open-local, reveal-local, and download-copy in local mode and hides them in remote mode", () => {
    const t = ((key: string) => key) as unknown as Parameters<typeof buildExportMenuItems>[3];

    const localDoc = buildExportMenuItems("document", "spec.md", false, t, { canOpenLocal: true });
    expect(localDoc.slice(0, 5).map((item) => item.id)).toEqual([
      "open-local",
      "reveal-local",
      "sep-local-open",
      "export-heading",
      "export-docx",
    ]);

    const localPdf = buildExportMenuItems("document", "report.pdf", false, t, {
      canOpenLocal: true,
    });
    expect(localPdf.map((item) => item.id)).toEqual([
      "open-local",
      "reveal-local",
      "sep-local-open",
      "export-heading",
      "download-original",
    ]);
    const localPdfDownload = localPdf.find((item) => item.id === "download-original");
    expect(localPdfDownload && "label" in localPdfDownload ? localPdfDownload.label : null).toBe(
      "action.downloadCopy",
    );

    const remotePdf = buildExportMenuItems("document", "report.pdf", false, t, {
      canOpenLocal: false,
    });
    expect(remotePdf.map((item) => item.id)).toEqual(["export-heading", "download-original"]);
    const remotePdfDownload = remotePdf.find((item) => item.id === "download-original");
    expect(remotePdfDownload && "label" in remotePdfDownload ? remotePdfDownload.label : null).toBe(
      "action.downloadOriginal",
    );

    const localDiagram = buildExportMenuItems("diagram", "flow.mmd", false, t, {
      canOpenLocal: true,
    });
    expect(localDiagram.slice(0, 3).map((item) => item.id)).toEqual([
      "open-local",
      "reveal-local",
      "sep-local-open",
    ]);

    const localWeb = buildExportMenuItems("web", "index.html", false, t, { canOpenLocal: true });
    expect(localWeb.slice(0, 4).map((item) => item.id)).toEqual([
      "open-local",
      "reveal-local",
      "sep-local-open",
      "export-heading",
    ]);

    const localData = buildExportMenuItems("data", "metrics.xlsx", false, t, {
      canOpenLocal: true,
    });
    const localDataDownload = localData.find((item) => item.id === "download-original");
    expect(localDataDownload && "label" in localDataDownload ? localDataDownload.label : null).toBe(
      "action.downloadCopy",
    );

    const localImage = buildExportMenuItems("image", "hero.png", false, t, {
      canOpenLocal: true,
    });
    const localImageDownload = localImage.find((item) => item.id === "download-original");
    expect(
      localImageDownload && "label" in localImageDownload ? localImageDownload.label : null,
    ).toBe("action.downloadCopy");
  });
});
