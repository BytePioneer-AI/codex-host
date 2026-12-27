import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  createNpmReleaseAvailability,
  fetchLatestNpmRelease,
  npmReleasePackages,
  prefetchNpmRelease,
  runNpmCommand,
  type NpmCommandResult,
  type NpmDownloadProgress,
} from "../src/npm-registry.js";

const target = {
  nodePath: "/prefix/bin/node",
  npmCliPath: "/prefix/lib/node_modules/npm/bin/npm-cli.js",
  packageRoot: "/prefix/lib/node_modules/@codexhost/cli-darwin-arm64",
  version: "1.2.3",
};
const published = { code: 0, stdout: "1.2.3\n", stderr: "" };
const unsynced = { code: 0, stdout: "", stderr: "" };
const notFound = { code: 1, stdout: "", stderr: "npm error code E404\nnpm error 404 Not Found" };
const offline = {
  code: 1,
  stdout: "",
  stderr: "npm error code ENOTFOUND\nnpm error network request failed",
};

/** A registry answering `npm view` per package name. */
function registry(answers: Record<string, NpmCommandResult>) {
  const asked: string[] = [];
  return {
    asked,
    run: async (_target: unknown, arguments_: readonly string[]) => {
      const spec = arguments_[1] as string;
      asked.push(spec);
      return answers[spec.slice(0, spec.lastIndexOf("@"))] ?? published;
    },
  };
}

describe("npm release availability", () => {
  it("installs the CLI together with the platform package this installation runs", () => {
    expect(npmReleasePackages(target.packageRoot, "1.2.3")).toEqual([
      "@codexhost/cli@1.2.3",
      "@codexhost/cli-darwin-arm64@1.2.3",
    ]);
    expect(() => npmReleasePackages("/elsewhere/platform-package", "1.2.3")).toThrow(
      "Unknown platform package path",
    );
  });

  it.each([
    ["both packages are published", {}, true],
    ["the mirror has not synced the CLI", { "@codexhost/cli": unsynced }, false],
    ["the mirror has no platform package yet", { "@codexhost/cli-darwin-arm64": notFound }, false],
  ])("answers whether %s", async (_case, answers, expected) => {
    const availability = createNpmReleaseAvailability(registry(answers).run);
    await expect(availability.installable(target)).resolves.toBe(expected);
  });

  it("reports an unreachable registry instead of guessing", async () => {
    const availability = createNpmReleaseAvailability(registry({ "@codexhost/cli": offline }).run);
    await expect(availability.installable(target)).rejects.toThrow(
      "Could not query the npm registry: npm error code ENOTFOUND",
    );
  });

  it("asks the registry once for a published release and again later for a missing one", async () => {
    let time = 0;
    const answers: Record<string, NpmCommandResult> = { "@codexhost/cli": unsynced };
    const fake = registry(answers);
    const availability = createNpmReleaseAvailability(fake.run, () => time);

    const concurrent = await Promise.all([
      availability.installable(target),
      availability.installable(target),
    ]);
    expect(concurrent).toEqual([false, false]);
    expect(fake.asked).toHaveLength(2);

    time += 60_000;
    await expect(availability.installable(target)).resolves.toBe(false);
    expect(fake.asked).toHaveLength(2);

    delete answers["@codexhost/cli"];
    time += 5 * 60_000;
    await expect(availability.installable(target)).resolves.toBe(true);
    time += 24 * 60 * 60_000;
    await expect(availability.installable(target)).resolves.toBe(true);
    expect(fake.asked).toHaveLength(4);
  });

  it.each([
    [notFound, "npm registry does not have codexhost 1.2.3 yet; retry later"],
    [offline, "npm could not download the update: npm error code ENOTFOUND"],
  ])("explains a failed download", async (result, message) => {
    await expect(prefetchNpmRelease(target, async () => result)).rejects.toThrow(message);
  });

  it("reports each required package only after npm caches it", async () => {
    const progress: NpmDownloadProgress[] = [];
    const cached: string[] = [];
    await prefetchNpmRelease(
      target,
      async (_target, args) => {
        expect(args.slice(0, 2)).toEqual(["cache", "add"]);
        expect(progress.at(-1)?.completed).toBe(cached.length);
        cached.push(...args.slice(2));
        return published;
      },
      (value) => {
        progress.push(value);
      },
    );
    expect(cached).toEqual(npmReleasePackages(target.packageRoot, target.version));
    expect(progress).toEqual([
      { completed: 0, total: 2 },
      { completed: 1, total: 2 },
      { completed: 2, total: 2 },
    ]);
  });
});

describe("fetchLatestNpmRelease", () => {
  const fallbackNodePath = "/prefix/bin/node";
  const fallbackNpmCliPath = "/prefix/lib/node_modules/npm/bin/npm-cli.js";

  it("reads the stable version from the registry dist-tags", async () => {
    const asked: string[][] = [];
    const version = await fetchLatestNpmRelease(
      fallbackNodePath,
      fallbackNpmCliPath,
      async (_target, arguments_) => {
        asked.push([...arguments_]);
        return { code: 0, stdout: "1.3.0\n", stderr: "" };
      },
    );
    expect(version).toEqual({
      version: "1.3.0",
      releaseNotes: null,
      releaseNotesUrl: null,
      assets: [],
    });
    expect(asked).toEqual([["view", "@codexhost/cli", "dist-tags.latest"]]);
  });

  it("returns null when the registry cannot be asked", async () => {
    await expect(
      fetchLatestNpmRelease(fallbackNodePath, fallbackNpmCliPath, async () => offline),
    ).resolves.toBeNull();
  });

  it("returns null when the registry advertises something unusable", async () => {
    await expect(
      fetchLatestNpmRelease(fallbackNodePath, fallbackNpmCliPath, async () => ({
        code: 0,
        stdout: "",
        stderr: "",
      })),
    ).resolves.toBeNull();
  });

  it("passes the configured timeout budget and skips spawning when exhausted", async () => {
    const receivedTimeouts: number[] = [];
    await fetchLatestNpmRelease(
      fallbackNodePath,
      fallbackNpmCliPath,
      async (_target, _arguments, timeoutMs) => {
        receivedTimeouts.push(timeoutMs);
        return { code: 0, stdout: "1.3.0\n", stderr: "" };
      },
      4_500,
    );
    expect(receivedTimeouts).toEqual([4_500]);

    await expect(
      fetchLatestNpmRelease(
        fallbackNodePath,
        fallbackNpmCliPath,
        async () => {
          throw new Error("should not run when timeout budget is exhausted");
        },
        0,
      ),
    ).resolves.toBeNull();
  });
});

it("runs npm from its own directory with global config mode", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-npm-global-"));
  const original = process.cwd();
  try {
    const project = path.join(root, "project");
    const bin = path.join(root, "npm", "bin");
    await Promise.all([mkdir(project), mkdir(bin, { recursive: true })]);
    await writeFile(path.join(project, ".npmrc"), "registry=http://127.0.0.1:1/project\n");
    const npm = path.join(bin, "npm-cli.js");
    await writeFile(npm, "console.log(JSON.stringify([process.cwd(), ...process.argv.slice(2)]))");
    process.chdir(project);
    for (const args of [
      ["view", "@codexhost/cli"],
      ["cache", "add", "@codexhost/cli"],
    ]) {
      const result = await runNpmCommand(
        { ...target, nodePath: process.execPath, npmCliPath: npm },
        args,
        5_000,
      );
      expect(result.code).toBe(0);
      const [cwd, ...npmArgs] = JSON.parse(result.stdout) as string[];
      expect(cwd).toBeDefined();
      expect(await realpath(cwd ?? "")).toBe(await realpath(bin));
      expect(npmArgs).toEqual(["--global", ...args]);
    }
  } finally {
    process.chdir(original);
    await rm(root, { recursive: true, force: true });
  }
});
