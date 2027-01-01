import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactsStore } from "@codexhost/mapping-store";
import { applyAgentPolicies, scanAgentPolicies } from "../src/artifacts/agent-policy.js";
import {
  importWorkspaceBatch,
  scanHistoricalSessionDeliverables,
} from "../src/artifacts/session-scanner.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Artifacts agent policy scanner & applier", () => {
  it("detects installed agents, applies idempotent marked blocks, and preserves user content", () => {
    const home = makeTempDir("ch-policy-home-");
    mkdirSync(path.join(home, ".gemini"), { recursive: true });
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    mkdirSync(path.join(home, ".codex"), { recursive: true });

    const claudeMd = path.join(home, ".claude", "CLAUDE.md");
    writeFileSync(
      claudeMd,
      "<!-- agent-memory:profile:start -->\n# User Profile\n<!-- agent-memory:profile:end -->\n",
      "utf8",
    );

    const initial = scanAgentPolicies(home);
    expect(initial.agents.find((a) => a.id === "antigravity")?.status).toBe("unconfigured");
    expect(initial.agents.find((a) => a.id === "claude-code")?.status).toBe("unconfigured");
    expect(initial.agents.find((a) => a.id === "codex")?.status).toBe("unconfigured");
    expect(initial.agents.find((a) => a.id === "hermes")?.status).toBe("not_installed");

    const applied = applyAgentPolicies(
      { enableAgentIds: ["antigravity", "claude-code"], disableAgentIds: [] },
      home,
    );
    expect(applied.agents.find((a) => a.id === "antigravity")?.status).toBe("enabled");
    expect(applied.agents.find((a) => a.id === "claude-code")?.status).toBe("enabled");
    expect(applied.agents.find((a) => a.id === "codex")?.status).toBe("unconfigured");

    const claudeContent = readFileSync(claudeMd, "utf8");
    expect(claudeContent).toContain("<!-- agent-memory:profile:end -->");
    expect(claudeContent).toContain("<!-- codexhost:artifacts-policy:start -->");

    // Disabling cleanly removes only the managed block
    const disabled = applyAgentPolicies(
      { enableAgentIds: [], disableAgentIds: ["antigravity", "claude-code"] },
      home,
    );
    expect(disabled.agents.find((a) => a.id === "antigravity")?.status).toBe("unconfigured");
    expect(disabled.agents.find((a) => a.id === "claude-code")?.status).toBe("unconfigured");
    const restoredClaude = readFileSync(claudeMd, "utf8");
    expect(restoredClaude).toContain("<!-- agent-memory:profile:end -->");
    expect(restoredClaude).not.toContain("<!-- codexhost:artifacts-policy:start -->");
  });
});

describe("Historical session deliverable scanner & batch importer", () => {
  it("excludes secrets/source files, respects sinceDays, and imports + binds cleanly", async () => {
    const root = makeTempDir("ch-scan-");
    const artifactsDir = path.join(root, "artifacts");
    const sessionA = path.join(root, "session-a");
    const sessionOld = path.join(root, "session-old");

    mkdirSync(path.join(sessionA, "outputs"), { recursive: true });
    mkdirSync(path.join(sessionA, "work"), { recursive: true });
    mkdirSync(path.join(sessionOld, "outputs"), { recursive: true });

    writeFileSync(path.join(sessionA, "outputs", "report.md"), "# Report\n\nDetails.", "utf8");
    writeFileSync(path.join(sessionA, "outputs", "metrics.json"), '{"ok":true}', "utf8");
    writeFileSync(path.join(sessionA, "outputs", "ssh-key-private.txt"), "SECRET", "utf8");
    writeFileSync(path.join(sessionA, "work", "scratch.md"), "# Temp", "utf8");
    writeFileSync(path.join(sessionA, "package.json"), '{"name":"ignore"}', "utf8");
    writeFileSync(path.join(sessionOld, "outputs", "old.md"), "# Old", "utf8");

    const store = new ArtifactsStore(artifactsDir);
    try {
      const now = () => new Date("2027-01-01T12:00:00Z");
      const scanned = scanHistoricalSessionDeliverables({
        sessions: [
          {
            threadId: "thread-a",
            title: "Session A",
            harnessId: "antigravity",
            projectPath: sessionA,
            updatedAt: "2027-01-01T10:00:00Z",
          },
          {
            threadId: "thread-old",
            title: "Old Session",
            harnessId: "codex",
            projectPath: sessionOld,
            updatedAt: "2026-11-01T10:00:00Z",
          },
        ],
        store,
        sinceDays: 14,
        now,
      });

      expect(scanned.sessions).toHaveLength(1);
      const rels = scanned.sessions[0]!.candidates.map((c) => c.relPath);
      expect(rels).toEqual(["outputs/metrics.json", "outputs/report.md"]);

      const changedEvents: unknown[] = [];
      const imported = await importWorkspaceBatch({
        items: scanned.sessions[0]!.candidates.map((c) => ({
          projectPath: sessionA,
          relPath: c.relPath,
          title: c.title,
          kind: c.kind,
          originThreadId: "thread-a",
          bindWorkspace: c.bindable,
        })),
        store,
        emitChanged: (e) => changedEvents.push(e),
      });

      expect(imported.imported).toHaveLength(2);
      expect(imported.imported.every((i) => i.bound)).toBe(true);
      expect(imported.failed).toHaveLength(0);
      expect(changedEvents).toHaveLength(2);

      // Re-scanning marks both as alreadyBound
      const rescan = scanHistoricalSessionDeliverables({
        sessions: [
          {
            threadId: "thread-a",
            title: "Session A",
            harnessId: "antigravity",
            projectPath: sessionA,
            updatedAt: "2027-01-01T10:00:00Z",
          },
        ],
        store,
        sinceDays: 14,
        now,
      });
      expect(rescan.sessions[0]!.candidates.every((c) => c.alreadyBound)).toBe(true);
    } finally {
      store.close();
    }
  });
});
