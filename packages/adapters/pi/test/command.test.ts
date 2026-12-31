import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findPiCliEntry,
  findPiPackageDirectory,
  isTrustedPiInspectAncestor,
  isTrustedPiInspectDirectory,
  resolvePiExecutable,
  resolvePiInspectCwd,
  withPiNodeRuntimeOnPath,
} from "../src/command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(parent = os.tmpdir()): string {
  const root = mkdtempSync(path.join(parent, "pi-discovery-test-"));
  roots.push(root);
  return realpathSync(root);
}

function writePiPackage(directory: string): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/bundle/cli.js" } }),
  );
}

describe("Pi package discovery", () => {
  function managedShell() {
    const root = temporaryRoot();
    const launcher = path.join(root, "agent/bin/pi");
    const install = path.join(root, "agent/install");
    mkdirSync(path.dirname(launcher), { recursive: true });
    writeFileSync(
      launcher,
      `#!/bin/sh
pi_current_file=$pi_agent_dir/install/current-version
pi_release_dir=$pi_agent_dir/install/releases/$pi_current_version
pi_release_bin=$pi_release_dir/node_modules/.bin/pi
exec "$pi_release_bin" "$@"
`,
      "utf8",
    );
    const relative = "node_modules/@earendil-works/pi-coding-agent";
    writePiPackage(path.join(root, relative));
    const pkg = path.join(install, "releases/2.0.0-beta+1", relative);
    writePiPackage(pkg);
    mkdirSync(path.join(pkg, "dist/bundle"), { recursive: true });
    writeFileSync(path.join(pkg, "dist/bundle/cli.js"), "", "utf8");
    const current = path.join(install, "current-version");
    writeFileSync(current, "2.0.0-beta+1\n", "utf8");
    const marker = (type: string, entry: string) =>
      writeFileSync(
        path.join(install, "managed-install.json"),
        JSON.stringify({
          kind: "pi-managed-install",
          schemaVersion: 1,
          layout: "releases-v1",
          entrypoint: { type, path: entry },
        }),
        "utf8",
      );
    return { root, launcher, pkg, current, marker };
  }

  it("binds the managed shell launcher to its marker and active release", () => {
    const { launcher, pkg, current, marker } = managedShell();
    expect(findPiPackageDirectory(launcher)).toBeUndefined();
    marker("symlink", launcher);
    expect(findPiPackageDirectory(launcher)).toBeUndefined();
    marker("script", launcher);
    expect(findPiPackageDirectory(launcher)).toBe(pkg);
    writeFileSync(current, "../..\n", "utf8");
    expect(findPiPackageDirectory(launcher)).toBeUndefined();
    writeFileSync(current, "2.0.0-beta+1\n", "utf8");
    writeFileSync(launcher, "#!/bin/sh\nexit 1\n", "utf8");
    expect(findPiPackageDirectory(launcher)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("follows only a matching managed PATH link", () => {
    const { root, launcher, pkg, marker } = managedShell();
    const link = path.join(root, "pi");
    symlinkSync(launcher, link);
    marker("symlink", link);
    expect(findPiPackageDirectory(link)).toBe(pkg);
    expect(findPiPackageDirectory(launcher)).toBe(pkg);
    rmSync(link);
    symlinkSync(process.execPath, link);
    expect(findPiPackageDirectory(launcher)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("resolves .. after following a directory symlink", () => {
    const root = temporaryRoot(process.cwd());
    const actual = path.join(root, "actual");
    mkdirSync(path.join(actual, "bin"), { recursive: true });
    symlinkSync(path.join(actual, "bin"), path.join(root, "link"));
    for (const dir of [root, actual]) {
      writeFileSync(path.join(dir, "pi"), "#!/bin/sh\n", { mode: 0o755, encoding: "utf8" });
      writePiPackage(path.join(dir, "node_modules/@earendil-works/pi-coding-agent"));
    }
    const command = `${path.relative(process.cwd(), root)}/link/../pi`;
    const resolved = resolvePiExecutable({ command, environment: {} });
    expect(realpathSync.native(resolved)).toBe(realpathSync.native(command));
    expect(findPiPackageDirectory(resolved)).toBe(
      path.join(actual, "node_modules/@earendil-works/pi-coding-agent"),
    );
  });

  it("finds the package next to a version-manager npm shim", () => {
    // Keep the shim on the cwd volume so Windows can form a relative path.
    const versionRoot = path.join(temporaryRoot(process.cwd()), "nvm", "v24.13.1");
    mkdirSync(versionRoot, { recursive: true });
    const shim = path.join(versionRoot, "pi.cmd");
    writeFileSync(shim, "@echo off\r\n", { mode: 0o755, encoding: "utf8" });
    const packageDirectory = path.join(
      versionRoot,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    writePiPackage(packageDirectory);

    expect(findPiPackageDirectory(shim)).toBe(packageDirectory);
    const command = path.relative(process.cwd(), shim);
    const resolved = resolvePiExecutable({ command, environment: {} });
    expect(resolved).toBe(shim);
    expect(findPiPackageDirectory(resolved)).toBe(packageDirectory);
    expect(findPiPackageDirectory("pi.cmd")).toBeUndefined();
    expect(findPiPackageDirectory(path.join(versionRoot, "missing"))).toBeUndefined();
    expect(findPiPackageDirectory(path.join(versionRoot, "node_modules"))).toBeUndefined();
    const cliEntry = path.join(packageDirectory, "dist", "bundle", "cli.js");
    mkdirSync(path.dirname(cliEntry), { recursive: true });
    writeFileSync(cliEntry, "");
    expect(findPiCliEntry(packageDirectory)).toBe(cliEntry);
  });

  it("finds the package when the executable is inside its package directory", () => {
    const packageDirectory = path.join(
      temporaryRoot(),
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    const executable = path.join(packageDirectory, "dist", "cli.js");
    mkdirSync(path.dirname(executable), { recursive: true });
    writeFileSync(executable, "");
    writePiPackage(packageDirectory);

    expect(findPiPackageDirectory(executable)).toBe(packageDirectory);
  });

  it("rejects a CLI entry that escapes the Pi package directory", () => {
    const packageDirectory = path.join(temporaryRoot(), "pi-package");
    mkdirSync(packageDirectory, { recursive: true });
    writeFileSync(
      path.join(packageDirectory, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "../outside.js" } }),
    );
    writeFileSync(path.join(path.dirname(packageDirectory), "outside.js"), "");

    expect(findPiCliEntry(packageDirectory)).toBeUndefined();
  });

  it("does not treat an unrelated npm package as Pi", () => {
    const executable = path.join(temporaryRoot(), "bin", "pi.cmd");
    mkdirSync(path.dirname(executable), { recursive: true });
    writeFileSync(executable, "@echo off\r\n");
    writeFileSync(
      path.join(path.dirname(executable), "package.json"),
      JSON.stringify({ name: "some-other-package" }),
    );

    expect(findPiPackageDirectory(executable)).toBeUndefined();
  });
});

describe("Pi managed installation discovery", () => {
  const HOME = "/home/test";
  const managedBin = `${HOME}/.pi/agent/bin`;

  function only(...executables: string[]) {
    return { isExecutable: (candidate: string) => executables.includes(candidate) };
  }

  it("finds the managed installation when PATH and legacy roots have no pi", () => {
    const resolution = resolvePiExecutable(
      { environment: { PATH: "" } },
      { platform: "linux", homeDirectory: HOME, ...only(`${managedBin}/pi`) },
    );
    expect(resolution).toBe(`${managedBin}/pi`);
  });

  it("keeps an npm installation ahead of the managed installation on POSIX", () => {
    const relocated = "/opt/pi-agent";
    const resolution = resolvePiExecutable(
      { environment: { PATH: "", PI_CODING_AGENT_DIR: relocated } },
      {
        platform: "linux",
        homeDirectory: HOME,
        ...only(`${HOME}/.npm-global/bin/pi`, `${relocated}/bin/pi`, `${managedBin}/pi`),
      },
    );
    expect(resolution).toBe(`${HOME}/.npm-global/bin/pi`);
  });

  it("keeps the npm installation ahead of the managed installation on Windows", () => {
    const home = "C:\\Users\\test";
    const appDataNpm = `${home}\\AppData\\Roaming\\npm`;
    const relocated = "C:\\PiAgent";
    const resolution = resolvePiExecutable(
      { environment: { PATH: "", PI_CODING_AGENT_DIR: relocated } },
      {
        platform: "win32",
        homeDirectory: home,
        ...only(
          `${appDataNpm}\\pi.cmd`,
          `${relocated}\\bin\\pi.cmd`,
          `${home}\\.pi\\agent\\bin\\pi.cmd`,
        ),
      },
    );
    expect(resolution).toBe(`${appDataNpm}\\pi.cmd`);
  });

  it("finds the Windows managed pi.cmd under the default agent directory", () => {
    const home = "C:\\Users\\test";
    const resolution = resolvePiExecutable(
      { environment: { PATH: "" } },
      {
        platform: "win32",
        homeDirectory: home,
        ...only(`${home}\\.pi\\agent\\bin\\pi.cmd`),
      },
    );
    expect(resolution).toBe(`${home}\\.pi\\agent\\bin\\pi.cmd`);
  });

  it("prefers PI_CODING_AGENT_DIR over the default agent directory", () => {
    const relocated = "/opt/pi-agent";
    const resolution = resolvePiExecutable(
      { environment: { PATH: "", PI_CODING_AGENT_DIR: relocated } },
      {
        platform: "linux",
        homeDirectory: HOME,
        ...only(`${relocated}/bin/pi`, `${managedBin}/pi`),
      },
    );
    expect(resolution).toBe(`${relocated}/bin/pi`);
  });

  it("falls back to the default agent directory when PI_CODING_AGENT_DIR has no pi", () => {
    const relocated = "/opt/pi-agent";
    const resolution = resolvePiExecutable(
      { environment: { PATH: "", PI_CODING_AGENT_DIR: relocated } },
      { platform: "linux", homeDirectory: HOME, ...only(`${managedBin}/pi`) },
    );
    expect(resolution).toBe(`${managedBin}/pi`);
  });

  it("keeps PATH ahead of the managed installation", () => {
    const resolution = resolvePiExecutable(
      { environment: { PATH: "/usr/bin" } },
      { platform: "linux", homeDirectory: HOME, ...only("/usr/bin/pi", `${managedBin}/pi`) },
    );
    expect(resolution).toBe("/usr/bin/pi");
  });

  it("does not fall back to install roots for an explicit command or PI_COMMAND", () => {
    expect(
      resolvePiExecutable(
        { environment: { PATH: "", PI_COMMAND: "pi" } },
        { platform: "linux", homeDirectory: HOME, ...only(`${managedBin}/pi`) },
      ),
    ).toBe("pi");
    expect(
      resolvePiExecutable(
        { command: "pi", environment: { PATH: "" } },
        { platform: "linux", homeDirectory: HOME, ...only(`${managedBin}/pi`) },
      ),
    ).toBe("pi");
  });
});

describe("Pi Node runtime PATH fallback", () => {
  it("places a sibling node directory after user PATH and before cua_node", () => {
    const versionBin = "/Users/test/.nvm/versions/node/v22.19.0/bin";
    const piExecutable = `${versionBin}/pi`;
    const siblingNode = `${versionBin}/node`;
    const cuaNode = "/Applications/Codex.app/Contents/Resources/cua_node/bin/node";

    const environment = withPiNodeRuntimeOnPath(
      { HOME: "/Users/test", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      {
        command: piExecutable,
        runtimeExecutable: cuaNode,
        platform: "darwin",
        isExecutable: (candidate) => candidate === piExecutable || candidate === siblingNode,
      },
    );

    expect(environment.PATH?.split(":")).toEqual([
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      versionBin,
      "/Applications/Codex.app/Contents/Resources/cua_node/bin",
    ]);
  });

  it("preserves existing user PATH precedence and avoids duplicating the sibling directory", () => {
    const versionBin = "/Users/test/.nvm/versions/node/v22.19.0/bin";
    const piExecutable = `${versionBin}/pi`;
    const siblingNode = `${versionBin}/node`;
    const cuaNode = "/Applications/Codex.app/Contents/Resources/cua_node/bin/node";

    const environment = withPiNodeRuntimeOnPath(
      { HOME: "/Users/test", PATH: `/opt/homebrew/bin:${versionBin}:/usr/bin` },
      {
        command: piExecutable,
        runtimeExecutable: cuaNode,
        platform: "darwin",
        isExecutable: (candidate) => candidate === piExecutable || candidate === siblingNode,
      },
    );

    expect(environment.PATH?.split(":")).toEqual([
      "/opt/homebrew/bin",
      versionBin,
      "/usr/bin",
      "/Applications/Codex.app/Contents/Resources/cua_node/bin",
    ]);
  });

  it("does not add Pi's directory when no sibling node exists beside it", () => {
    const piDir = "/Users/test/.local/bin";
    const piExecutable = `${piDir}/pi`;
    const cuaNode = "/Applications/Codex.app/Contents/Resources/cua_node/bin/node";

    const environment = withPiNodeRuntimeOnPath(
      { HOME: "/Users/test", PATH: "/usr/bin:/bin" },
      {
        command: piExecutable,
        runtimeExecutable: cuaNode,
        platform: "darwin",
        isExecutable: (candidate) => candidate === piExecutable,
      },
    );

    expect(environment.PATH?.split(":")).toEqual([
      "/usr/bin",
      "/bin",
      "/Applications/Codex.app/Contents/Resources/cua_node/bin",
    ]);
  });
});

describe("Pi inspect cwd selection", () => {
  it("uses a Host-private directory when cwd is omitted or a filesystem root", () => {
    const dataRoot = temporaryRoot();
    const profile = temporaryRoot();
    const root = path.parse(path.resolve(process.cwd())).root;
    const environment = { CODEXHOST_DATA_DIR: dataRoot, USERPROFILE: profile, HOME: profile };
    const expected = path.join(dataRoot, "pi-inspect-cwd");

    for (const input of [undefined, root]) {
      const resolved = resolvePiInspectCwd(input, environment);
      expect(resolved).toBe(expected);
      expect(resolved).not.toBe(os.tmpdir());
      expect(resolved).not.toBe(profile);
      expect(resolved).not.toBe(path.resolve(os.homedir()));
      const stats = lstatSync(resolved);
      expect(stats.isDirectory()).toBe(true);
      expect(stats.isSymbolicLink()).toBe(false);
      if (process.platform !== "win32") {
        expect(stats.mode & 0o077).toBe(0);
        expect(stats.uid).toBe(process.getuid?.());
      }
    }

    expect(resolvePiInspectCwd(undefined, { USERPROFILE: profile, HOME: profile })).toBe(
      path.join(profile, ".codexhost", "pi-inspect-cwd"),
    );

    const nestedRoot = path.join(dataRoot, "nested-data");
    expect(resolvePiInspectCwd(undefined, { CODEXHOST_DATA_DIR: nestedRoot })).toBe(
      path.join(nestedRoot, "pi-inspect-cwd"),
    );
    if (process.platform !== "win32") expect(lstatSync(nestedRoot).mode & 0o077).toBe(0);
  });

  it("rejects untrusted parent directories instead of falling back to home or cwd", () => {
    if (process.platform === "win32") return;
    const unsafeData = temporaryRoot();
    const unsafeHome = temporaryRoot();
    chmodSync(unsafeData, 0o777);
    chmodSync(unsafeHome, 0o777);
    try {
      expect(() =>
        resolvePiInspectCwd(undefined, {
          CODEXHOST_DATA_DIR: unsafeData,
          USERPROFILE: unsafeHome,
          HOME: unsafeHome,
        }),
      ).toThrow(/private inspect directory is unavailable/i);
    } finally {
      chmodSync(unsafeData, 0o700);
      chmodSync(unsafeHome, 0o700);
    }
  });

  it("rejects a symlinked parent directory and unsafe fallback home", () => {
    if (process.platform === "win32") return;
    const unsafeTarget = temporaryRoot();
    const linkRoot = temporaryRoot();
    const unsafeHome = temporaryRoot();
    const link = path.join(linkRoot, "data-link");
    symlinkSync(unsafeTarget, link, "dir");
    chmodSync(unsafeTarget, 0o777);
    chmodSync(unsafeHome, 0o777);
    try {
      expect(() =>
        resolvePiInspectCwd(undefined, {
          CODEXHOST_DATA_DIR: link,
          USERPROFILE: unsafeHome,
          HOME: unsafeHome,
        }),
      ).toThrow(/private inspect directory is unavailable/i);
    } finally {
      chmodSync(unsafeTarget, 0o700);
      chmodSync(unsafeHome, 0o700);
    }
  });

  it("does not reuse a symlinked private inspect directory", () => {
    if (process.platform === "win32") return;
    const dataRoot = temporaryRoot();
    const outside = temporaryRoot();
    const stable = path.join(dataRoot, "pi-inspect-cwd");
    symlinkSync(outside, stable, "dir");
    const resolved = resolvePiInspectCwd(undefined, { CODEXHOST_DATA_DIR: dataRoot });
    expect(resolved).not.toBe(stable);
    expect(resolved).not.toBe(outside);
    expect(resolved.startsWith(dataRoot)).toBe(true);
    expect(lstatSync(resolved).isSymbolicLink()).toBe(false);
  });

  it("rejects ancestor directories owned by another non-root uid", () => {
    const directory = { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o755 };
    expect(isTrustedPiInspectAncestor({ ...directory, uid: 2001 }, 1000)).toBe(false);
    expect(isTrustedPiInspectAncestor({ ...directory, uid: 2001, mode: 0o1777 }, 1000)).toBe(false);
    expect(isTrustedPiInspectAncestor({ ...directory, uid: 0 }, 1000)).toBe(true);
    expect(isTrustedPiInspectAncestor({ ...directory, uid: 1000 }, 1000)).toBe(true);
    expect(isTrustedPiInspectAncestor({ ...directory, uid: 1000, mode: 0o777 }, 1000)).toBe(false);
    expect(isTrustedPiInspectAncestor({ ...directory, uid: 1000, mode: 0o1777 }, 1000)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "rejects a private directory whose ancestor uid belongs to another non-root account",
    () => {
      const dataRoot = temporaryRoot();
      const privateDirectory = path.join(dataRoot, "pi-inspect-cwd");
      mkdirSync(privateDirectory, { mode: 0o700 });
      const currentUid = process.getuid?.() ?? 1000;
      expect(
        isTrustedPiInspectDirectory(privateDirectory, {
          platform: "linux",
          currentUid,
          lstatSync: (candidate) => {
            const stats = lstatSync(candidate);
            if (path.resolve(candidate) === path.resolve(dataRoot)) {
              return {
                isDirectory: () => stats.isDirectory(),
                isSymbolicLink: () => stats.isSymbolicLink(),
                uid: currentUid === 0 ? 1000 : currentUid + 1,
                mode: 0o755,
              };
            }
            return stats;
          },
        }),
      ).toBe(false);
      expect(isTrustedPiInspectDirectory(privateDirectory)).toBe(true);
    },
  );

  it("preserves an explicit non-root project cwd", () => {
    const project = temporaryRoot();
    const profile = temporaryRoot();
    expect(resolvePiInspectCwd(project, { USERPROFILE: profile, HOME: profile })).toBe(
      path.resolve(project),
    );
  });
});
