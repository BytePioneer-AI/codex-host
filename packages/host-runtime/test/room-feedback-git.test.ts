import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomFeedbackSelection } from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { verifyFeedbackDiff } from "../src/room-feedback-git.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ch-feedback-")));
  roots.push(root);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)),
  );
  function git(...args: string[]) {
    return execFileSync(
      "git",
      [
        "--literal-pathspecs",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_ALLOW_PROTOCOL: "",
        },
      },
    );
  }
  const path = "example file.txt";
  const write = (text: string) => writeFileSync(join(root, path), text);
  git("init", "-q", "-b", "main");
  const middle = "unchanged\n".repeat(10);
  write("first\noriginal\n" + middle + "last");
  git("add", "--", path);
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const headSha = git("rev-parse", "HEAD").trim();
  function select(scope: RoomFeedbackSelection["scope"], file = path): RoomFeedbackSelection {
    const base = scope === "staged" ? ["--cached", "-M"] : scope === "head" ? ["-M", "HEAD"] : [];
    return {
      repoRoot: root,
      branch: "main",
      headSha,
      scope,
      path: file,
      patch: git("diff", ...base, "--no-ext-diff", "--no-textconv", "-U3", "--", file),
      side: "new",
      lineStart: 2,
      lineEnd: 2,
      note: "Please revise.",
    };
  }
  write("first\nreplacement\ninserted\n" + middle + "updated");
  return { root, git, path, write, select, middle };
}

// Git reads a valueless entry and any non-zero integer as true.
it.each(["suppressBlankEmpty = true", "suppressBlankEmpty", "suppressBlankEmpty = 2"])(
  "counts empty context lines with diff.%s",
  async (entry) => {
    const { root, git, path, write, select } = fixture();
    vi.stubEnv("HOME", root);
    vi.stubEnv("XDG_CONFIG_HOME", root);
    writeFileSync(join(root, ".gitconfig"), `[diff]\n\t${entry}\n`);
    write("first\n\noriginal\n");
    git("add", "--", path);
    write("first\n\nreplacement\n");
    const patch = git("-c", "diff.suppressBlankEmpty=true", "diff", "-U3", "--", path);
    const selection = { ...select("unstaged"), patch, lineStart: 3, lineEnd: 3 };
    expect(await verifyFeedbackDiff(root, selection)).toBe("replacement");
  },
);

it.each(["true", "2"])("matches Web Git when core.autocrlf = %s", async (value) => {
  const { root, git, path, write, select, middle } = fixture();
  vi.stubEnv("HOME", root);
  vi.stubEnv("XDG_CONFIG_HOME", root);
  writeFileSync(join(root, ".gitconfig"), `[core]\n\tautocrlf = ${value}\n`);
  write(("first\nreplacement\n" + middle + "last").replaceAll("\n", "\r\n"));
  const patch = git("-c", "core.autocrlf=true", "diff", "-U3", "--", path);
  expect(await verifyFeedbackDiff(root, { ...select("unstaged"), patch })).toBe("replacement");
});

it("rejects branch, HEAD and unstaged drift even when selected lines survive", async () => {
  const { root, git, write, select, middle } = fixture();
  const selection = select("unstaged");
  expect(await verifyFeedbackDiff(root, selection)).toBe("replacement");
  expect(await verifyFeedbackDiff(root, { ...selection, headSha: "0".repeat(40) })).toBeNull();
  const shortened = { ...selection, patch: selection.patch.trimEnd() };
  expect(await verifyFeedbackDiff(root, shortened)).toBeNull();

  git("switch", "-qc", "other");
  expect(await verifyFeedbackDiff(root, selection)).toBeNull();
  git("switch", "-q", "main");
  write("first\nreplacement\ninserted\n" + middle + "drifted");
  expect(git("rev-parse", "HEAD").trim()).toBe(selection.headSha);
  expect(await verifyFeedbackDiff(root, selection)).toBeNull();
});

it("quotes just one hunk side with a change and respects the index and HEAD bases", async () => {
  const { root, git, path, write, select, middle } = fixture();
  git("add", "--", path);
  write("first\nworking\ninserted\n" + middle + "updated");
  const staged = select("staged");
  const head = select("head");
  const unstaged = select("unstaged");
  expect(await verifyFeedbackDiff(root, { ...staged, lineEnd: 3 })).toBe("replacement\ninserted");
  expect(await verifyFeedbackDiff(root, { ...unstaged, side: "old" })).toBe("replacement");
  const original = await verifyFeedbackDiff(root, { ...head, side: "old", lineStart: 1 });
  expect(original).toBe("first\noriginal");
  const patch = head.patch.replaceAll("\n", "\r\n");
  const last = { ...head, patch, lineStart: 14, lineEnd: 14 };
  expect(await verifyFeedbackDiff(root, last)).toBe("updated");
  for (const range of [
    { lineStart: 1, lineEnd: 1 }, // context only
    { lineStart: 3, lineEnd: 3, side: "old" }, // inserted only on the new side
    { lineStart: 2, lineEnd: 14 }, // two hunks
    { lineStart: 14, lineEnd: 15 }, // beyond EOF
  ] as const) {
    expect(await verifyFeedbackDiff(root, { ...head, ...range })).toBeNull();
  }
});

it("rejects wrong roots, traversal, pathspecs and renames disguised as additions", async () => {
  const { root, git, path, select } = fixture();
  const selection = select("unstaged");
  expect(await verifyFeedbackDiff(root, { ...selection, repoRoot: tmpdir() })).toBeNull();
  for (const unsafe of ["../" + path, "sub/../" + path, ".git/config", "--stat", ":(glob)*", "*"]) {
    expect(await verifyFeedbackDiff(root, { ...selection, path: unsafe })).toBeNull();
  }
  git("mv", "--", path, "renamed.txt");
  const renamed = select("staged", "renamed.txt");
  expect(renamed.patch).toContain("new file mode");
  expect(await verifyFeedbackDiff(root, renamed)).toBeNull();
});

it("declines binary files, oversized quotes and files with clean filters", async () => {
  const { root, write, select } = fixture();
  write("first\nbinary\0content\n");
  expect(await verifyFeedbackDiff(root, select("unstaged"))).toBeNull();
  write("first\n" + "x".repeat(5000) + "\n");
  expect(await verifyFeedbackDiff(root, select("unstaged"))).toBeNull();
  write("first\nfiltered\n");
  const selection = select("unstaged");
  writeFileSync(join(root, ".gitattributes"), "*.txt filter=example\n");
  expect(await verifyFeedbackDiff(root, selection)).toBeNull();
});
