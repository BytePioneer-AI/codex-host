import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveHarnessExecutable, runInstallationCommand } from "@codexhost/harness-discovery";
import type * as HarnessDiscovery from "@codexhost/harness-discovery";
import {
  CODEX_DISCOVERY_SPEC,
  discoverOfficialCodexExecutable,
  parseDesktopCodexExecutableFromInspect,
  resolveOfficialCodexExecutable,
} from "../src/codex-runtime/command.js";

vi.mock("@codexhost/harness-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof HarnessDiscovery>()),
  runInstallationCommand: vi.fn(async () => "codex-cli 0.161.0"),
}));

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function installation(binDirectory = "bin") {
  const home = await mkdtemp(path.join(tmpdir(), "official-codex-command-"));
  directories.push(home);
  const bin = path.join(home, binDirectory);
  await mkdir(bin, { recursive: true });
  const command = path.join(bin, process.platform === "win32" ? "codex.exe" : "codex");
  await writeFile(command, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
  await chmod(command, 0o700);
  return { command, environment: { HOME: home, PATH: bin, PATHEXT: ".exe" } };
}

it("prefers the Desktop program over a locally installed codex", async () => {
  const { environment } = await installation();
  const desktop = path.resolve("synthetic-desktop", "codex");
  expect(await resolveOfficialCodexExecutable(desktop, environment)).toBe(desktop);
  expect(runInstallationCommand).not.toHaveBeenCalled();
});

it("refuses codexhost shim aliases and the routing proxy without executing them", async () => {
  const { command, environment } = await installation();
  const shim = path.join(path.dirname(command), "codexhost-shim");
  await writeFile(shim, "#!/bin/sh\nexit 0\n");
  await chmod(shim, 0o700);
  await rm(command);
  await symlink(shim, command);
  expect(await resolveOfficialCodexExecutable("", environment)).toBeUndefined();
  expect(await resolveOfficialCodexExecutable(command, environment)).toBeUndefined();
  expect(
    await resolveOfficialCodexExecutable(path.resolve("native-codex"), {
      ...environment,
      CODEX_CLI_PATH: path.resolve("native-codex"),
    }),
  ).toBeUndefined();
  expect(runInstallationCommand).not.toHaveBeenCalled();
});

it("rejects a local codex below 0.161.0", async () => {
  const { environment } = await installation();
  vi.mocked(runInstallationCommand).mockResolvedValueOnce("codex-cli 0.160.0");
  expect(await resolveOfficialCodexExecutable("", environment)).toBeUndefined();
});

it.skipIf(process.platform === "win32")(
  "continues past a Remote Shim copy that exits nonzero without CODEXHOST_STOCK_CODEX_PATH",
  async () => {
    const remote = await installation(".codexhost/remote/bin");
    const official = await installation();
    await writeFile(
      remote.command,
      '#!/bin/sh\n[ -n "${CODEXHOST_STOCK_CODEX_PATH:-}" ] || exit 1\nprintf "codex-cli 0.169.0\\n"\n',
    );
    const actual = await vi.importActual<typeof HarnessDiscovery>("@codexhost/harness-discovery");
    vi.mocked(runInstallationCommand).mockImplementationOnce(actual.runInstallationCommand);
    const environment = {
      ...remote.environment,
      PATH: [remote.environment.PATH, official.environment.PATH].join(path.delimiter),
    };
    expect(await resolveOfficialCodexExecutable("", environment)).toBe(official.command);
    expect(vi.mocked(runInstallationCommand).mock.calls.map(([command]) => command)).toEqual([
      remote.command,
      official.command,
    ]);
  },
);

it.skipIf(process.platform === "win32").each([".codexhost/remote/bin", "custom-remote/bin"])(
  "rejects the managed Remote proxy in %s even with a stale stock environment variable",
  async (binDirectory) => {
    const remote = await installation(binDirectory);
    const official = await installation();
    const root = path.dirname(path.dirname(remote.command));
    await writeFile(
      path.join(root, "manifest.json"),
      JSON.stringify({
        format: 1,
        wrapperPath: remote.command,
        profilePath: path.join(remote.environment.HOME, ".profile"),
        stockCodexPath: path.join(root, "manifest-only-codex"),
        nodePath: process.execPath,
        shimPath: path.join(root, "codexhost-shim"),
        hostRuntimePath: path.join(root, "host-runtime.mjs"),
        dataDirectory: path.join(root, "data"),
      }),
    );
    const environment = {
      ...remote.environment,
      CODEXHOST_STOCK_CODEX_PATH: remote.command,
      PATH: [remote.environment.PATH, official.environment.PATH].join(path.delimiter),
    };
    expect(await resolveOfficialCodexExecutable(remote.command, environment)).toBeUndefined();
    expect(runInstallationCommand).not.toHaveBeenCalled();
    expect(await resolveOfficialCodexExecutable("", environment)).toBe(official.command);
    expect(runInstallationCommand).toHaveBeenCalledExactlyOnceWith(
      official.command,
      ["--version"],
      environment,
    );
  },
);

it.each(["{", "null", '{"format":2}', '{"format":1,"wrapperPath":"/other/bin/codex"}'])(
  "does not reject a real codex because of an unrelated or malformed manifest: %s",
  async (manifest) => {
    const { command, environment } = await installation();
    await writeFile(path.join(environment.HOME, "manifest.json"), manifest);
    expect(await resolveOfficialCodexExecutable("", environment)).toBe(command);
  },
);

it.each(["probe failure", "old version", "invalid version"])(
  "continues past %s and probes duplicate PATH candidates only once",
  async (failure) => {
    const broken = await installation();
    const official = await installation();
    const environment = {
      ...official.environment,
      PATH: [
        broken.environment.PATH,
        `${broken.environment.PATH}${path.sep}.`,
        official.environment.PATH,
      ].join(path.delimiter),
    };
    if (failure === "probe failure")
      vi.mocked(runInstallationCommand).mockRejectedValueOnce(new Error("command failed"));
    else
      vi.mocked(runInstallationCommand).mockResolvedValueOnce(
        failure === "old version" ? "codex-cli 0.160.0" : "not a version",
      );
    expect(await resolveOfficialCodexExecutable("", environment)).toBe(official.command);
    expect(vi.mocked(runInstallationCommand).mock.calls.map(([command]) => command)).toEqual([
      broken.command,
      official.command,
    ]);
  },
);

it("continues to install roots after a failed PATH candidate", async () => {
  const broken = await installation();
  const official = await installation(".local/bin");
  vi.mocked(runInstallationCommand).mockRejectedValueOnce(new Error("command failed"));
  expect(
    await resolveOfficialCodexExecutable("", {
      ...official.environment,
      PATH: broken.environment.PATH,
    }),
  ).toBe(official.command);
});

it.skipIf(process.platform === "win32")("skips non-executable files", async () => {
  const broken = await installation();
  const official = await installation();
  await chmod(broken.command, 0o600);
  const environment = {
    ...official.environment,
    PATH: [broken.environment.PATH, official.environment.PATH].join(path.delimiter),
  };
  expect(await resolveOfficialCodexExecutable("", environment)).toBe(official.command);
  expect(runInstallationCommand).toHaveBeenCalledExactlyOnceWith(
    official.command,
    ["--version"],
    environment,
  );
});

describe("Windows npm shim discovery", () => {
  const npmDirectory = "C:\\Users\\u\\AppData\\Roaming\\npm";
  const shim = `${npmDirectory}\\codex.cmd`;
  const native = (name: string, target: string) =>
    `${npmDirectory}\\node_modules\\@openai\\${name}\\vendor\\${target}\\bin\\codex.exe`;
  const bundled = (target: string) =>
    `${npmDirectory}\\node_modules\\@openai\\codex\\bin\\codex-${target}.exe`;
  const discovery = (isExecutable: (candidate: string) => boolean) =>
    resolveHarnessExecutable(
      CODEX_DISCOVERY_SPEC,
      { environment: { PATH: npmDirectory }, platform: "win32" },
      { isExecutable },
    );

  it("resolves the .cmd shim to the platform package's native codex.exe", () => {
    const x64 = native("codex-win32-x64", "x86_64-pc-windows-msvc");
    const arm64 = native("codex-win32-arm64", "aarch64-pc-windows-msvc");
    expect(discovery((candidate) => candidate === arm64 || candidate === shim)?.executable).toBe(
      arm64,
    );
    expect(discovery((candidate) => [x64, arm64, shim].includes(candidate))?.executable).toBe(x64);
  });

  it("falls back to older releases that bundled every platform binary", () => {
    const legacy = bundled("x86_64-pc-windows-msvc");
    expect(discovery((candidate) => candidate === legacy || candidate === shim)?.executable).toBe(
      legacy,
    );
  });

  it.each([
    ["codex-win32-x64", "x86_64-pc-windows-msvc"],
    ["codex-win32-arm64", "aarch64-pc-windows-msvc"],
  ])("resolves the nested npm platform dependency %s before a hoisted copy", (name, target) => {
    const hoisted = native(name, target);
    const nested = `${npmDirectory}\\node_modules\\@openai\\codex\\node_modules\\@openai\\${name}\\vendor\\${target}\\bin\\codex.exe`;
    expect(discovery((candidate) => [nested, shim].includes(candidate))?.executable).toBe(nested);
    expect(discovery((candidate) => [nested, hoisted, shim].includes(candidate))?.executable).toBe(
      nested,
    );
  });

  it("rejects the shim instead of selecting an unusable command", () => {
    expect(discovery((candidate) => candidate === shim)).toBeUndefined();
  });

  it("keeps non-Windows candidates unchanged", () => {
    const candidate = "/usr/bin/codex";
    expect(
      resolveHarnessExecutable(
        CODEX_DISCOVERY_SPEC,
        { environment: { PATH: "/usr/bin" }, platform: "linux" },
        { isExecutable: () => true },
      )?.executable,
    ).toBe(candidate);
  });
});

describe("Desktop executable rediscovery via launcher inspect", () => {
  it("parses valid inspect output, supports installRoot fallback, and rejects malformed or relative paths", () => {
    const winExtended =
      "\\\\?\\C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.5643.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
    expect(
      parseDesktopCodexExecutableFromInspect(
        JSON.stringify({
          schemaVersion: 1,
          desktop: { executableCodexCli: winExtended },
        }),
        "win32",
      ),
    ).toEqual({ executablePath: winExtended, authoritative: true });
    expect(
      parseDesktopCodexExecutableFromInspect(
        JSON.stringify({
          schemaVersion: 1,
          desktop: {
            platform: "windows",
            installRoot:
              "\\\\?\\C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.5643.0_x64__2p2nqsd0c76g0",
          },
        }),
        "win32",
      ),
    ).toEqual({ executablePath: winExtended, authoritative: false });
    expect(
      parseDesktopCodexExecutableFromInspect(
        JSON.stringify({
          schemaVersion: 1,
          desktop: { executableCodexCli: "/Applications/Codex.app/Contents/Resources/codex" },
        }),
        "darwin",
      ),
    ).toEqual({
      executablePath: "/Applications/Codex.app/Contents/Resources/codex",
      authoritative: true,
    });
    expect(
      parseDesktopCodexExecutableFromInspect(
        JSON.stringify({
          schemaVersion: 1,
          desktop: { platform: "macos", installRoot: "/Applications/Codex.app" },
        }),
        "darwin",
      ),
    ).toEqual({
      executablePath: "/Applications/Codex.app/Contents/Resources/codex",
      authoritative: false,
    });
    expect(
      parseDesktopCodexExecutableFromInspect(
        JSON.stringify({ schemaVersion: 2, desktop: { executableCodexCli: "/abs/codex" } }),
        "linux",
      ),
    ).toBeNull();
    expect(
      parseDesktopCodexExecutableFromInspect(
        JSON.stringify({ schemaVersion: 1, desktop: { executableCodexCli: "relative/codex" } }),
        "linux",
      ),
    ).toBeNull();
    expect(parseDesktopCodexExecutableFromInspect("not json", "linux")).toBeNull();
  });

  it("rediscovers an updated Desktop binary ahead of PATH when the previous Desktop path disappears", async () => {
    const pathCli = await installation();
    const updatedDesktop = await installation(
      "WindowsApps/OpenAI.Codex_26.1218.5643.0/app/resources",
    );
    const removedDesktopPath = path.join(
      path.dirname(updatedDesktop.command),
      "removed",
      path.basename(updatedDesktop.command),
    );
    const discovery = await discoverOfficialCodexExecutable(
      removedDesktopPath,
      pathCli.environment,
      {
        fromDesktop: true,
        verifyExplicitExecutable: true,
        discoverDesktop: async () => updatedDesktop.command,
        readVersion: async () => "0.180.0-alpha.5",
      },
    );
    expect(discovery).toMatchObject({
      executablePath: updatedDesktop.command,
      version: "0.180.0-alpha.5",
      source: "desktop",
      installChannel: "desktop",
      canUpdateNpm: false,
    });

    const fallback = await discoverOfficialCodexExecutable(
      removedDesktopPath,
      pathCli.environment,
      {
        fromDesktop: true,
        verifyExplicitExecutable: true,
        discoverDesktop: async () => null,
        readVersion: async () => "0.170.0",
      },
    );
    expect(fallback).toMatchObject({
      executablePath: pathCli.command,
      source: "cli",
    });
  });
});
