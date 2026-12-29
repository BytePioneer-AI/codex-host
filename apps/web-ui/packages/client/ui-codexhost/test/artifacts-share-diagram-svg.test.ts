import { describe, expect, it, vi } from "vitest";
import type {
  ArtifactDetail,
  ArtifactReadFileResult,
  ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  classifyShareDiagramFormat,
  prepareArtifactShareRenderedSvg,
  renderDiagramSourceToSvg,
} from "../src/client/artifacts/share/share-diagram-svg.ts";

const SAMPLE_EXCALIDRAW = JSON.stringify({
  type: "excalidraw",
  version: 2,
  elements: [
    {
      id: "box-1",
      type: "rectangle",
      x: 10,
      y: 20,
      width: 120,
      height: 60,
      strokeColor: "#1e1e1e",
      backgroundColor: "#a5d8ff",
    },
  ],
  appState: { viewBackgroundColor: "#ffffff" },
  files: {},
});

function makeSummary(overrides: Partial<ArtifactSummary>): ArtifactSummary {
  return {
    id: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kind: "diagram",
    title: "Test Diagram",
    excerpt: "Test Diagram",
    entryPath: "board.excalidraw",
    projectPath: null,
    originThreadId: null,
    originRoomId: null,
    sourceUiCardId: null,
    workspaceSyncPath: null,
    headVersion: 1,
    fileCount: 1,
    totalBytes: 128,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function makeFileResult(path: string, content: string): ArtifactReadFileResult {
  return {
    artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    version: 1,
    path,
    sha256: "a".repeat(64),
    mediaType: "text/plain",
    byteLength: content.length,
    encoding: "utf8",
    content,
    truncated: false,
  };
}

describe("classifyShareDiagramFormat", () => {
  it.each([
    ["board.excalidraw", undefined, "excalidraw"],
    ["arch/system.EXCALIDRAW.JSON?v=2", undefined, "excalidraw"],
    ["diagram.json", "application/vnd.excalidraw+json", "excalidraw"],
    ["flow.mmd", undefined, "mermaid"],
    ["charts/seq.mermaid", undefined, "mermaid"],
    ["chart.txt", "text/vnd.mermaid", "mermaid"],
    ["logo.svg", "image/svg+xml", null],
    ["report.md", "text/markdown", null],
    ["table.csv", "text/csv", null],
    ["index.html", "text/html", null],
  ] as const)("routes %s (%s) -> %s", (entryPath, mediaType, expected) => {
    expect(classifyShareDiagramFormat(entryPath, mediaType)).toBe(expected);
  });
});

describe("renderDiagramSourceToSvg", () => {
  it("renders Mermaid source by decoding MermaidImage SVG data URL", async () => {
    const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect/></svg>';
    const renderMermaidFn = vi.fn(async () => ({
      src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`,
      width: 120,
      height: 60,
    }));

    const result = await renderDiagramSourceToSvg("graph LR\n  A --> B", "mermaid", {
      renderMermaidFn,
    });
    expect(renderMermaidFn).toHaveBeenCalledWith("graph LR\n  A --> B", false);
    expect(result).toBe(rawSvg);
  });

  it("uses lazy-loaded @excalidraw/excalidraw exportToSvg and converts skeleton elements when needed", async () => {
    const convertToExcalidrawElements = vi.fn((els: readonly unknown[]) => els);
    const exportToSvg = vi.fn(
      async () =>
        ({
          outerHTML: '<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>',
        }) as unknown as SVGSVGElement,
    );
    const skeletonJson = JSON.stringify({
      type: "excalidraw",
      version: 2,
      elements: [{ type: "rectangle", x: 0, y: 0, width: 100, height: 50, label: { text: "API" } }],
    });

    const result = await renderDiagramSourceToSvg(skeletonJson, "excalidraw", {
      loadExcalidrawFn: async () => ({ exportToSvg, convertToExcalidrawElements }),
      serializeSvgEl: (el) => el.outerHTML,
    });

    expect(convertToExcalidrawElements).toHaveBeenCalledTimes(1);
    expect(exportToSvg).toHaveBeenCalledTimes(1);
    expect(result).toBe('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>');
  });

  it("falls back to pure-TS Excalidraw SVG renderer when exportToSvg throws", async () => {
    const result = await renderDiagramSourceToSvg(SAMPLE_EXCALIDRAW, "excalidraw", {
      loadExcalidrawFn: async () => {
        throw new Error("canvas unavailable in headless env");
      },
    });
    expect(result).toBeDefined();
    expect(result?.startsWith("<svg ")).toBe(true);
    expect(result?.endsWith("</svg>")).toBe(true);
  });

  it("degrades silently to undefined on malformed source or renderer failure", async () => {
    expect(
      await renderDiagramSourceToSvg("graph TD\n  bad", "mermaid", {
        renderMermaidFn: async () => {
          throw new Error("syntax error");
        },
      }),
    ).toBeUndefined();

    expect(
      await renderDiagramSourceToSvg("{not valid json", "excalidraw", {
        loadExcalidrawFn: async () => {
          throw new Error("should not be called");
        },
      }),
    ).toBeUndefined();
  });
});

describe("prepareArtifactShareRenderedSvg", () => {
  it("skips non-diagram and native .svg artifacts without fetching detail or file", async () => {
    const fetchDetail = vi.fn();
    const fetchFile = vi.fn();

    const csvResult = await prepareArtifactShareRenderedSvg(
      { artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV", version: 1 },
      {
        getCachedSummary: () => makeSummary({ kind: "data", entryPath: "metrics.csv" }),
        fetchDetail,
        fetchFile,
      },
    );
    expect(csvResult).toBeUndefined();

    const svgResult = await prepareArtifactShareRenderedSvg(
      { artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV", version: 1 },
      {
        getCachedSummary: () => makeSummary({ kind: "diagram", entryPath: "icon.svg" }),
        fetchDetail,
        fetchFile,
      },
    );
    expect(svgResult).toBeUndefined();
    expect(fetchDetail).not.toHaveBeenCalled();
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("fetches detail when uncached, renders diagram SVG, and silently swallows RPC failures", async () => {
    const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"></svg>';
    const detail: ArtifactDetail = {
      artifact: makeSummary({ kind: "diagram", entryPath: "flow.mmd" }),
      version: {
        version: 2,
        authorKind: "agent",
        authorId: null,
        note: null,
        restoredFromVersion: null,
        fileCount: 1,
        totalBytes: 24,
        createdAt: "2026-12-29T00:00:00.000Z",
      },
      files: [],
    };

    const okSvg = await prepareArtifactShareRenderedSvg(
      { artifactId: detail.artifact.id, version: 2 },
      {
        getCachedSummary: () => undefined,
        fetchDetail: async () => detail,
        fetchFile: async () => makeFileResult("flow.mmd", "graph TD\nA-->B"),
        renderMermaidFn: async () => ({
          src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`,
          width: 80,
          height: 40,
        }),
      },
    );
    expect(okSvg).toBe(rawSvg);

    const degraded = await prepareArtifactShareRenderedSvg(
      { artifactId: detail.artifact.id, version: 2 },
      {
        getCachedSummary: () => undefined,
        fetchDetail: async () => {
          throw new Error("network down");
        },
      },
    );
    expect(degraded).toBeUndefined();
  });
});
