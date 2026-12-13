import { describe, expect, it } from "vitest";
import { workBuddyInvocation } from "../src/command.js";

const internationalRelease = (cli: string) => {
  if (!cli.includes("cli/bin/codebuddy") && !cli.includes("cli\\bin\\codebuddy"))
    throw new Error("ENOENT");
  return { dataFolderName: ".workbuddy-ai" };
};

describe("WorkBuddy app discovery", () => {
  it.each(["WorkBuddy.exe", "WorkBuddy AI.exe", "WorkBuddyAI.exe", "WorkBuddyAI-app.exe"])(
    "finds %s inside a selected installation directory",
    (name) => {
      const directory = "D:\\自定义 WorkBuddy";
      const executable = `${directory}\\${name}`;
      const cli = `${directory}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
      const dependencies = {
        platform: "win32" as const,
        readProduct: internationalRelease,
        isDirectory: (candidate: string) => candidate === directory,
        isExecutable: (candidate: string) => candidate === executable || candidate === cli,
      };
      const invocation = workBuddyInvocation(
        { CODEXHOST_WORKBUDDY_COMMAND: directory },
        false,
        dependencies,
      );
      expect(invocation.command).toBe(executable);
      expect(invocation.arguments).toEqual(["--eval", expect.any(String), cli, "--acp"]);
      expect(invocation.environment.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(() =>
        workBuddyInvocation({ CODEXHOST_WORKBUDDY_COMMAND: directory }, false, {
          ...dependencies,
          isExecutable: (candidate) => candidate !== cli,
        }),
      ).toThrow("unavailable");
    },
  );
  it.each([
    [
      "win32",
      "D:\\Custom Apps\\WorkBuddy.exe",
      "D:\\Custom Apps\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy",
    ],
    [
      "win32",
      "D:\\Custom Apps\\WorkBuddyAI.exe",
      "D:\\Custom Apps\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy",
    ],
    [
      "win32",
      "D:\\Custom Apps\\WorkBuddyAI-app.exe",
      "D:\\Custom Apps\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy",
    ],
    [
      "darwin",
      "/custom/WorkBuddy AI.app/Contents/MacOS/Electron",
      "/custom/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy",
    ],
    [
      "linux",
      "/custom/WorkBuddy/workbuddy",
      "/custom/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy",
    ],
  ] as const)(
    "pairs an explicit %s Desktop path with only its own CLI",
    (platform, executable, cli) => {
      const invocation = workBuddyInvocation(
        { HOME: "/Users/test", CODEXHOST_WORKBUDDY_COMMAND: executable },
        false,
        {
          platform,
          readProduct: internationalRelease,
          isExecutable: (file) => file === executable || file === cli,
          isFile: () => false,
        },
      );
      expect(invocation.command).toBe(executable);
      expect(invocation.arguments).toEqual(["--eval", expect.any(String), cli, "--acp"]);
      expect(invocation.environment.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(() =>
        workBuddyInvocation({ CODEXHOST_WORKBUDDY_COMMAND: executable }, false, {
          platform,
          readProduct: internationalRelease,
          isExecutable: (file) => file !== cli,
        }),
      ).toThrow("unavailable");
    },
  );
  it.each([
    ["C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddy", "WorkBuddy.exe"],
    ["C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddy AI", "WorkBuddy AI.exe"],
    ["C:\\Program Files\\WorkBuddy", "WorkBuddy.exe"],
    ["D:\\Portable WorkBuddy", "WorkBuddy.exe"],
    ["D:\\Portable WorkBuddy", "WorkBuddyAI.exe"],
  ])("finds a Windows app in %s", (root, name) => {
    const executable = `${root}\\${name}`;
    const cli = `${root}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const invocation = workBuddyInvocation(
      {
        USERPROFILE: "C:\\Users\\Test",
        LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
        ProgramFiles: "C:\\Program Files",
        PATH: "D:\\Portable WorkBuddy",
      },
      true,
      {
        platform: "win32",
        readProduct: internationalRelease,
        isExecutable: (candidate) =>
          [executable, cli].some((file) => file.toLowerCase() === candidate.toLowerCase()),
      },
    );
    expect(invocation.command.toLowerCase()).toBe(executable.toLowerCase());
    expect(invocation.arguments).toEqual([
      "--eval",
      expect.any(String),
      cli,
      "--acp",
      "--no-session-persistence",
    ]);
    expect(invocation.environment).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
      WORKBUDDY_CONFIG_DIR: "C:\\Users\\Test\\.workbuddy-ai",
      CODEBUDDY_CONFIG_DIR: "C:\\Users\\Test\\.workbuddy-ai",
    });
  });

  it.each([
    ["WorkBuddy", "WorkBuddy.exe", "WorkBuddy-app.exe", "5.12.1"],
    ["WorkBuddyAI", "WorkBuddyAI.exe", "WorkBuddyAI-app.exe", "5.12.3"],
  ])(
    "falls back to the 5.12+ launcher versions/<version>/ layout on Windows (%s)",
    (folder, launcherName, appName, version) => {
      const root = `C:\\Users\\Test\\AppData\\Local\\Programs\\${folder}`;
      const versionRoot = `${root}\\versions\\${version}`;
      const launcher = `${root}\\${launcherName}`;
      const executable = `${versionRoot}\\${appName}`;
      const cli = `${versionRoot}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
      const invocation = workBuddyInvocation(
        {
          USERPROFILE: "C:\\Users\\Test",
          LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
          PATH: root,
        },
        true,
        {
          readProduct: internationalRelease,
          platform: "win32",
          isExecutable: (candidate) =>
            [launcher, executable, cli].some(
              (file) => file.toLowerCase() === candidate.toLowerCase(),
            ),
          subdirectories: (candidate) =>
            candidate.toLowerCase() === `${root}\\versions`.toLowerCase() ? [version] : [],
        },
      );
      expect(invocation.command.toLowerCase()).toBe(executable.toLowerCase());
      expect(invocation.arguments).toEqual([
        "--eval",
        expect.any(String),
        cli,
        "--acp",
        "--no-session-persistence",
      ]);
      expect(invocation.environment.ELECTRON_RUN_AS_NODE).toBe("1");
    },
  );

  it("finds WorkBuddyAI-app.exe when a versioned WorkBuddyAI root directory is configured on Windows", () => {
    const root = "D:\\自定义 WorkBuddyAI";
    const versionRoot = `${root}\\versions\\5.12.3`;
    const launcher = `${root}\\WorkBuddyAI.exe`;
    const executable = `${versionRoot}\\WorkBuddyAI-app.exe`;
    const cli = `${versionRoot}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const invocation = workBuddyInvocation(
      { USERPROFILE: "C:\\Users\\Test", CODEXHOST_WORKBUDDY_COMMAND: root },
      false,
      {
        readProduct: internationalRelease,
        platform: "win32",
        isDirectory: (candidate) => candidate === root,
        isExecutable: (candidate) =>
          [launcher, executable, cli].some(
            (file) => file.toLowerCase() === candidate.toLowerCase(),
          ),
        isFile: () => false,
        subdirectories: (candidate) =>
          candidate.toLowerCase() === `${root}\\versions`.toLowerCase() ? ["5.12.3"] : [],
      },
    );
    expect(invocation.command.toLowerCase()).toBe(executable.toLowerCase());
    expect(invocation.bundledCliPath?.toLowerCase()).toBe(cli.toLowerCase());
    expect(invocation.arguments).toEqual(["--eval", expect.any(String), cli, "--acp"]);
    expect(invocation.environment.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("prefers versions/<version>/WorkBuddy-app.exe over stale root resources on Windows", () => {
    const root = "C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddy";
    const versionRoot = `${root}\\versions\\5.12.1`;
    const launcher = `${root}\\WorkBuddy.exe`;
    const staleRootCli = `${root}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const executable = `${versionRoot}\\WorkBuddy-app.exe`;
    const cli = `${versionRoot}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const invocation = workBuddyInvocation(
      {
        USERPROFILE: "C:\\Users\\Test",
        LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
        PATH: root,
      },
      true,
      {
        readProduct: internationalRelease,
        platform: "win32",
        isExecutable: (candidate) =>
          [launcher, staleRootCli, executable, cli].some(
            (file) => file.toLowerCase() === candidate.toLowerCase(),
          ),
        subdirectories: (candidate) =>
          candidate.toLowerCase() === `${root}\\versions`.toLowerCase() ? ["5.12.1"] : [],
      },
    );
    expect(invocation.command.toLowerCase()).toBe(executable.toLowerCase());
    expect(invocation.bundledCliPath?.toLowerCase()).toBe(cli.toLowerCase());
    expect(invocation.arguments).toEqual([
      "--eval",
      expect.any(String),
      cli,
      "--acp",
      "--no-session-persistence",
    ]);
    expect(invocation.environment.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it.each([
    ["WorkBuddy", "WorkBuddy-app.exe", "5.12.1"],
    ["WorkBuddyAI", "WorkBuddyAI-app.exe", "5.12.3"],
  ])(
    "finds %s when a versions/<version> directory is configured on Windows (%s)",
    (folder, appName, version) => {
      const directory = `C:\\Users\\Test\\AppData\\Local\\Programs\\${folder}\\versions\\${version}`;
      const executable = `${directory}\\${appName}`;
      const cli = `${directory}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
      const invocation = workBuddyInvocation(
        { USERPROFILE: "C:\\Users\\Test", CODEXHOST_WORKBUDDY_COMMAND: directory },
        false,
        {
          readProduct: internationalRelease,
          platform: "win32",
          isDirectory: (candidate) => candidate === directory,
          isExecutable: (candidate) =>
            [executable, cli].some((file) => file.toLowerCase() === candidate.toLowerCase()),
        },
      );
      expect(invocation.command.toLowerCase()).toBe(executable.toLowerCase());
      expect(invocation.bundledCliPath?.toLowerCase()).toBe(cli.toLowerCase());
      expect(invocation.arguments).toEqual(["--eval", expect.any(String), cli, "--acp"]);
      expect(invocation.environment.ELECTRON_RUN_AS_NODE).toBe("1");
    },
  );

  it.each([
    "/Applications/WorkBuddy.app",
    "/Users/test/Applications/WorkBuddy AI.app",
    "/Users/test/Applications/WorkBuddy.app",
  ])("finds the macOS bundle %s", (root) => {
    const executable = `${root}/Contents/MacOS/Electron`;
    const cli = `${root}/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`;
    const invocation = workBuddyInvocation({ HOME: "/Users/test" }, false, {
      platform: "darwin",
      readProduct: internationalRelease,
      isExecutable: (candidate) => [executable, cli].includes(candidate),
      isFile: () => false,
    });
    expect(invocation.command).toBe(executable);
    expect(invocation.arguments).toEqual(["--eval", expect.any(String), cli, "--acp"]);
  });

  it("finds the Linux app in the standard /opt layout", () => {
    const root = "/opt/WorkBuddy";
    const executable = `${root}/workbuddy`;
    const cli = `${root}/resources/app.asar.unpacked/cli/bin/codebuddy`;
    const invocation = workBuddyInvocation({ HOME: "/home/test", PATH: "/usr/bin" }, false, {
      platform: "linux",
      readProduct: internationalRelease,
      isExecutable: (candidate) => [executable, cli].includes(candidate),
      isFile: () => false,
    });
    expect(invocation.command).toBe(executable);
    expect(invocation.arguments).toEqual(["--eval", expect.any(String), cli, "--acp"]);
    expect(invocation.environment).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
      WORKBUDDY_CONFIG_DIR: "/home/test/.workbuddy-ai",
      CODEBUDDY_CONFIG_DIR: "/home/test/.workbuddy-ai",
    });
  });

  it("finds the international Linux app's workbuddyai executable", () => {
    const root = "/opt/WorkBuddy AI";
    const executable = `${root}/workbuddyai`;
    const cli = `${root}/resources/app.asar.unpacked/cli/bin/codebuddy`;
    const invocation = workBuddyInvocation({ HOME: "/home/test", PATH: "/usr/bin" }, false, {
      platform: "linux",
      readProduct: internationalRelease,
      isExecutable: (candidate) => [executable, cli].includes(candidate),
      isFile: () => false,
    });
    expect(invocation.command).toBe(executable);
    expect(invocation.arguments).toEqual(["--eval", expect.any(String), cli, "--acp"]);
  });

  it("finds a Linux app selected by installation directory", () => {
    const directory = "/custom/WorkBuddy";
    const executable = `${directory}/workbuddy`;
    const cli = `${directory}/resources/app.asar.unpacked/cli/bin/codebuddy`;
    const invocation = workBuddyInvocation(
      { HOME: "/home/test", CODEXHOST_WORKBUDDY_COMMAND: directory },
      false,
      {
        platform: "linux",
        readProduct: internationalRelease,
        isDirectory: (candidate) => candidate === directory,
        isExecutable: (candidate) => [executable, cli].includes(candidate),
        isFile: () => false,
      },
    );
    expect(invocation.command).toBe(executable);
    expect(invocation.arguments).toEqual(["--eval", expect.any(String), cli, "--acp"]);
  });

  it("does not treat a Linux workbuddy launcher on PATH as the app", () => {
    expect(() =>
      workBuddyInvocation({ HOME: "/home/test", PATH: "/usr/bin" }, false, {
        platform: "linux",
        isExecutable: (candidate) => candidate === "/usr/bin/workbuddy",
      }),
    ).toThrow("unavailable");
  });

  it("never combines an app executable with another installation's CLI", () => {
    const files = [
      "C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddy AI\\WorkBuddy AI.exe",
      "C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy",
    ];
    expect(() =>
      workBuddyInvocation({ USERPROFILE: "C:\\Users\\Test" }, false, {
        platform: "win32",
        readProduct: internationalRelease,
        isExecutable: (candidate) => files.includes(candidate),
      }),
    ).toThrow("unavailable");
  });

  it("does not replace a missing explicit command with an installed app", () => {
    expect(() =>
      workBuddyInvocation(
        { USERPROFILE: "C:\\Users\\Test", CODEXHOST_WORKBUDDY_COMMAND: "C:\\missing.exe" },
        false,
        {
          platform: "win32",
          readProduct: internationalRelease,
          isExecutable: (candidate) => candidate !== "C:\\missing.exe",
        },
      ),
    ).toThrow("unavailable");
  });

  it("forwards the Windows product snapshot using Windows paths", () => {
    const root = "C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddy";
    const config = "C:\\Users\\Test\\.workbuddy-ai";
    const cache = `${config}\\cache`;
    const snapshot = `${cache}\\acc-product-config-v3.json`;
    const invocation = workBuddyInvocation({ USERPROFILE: "C:\\Users\\Test" }, false, {
      platform: "win32",
      readProduct: internationalRelease,
      isExecutable: (candidate) =>
        [
          `${root}\\WorkBuddy.exe`,
          `${root}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`,
        ].includes(candidate),
      readText: () => JSON.stringify({ dataFolderName: ".workbuddy-ai" }),
      lstat: (candidate) => ({
        isDirectory: () => [config, cache].includes(candidate),
        isFile: () => candidate === snapshot,
        isSymbolicLink: () => false,
        mode: 0o666,
        size: 10,
        uid: 0,
      }),
    });
    expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe(snapshot);
  });
});
