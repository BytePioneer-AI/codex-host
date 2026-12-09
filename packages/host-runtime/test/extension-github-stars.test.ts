import { execFile, type ExecFileException } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { installHostExtension, readHostExtension } from "@codexhost/harness-plugin-files";
import type { HostExtensionProvenance } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ExtensionGitHubStars,
  extensionGitHubRepository,
  normalizeExtensionGitHubRepository,
} from "../src/extension-github-stars.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

let root: string;
let dataDir: string;
/** Repositories GitHub reports as starred by the user, lowercased. */
let starred: Set<string>;
let calls: Array<{ method: string; repository: string }>;
/** Repositories whose PUT fails, lowercased. */
let failPut: Set<string>;
/** Runs before each PUT, so a test can change state between stars. */
let beforePut: (() => Promise<void>) | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), "extension-stars-"));
  dataDir = path.join(root, "host");
  starred = new Set();
  calls = [];
  failPut = new Set();
  beforePut = undefined;
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    args: readonly string[],
    _options: unknown,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ) => {
    const method = args[1] === "--method" ? args[2]! : "GET";
    const repository = args.at(-1)!.replace("user/starred/", "").toLowerCase();
    calls.push({ method, repository });
    void (async () => {
      if (method === "PUT") await beforePut?.();
      if (method === "PUT" && failPut.has(repository))
        callback(Object.assign(new Error("gh"), { code: 1 }), "", "gh: Server Error (HTTP 500)");
      else if (method === "GET" && !starred.has(repository))
        callback(Object.assign(new Error("gh"), { code: 1 }), "", "gh: Not Found (HTTP 404)");
      else {
        if (method === "PUT") starred.add(repository);
        callback(null, "", "");
      }
    })();
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
});
afterEach(async () => {
  vi.mocked(execFile).mockReset();
  await rm(root, { force: true, recursive: true });
});

const stars = (ghAvailable = true) =>
  new ExtensionGitHubStars({ PATH: "/bin" }, () =>
    Promise.resolve({ ghAvailable, starred: false }),
  );

async function install(id: string, source: HostExtensionProvenance, repository?: string) {
  const localDir = await mkdtemp(path.join(root, "package-"));
  await writeFile(
    path.join(localDir, "manifest.json"),
    JSON.stringify({
      manifestVersion: 2,
      id,
      name: { en: id, "zh-CN": id },
      description: { en: id, "zh-CN": id },
      version: "1",
      ...(repository ? { repository } : {}),
      web: { apiVersion: 1, entry: "web.mjs" },
    }),
  );
  await writeFile(path.join(localDir, "web.mjs"), "");
  await installHostExtension({ dataDir, source: { type: "localDir", localDir } });
  const current = path.join(dataDir, "host-extensions", id, "active.json");
  const pointer = JSON.parse(await readFile(current, "utf8"));
  await writeFile(current, JSON.stringify({ ...pointer, source }));
  expect((await readHostExtension({ dataDir, id }))?.source).toEqual(source);
}

const saved = async () =>
  JSON.parse(await readFile(path.join(dataDir, "extension-github-stars-v1.json"), "utf8"));

it.each([
  [{ type: "github", repository: "Owner/Repo" }, undefined, "Owner/Repo"],
  [{ type: "catalog", id: "x" }, "https://github.com/owner/repo.git", "owner/repo"],
  [{ type: "catalog", id: "x" }, "https://github.com/owner/repo/tree/main/ext", "owner/repo"],
  [{ type: "catalog", id: "x" }, "https://gitlab.com/owner/repo", undefined],
  [{ type: "github", repository: "BytePioneer-AI/codex-host" }, undefined, undefined],
  [{ type: "localDir" }, "https://github.com/owner/repo", undefined],
  [{ type: "zip" }, "https://github.com/owner/repo", undefined],
] as const)("resolves the repository of %j with %s", (source, repository, expected) => {
  expect(
    extensionGitHubRepository({
      source,
      manifest: repository ? { repository } : {},
    } as Parameters<typeof extensionGitHubRepository>[0]),
  ).toBe(expected);
});

it.each([
  ["Owner/Repo", "Owner/Repo"],
  ["https://github.com/owner/repo.git", "owner/repo"],
  ["BytePioneer-AI/codex-host", undefined],
  ["https://github.com/bytepioneer-ai/codex-host", undefined],
  ["https://gitlab.com/owner/repo", undefined],
  ["", undefined],
] as const)("normalizes %s to %s", (input, expected) => {
  expect(normalizeExtensionGitHubRepository(input)).toBe(expected);
});

it("reports repo alreadyStarred only in ask mode when gh is available", async () => {
  const service = stars();
  starred.add("owner/already");
  expect(await service.state(dataDir)).toEqual({ ghAvailable: true, enabled: null });
  expect(await service.state(dataDir, "owner/fresh")).toEqual({
    ghAvailable: true,
    enabled: null,
    alreadyStarred: false,
  });
  expect(await service.state(dataDir, "https://github.com/owner/already")).toEqual({
    ghAvailable: true,
    enabled: null,
    alreadyStarred: true,
  });

  // CodexHost repo is excluded from starring so no GET is issued.
  vi.mocked(execFile).mockClear();
  expect(await service.state(dataDir, "BytePioneer-AI/codex-host")).toEqual({
    ghAvailable: true,
    enabled: null,
  });
  expect(execFile).not.toHaveBeenCalled();

  // Saved preferences skip the per-repo GET lookup.
  await service.set(dataDir, true);
  expect(await service.state(dataDir, "owner/fresh")).toEqual({
    ghAvailable: true,
    enabled: true,
  });
  expect(execFile).not.toHaveBeenCalled();

  // Unavailable gh never invokes execFile.
  const offline = stars(false);
  expect(await offline.state(dataDir, "owner/fresh")).toEqual({
    ghAvailable: false,
    enabled: true,
  });
  expect(execFile).not.toHaveBeenCalled();
});

it("stars one-way via PUT according to explicit choice and saved preference", async () => {
  const service = stars();
  await install("one", { type: "github", repository: "owner/one" });
  await service.installed(dataDir, "one");
  expect(starred).toEqual(new Set());

  // Explicit "Install & Star" in ask mode issues a single PUT and stores no ownership tracking.
  await service.installed(dataDir, "one", { starRepository: true });
  expect(starred).toEqual(new Set(["owner/one"]));
  expect(calls).toEqual([{ method: "PUT", repository: "owner/one" }]);

  // Explicit "Install only" never stars even when preference is always on.
  await service.set(dataDir, true);
  await install("two", { type: "github", repository: "owner/two" });
  await service.installed(dataDir, "two", { starRepository: false });
  expect(starred).toEqual(new Set(["owner/one"]));
});

it("stars future catalog and github installs when enabled=true and skips local/zip/codex-host", async () => {
  const service = stars();
  expect((await service.set(dataDir, true)).enabled).toBe(true);
  expect(await saved()).toEqual({ enabled: true });

  await install("gh-ext", { type: "github", repository: "owner/gh-ext" });
  await install("cat-ext", { type: "catalog", id: "cat-ext" }, "https://github.com/owner/cat-ext");
  await install("local", { type: "localDir" }, "https://github.com/owner/local");
  await install("zip", { type: "zip" }, "https://github.com/owner/zip");
  await install("self", { type: "github", repository: "BytePioneer-AI/codex-host" });

  for (const id of ["gh-ext", "cat-ext", "local", "zip", "self"]) {
    await service.installed(dataDir, id);
  }
  expect(starred).toEqual(new Set(["owner/gh-ext", "owner/cat-ext"]));
  expect(calls.every((call) => call.method === "PUT")).toBe(true);
});

it("stars nothing when turned off even if explicit starRepository is passed", async () => {
  const service = stars();
  await install("one", { type: "github", repository: "owner/one" });
  await service.set(dataDir, false);
  await service.installed(dataDir, "one", { starRepository: true });
  expect(starred).toEqual(new Set());
  expect(await saved()).toEqual({ enabled: false });
});

it("offers installed plugin repositories once and stars only the ones not starred yet", async () => {
  const service = stars();
  await install("gh-ext", { type: "github", repository: "owner/gh-ext" });
  await install("cat-ext", { type: "catalog", id: "cat-ext" }, "https://github.com/owner/cat-ext");
  await install("twin", { type: "github", repository: "Owner/GH-ext" });
  await install("mine", { type: "github", repository: "owner/mine" });
  await install("local", { type: "localDir" }, "https://github.com/owner/local");
  await install("self", { type: "github", repository: "BytePioneer-AI/codex-host" });
  starred.add("owner/mine");

  expect(await service.backfillState(dataDir)).toEqual({ show: true, count: 2 });
  // Showing the prompt records it, so it never shows again.
  expect(await service.backfill(dataDir, "shown")).toEqual({ status: "done", starred: 0 });
  expect(await service.backfillState(dataDir)).toEqual({ show: false, count: 0 });

  calls = [];
  expect(await service.backfill(dataDir, "star")).toEqual({ status: "done", starred: 2 });
  expect(starred).toEqual(new Set(["owner/mine", "owner/gh-ext", "owner/cat-ext"]));
  expect(
    calls
      .filter((call) => call.method === "PUT")
      .map((call) => call.repository)
      .sort(),
  ).toEqual(["owner/cat-ext", "owner/gh-ext"]);
  expect(await saved()).toEqual({ backfillPrompted: true });

  // The install-time preference survives the backfill flag and vice versa.
  await service.set(dataDir, true);
  expect(await saved()).toEqual({ enabled: true, backfillPrompted: true });
});

it.each([
  ["gh is unavailable", false, undefined],
  ["the user chose never to star", true, false],
] as const)("hides the installed-plugins prompt when %s", async (_label, ghAvailable, enabled) => {
  const service = stars(ghAvailable);
  await install("gh-ext", { type: "github", repository: "owner/gh-ext" });
  if (enabled !== undefined) await service.set(dataDir, enabled);
  expect(await service.backfillState(dataDir)).toEqual({ show: false, count: 0 });
});

it("reports partial and failed backfills, and nothing pending as done", async () => {
  const service = stars();
  await install("one", { type: "github", repository: "owner/one" });
  await install("two", { type: "github", repository: "owner/two" });
  failPut.add("owner/two");
  expect(await service.backfill(dataDir, "star")).toEqual({ status: "partial", starred: 1 });
  expect(await service.backfill(dataDir, "star")).toEqual({ status: "failed", starred: 0 });
  failPut.clear();
  expect(await service.backfill(dataDir, "star")).toEqual({ status: "done", starred: 1 });
  // Starred by hand in the meantime: nothing left to do is not a failure.
  expect(await service.backfill(dataDir, "star")).toEqual({ status: "done", starred: 0 });
});

it("stops backfilling when the user chooses never to star midway", async () => {
  const service = stars();
  await install("one", { type: "github", repository: "owner/one" });
  await install("two", { type: "github", repository: "owner/two" });
  beforePut = async () => {
    beforePut = undefined;
    await service.set(dataDir, false);
  };
  expect(await service.backfill(dataDir, "star")).toEqual({ status: "done", starred: 1 });
  expect(starred.size).toBe(1);
});
