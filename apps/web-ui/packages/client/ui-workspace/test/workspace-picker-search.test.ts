import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { describe, expect, it } from "vitest";
import { filterWorkspaceRows } from "../src/client/WorkspacePicker.tsx";

const rows = [
  { id: "ws-1" as WorkspaceId, title: "codex-host", path: "/Users/dev/Code/codex-host" },
  { id: "ws-2" as WorkspaceId, title: "docs", path: "/Users/dev/Notes/codex-docs" },
  { id: "ws-3" as WorkspaceId, title: "alpha-beta", path: "/Users/dev/Work/alpha-beta" },
];

describe("filterWorkspaceRows", () => {
  it("returns all rows in original order for blank queries", () => {
    expect(filterWorkspaceRows(rows, "")).toEqual(rows);
    expect(filterWorkspaceRows(rows, "   ")).toEqual(rows);
  });

  it("ranks prefix matches ahead of title substring, path substring, and fuzzy subsequence", () => {
    const result = filterWorkspaceRows(rows, "codex");
    expect(result.map((row) => row.id)).toEqual(["ws-1", "ws-2"]);

    // Fuzzy subsequence match on title ("ab" -> "alpha-beta").
    const fuzzy = filterWorkspaceRows(rows, "ab");
    expect(fuzzy.map((row) => row.id)).toEqual(["ws-3"]);

    // Substring match on path ("/notes/").
    const byPath = filterWorkspaceRows(rows, "/notes/");
    expect(byPath.map((row) => row.id)).toEqual(["ws-2"]);
  });

  it("returns empty array when no workspace matches", () => {
    expect(filterWorkspaceRows(rows, "nonexistent-xyz")).toEqual([]);
  });
});
