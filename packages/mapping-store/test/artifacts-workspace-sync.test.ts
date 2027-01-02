import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  ARTIFACT_DISK_FILE_MAX_BYTES,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_KINDS,
  inferArtifactKindFromPath,
  isBinaryArtifactPath,
  type ArtifactKind,
} from "@codexhost/shared-contracts";
import {
  ArtifactCasStore,
  ArtifactsStore,
  extractArtifactExcerpt,
  inferArtifactMediaType,
  isTextMediaType,
  validateWorkspaceSyncRelPath,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "codexhost-artifacts-ws-sync-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Workspace sync allowlist, auto two-way sync, backup protection, and delete safety", () => {
  it("keeps the original snapshot when the workspace changes before cloning, even at the same size", async () => {
    const root = await makeTempDir();
    const cas = new ArtifactCasStore(root);
    const original = Buffer.from("stored");
    const { sha256 } = await cas.put(original);
    const source = path.join(root, "notes.md");
    await writeFile(source, "edited");
    await cas.shareWorkspaceSnapshot(sha256, source);
    expect(await cas.readAll(sha256)).toEqual(original);
    expect(await readFile(source, "utf8")).toBe("edited");
  });

  it("enforces per-kind file extension allowlists and path safety in validateWorkspaceSyncRelPath", () => {
    expect(validateWorkspaceSyncRelPath("docs/spec.md")).toBe("docs/spec.md");
    expect(validateWorkspaceSyncRelPath("docs/spec.markdown", "document")).toBe(
      "docs/spec.markdown",
    );
    expect(validateWorkspaceSyncRelPath("docs/report.pdf", "document")).toBe("docs/report.pdf");
    expect(validateWorkspaceSyncRelPath("docs/spec.docx", "document")).toBe("docs/spec.docx");
    expect(validateWorkspaceSyncRelPath("docs/deck.pptx", "document")).toBe("docs/deck.pptx");
    expect(validateWorkspaceSyncRelPath("diagrams/arch.mmd", "diagram")).toBe("diagrams/arch.mmd");
    expect(validateWorkspaceSyncRelPath("diagrams/flow.mermaid", "diagram")).toBe(
      "diagrams/flow.mermaid",
    );
    expect(validateWorkspaceSyncRelPath("diagrams/arch.svg", "diagram")).toBe("diagrams/arch.svg");
    expect(validateWorkspaceSyncRelPath("diagrams/board.excalidraw", "diagram")).toBe(
      "diagrams/board.excalidraw",
    );
    expect(validateWorkspaceSyncRelPath("reports/dashboard.html", "web")).toBe(
      "reports/dashboard.html",
    );
    expect(validateWorkspaceSyncRelPath("reports/page.htm", "web")).toBe("reports/page.htm");
    expect(validateWorkspaceSyncRelPath("reports/App.tsx", "web")).toBe("reports/App.tsx");
    expect(validateWorkspaceSyncRelPath("reports/Widget.jsx", "web")).toBe("reports/Widget.jsx");
    expect(validateWorkspaceSyncRelPath("data/metrics.csv", "data")).toBe("data/metrics.csv");
    expect(validateWorkspaceSyncRelPath("data/table.tsv", "data")).toBe("data/table.tsv");
    expect(validateWorkspaceSyncRelPath("data/sheet.xlsx", "data")).toBe("data/sheet.xlsx");
    expect(validateWorkspaceSyncRelPath("data/legacy.xls", "data")).toBe("data/legacy.xls");
    expect(validateWorkspaceSyncRelPath("data/schema.json", "data")).toBe("data/schema.json");
    expect(validateWorkspaceSyncRelPath("data/config.yaml", "data")).toBe("data/config.yaml");
    expect(validateWorkspaceSyncRelPath("data/config.yml", "data")).toBe("data/config.yml");
    expect(validateWorkspaceSyncRelPath("data/export.toml", "data")).toBe("data/export.toml");
    expect(validateWorkspaceSyncRelPath("data/feed.xml", "data")).toBe("data/feed.xml");
    expect(validateWorkspaceSyncRelPath("images/hero.png", "image")).toBe("images/hero.png");
    expect(validateWorkspaceSyncRelPath("images/photo.jpg", "image")).toBe("images/photo.jpg");
    expect(validateWorkspaceSyncRelPath("images/photo.jpeg", "image")).toBe("images/photo.jpeg");
    expect(validateWorkspaceSyncRelPath("images/banner.webp", "image")).toBe("images/banner.webp");
    expect(validateWorkspaceSyncRelPath("images/anim.gif", "image")).toBe("images/anim.gif");

    const invalidCases: Array<readonly [string, ArtifactKind | undefined]> = [
      ["docs/page.html", "document"],
      ["docs/arch.svg", "document"],
      ["docs/app.ts", "document"],
      ["docs/App.tsx", "document"],
      ["docs/metrics.csv", "document"],
      ["docs/hero.png", "document"],
      ["docs/spec.md", "diagram"],
      ["docs/page.html", "diagram"],
      ["docs/Widget.jsx", "diagram"],
      ["docs/hero.png", "diagram"],
      ["docs/spec.md", "web"],
      ["docs/arch.svg", "web"],
      ["docs/app.js", "web"],
      ["docs/app.ts", "web"],
      ["data/spec.md", "data"],
      ["data/hero.png", "data"],
      ["images/arch.svg", "image"],
      ["images/report.pdf", "image"],
      ["../escape.html", "web"],
      ["../escape.csv", "data"],
      ["/abs/arch.svg", "diagram"],
      ["/abs/hero.png", "image"],
      [".hidden/arch.svg", "diagram"],
      ["reports/.secret.html", "web"],
      ["reports/.secret.tsx", "web"],
      ["data/.secret.json", "data"],
      ["images/.secret.png", "image"],
    ];
    for (const [badPath, kind] of invalidCases) {
      expect(() => validateWorkspaceSyncRelPath(badPath, kind)).toThrowError(
        expect.objectContaining({ code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH }),
      );
    }
  });

  it("supports workspace sync for diagram (.svg/.mmd) and web (.html) artifacts and blocks symlink escapes", async () => {
    const root = await makeTempDir();
    const projectDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const store = new ArtifactsStore(path.join(root, "artifacts"));

    try {
      const svgArt = await store.create({
        kind: "diagram",
        title: "System Architecture",
        entryPath: "diagram.svg",
        files: [{ path: "diagram.svg", data: "<svg><text>v1</text></svg>" }],
        projectPath: projectDir,
      });

      const webArt = await store.create({
        kind: "web",
        title: "Metrics Dashboard",
        entryPath: "index.html",
        files: [{ path: "index.html", data: "<h1>Dashboard v1</h1>" }],
        projectPath: projectDir,
      });

      // Symlink escape rejected for non-markdown kinds too
      const outsideHtml = path.join(outsideDir, "outside.html");
      await writeFile(outsideHtml, "<h1>outside</h1>", "utf8");
      await symlink(outsideHtml, path.join(projectDir, "escape.html"));
      await expect(
        store.workspaceSync({
          artifactId: webArt.artifact.id,
          action: "bind",
          relPath: "escape.html",
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH });

      // Wrong extension for kind rejected
      await expect(
        store.workspaceSync({
          artifactId: svgArt.artifact.id,
          action: "bind",
          relPath: "docs/spec.md",
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH });

      // Bind & push .svg -> pull preserves image/svg+xml mediaType
      await store.workspaceSync({
        artifactId: svgArt.artifact.id,
        action: "bind",
        relPath: "docs/arch.svg",
      });
      await store.workspaceSync({
        artifactId: svgArt.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      expect(await readFile(path.join(projectDir, "docs/arch.svg"), "utf8")).toBe(
        "<svg><text>v1</text></svg>",
      );

      await writeFile(
        path.join(projectDir, "docs/arch.svg"),
        "<svg><text>v2 from IDE</text></svg>",
        "utf8",
      );
      const pulledSvg = await store.workspaceSync({
        artifactId: svgArt.artifact.id,
        action: "pull",
        baseVersion: 1,
      });
      expect(pulledSvg.state).toBe("synced");
      expect(pulledSvg.headVersion).toBe(2);
      expect(pulledSvg.detail!.files[0]!.mediaType).toBe("image/svg+xml");

      // Bind & push .html -> pull preserves text/html mediaType
      await store.workspaceSync({
        artifactId: webArt.artifact.id,
        action: "bind",
        relPath: "reports/dashboard.html",
      });
      await store.workspaceSync({
        artifactId: webArt.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      await writeFile(
        path.join(projectDir, "reports/dashboard.html"),
        "<h1>Dashboard v2</h1>",
        "utf8",
      );
      const pulledHtml = await store.workspaceSync({
        artifactId: webArt.artifact.id,
        action: "pull",
        baseVersion: 1,
      });
      expect(pulledHtml.state).toBe("synced");
      expect(pulledHtml.detail!.files[0]!.mediaType).toBe("text/html");

      // Bind & push/pull React .tsx web artifact preserves application/typescript mediaType
      const tsxArt = await store.create({
        kind: "web",
        title: "Interactive KPI Board",
        entryPath: "App.tsx",
        files: [{ path: "App.tsx", data: "export default function App() { return <h1>v1</h1>; }" }],
        projectPath: projectDir,
      });
      await store.workspaceSync({
        artifactId: tsxArt.artifact.id,
        action: "bind",
        relPath: "reports/App.tsx",
      });
      await store.workspaceSync({
        artifactId: tsxArt.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      await writeFile(
        path.join(projectDir, "reports/App.tsx"),
        "export default function App() { return <h1>v2</h1>; }",
        "utf8",
      );
      const pulledTsx = await store.workspaceSync({
        artifactId: tsxArt.artifact.id,
        action: "pull",
        baseVersion: 1,
      });
      expect(pulledTsx.state).toBe("synced");
      expect(pulledTsx.headVersion).toBe(2);
      expect(pulledTsx.detail!.files[0]!.mediaType).toBe("application/typescript");
    } finally {
      store.close();
    }
  });

  it("never deletes or modifies local project files on delete(), purgeDeleted(), or sweepTrash()", async () => {
    const root = await makeTempDir();
    const projectDir = await makeTempDir();
    let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
    const store = new ArtifactsStore(path.join(root, "artifacts"), {
      now: () => new Date(nowMs),
    });

    try {
      const doc = await store.create({
        kind: "document",
        title: "Keep Local File",
        files: [{ path: "document.md", data: "# Important local doc\n" }],
        projectPath: projectDir,
      });
      await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "bind",
        relPath: "docs/important.md",
      });
      await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });

      const localPath = path.join(projectDir, "docs/important.md");
      expect(await readFile(localPath, "utf8")).toBe("# Important local doc\n");

      // Soft delete must NOT touch local file
      store.delete(doc.artifact.id);
      expect(await readFile(localPath, "utf8")).toBe("# Important local doc\n");

      // Purge deleted must NOT touch local file
      store.purgeDeleted(doc.artifact.id);
      expect((await stat(localPath)).isFile()).toBe(true);
      expect(await readFile(localPath, "utf8")).toBe("# Important local doc\n");

      // Also verify sweepTrash after 31 days never touches bound disk files
      const web = await store.create({
        kind: "web",
        title: "Keep HTML File",
        files: [{ path: "index.html", data: "<h1>Keep me</h1>" }],
        projectPath: projectDir,
      });
      await store.workspaceSync({
        artifactId: web.artifact.id,
        action: "bind",
        relPath: "reports/keep.html",
      });
      await store.workspaceSync({
        artifactId: web.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      store.delete(web.artifact.id);
      await store.sweepTrash(nowMs + 31 * 24 * 60 * 60 * 1_000);

      expect(await readFile(path.join(projectDir, "reports/keep.html"), "utf8")).toBe(
        "<h1>Keep me</h1>",
      );
    } finally {
      store.close();
    }
  });

  it("auto-pulls disk_ahead via syncWorkspaceIfDiskAhead and stays silent on non-disk_ahead/error states", async () => {
    const root = await makeTempDir();
    const projectDir = await makeTempDir();
    const store = new ArtifactsStore(path.join(root, "artifacts"));

    try {
      const doc = await store.create({
        kind: "document",
        title: "Auto Pull Spec",
        files: [{ path: "document.md", data: "# v1\n" }],
        projectPath: projectDir,
      });

      // Unbound -> null
      expect(await store.syncWorkspaceIfDiskAhead(doc.artifact.id)).toBeNull();

      await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "bind",
        relPath: "docs/auto.md",
      });
      // Missing -> null (never throws)
      expect(await store.syncWorkspaceIfDiskAhead(doc.artifact.id)).toBeNull();

      await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      // Synced -> null
      expect(await store.syncWorkspaceIfDiskAhead(doc.artifact.id)).toBeNull();

      // Disk modified externally -> disk_ahead -> auto-pulls to v2 (authorKind: "sync")
      const localPath = path.join(projectDir, "docs/auto.md");
      await writeFile(localPath, "# v2 edited in IDE\n", "utf8");
      const pulled = await store.syncWorkspaceIfDiskAhead(doc.artifact.id);
      expect(pulled).not.toBeNull();
      expect(pulled!.artifact.headVersion).toBe(2);
      expect(pulled!.version.authorKind).toBe("sync");
      expect((await store.readFile({ artifactId: doc.artifact.id })).content).toBe(
        "# v2 edited in IDE\n",
      );
      // Immediately synced again -> subsequent call returns null
      expect(await store.syncWorkspaceIfDiskAhead(doc.artifact.id)).toBeNull();

      // Diverged -> must NOT auto-pull (returns null)
      await store.update({
        artifactId: doc.artifact.id,
        baseVersion: 2,
        files: [{ path: "document.md", data: "# v3 in artifact\n" }],
        authorKind: "user",
      });
      await writeFile(localPath, "# divergent IDE edit\n", "utf8");
      expect(await store.syncWorkspaceIfDiskAhead(doc.artifact.id)).toBeNull();
      expect(store.get({ artifactId: doc.artifact.id }).artifact.headVersion).toBe(3);

      // Oversized file -> silently returns null (does not throw)
      await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "push",
        baseVersion: 3,
        force: true,
      });
      await writeFile(localPath, Buffer.alloc(ARTIFACT_DISK_FILE_MAX_BYTES + 16, 0x61));
      expect(await store.syncWorkspaceIfDiskAhead(doc.artifact.id)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("auto-pushes artifact_ahead via syncWorkspaceIfArtifactAhead and never overwrites diverged disk edits", async () => {
    const root = await makeTempDir();
    const projectDir = await makeTempDir();
    const store = new ArtifactsStore(path.join(root, "artifacts"));

    try {
      const doc = await store.create({
        kind: "document",
        title: "Auto Push Spec",
        files: [{ path: "document.md", data: "# v1\n" }],
        projectPath: projectDir,
      });

      // Unbound -> skipped
      expect(await store.syncWorkspaceIfArtifactAhead(doc.artifact.id)).toBe("skipped");

      // Bound to not-yet-created file -> pushes cleanly
      await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "bind",
        relPath: "docs/push.md",
      });
      expect(await store.syncWorkspaceIfArtifactAhead(doc.artifact.id)).toBe("pushed");
      const localPath = path.join(projectDir, "docs/push.md");
      expect(await readFile(localPath, "utf8")).toBe("# v1\n");

      // Neither an automatic nor an explicit sync should replace an identical project file.
      const original = await stat(localPath);
      expect(await store.syncWorkspaceIfArtifactAhead(doc.artifact.id)).toBe("skipped");
      const unchanged = await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "push",
        baseVersion: 1,
      });
      expect(unchanged.state).toBe("synced");
      expect((await stat(localPath)).ino).toBe(original.ino);

      // Artifact edited -> artifact_ahead -> pushed atomically
      await store.update({
        artifactId: doc.artifact.id,
        baseVersion: 1,
        files: [{ path: "document.md", data: "# v2 from artifact\n" }],
        authorKind: "agent",
      });
      expect(await store.syncWorkspaceIfArtifactAhead(doc.artifact.id)).toBe("pushed");
      expect(await readFile(localPath, "utf8")).toBe("# v2 from artifact\n");

      // Diverged (both artifact and disk changed) -> returns "diverged" and NEVER overwrites disk
      await writeFile(localPath, "# external IDE edit\n", "utf8");
      expect((await store.readFile({ artifactId: doc.artifact.id, version: 2 })).content).toBe(
        "# v2 from artifact\n",
      );
      await store.update({
        artifactId: doc.artifact.id,
        baseVersion: 2,
        files: [{ path: "document.md", data: "# v3 from artifact\n" }],
        authorKind: "user",
      });
      expect(await store.syncWorkspaceIfArtifactAhead(doc.artifact.id)).toBe("diverged");
      expect(await readFile(localPath, "utf8")).toBe("# external IDE edit\n");

      // An agent can update from the bound file itself. The matching contents
      // become the new sync base, so the next editor save can be pulled safely.
      await writeFile(localPath, "# v3 from artifact\n");
      expect(await store.syncWorkspaceIfArtifactAhead(doc.artifact.id)).toBe("skipped");
      await writeFile(localPath, "# v4 from disk\n");
      const pulled = await store.syncWorkspaceIfDiskAhead(doc.artifact.id);
      expect(pulled?.version.version).toBe(4);
      expect((await store.readFile({ artifactId: doc.artifact.id })).content).toBe(
        "# v4 from disk\n",
      );
    } finally {
      store.close();
    }
  });

  it("saves a recoverable sync backup snapshot before overwriting diverged disk edits on force push", async () => {
    const root = await makeTempDir();
    const projectDir = await makeTempDir();
    const store = new ArtifactsStore(path.join(root, "artifacts"));

    try {
      const doc = await store.create({
        kind: "document",
        title: "Backup Protection Doc",
        files: [{ path: "document.md", data: "# v1\n" }],
        projectPath: projectDir,
      });
      await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "bind",
        relPath: "docs/backup.md",
      });
      await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      // Non-diverged push does not create backup versions
      expect(store.get({ artifactId: doc.artifact.id }).artifact.headVersion).toBe(1);

      // Diverge both sides
      await store.update({
        artifactId: doc.artifact.id,
        baseVersion: 1,
        files: [{ path: "document.md", data: "# v2 artifact content\n" }],
        authorKind: "user",
      });
      const localPath = path.join(projectDir, "docs/backup.md");
      await writeFile(localPath, "# unsaved IDE work\n", "utf8");

      const forced = await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "push",
        baseVersion: 2,
        force: true,
      });
      expect(forced.state).toBe("synced");
      expect(await readFile(localPath, "utf8")).toBe("# v2 artifact content\n");

      // Version 3 must be an authorKind="sync" backup of the overwritten disk content,
      // and Version 4 must restore v2 as head
      const versions = store.listVersions({ artifactId: doc.artifact.id }).versions;
      expect(versions.map((v) => v.version)).toEqual([4, 3, 2, 1]);
      expect(versions[1]!.authorKind).toBe("sync");
      expect(versions[0]!.restoredFromVersion).toBe(2);

      const backupContent = await store.readFile({ artifactId: doc.artifact.id, version: 3 });
      expect(backupContent.content).toBe("# unsaved IDE work\n");

      const headContent = await store.readFile({ artifactId: doc.artifact.id });
      expect(headContent.content).toBe("# v2 artifact content\n");

      // User can restore v3 to recover the overwritten disk content
      const recovered = await store.restoreVersion({
        artifactId: doc.artifact.id,
        targetVersion: 3,
        baseVersion: 4,
      });
      expect(recovered.artifact.headVersion).toBe(5);
      expect((await store.readFile({ artifactId: doc.artifact.id })).content).toBe(
        "# unsaved IDE work\n",
      );
    } finally {
      store.close();
    }
  });

  it("validates multi-format kind inference, MIME types, text vs binary detection, and safe excerpts", () => {
    expect(ARTIFACT_KINDS).toEqual(["document", "diagram", "web", "data", "image"]);

    const kindCases: Array<readonly [string, ArtifactKind | null, boolean]> = [
      ["docs/spec.md", "document", false],
      ["docs/report.PDF", "document", true],
      ["docs/spec.docx", "document", true],
      ["docs/deck.pptx", "document", true],
      ["diagrams/flow.mmd", "diagram", false],
      ["diagrams/arch.svg", "diagram", false],
      ["diagrams/board.excalidraw", "diagram", false],
      ["web/index.html", "web", false],
      ["web/App.tsx", "web", false],
      ["data/metrics.csv", "data", false],
      ["data/table.tsv", "data", false],
      ["data/sheet.xlsx", "data", true],
      ["data/legacy.xls", "data", true],
      ["data/schema.json", "data", false],
      ["data/config.yaml", "data", false],
      ["data/config.yml", "data", false],
      ["data/export.toml", "data", false],
      ["data/feed.xml", "data", false],
      ["images/hero.png", "image", true],
      ["images/photo.jpg", "image", true],
      ["images/photo.jpeg", "image", true],
      ["images/banner.webp", "image", true],
      ["images/anim.gif", "image", true],
      ["src/index.ts", null, false],
      ["README", null, false],
    ];
    for (const [relPath, expectedKind, expectedBinary] of kindCases) {
      expect(inferArtifactKindFromPath(relPath)).toBe(expectedKind);
      expect(isBinaryArtifactPath(relPath)).toBe(expectedBinary);
    }

    expect(inferArtifactMediaType("report.pdf")).toBe("application/pdf");
    expect(inferArtifactMediaType("spec.docx")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(inferArtifactMediaType("deck.pptx")).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(inferArtifactMediaType("sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(inferArtifactMediaType("legacy.xls")).toBe("application/vnd.ms-excel");
    expect(inferArtifactMediaType("board.excalidraw")).toBe("application/vnd.excalidraw+json");
    expect(inferArtifactMediaType("metrics.csv")).toBe("text/csv");
    expect(inferArtifactMediaType("schema.json")).toBe("application/json");
    expect(inferArtifactMediaType("hero.png")).toBe("image/png");

    expect(isTextMediaType("application/vnd.excalidraw+json")).toBe(true);
    expect(isTextMediaType("text/csv")).toBe(true);
    expect(isTextMediaType("application/json")).toBe(true);
    expect(isTextMediaType("application/pdf")).toBe(false);
    expect(
      isTextMediaType("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ).toBe(false);
    expect(
      isTextMediaType("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ).toBe(false);
    expect(
      isTextMediaType("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ).toBe(false);
    expect(isTextMediaType("application/vnd.ms-excel")).toBe(false);
    expect(isTextMediaType("image/png")).toBe(false);

    // Binary / garbled strings never leak gibberish into excerpts
    expect(extractArtifactExcerpt("PNG\u0000\u0001\u0002binary")).toBe("");
    expect(extractArtifactExcerpt("\ufffd\ufffd\ufffd\ufffd\ufffd\ufffd")).toBe("");
    expect(extractArtifactExcerpt("# Clean Title\n\nSummary text.")).toBe(
      "Clean Title Summary text.",
    );
  });

  it("performs byte-lossless bind, push, and pull roundtrips for binary .png and .pdf artifacts containing 0x00/0xff bytes", async () => {
    const root = await makeTempDir();
    const projectDir = await makeTempDir();
    const store = new ArtifactsStore(path.join(root, "artifacts"));

    try {
      const pngV1 = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0xfe, 0xfd,
        0x80, 0x00, 0xff,
      ]);
      const pngV2 = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x00, 0xff, 0xde, 0xad, 0xbe,
        0xef, 0x00, 0x7f, 0x80, 0xff,
      ]);
      const pngV3 = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x00, 0xfe, 0xff, 0x99, 0x88,
      ]);

      const pngArt = await store.create({
        kind: "image",
        title: "Hero Banner",
        files: [{ path: "hero.png", data: pngV1 }],
        projectPath: projectDir,
      });
      expect(pngArt.artifact.entryPath).toBe("hero.png");
      expect(pngArt.artifact.excerpt).toBe("Hero Banner");
      expect(pngArt.files[0]!.mediaType).toBe("image/png");

      await store.workspaceSync({
        artifactId: pngArt.artifact.id,
        action: "bind",
        relPath: "assets/hero.png",
      });
      const pushedPng = await store.workspaceSync({
        artifactId: pngArt.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      expect(pushedPng.state).toBe("synced");
      const pngDiskPath = path.join(projectDir, "assets/hero.png");
      expect((await readFile(pngDiskPath)).equals(pngV1)).toBe(true);

      // Modify binary file on disk -> diff omits garbled text -> pull preserves exact raw bytes
      await writeFile(pngDiskPath, pngV2);
      const pngV2Sha = createHash("sha256").update(pngV2).digest("hex");
      const pngDiff = await store.workspaceSync({
        artifactId: pngArt.artifact.id,
        action: "diff",
      });
      expect(pngDiff.state).toBe("disk_ahead");
      expect(pngDiff.diskSha256).toBe(pngV2Sha);
      expect(pngDiff.oldText).toBeUndefined();
      expect(pngDiff.newText).toBeUndefined();

      const pulledPng = await store.workspaceSync({
        artifactId: pngArt.artifact.id,
        action: "pull",
        baseVersion: 1,
        expectedDiskSha256: pngV2Sha,
      });
      expect(pulledPng.state).toBe("synced");
      expect(pulledPng.headVersion).toBe(2);
      const readPngV2 = await store.readFile({ artifactId: pngArt.artifact.id });
      expect(readPngV2.encoding).toBe("base64");
      expect(Buffer.from(readPngV2.content, "base64").equals(pngV2)).toBe(true);

      // Update binary artifact -> push back to disk losslessly
      await store.update({
        artifactId: pngArt.artifact.id,
        baseVersion: 2,
        files: [{ path: "hero.png", data: pngV3 }],
        authorKind: "agent",
      });
      const repushedPng = await store.workspaceSync({
        artifactId: pngArt.artifact.id,
        action: "push",
        baseVersion: 3,
      });
      expect(repushedPng.state).toBe("synced");
      expect((await readFile(pngDiskPath)).equals(pngV3)).toBe(true);

      // Binary PDF document roundtrip + Excalidraw text JSON roundtrip
      const pdfV1 = Buffer.concat([
        Buffer.from("%PDF-1.7\n%", "ascii"),
        Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x00, 0xff, 0x0a]),
        Buffer.from("%%EOF\n", "ascii"),
      ]);
      const pdfV2 = Buffer.concat([
        Buffer.from("%PDF-1.7\n%", "ascii"),
        Buffer.from([0xff, 0x00, 0xaa, 0xbb, 0xcc, 0xdd, 0x0a]),
        Buffer.from("%%EOF\n", "ascii"),
      ]);
      const pdfArt = await store.create({
        kind: "document",
        title: "Quarterly Report",
        files: [{ path: "report.pdf", data: pdfV1 }],
        projectPath: projectDir,
      });
      expect(pdfArt.artifact.entryPath).toBe("report.pdf");
      expect(pdfArt.files[0]!.mediaType).toBe("application/pdf");

      await store.workspaceSync({
        artifactId: pdfArt.artifact.id,
        action: "bind",
        relPath: "docs/report.pdf",
      });
      await store.workspaceSync({
        artifactId: pdfArt.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      const pdfDiskPath = path.join(projectDir, "docs/report.pdf");
      expect((await readFile(pdfDiskPath)).equals(pdfV1)).toBe(true);

      await writeFile(pdfDiskPath, pdfV2);
      const pulledPdf = await store.workspaceSync({
        artifactId: pdfArt.artifact.id,
        action: "pull",
        baseVersion: 1,
      });
      expect(pulledPdf.state).toBe("synced");
      const readPdfV2 = await store.readFile({ artifactId: pdfArt.artifact.id });
      expect(readPdfV2.encoding).toBe("base64");
      expect(Buffer.from(readPdfV2.content, "base64").equals(pdfV2)).toBe(true);

      // Excalidraw JSON is stored and read as UTF-8 text
      const boardArt = await store.create({
        kind: "diagram",
        title: "Architecture Whiteboard",
        files: [
          {
            path: "board.excalidraw",
            data: JSON.stringify({ type: "excalidraw", version: 2, elements: [] }),
          },
        ],
        projectPath: projectDir,
      });
      expect(boardArt.artifact.entryPath).toBe("board.excalidraw");
      expect(boardArt.files[0]!.mediaType).toBe("application/vnd.excalidraw+json");
      const readBoard = await store.readFile({ artifactId: boardArt.artifact.id });
      expect(readBoard.encoding).toBe("utf8");
      expect(JSON.parse(readBoard.content)).toMatchObject({ type: "excalidraw", version: 2 });
    } finally {
      store.close();
    }
  });

  it("rejects cross-format workspace sync bindings within the same kind while allowing equivalent extensions", async () => {
    const root = await makeTempDir();
    const projectDir = await makeTempDir();
    const store = new ArtifactsStore(path.join(root, "artifacts"));

    try {
      const mdDoc = await store.create({
        kind: "document",
        title: "Markdown Spec",
        files: [{ path: "document.md", data: "# Spec\n" }],
        projectPath: projectDir,
      });

      // Cross-format bind (.md -> .pdf) is rejected
      await expect(
        store.workspaceSync({
          artifactId: mdDoc.artifact.id,
          action: "bind",
          relPath: "export.pdf",
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH });

      // Cross-format ad-hoc push/pull (.md -> .docx) is also rejected
      await expect(
        store.workspaceSync({
          artifactId: mdDoc.artifact.id,
          action: "push",
          relPath: "export.docx",
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH });

      // Equivalent extension (.md -> .markdown) is allowed
      const bound = await store.workspaceSync({
        artifactId: mdDoc.artifact.id,
        action: "bind",
        relPath: "docs/spec.markdown",
      });
      expect(bound.boundPath).toBe("docs/spec.markdown");
    } finally {
      store.close();
    }
  });
});
