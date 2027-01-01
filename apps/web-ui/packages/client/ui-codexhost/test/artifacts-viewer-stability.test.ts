// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_ERROR_CODES,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_LIST_VERSIONS_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  ARTIFACTS_WORKSPACE_SYNC_METHOD,
  type ArtifactDetail,
  type ArtifactWorkspaceSyncResult,
} from "@codexhost/shared-contracts/artifacts";
import { DOMParser as PMDOMParser } from "prosemirror-model";
import { ArtifactsApiError, callArtifactsRpc } from "../src/client/artifacts/artifacts-api.ts";
import {
  artifactsStore,
  type AskAgentDispatchRequest,
} from "../src/client/artifacts/artifacts-store.ts";
import type { ArtifactsLocaleKey, ArtifactsTranslate } from "../src/client/artifacts/locales.ts";
import zhLocale from "../src/client/artifacts/locales/zh.json";
import { ArtifactDocumentView } from "../src/client/artifacts/viewer/ArtifactDocumentView.tsx";
import { ArtifactViewer } from "../src/client/artifacts/viewer/ArtifactViewer.tsx";
import { LazyArtifactMobileSheet } from "../src/client/artifacts/viewer/LazyArtifactViewerSurfaces.tsx";
import { WorkspaceSyncBar } from "../src/client/artifacts/viewer/WorkspaceSyncBar.tsx";
import { richMarkdownSchema } from "../src/client/artifacts/viewer/editor/markdown-rich-codec.ts";
import { useArtifactViewer } from "../src/client/artifacts/viewer/use-artifact-viewer.ts";
import { formatArtifactLoadError } from "../src/client/artifacts/viewer/viewer-error.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ARTIFACT_A = "art_01JXYZ1234567890ABCDEFGHJA";
const ARTIFACT_B = "art_01JXYZ1234567890ABCDEFGHJB";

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

function okRpcResponse(value: unknown): Response {
  return new Response(JSON.stringify({ result: { ok: true, value } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function errRpcResponse(code: string, message: string, data?: unknown): Response {
  return new Response(
    JSON.stringify({
      result: { ok: false, error: { code, message, ...(data !== undefined ? { data } : {}) } },
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

function makeDetail(version: number, artifactId = ARTIFACT_A): ArtifactDetail {
  return {
    artifact: {
      id: artifactId,
      kind: "document",
      title: "Architecture Spec",
      excerpt: "Spec excerpt",
      entryPath: "document.md",
      projectPath: "/repo",
      originThreadId: "thr_origin_1",
      originRoomId: null,
      sourceUiCardId: null,
      workspaceSyncPath: "docs/spec.md",
      headVersion: version,
      fileCount: 1,
      totalBytes: 256,
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T01:00:00.000Z",
      deletedAt: null,
    },
    version: {
      version,
      authorKind: "agent",
      authorId: null,
      summary: `v${version}`,
      restoredFromVersion: null,
      fileCount: 1,
      totalBytes: 256,
      createdAt: "2026-12-28T01:00:00.000Z",
    },
    files: [
      {
        path: "document.md",
        mediaType: "text/markdown",
        bytes: 256,
        sha256: `sha_${version}`,
      },
    ],
  };
}

const activeRoots: Array<{ readonly root: Root; readonly host: HTMLElement }> = [];

function mount(node: ReturnType<typeof createElement>): {
  readonly host: HTMLElement;
  readonly rerender: (next: ReturnType<typeof createElement>) => void;
} {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  activeRoots.push({ root, host });
  return {
    host,
    rerender: (next) => {
      act(() => {
        root.render(next);
      });
    },
  };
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
  artifactsStore.reset();
  vi.restoreAllMocks();
});

describe("ArtifactDocumentView edit mode stability (P0)", () => {
  it("renders Markdown edit mode with hostId and originThreadId without ReferenceError", () => {
    const { host } = mount(
      createElement(ArtifactDocumentView, {
        artifactId: ARTIFACT_A,
        hostId: "remote-host-1",
        originThreadId: "thr_origin_1",
        mode: "edit",
        layoutTier: "wide",
        containerWidth: 960,
        canSplitEdit: true,
        title: "Architecture Spec",
        activeVersion: 2,
        content: "# Title\n\nBody text",
        entryPath: "document.md",
        headings: [],
        anchorSeq: 0,
        outlineOpen: false,
        onCloseOutline: () => {},
        diff: null,
        diffLoading: false,
        compareFromVersion: 1,
        compareToVersion: 2,
        draft: "# Title\n\nEdited body",
        isDirty: true,
        saving: false,
        conflict: null,
        onDraftChange: () => {},
        onSave: () => {},
        onCancelEdit: () => {},
        onReloadLatest: () => {},
        onNotify: () => {},
        t,
      }),
    );

    expect(host.querySelector("[data-artifact-edit-view]")).not.toBeNull();
    expect(host.querySelector("[data-artifact-editor-ask-slot]")).not.toBeNull();
  });

  it("drops unsafe link protocols during ProseMirror parseDOM and preserves safe links", () => {
    const wrapper = document.createElement("div");
    wrapper.innerHTML =
      '<p><a href="javascript:alert(1)">Evil</a> and <a href="data:text/html,x">Data</a> and <a href="https://example.com/ok">Safe</a></p>';
    const doc = PMDOMParser.fromSchema(richMarkdownSchema).parse(wrapper);
    const hrefs: string[] = [];
    doc.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type === richMarkdownSchema.marks.link) {
          hrefs.push(String(mark.attrs.href));
        }
      }
    });
    expect(hrefs).toEqual(["https://example.com/ok"]);
    expect(doc.textContent).toBe("Evil and Data and Safe");
  });
});

describe("useArtifactViewer 409 conflict reloadLatest (P1)", () => {
  it("advances draftBaseVersionRef to latest version after reloadLatest so subsequent save succeeds without 409", async () => {
    const submittedBaseVersions: number[] = [];
    let currentHead = 1;
    let currentText = "# v1 content";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body
        ? (JSON.parse(String(init.body)) as { payload?: { args?: Record<string, unknown> } })
        : {};
      const args = body.payload?.args ?? {};

      if (url.endsWith(ARTIFACTS_GET_METHOD)) {
        return okRpcResponse(makeDetail(currentHead));
      }
      if (url.endsWith(ARTIFACTS_READ_FILE_METHOD)) {
        return okRpcResponse({
          artifactId: ARTIFACT_A,
          version: currentHead,
          path: "document.md",
          mediaType: "text/markdown",
          content: currentText,
        });
      }
      if (url.endsWith(ARTIFACTS_LIST_VERSIONS_METHOD)) {
        return okRpcResponse({ versions: [] });
      }
      if (url.endsWith(ARTIFACTS_UPDATE_USER_EDIT_METHOD)) {
        const baseVersion = Number(args.baseVersion);
        submittedBaseVersions.push(baseVersion);
        if (baseVersion !== currentHead) {
          return errRpcResponse(ARTIFACT_ERROR_CODES.VERSION_CONFLICT, "Version conflict", {
            latestVersion: currentHead,
          });
        }
        currentHead += 1;
        currentText = String(args.content ?? "");
        return okRpcResponse(makeDetail(currentHead));
      }
      return okRpcResponse({});
    });

    const notifications: string[] = [];
    let latestState!: ReturnType<typeof useArtifactViewer>;

    function Harness() {
      latestState = useArtifactViewer({
        artifactId: ARTIFACT_A,
        requestSeq: 1,
        onNotify: (msg) => notifications.push(msg),
        t,
      });
      return null;
    }

    mount(createElement(Harness));

    await vi.waitFor(() => {
      expect(latestState.loading).toBe(false);
      expect(latestState.content).toBe("# v1 content");
    });

    // Enter edit mode on v1 and type local changes.
    act(() => {
      latestState.setMode("edit");
      latestState.syncDraftBaseVersion(1);
      latestState.setDraft("# my v1 edit");
    });

    // Remote/agent updates artifact to v2 before we save.
    currentHead = 2;
    currentText = "# agent v2 content";

    // First save hits 409 conflict and captures v2 latestContent.
    await act(async () => {
      await latestState.handleSave();
    });
    expect(submittedBaseVersions).toEqual([1]);
    expect(latestState.conflict).toEqual({
      latestVersion: 2,
      latestContent: "# agent v2 content",
    });

    // Click "Load latest": clears conflict, updates content & draft to v2, and advances baseVersion to 2.
    await act(async () => {
      await latestState.handleReloadLatest();
    });

    await vi.waitFor(() => {
      expect(latestState.conflict).toBeNull();
      expect(latestState.content).toBe("# agent v2 content");
      expect(latestState.draft).toBe("# agent v2 content");
      expect(latestState.detail?.artifact.headVersion).toBe(2);
    });
    expect(notifications.some((n) => n.includes("v2"))).toBe(true);

    // Make a new edit on top of v2 and save -> must send baseVersion 2 and succeed (creating v3).
    act(() => {
      latestState.setDraft("# agent v2 content\n+ user edit");
    });
    await act(async () => {
      await latestState.handleSave();
    });

    expect(submittedBaseVersions).toEqual([1, 2]);
    expect(latestState.conflict).toBeNull();
    expect(latestState.detail?.artifact.headVersion).toBe(3);
    expect(latestState.mode).toBe("read");
  });
});

describe("WorkspaceSyncBar concurrency & hostId routing (P2)", () => {
  it("forwards hostId in handleAskAgentMerge and ignores stale diff responses after switching artifactId", async () => {
    const dispatched: AskAgentDispatchRequest[] = [];
    const disposeAsk = artifactsStore.setAskAgentHandler((req) => {
      dispatched.push(req);
      return "sent_origin";
    });
    artifactsStore.setIsLibraryActiveResolver(() => true);

    let holdDiff = false;
    let resolveDiffA: ((res: Response) => void) | null = null;
    const syncedStatus = (
      id: string,
      state: ArtifactWorkspaceSyncResult["state"],
    ): ArtifactWorkspaceSyncResult => ({
      artifactId: id,
      boundPath: "docs/spec.md",
      state,
      headVersion: 2,
      artifactSha256: "aaa",
      diskSha256: state === "diverged" ? "bbb" : "aaa",
      lastSyncedSha256: "000",
      diskExists: true,
      oldText: "# disk",
      newText: "# artifact",
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body
        ? (JSON.parse(String(init.body)) as { payload?: { args?: Record<string, unknown> } })
        : {};
      const args = body.payload?.args ?? {};
      if (url.endsWith(ARTIFACTS_WORKSPACE_SYNC_METHOD)) {
        const artId = String(args.artifactId);
        const action = String(args.action);
        if (action === "status") {
          return okRpcResponse(syncedStatus(artId, "diverged"));
        }
        if (action === "diff" && artId === ARTIFACT_A && holdDiff) {
          return await new Promise<Response>((resolve) => {
            resolveDiffA = resolve;
          });
        }
        if (action === "diff") {
          return okRpcResponse(syncedStatus(artId, "diverged"));
        }
        return okRpcResponse(syncedStatus(artId, "synced"));
      }
      return okRpcResponse({});
    });

    try {
      const notifications: string[] = [];
      const baseProps = {
        title: "Spec",
        kind: "document" as const,
        entryPath: "document.md",
        headVersion: 2,
        workspaceSyncPath: "docs/spec.md",
        originThreadId: "thr_origin_remote",
        projectPath: "/repo",
        bindModalOpen: false,
        onBindModalOpenChange: () => {},
        hostId: "remote-ssh-1",
        onSynced: () => {},
        onNotify: (msg: string) => notifications.push(msg),
        t,
      };

      const { host, rerender } = mount(
        createElement(WorkspaceSyncBar, { ...baseProps, artifactId: ARTIFACT_A }),
      );

      await vi.waitFor(() => {
        expect(host.querySelector('[data-artifact-workspace-sync="diverged"]')).not.toBeNull();
      });

      // 1. Click "Ask agent to merge" and confirm hostId is passed to dispatchAskAgent.
      const askMergeBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes(t("sync.askAgentMerge")),
      );
      expect(askMergeBtn).toBeDefined();

      act(() => {
        askMergeBtn!.click();
      });
      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      expect(dispatched[0]?.hostId).toBe("remote-ssh-1");
      expect(dispatched[0]?.originThreadId).toBe("thr_origin_remote");

      // 2. Start diff on ARTIFACT_A, then switch to ARTIFACT_B before ARTIFACT_A's diff resolves.
      holdDiff = true;
      const diffBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes(t("sync.compareAndSync")),
      );
      expect(diffBtn).toBeDefined();

      act(() => {
        diffBtn!.click();
      });
      await vi.waitFor(() => expect(resolveDiffA).toBeTypeOf("function"));

      rerender(createElement(WorkspaceSyncBar, { ...baseProps, artifactId: ARTIFACT_B }));

      // Resolve stale diff for ARTIFACT_A after switching to ARTIFACT_B.
      await act(async () => {
        resolveDiffA!(okRpcResponse(syncedStatus(ARTIFACT_A, "diverged")));
        await Promise.resolve();
      });

      // Stale diff modal for ARTIFACT_A must NOT open on ARTIFACT_B.
      expect(document.body.textContent).not.toContain(t("sync.diffModalTitle"));
    } finally {
      disposeAsk();
      artifactsStore.setIsLibraryActiveResolver(undefined);
    }
  });
});

describe("LazyArtifactViewerSurfaces first-paint decoupling (P2)", () => {
  it("does not statically import heavy viewer surfaces from register-artifacts.ts and renders null for closed mobile sheet", () => {
    const registerPath = path.resolve(
      import.meta.dirname,
      "../src/client/artifacts/register-artifacts.ts",
    );
    const registerSource = readFileSync(registerPath, "utf8");
    expect(registerSource).not.toContain("./viewer/ArtifactSidebarTab.tsx");
    expect(registerSource).not.toContain("./viewer/ArtifactMobileSheet.tsx");
    expect(registerSource).toContain("./viewer/LazyArtifactViewerSurfaces.tsx");

    const { host } = mount(createElement(LazyArtifactMobileSheet, { t }));
    expect(host.innerHTML).toBe("");
  });
});

describe("ArtifactViewer load failure reasons and close action (#3679)", () => {
  it("formats readable failure causes without leaking raw HTML", () => {
    expect(
      formatArtifactLoadError(
        new ArtifactsApiError("Remote Host peer-1 is unavailable", "remote/host-unavailable"),
        t,
      ),
    ).toEqual({
      title: t("error.loadFailed"),
      detail: t("error.hostUnavailable"),
    });

    expect(formatArtifactLoadError(new ArtifactsApiError("HTTP 504", "gateway/http"), t)).toEqual({
      title: t("error.loadFailed"),
      detail: `${t("error.timeout")} (HTTP 504)`,
    });

    expect(formatArtifactLoadError(new TypeError("Failed to fetch"), t)).toEqual({
      title: t("error.loadFailed"),
      detail: t("error.networkFailed"),
    });

    expect(formatArtifactLoadError(new Error("<b>Gateway</b>   reset\nstream"), t)).toEqual({
      title: t("error.loadFailed"),
      detail: "Gateway reset stream",
    });

    expect(
      formatArtifactLoadError(
        new ArtifactsApiError(
          `File "poster.html" not found in artifact ${ARTIFACT_A} v2`,
          ARTIFACT_ERROR_CODES.NOT_FOUND,
        ),
        t,
      ),
    ).toEqual({
      title: t("error.notFound"),
      detail: `File "poster.html" not found in artifact ${ARTIFACT_A} v2`,
    });
  });

  it("extracts server error details on HTTP errors and handles non-JSON proxy bodies cleanly", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            result: {
              ok: false,
              error: { code: "remote/host-unavailable", message: "Peer offline" },
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response("<html><body>502 Bad Gateway</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      );

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => {
          throw new TypeError("Failed to fetch");
        },
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => {
          throw new DOMException("The operation was aborted.", "AbortError");
        },
      } as unknown as Response);

    await expect(
      callArtifactsRpc(ARTIFACTS_GET_METHOD, { artifactId: ARTIFACT_A }),
    ).rejects.toMatchObject({
      code: "remote/host-unavailable",
      message: "HTTP 503: Peer offline",
    });

    await expect(
      callArtifactsRpc(ARTIFACTS_GET_METHOD, { artifactId: ARTIFACT_A }),
    ).rejects.toMatchObject({
      code: "gateway/invalid-response",
    });

    await expect(
      callArtifactsRpc(ARTIFACTS_GET_METHOD, { artifactId: ARTIFACT_A }),
    ).rejects.toBeInstanceOf(TypeError);

    await expect(
      callArtifactsRpc(ARTIFACTS_GET_METHOD, { artifactId: ARTIFACT_A }),
    ).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("keeps top close/back control visible while loading and shows readable failure detail on error", async () => {
    let rejectGet: ((reason?: unknown) => void) | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith(`api/${ARTIFACTS_GET_METHOD}`)) {
        return new Promise<Response>((_resolve, reject) => {
          rejectGet = reject;
        });
      }
      if (url.endsWith(`api/${ARTIFACTS_LIST_VERSIONS_METHOD}`)) {
        return Promise.resolve(okRpcResponse({ artifactId: ARTIFACT_A, versions: [] }));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    const onBack = vi.fn();
    const { host } = mount(
      createElement(ArtifactViewer, {
        artifactId: ARTIFACT_A,
        hostId: "remote-1",
        surface: "sheet",
        onBack,
        t,
      }),
    );

    // Loading state keeps fallback header bar with Close button visible.
    const loadingClose = host.querySelector<HTMLButtonElement>("[data-artifact-fallback-close]");
    expect(host.querySelector("[data-artifact-viewer-fallback-bar]")).not.toBeNull();
    expect(loadingClose).not.toBeNull();
    expect(loadingClose?.textContent).toBe(t("action.close"));

    await act(async () => {
      rejectGet?.(new TypeError("Failed to fetch"));
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(host.querySelector("[data-artifact-load-error]")).not.toBeNull();
    });
    expect(host.querySelector("[data-artifact-load-error-detail]")?.textContent).toBe(
      t("error.networkFailed"),
    );

    const topClose = host.querySelector<HTMLButtonElement>("[data-artifact-fallback-close]");
    const inlineClose = host.querySelector<HTMLButtonElement>("[data-artifact-error-close]");
    expect(topClose).not.toBeNull();
    expect(inlineClose).not.toBeNull();

    act(() => {
      topClose?.click();
      inlineClose?.click();
    });
    expect(onBack).toHaveBeenCalledTimes(2);
  });
});
