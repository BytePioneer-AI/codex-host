import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  commandInvocation,
  harnessCandidates,
  resolveHarnessExecutable,
  versionManagerBinaryDirectories,
  withNodeRuntimeOnPath,
  VERSION_MANAGER_ROOTS,
  type HarnessDiscoverySpec,
} from "../src/index.js";

const spec: HarnessDiscoverySpec = {
  id: "demo",
  command: "demo",
  commandEnvironmentVariable: "DEMO_COMMAND",
  installRoots: {
    posix: ["~/.npm-global/bin", VERSION_MANAGER_ROOTS, "/opt/homebrew/bin"],
    windows: ["${APPDATA}/npm", VERSION_MANAGER_ROOTS],
  },
};

const HOME = "/home/user";
const NVM = `${HOME}/.nvm/versions/node`;

function only(...executables: string[]) {
  return { isExecutable: (candidate: string) => executables.includes(candidate) };
}

function nodeVersions(...versions: string[]) {
  return {
    subdirectories: (directory: string) => (directory === NVM ? [...versions] : []),
  };
}

describe("harness discovery", () => {
  it("resolves from PATH before any install root", () => {
    const resolution = resolveHarnessExecutable(
      spec,
      { environment: { PATH: "/usr/bin:/opt/bin" }, homeDirectory: HOME, platform: "linux" },
      only("/opt/bin/demo", "/opt/homebrew/bin/demo"),
    );
    expect(resolution).toEqual({ executable: "/opt/bin/demo", source: "path" });
  });

  it("finds a harness installed under a Node.js version that is not active", () => {
    // codexhost runs on v22 and only has v22 on PATH; the harness lives on v24.
    const resolution = resolveHarnessExecutable(
      spec,
      {
        environment: { PATH: `${NVM}/v22.22.0/bin` },
        homeDirectory: HOME,
        platform: "linux",
      },
      { ...only(`${NVM}/v24.18.0/bin/demo`), ...nodeVersions("v22.22.0", "v24.18.0") },
    );
    expect(resolution).toEqual({
      executable: `${NVM}/v24.18.0/bin/demo`,
      source: "install-root",
    });
  });

  it("prefers the newest runtime when several carry the harness", () => {
    const resolution = resolveHarnessExecutable(
      spec,
      { environment: { PATH: "" }, homeDirectory: HOME, platform: "linux" },
      {
        isExecutable: (candidate) => candidate.startsWith(NVM),
        ...nodeVersions("v9.1.0", "v22.22.0", "v24.18.0"),
      },
    );
    // Numeric-aware ordering: v24 wins over v22, and v9 does not win over v22.
    expect(resolution?.executable).toBe(`${NVM}/v24.18.0/bin/demo`);
  });

  it("honours a relocated NVM_DIR", () => {
    const relocated = "/opt/nvm/versions/node";
    const resolution = resolveHarnessExecutable(
      spec,
      {
        environment: { PATH: "", NVM_DIR: "/opt/nvm" },
        homeDirectory: HOME,
        platform: "linux",
      },
      {
        ...only(`${relocated}/v24.18.0/bin/demo`),
        subdirectories: (directory) => (directory === relocated ? ["v24.18.0"] : []),
      },
    );
    expect(resolution?.executable).toBe(`${relocated}/v24.18.0/bin/demo`);
  });

  it("does not fall back to install roots for a configured command", () => {
    // A configured command names one installation; resolving to a different
    // one elsewhere on the machine would silently ignore the user's choice.
    expect(
      resolveHarnessExecutable(
        spec,
        { environment: { PATH: "", DEMO_COMMAND: "demo" }, homeDirectory: HOME, platform: "linux" },
        only("/opt/homebrew/bin/demo"),
      ),
    ).toBeUndefined();
  });

  it("expands ~ and ${VARIABLE} install roots per platform", () => {
    expect(
      harnessCandidates(
        spec,
        {
          environment: { PATH: "", APPDATA: String.raw`C:\Users\u\AppData\Roaming` },
          homeDirectory: String.raw`C:\Users\u`,
          platform: "win32",
        },
        { subdirectories: () => [] },
      ).map(({ candidate }) => candidate),
    ).toContain(String.raw`C:\Users\u\AppData\Roaming\npm\demo.cmd`);

    const posix = harnessCandidates(
      spec,
      { environment: { PATH: "" }, homeDirectory: HOME, platform: "linux" },
      { subdirectories: () => [] },
    ).map(({ candidate }) => candidate);
    // Declared order is preserved around the expanded version-manager block.
    expect(posix.at(0)).toBe(`${HOME}/.npm-global/bin/demo`);
    expect(posix.at(-1)).toBe("/opt/homebrew/bin/demo");
  });

  it("applies PATHEXT only on Windows", () => {
    const candidates = harnessCandidates(
      spec,
      { environment: { PATH: String.raw`C:\bin`, PATHEXT: ".EXE;.CMD" }, platform: "win32" },
      { subdirectories: () => [] },
    ).filter(({ source }) => source === "path");
    expect(candidates.map(({ candidate }) => candidate)).toEqual([
      String.raw`C:\bin\demo.EXE`,
      String.raw`C:\bin\demo.CMD`,
    ]);
  });

  it("lets a spec rewrite or reject a matched candidate", () => {
    const rewriting: HarnessDiscoverySpec = {
      ...spec,
      runnableCandidate: (candidate, { isExecutable }) => {
        if (!candidate.endsWith(".shim")) return candidate;
        const native = candidate.replace(/\.shim$/u, ".native");
        return isExecutable(native) ? native : undefined;
      },
    };
    expect(
      resolveHarnessExecutable(
        rewriting,
        { environment: { PATH: "/opt/bin" }, platform: "linux", homeDirectory: HOME },
        only("/opt/bin/demo"),
      )?.executable,
    ).toBe("/opt/bin/demo");
  });

  it("covers the version managers that PATH alone cannot reach", () => {
    const directories = versionManagerBinaryDirectories({
      platform: "linux",
      environment: {},
      home: HOME,
      subdirectories: (directory) =>
        directory.endsWith("node-versions") || directory.endsWith("nodejs") ? ["24.0.0"] : [],
    });
    expect(directories).toEqual(
      expect.arrayContaining([
        `${HOME}/.local/share/fnm/node-versions/24.0.0/installation/bin`,
        `${HOME}/.asdf/installs/nodejs/24.0.0/bin`,
        `${HOME}/.volta/bin`,
        `${HOME}/.bun/bin`,
      ]),
    );
  });

  it.each([
    ["linux", {}, `${HOME}/.local/share/pnpm/bin/demo`],
    ["darwin", {}, `${HOME}/Library/pnpm/bin/demo`],
    ["win32", {}, String.raw`C:\Users\u\AppData\Local\pnpm\bin\demo.cmd`],
    ["linux", {}, `${HOME}/.local/share/mise/installs/node/24.0.0/bin/demo`],
    ["linux", {}, `${HOME}/.local/share/mise/shims/demo`],
    ["linux", { MISE_DATA_DIR: "/srv/mise" }, "/srv/mise/shims/demo"],
  ] as const)("finds a pnpm 11 or mise install on %s with %j: %s", (platform, variables, file) => {
    const resolution = resolveHarnessExecutable(
      spec,
      {
        environment: { PATH: "", ...variables },
        homeDirectory: platform === "win32" ? String.raw`C:\Users\u` : HOME,
        platform,
      },
      {
        ...only(file),
        subdirectories: (directory) => (directory.endsWith("mise/installs/node") ? ["24.0.0"] : []),
      },
    );
    expect(resolution).toEqual({ executable: file, source: "install-root" });
  });

  it("reads FNM_DIR as fnm's root on Windows too", () => {
    const directories = versionManagerBinaryDirectories({
      platform: "win32",
      environment: { FNM_DIR: String.raw`D:\fnm` },
      home: String.raw`C:\Users\u`,
      subdirectories: (directory) =>
        directory === String.raw`D:\fnm\node-versions` ? ["v22.12.0"] : [],
    });
    expect(directories).toContain(String.raw`D:\fnm\node-versions\v22.12.0\installation`);
  });

  it("includes APPDATA\\pnpm on Windows and XDG_DATA_HOME/pnpm on POSIX", () => {
    const windowsDirs = versionManagerBinaryDirectories({
      platform: "win32",
      environment: {
        LOCALAPPDATA: String.raw`C:\Users\u\AppData\Local`,
        APPDATA: String.raw`C:\Users\u\AppData\Roaming`,
      },
      home: String.raw`C:\Users\u`,
      subdirectories: () => [],
    });
    expect(windowsDirs).toContain(String.raw`C:\Users\u\AppData\Local\pnpm`);
    expect(windowsDirs).toContain(String.raw`C:\Users\u\AppData\Roaming\pnpm`);

    const windowsResolution = resolveHarnessExecutable(
      spec,
      {
        environment: {
          PATH: "",
          LOCALAPPDATA: String.raw`C:\Users\u\AppData\Local`,
          APPDATA: String.raw`C:\Users\u\AppData\Roaming`,
        },
        homeDirectory: String.raw`C:\Users\u`,
        platform: "win32",
      },
      {
        ...only(String.raw`C:\Users\u\AppData\Roaming\pnpm\demo.cmd`),
        subdirectories: () => [],
      },
    );
    expect(windowsResolution).toEqual({
      executable: String.raw`C:\Users\u\AppData\Roaming\pnpm\demo.cmd`,
      source: "install-root",
    });

    const posixDirs = versionManagerBinaryDirectories({
      platform: "linux",
      environment: { XDG_DATA_HOME: "/srv/xdg-data" },
      home: HOME,
      subdirectories: () => [],
    });
    expect(posixDirs).toContain("/srv/xdg-data/pnpm");
    expect(posixDirs).toContain(`${HOME}/.local/share/pnpm`);

    const dedupedPosixDirs = versionManagerBinaryDirectories({
      platform: "linux",
      environment: { XDG_DATA_HOME: `${HOME}/.local/share` },
      home: HOME,
      subdirectories: () => [],
    });
    expect(dedupedPosixDirs.filter((dir) => dir === `${HOME}/.local/share/pnpm`)).toHaveLength(1);

    const posixResolution = resolveHarnessExecutable(
      spec,
      {
        environment: { PATH: "", XDG_DATA_HOME: "/srv/xdg-data" },
        homeDirectory: HOME,
        platform: "linux",
      },
      {
        ...only("/srv/xdg-data/pnpm/demo"),
        subdirectories: () => [],
      },
    );
    expect(posixResolution).toEqual({
      executable: "/srv/xdg-data/pnpm/demo",
      source: "install-root",
    });
  });
});

describe("command invocation", () => {
  it("wraps a Windows CMD shim in cmd.exe with verbatim arguments", () => {
    const invocation = commandInvocation(
      String.raw`C:\bin\demo.CMD`,
      ["--mode", "rpc"],
      { ComSpec: String.raw`C:\Windows\System32\cmd.exe` },
      "win32",
    );
    expect(invocation.command).toBe(String.raw`C:\Windows\System32\cmd.exe`);
    expect(invocation.arguments.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
    expect(invocation.arguments.at(-1)).toContain(String.raw`"C:\bin\demo.CMD" "--mode" "rpc"`);
    expect(invocation.windowsVerbatimArguments).toBe(true);
  });

  it("doubles backslashes before a quote in the arguments, not in the command", () => {
    const invocation = commandInvocation(
      String.raw`C:\tools\%bin\demo.cmd`,
      [String.raw`C:\Users\u\%work\a.jsonl`, "C:\\dir\\", String.raw`a\"b`, "rpc"],
      {},
      "win32",
    );
    expect(invocation.arguments.at(-1)).toBe(
      String.raw`""C:\tools\"^%"bin\demo.cmd" "C:\Users\u\\"^%"work\a.jsonl" "C:\dir\\" "a\\""b" "rpc""`,
    );
  });

  it.runIf(process.platform === "win32")(
    "a cmd shim receives arguments with percent signs and backslashes as given",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "percent shim "));
      try {
        const directory = path.join(root, "%100% tools");
        await mkdir(directory);
        const shim = path.join(directory, "echo.cmd");
        const script = path.join(root, "echo.cjs");
        await writeFile(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
        await writeFile(shim, `@"${process.execPath}" "${script}" %*\r\n`);
        const values = [
          "100%",
          "%PATH%",
          "a%%b",
          "50% & echo injected",
          'say "hi"',
          path.join(root, "%100 tools", "ext.js"),
          String.raw`C:\dir\%PATH%\file`,
          String.raw`a\\%b`,
          "C:\\dir\\",
          String.raw`a\"b`,
          "--mode",
          "rpc",
        ];
        const invocation = commandInvocation(shim, values, process.env, "win32");
        const result = spawnSync(invocation.command, invocation.arguments, {
          encoding: "utf8",
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        });
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toEqual(values);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("spawns a native executable directly", () => {
    const invocation = commandInvocation("/opt/bin/demo", ["--mode", "rpc"], {}, "linux");
    expect(invocation).toEqual({
      command: "/opt/bin/demo",
      arguments: ["--mode", "rpc"],
      windowsVerbatimArguments: false,
    });
  });
});

describe("node runtime on PATH", () => {
  it("appends the host runtime directory once without replacing the selected Node", () => {
    const environment = withNodeRuntimeOnPath({ PATH: "/usr/bin" }, "/opt/runtime/node", "linux");
    expect(environment.PATH).toBe("/usr/bin:/opt/runtime");
    expect(
      withNodeRuntimeOnPath({ PATH: "/usr/bin:/opt/runtime" }, "/opt/runtime/node", "linux").PATH,
    ).toBe("/usr/bin:/opt/runtime");
  });
});
