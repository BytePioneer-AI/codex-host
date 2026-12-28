import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ARTIFACT_DISK_FILE_MAX_BYTES, ARTIFACT_ERROR_CODES } from "@codexhost/shared-contracts";
import { ArtifactsStore, validateWorkspaceSyncRelPath } from "../src/index.js";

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
  it("enforces per-kind file extension allowlists and path safety in validateWorkspaceSyncRelPath", () => {
    expect(validateWorkspaceSyncRelPath("docs/spec.md")).toBe("docs/spec.md");
    expect(validateWorkspaceSyncRelPath("docs/spec.markdown", "document")).toBe(
      "docs/spec.markdown",
    );
    expect(validateWorkspaceSyncRelPath("diagrams/arch.mmd", "diagram")).toBe("diagrams/arch.mmd");
    expect(validateWorkspaceSyncRelPath("diagrams/flow.mermaid", "diagram")).toBe(
      "diagrams/flow.mermaid",
    );
    expect(validateWorkspaceSyncRelPath("diagrams/arch.svg", "diagram")).toBe("diagrams/arch.svg");
    expect(validateWorkspaceSyncRelPath("reports/dashboard.html", "web")).toBe(
      "reports/dashboard.html",
    );
    expect(validateWorkspaceSyncRelPath("reports/page.htm", "web")).toBe("reports/page.htm");
    expect(validateWorkspaceSyncRelPath("reports/App.tsx", "web")).toBe("reports/App.tsx");
    expect(validateWorkspaceSyncRelPath("reports/Widget.jsx", "web")).toBe("reports/Widget.jsx");

    const invalidCases: Array<readonly [string, "document" | "diagram" | "web" | undefined]> = [
      ["docs/page.html", "document"],
      ["docs/arch.svg", "document"],
      ["docs/app.ts", "document"],
      ["docs/App.tsx", "document"],
      ["docs/spec.md", "diagram"],
      ["docs/page.html", "diagram"],
      ["docs/Widget.jsx", "diagram"],
      ["docs/spec.md", "web"],
      ["docs/arch.svg", "web"],
      ["docs/app.js", "web"],
      ["docs/app.ts", "web"],
      ["../escape.html", "web"],
      ["/abs/arch.svg", "diagram"],
      [".hidden/arch.svg", "diagram"],
      ["reports/.secret.html", "web"],
      ["reports/.secret.tsx", "web"],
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

      // Already synced -> skipped
      expect(await store.syncWorkspaceIfArtifactAhead(doc.artifact.id)).toBe("skipped");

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
      await store.update({
        artifactId: doc.artifact.id,
        baseVersion: 2,
        files: [{ path: "document.md", data: "# v3 from artifact\n" }],
        authorKind: "user",
      });
      expect(await store.syncWorkspaceIfArtifactAhead(doc.artifact.id)).toBe("diverged");
      expect(await readFile(localPath, "utf8")).toBe("# external IDE edit\n");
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
});
