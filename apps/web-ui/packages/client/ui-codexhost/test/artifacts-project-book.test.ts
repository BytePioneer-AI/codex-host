import { describe, expect, it } from "vitest";
import type { ArtifactKind, ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  PROJECT_BOOK_ALL_KEY,
  PROJECT_BOOK_UNLINKED_KEY,
  buildProjectBookTree,
  findBookAncestorFolderIds,
  resolveAdjacentBookArtifact,
  type ProjectBookFolderNode,
} from "../src/client/artifacts/library/project-book-tree.ts";

const KIND_LABELS: Record<ArtifactKind, string> = {
  document: "Documents",
  diagram: "Diagrams",
  web: "Web",
  data: "Data",
  image: "Image",
};

function makeArtifact(
  overrides: Partial<ArtifactSummary> & { readonly id: string },
): ArtifactSummary {
  return {
    id: overrides.id,
    kind: overrides.kind ?? "document",
    title: overrides.title ?? "Untitled",
    excerpt: overrides.excerpt ?? "Summary excerpt",
    entryPath: overrides.entryPath ?? "document.md",
    projectPath: overrides.projectPath === undefined ? "/workspace/alpha" : overrides.projectPath,
    originThreadId: overrides.originThreadId === undefined ? "thr_1" : overrides.originThreadId,
    originRoomId: overrides.originRoomId ?? null,
    sourceUiCardId: overrides.sourceUiCardId ?? null,
    workspaceSyncPath: overrides.workspaceSyncPath ?? null,
    headVersion: overrides.headVersion ?? 1,
    fileCount: overrides.fileCount ?? 1,
    totalBytes: overrides.totalBytes ?? 256,
    createdAt: overrides.createdAt ?? "2026-12-27T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-27T01:00:00.000Z",
    deletedAt: overrides.deletedAt ?? null,
  };
}

describe("buildProjectBookTree", () => {
  const sampleItems: readonly ArtifactSummary[] = [
    makeArtifact({
      id: "art_doc_a",
      kind: "document",
      title: "Architecture A",
      workspaceSyncPath: "docs/arch/a.md",
      projectPath: "/workspace/alpha",
    }),
    makeArtifact({
      id: "art_doc_b",
      kind: "document",
      title: "Architecture B",
      workspaceSyncPath: "docs/arch/b.md",
      projectPath: "/workspace/alpha",
    }),
    makeArtifact({
      id: "art_report",
      kind: "web",
      title: "Metrics Dashboard",
      workspaceSyncPath: "reports/r.html",
      projectPath: "/workspace/alpha",
    }),
    makeArtifact({
      id: "art_unsynced_doc",
      kind: "document",
      title: "Release Notes Draft",
      excerpt: "Changelog highlights for Q4",
      workspaceSyncPath: null,
      projectPath: "/workspace/alpha",
    }),
    makeArtifact({
      id: "art_unsynced_diagram",
      kind: "diagram",
      title: "Data Flow Diagram",
      excerpt: "Mermaid sequence for sync pipeline",
      workspaceSyncPath: null,
      projectPath: "/workspace/alpha",
    }),
    makeArtifact({
      id: "art_beta_doc",
      kind: "document",
      title: "Beta Spec",
      workspaceSyncPath: "specs/beta.md",
      projectPath: "/workspace/beta",
    }),
    makeArtifact({
      id: "art_unlinked",
      kind: "web",
      title: "Scratchpad Prototype",
      workspaceSyncPath: null,
      projectPath: null,
    }),
  ];

  it("builds nested folder nodes for synced paths and non-empty kind categories for unsynced items", () => {
    const model = buildProjectBookTree(sampleItems, {
      projectKey: "/workspace/alpha",
      kindLabels: KIND_LABELS,
    });

    expect(model.totalCount).toBe(5);
    expect(model.nodes.map((node) => (node.type === "folder" ? node.name : node.id))).toEqual([
      "docs",
      "reports",
      "Documents",
      "Diagrams",
    ]);

    const docsNode = model.nodes[0] as ProjectBookFolderNode;
    expect(docsNode.folderKind).toBe("folder");
    expect(docsNode.count).toBe(2);
    expect(docsNode.children).toHaveLength(1);

    const archNode = docsNode.children[0] as ProjectBookFolderNode;
    expect(archNode.name).toBe("arch");
    expect(archNode.count).toBe(2);
    expect(
      archNode.children.map((child) => (child.type === "artifact" ? child.artifact.id : child.id)),
    ).toEqual(["art_doc_a", "art_doc_b"]);

    const reportsNode = model.nodes[1] as ProjectBookFolderNode;
    expect(reportsNode.name).toBe("reports");
    expect(reportsNode.count).toBe(1);

    // No empty "Web" category since all web artifacts in alpha are workspace-synced.
    expect(
      model.nodes.some((node) => node.type === "folder" && node.name === KIND_LABELS.web),
    ).toBe(false);

    expect(model.flatOrder.map((item) => item.id)).toEqual([
      "art_doc_a",
      "art_doc_b",
      "art_report",
      "art_unsynced_doc",
      "art_unsynced_diagram",
    ]);

    const ancestors = findBookAncestorFolderIds(model.nodes, "art_doc_b");
    expect(ancestors).toHaveLength(2);
    expect(ancestors[0]).toBe(docsNode.id);
    expect(ancestors[1]).toBe(archNode.id);
  });

  it("groups top-level projects under __all__ and filters by projectKey and query across title/path/excerpt", () => {
    const allModel = buildProjectBookTree(sampleItems, {
      projectKey: PROJECT_BOOK_ALL_KEY,
      kindLabels: KIND_LABELS,
      unlinkedProjectLabel: "No project",
    });

    expect(allModel.nodes.map((node) => (node.type === "folder" ? node.name : node.id))).toEqual([
      "alpha",
      "beta",
      "No project",
    ]);
    expect(allModel.projects.map((p) => ({ key: p.key, count: p.count }))).toEqual([
      { key: "/workspace/alpha", count: 5 },
      { key: "/workspace/beta", count: 1 },
      { key: PROJECT_BOOK_UNLINKED_KEY, count: 1 },
    ]);
    expect(allModel.flatOrder).toHaveLength(7);

    // Filter by workspaceSyncPath while preserving ancestor folders
    const pathFiltered = buildProjectBookTree(sampleItems, {
      projectKey: "/workspace/alpha/",
      query: "docs/arch/b",
      kindLabels: KIND_LABELS,
    });
    expect(pathFiltered.flatOrder.map((item) => item.id)).toEqual(["art_doc_b"]);
    expect(pathFiltered.nodes).toHaveLength(1);
    const filteredDocs = pathFiltered.nodes[0] as ProjectBookFolderNode;
    expect(filteredDocs.name).toBe("docs");
    expect((filteredDocs.children[0] as ProjectBookFolderNode).name).toBe("arch");

    // Filter by title/excerpt
    const titleFiltered = buildProjectBookTree(sampleItems, {
      projectKey: PROJECT_BOOK_ALL_KEY,
      query: "sequence",
      kindLabels: KIND_LABELS,
    });
    expect(titleFiltered.flatOrder.map((item) => item.id)).toEqual(["art_unsynced_diagram"]);
    expect(titleFiltered.nodes).toHaveLength(1);
    expect((titleFiltered.nodes[0] as ProjectBookFolderNode).name).toBe("alpha");

    // Unlinked project scope
    const unlinkedModel = buildProjectBookTree(sampleItems, {
      projectKey: PROJECT_BOOK_UNLINKED_KEY,
      kindLabels: KIND_LABELS,
    });
    expect(unlinkedModel.flatOrder.map((item) => item.id)).toEqual(["art_unlinked"]);
  });

  it("orders unsynced data and image categories after document, diagram, and web", () => {
    const multiKindItems: readonly ArtifactSummary[] = [
      makeArtifact({ id: "art_img", kind: "image", title: "Hero Banner", entryPath: "hero.png" }),
      makeArtifact({ id: "art_data", kind: "data", title: "Q4 Metrics", entryPath: "metrics.csv" }),
      makeArtifact({ id: "art_doc", kind: "document", title: "Spec", entryPath: "spec.md" }),
    ];
    const model = buildProjectBookTree(multiKindItems, {
      projectKey: "/workspace/alpha",
      kindLabels: KIND_LABELS,
    });
    expect(model.nodes.map((node) => (node.type === "folder" ? node.name : node.id))).toEqual([
      "Documents",
      "Data",
      "Image",
    ]);
    expect(model.flatOrder.map((item) => item.id)).toEqual(["art_doc", "art_data", "art_img"]);
  });
});

describe("resolveAdjacentBookArtifact", () => {
  const flatOrder: readonly ArtifactSummary[] = [
    makeArtifact({ id: "art_1", title: "First" }),
    makeArtifact({ id: "art_2", title: "Second" }),
    makeArtifact({ id: "art_3", title: "Third" }),
  ];

  it("handles empty list, boundary clamping, middle stepping, and missing activeId", () => {
    expect(resolveAdjacentBookArtifact([], null, 1)).toBeNull();
    expect(resolveAdjacentBookArtifact([], "art_1", -1)).toBeNull();

    // Null or missing activeId selects start/end depending on direction
    expect(resolveAdjacentBookArtifact(flatOrder, null, 1)?.id).toBe("art_1");
    expect(resolveAdjacentBookArtifact(flatOrder, null, -1)?.id).toBe("art_3");
    expect(resolveAdjacentBookArtifact(flatOrder, "art_missing", 1)?.id).toBe("art_1");
    expect(resolveAdjacentBookArtifact(flatOrder, "art_missing", -1)?.id).toBe("art_3");

    // Boundary checks
    expect(resolveAdjacentBookArtifact(flatOrder, "art_1", -1)).toBeNull();
    expect(resolveAdjacentBookArtifact(flatOrder, "art_1", 1)?.id).toBe("art_2");
    expect(resolveAdjacentBookArtifact(flatOrder, "art_2", -1)?.id).toBe("art_1");
    expect(resolveAdjacentBookArtifact(flatOrder, "art_2", 1)?.id).toBe("art_3");
    expect(resolveAdjacentBookArtifact(flatOrder, "art_3", 1)).toBeNull();
    expect(resolveAdjacentBookArtifact(flatOrder, "art_3", -1)?.id).toBe("art_2");
  });
});
