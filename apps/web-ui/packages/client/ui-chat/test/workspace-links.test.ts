import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { explicitWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import { describe, expect, it, vi } from "vitest";
import { openWorkspaceLink, resolveChatFilePath } from "../src/client/open-workspace-link.ts";
import { parseFileLink } from "../../ui-primitives/src/markdown/file-link.ts";
import { filesRoot } from "../../ui-sidebar-files/src/client/root.ts";

const sessionId = "workspace-session" as SessionId;
const cwd = "D:/Demo Workspace";

function destinations() {
  return {
    mounted: createSnapshotStore<SessionId | undefined>(sessionId),
    openTabIn: vi.fn(),
    openResourceIn: vi.fn(),
  };
}

function openLink(href: string, sidebar: Parameters<typeof openWorkspaceLink>[0]) {
  const link = parseFileLink(href);
  if (link === undefined) throw new Error(`Not a local link: ${href}`);
  return openWorkspaceLink(sidebar, sessionId, cwd, link.path, link.line);
}

describe("open a local Markdown workspace link in chat", () => {
  it.each([
    ["~/.agents/AGENTS.md", "/home/me", "/home/me/.agents/AGENTS.md"],
    ["~/docs/", "/remote/", "/remote/docs/"],
    ["~\\docs\\a.ts", "D:\\Users\\me", "D:\\Users\\me\\docs\\a.ts"],
    ["~/a.ts", undefined, "~/a.ts"],
    ["~other/a.ts", "/home/me", "~other/a.ts"],
    ["./~/a.ts", "/home/me", "./~/a.ts"],
  ])("resolves %s against the session host home %s", (path, home, expected) => {
    expect(resolveChatFilePath(path, home)).toBe(expected);
  });

  it("opens a changed file in a literal ~ directory inside the workspace", () => {
    const sidebar = destinations();
    const target = explicitWorkspacePath("~/app.ts");
    openWorkspaceLink(sidebar, sessionId, cwd, resolveChatFilePath(target, "D:/Users/me"));
    expect(sidebar.openResourceIn).toHaveBeenCalledWith(
      sessionId,
      `dsh-resource://file/session/${sessionId}/~/app.ts`,
      undefined,
    );
  });

  it.each([
    ["D:/Demo%20Workspace/%E5%9B%BE%E8%A1%A8/", "D:/Demo Workspace/图表/"],
    ["src/components/", "src/components/"],
    [".", "."],
  ])("opens explicit directory %s synchronously in Files and not in a preview", (href, path) => {
    const sidebar = destinations();
    openLink(href, sidebar);
    expect(sidebar.openTabIn).toHaveBeenCalledWith(sessionId, "files", {
      params: { directory: path },
    });
    expect(sidebar.openResourceIn).not.toHaveBeenCalled();
  });

  it.each([
    ["before.png", "before.png", undefined],
    ["notes.v2", "notes.v2", undefined],
    ["README", "README", undefined],
    ["README#L7", "README", { params: { line: 7 } }],
    ["sandbox:/mnt/data/report.md", "/mnt/data/report.md", undefined],
    ["sandbox:/tmp/report%201.md#L3", "/tmp/report%201.md", { params: { line: 3 } }],
  ])(
    "opens file or ambiguous path %s synchronously in the session preview without waiting for stat",
    (href, path, options) => {
      const sidebar = destinations();
      openLink(href, sidebar);
      expect(sidebar.openResourceIn).toHaveBeenCalledWith(
        sessionId,
        `dsh-resource://file/session/${sessionId}/${path}`,
        options,
      );
      expect(sidebar.openTabIn).not.toHaveBeenCalled();
    },
  );

  it("does not treat a bare root slash as an explicit directory shortcut", () => {
    const sidebar = destinations();
    openWorkspaceLink(sidebar, sessionId, cwd, "/");
    expect(sidebar.openTabIn).not.toHaveBeenCalled();
    expect(sidebar.openResourceIn).toHaveBeenCalledWith(
      sessionId,
      `dsh-resource://file/session/${sessionId}//`,
      undefined,
    );
  });

  it.each([
    "sandbox:/",
    "sandbox:report.md",
    "sandbox://host/report.md",
    "sandbox:/%2Fhost/report.md",
    "sandbox:/report.md?download=1",
    "sandbox:/report%00.md",
    "sandbox:/report%ZZ.md",
  ])("rejects invalid sandbox file link %s", (href) => {
    expect(parseFileLink(href)).toBeUndefined();
  });

  it("does not open anything when another session is mounted", () => {
    const sidebar = destinations();
    sidebar.mounted.set("another-session" as SessionId);
    openLink("before.png", sidebar);
    openLink("src/components/", sidebar);
    expect(sidebar.openTabIn).not.toHaveBeenCalled();
    expect(sidebar.openResourceIn).not.toHaveBeenCalled();
  });
});

describe("Files root navigation", () => {
  it.each([
    [cwd, ".", false, cwd],
    [cwd, undefined, false, cwd],
    [cwd, "notes.v2", false, `${cwd}/notes.v2`],
    [undefined, ".", true, "."],
    [undefined, undefined, true, "."],
    [undefined, "notes.v2", true, "notes.v2"],
    [undefined, undefined, false, undefined],
  ])("resolves cwd=%s and directory=%s (remote availability: %s)", (base, target, ready, root) => {
    expect(filesRoot(base, target, ready)).toBe(root);
  });
});
