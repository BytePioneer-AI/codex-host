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
let deleteFails: boolean;

beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), "extension-stars-"));
  dataDir = path.join(root, "host");
  starred = new Set();
  deleteFails = false;
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    args: readonly string[],
    _options: unknown,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ) => {
    const method = args[1] === "--method" ? args[2] : "GET";
    const repository = args.at(-1)!.replace("user/starred/", "").toLowerCase();
    if (method === "DELETE" && deleteFails) {
      callback(Object.assign(new Error("offline"), { code: 1 }), "", "offline");
      return {} as ReturnType<typeof execFile>;
    }
    if (method === "PUT") starred.add(repository);
    if (method === "DELETE") starred.delete(repository);
    if (method === "GET" && !starred.has(repository))
      callback(Object.assign(new Error("gh"), { code: 1 }), "", "gh: Not Found (HTTP 404)");
    else callback(null, "", "");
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
  // Record the provenance a catalog or GitHub download would have left behind.
  const current = path.join(dataDir, "host-extensions", id, "active.json");
  const pointer = JSON.parse(await readFile(current, "utf8"));
  await writeFile(current, JSON.stringify({ ...pointer, source }));
  expect((await readHostExtension({ dataDir, id }))?.source).toEqual(source);
}

async function uninstall(service: ExtensionGitHubStars, id: string) {
  await rm(path.join(dataDir, "host-extensions", id), { recursive: true, force: true });
  await service.uninstalled(dataDir, id);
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

  // Resetting to ask mode clears `enabled`.
  expect(await service.set(dataDir, null)).toEqual({ ghAvailable: true, enabled: null });
  expect((await saved()).enabled).toBeUndefined();

  // Unavailable gh never invokes execFile.
  const offline = stars(false);
  expect(await offline.state(dataDir, "owner/fresh")).toEqual({
    ghAvailable: false,
    enabled: null,
  });
  expect(execFile).not.toHaveBeenCalled();
});

it("does not star implicitly in ask mode and respects per-install starRepository choice", async () => {
  const service = stars();
  await install("one", { type: "github", repository: "owner/one" });
  await service.installed(dataDir, "one");
  expect(starred).toEqual(new Set());

  // Explicit "Install & Star" in ask mode stars and records ownership, then unstars on uninstall.
  await service.installed(dataDir, "one", { starRepository: true });
  expect(starred).toEqual(new Set(["owner/one"]));
  expect((await saved()).starred).toEqual(["owner/one"]);
  await uninstall(service, "one");
  expect(starred).toEqual(new Set());

  // Explicit "Install only" never stars even when preference is always on.
  await service.set(dataDir, true);
  await install("two", { type: "github", repository: "owner/two" });
  await service.installed(dataDir, "two", { starRepository: false });
  expect(starred).toEqual(new Set());
});

it("stars future installs when always-on without retroactively starring existing plugins, and only unstars stars it added", async () => {
  const service = stars();
  starred.add("owner/mine");
  await install("preexisting", { type: "github", repository: "owner/preexisting" });

  expect((await service.set(dataDir, true)).enabled).toBe(true);
  expect(starred).toEqual(new Set(["owner/mine"]));

  await install("one", { type: "github", repository: "owner/one" });
  await install("mine", { type: "catalog", id: "mine" }, "https://github.com/owner/mine");
  await install("local", { type: "localDir" }, "https://github.com/owner/local");
  await install("two", { type: "github", repository: "owner/two" });
  await install("two-b", { type: "github", repository: "owner/two" });

  for (const id of ["one", "mine", "local", "two", "two-b"]) await service.installed(dataDir, id);
  expect(starred).toEqual(new Set(["owner/mine", "owner/one", "owner/two"]));
  expect((await saved()).starred).toEqual(["owner/one", "owner/two"]);

  for (const id of ["one", "mine", "two"]) await uninstall(service, id);
  expect(starred).toEqual(new Set(["owner/mine", "owner/two"]));

  await uninstall(service, "two-b");
  expect(starred).toEqual(new Set(["owner/mine"]));
  expect(await saved()).toEqual({ enabled: true, starred: [], extensions: {} });
});

it("keeps stars when the user turned it off before uninstalling", async () => {
  const service = stars();
  await install("one", { type: "github", repository: "owner/one" });
  await service.set(dataDir, true);
  await service.installed(dataDir, "one");
  expect(starred.has("owner/one")).toBe(true);
  await service.set(dataDir, false);
  await uninstall(service, "one");
  expect(starred.has("owner/one")).toBe(true);
});

it("keeps the star when discovery fails during uninstall", async () => {
  const service = stars();
  await service.set(dataDir, true);
  await install("one", { type: "github", repository: "owner/one" });
  await service.installed(dataDir, "one");
  await rm(path.join(dataDir, "host-extensions"), { recursive: true });
  await writeFile(path.join(dataDir, "host-extensions"), "not a directory");
  await service.uninstalled(dataDir, "one");
  expect(starred.has("owner/one")).toBe(true);
});

it("keeps the star when another installation is invalid", async () => {
  const service = stars();
  await service.set(dataDir, true);
  for (const id of ["one", "other"]) {
    await install(id, { type: "github", repository: "owner/one" });
    await service.installed(dataDir, id);
  }
  await writeFile(path.join(dataDir, "host-extensions", "other", "active.json"), "invalid");
  await uninstall(service, "one");
  expect(starred.has("owner/one")).toBe(true);
});

it("does not retain ownership after a failed delete across reinstall", async () => {
  const service = stars();
  await service.set(dataDir, true);
  await install("one", { type: "github", repository: "owner/one" });
  await service.installed(dataDir, "one");
  deleteFails = true;
  await uninstall(service, "one");
  expect((await saved()).starred).toEqual([]);
  starred.delete("owner/one");
  starred.add("owner/one");
  deleteFails = false;
  await install("one", { type: "github", repository: "owner/one" });
  await service.installed(dataDir, "one");
  await uninstall(service, "one");
  expect(starred.has("owner/one")).toBe(true);
});

it("stars nothing when turned off even if explicit starRepository is passed", async () => {
  const service = stars();
  await install("one", { type: "github", repository: "owner/one" });
  await service.set(dataDir, false);
  await service.installed(dataDir, "one", { starRepository: true });
  expect(starred).toEqual(new Set());
  expect((await saved()).enabled).toBe(false);
});
