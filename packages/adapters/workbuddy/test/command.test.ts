import path from "node:path";
import { describe, expect, it, vi } from "vitest";
vi.mock("node:fs", async (original) => ({
  ...(await original<object>()),
  statSync: () => {
    throw new Error("No native installation in this fixture");
  },
}));
import {
  WORKBUDDY_MACOS_CLI,
  WORKBUDDY_MACOS_ELECTRON,
  workBuddyEnvironment,
  workBuddyInvocation,
} from "../src/command.js";

const internationalRelease = (cli: string) => {
  if (!cli.includes("cli/bin/codebuddy") && !cli.includes("cli\\bin\\codebuddy"))
    throw new Error("ENOENT");
  return { dataFolderName: ".workbuddy-ai" };
};
const internationalSnapshot = () =>
  JSON.stringify({ dataFolderName: ".workbuddy-ai", endpoint: "https://www.workbuddy.ai" });
// An explicit local Model configuration without any release identity.
const partialModelConfig = () => JSON.stringify({ models: [] });

const isBundledExecutable = (candidate: string) =>
  [WORKBUDDY_MACOS_ELECTRON, WORKBUDDY_MACOS_CLI].includes(candidate);

function productConfigMetadata(
  overrides: Partial<{
    directory: boolean;
    file: boolean;
    symbolicLink: boolean;
    mode: number;
    size: number;
    uid: number;
  }> = {},
) {
  const values = {
    directory: false,
    file: true,
    symbolicLink: false,
    mode: 0o100600,
    size: 1,
    uid: 501,
    ...overrides,
  };
  return {
    isDirectory: () => values.directory,
    isFile: () => values.file,
    isSymbolicLink: () => values.symbolicLink,
    mode: values.mode,
    size: values.size,
    uid: values.uid,
  };
}

const productConfigDirectoryMetadata = () =>
  productConfigMetadata({ directory: true, file: false, mode: 0o40700 });

describe("WorkBuddy command invocation", () => {
  it.each([
    ["darwin", WORKBUDDY_MACOS_ELECTRON],
    ["win32", "D:\\WorkBuddy\\WorkBuddyAI.exe"],
    ["linux", "/opt/WorkBuddy/workbuddy"],
  ] as const)(
    "starts the %s lite-only bundle with authenticated loopback ACP",
    (platform, executable) => {
      const invocation = workBuddyInvocation(
        {
          HOME: "/Users/test",
          USERPROFILE: "C:\\Users\\test",
          CODEXHOST_WORKBUDDY_COMMAND: executable,
          CODEBUDDY_GATEWAY_PASSWORD: "inherited-password",
          CODEBUDDY_GATEWAY_AUTH: "none",
        },
        true,
        {
          platform,
          readProduct: internationalRelease,
          isExecutable: () => true,
          isDirectory: () => false,
          isFile: (candidate) => candidate.endsWith("codebuddy-lite-wb.mjs"),
        },
      );
      expect(invocation.arguments).toEqual([
        "--eval",
        expect.any(String),
        expect.any(String),
        "--acp",
        "--no-session-persistence",
        "--serve",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--auth",
        "password",
      ]);
      expect(invocation.environment.CODEBUDDY_FORCE_LITE_WB_BUNDLE).toBe("1");
      expect(invocation.environment.CODEBUDDY_GATEWAY_AUTH).toBe("password");
      const password = invocation.environment.CODEBUDDY_GATEWAY_PASSWORD;
      expect(password).toMatch(/^[\w-]{43}$/u);
      expect(password).not.toBe("inherited-password");
      expect(invocation.arguments.join(" ")).not.toContain(password);
    },
  );

  it("starts an explicit Windows WorkBuddy-app.exe path as a full lite-only bundle", () => {
    const versionRoot = "C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddy\\versions\\5.12.1";
    const executable = `${versionRoot}\\WorkBuddy-app.exe`;
    const cli = `${versionRoot}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const liteBundle = `${versionRoot}\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`;
    const invocation = workBuddyInvocation(
      {
        USERPROFILE: "C:\\Users\\Test",
        CODEXHOST_WORKBUDDY_COMMAND: executable,
      },
      true,
      {
        readProduct: internationalRelease,
        platform: "win32",
        isDirectory: () => false,
        isExecutable: (candidate) =>
          [executable, cli].some((file) => file.toLowerCase() === candidate.toLowerCase()),
        isFile: (candidate) => candidate.toLowerCase() === liteBundle.toLowerCase(),
      },
    );

    expect(invocation.command).toBe(executable);
    expect(invocation.bundledCliPath).toBe(cli);
    expect(invocation.environment.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(invocation.environment.CODEBUDDY_FORCE_LITE_WB_BUNDLE).toBe("1");
    expect(invocation.arguments).toEqual([
      "--eval",
      expect.any(String),
      cli,
      "--acp",
      "--no-session-persistence",
      "--serve",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--auth",
      "password",
    ]);
  });

  it("keeps classic bundles on standalone ACP when both distributions are present", () => {
    const invocation = workBuddyInvocation({}, true, {
      platform: "darwin",
      readProduct: internationalRelease,
      isExecutable: isBundledExecutable,
      isFile: () => true,
    });
    expect(invocation.arguments).not.toContain("--serve");
    expect(invocation.environment).not.toHaveProperty("CODEBUDDY_FORCE_LITE_WB_BUNDLE");
  });

  it("keeps the temporary-copy server's own password and arguments", () => {
    const args = ["--acp", "--serve", "--host", "127.0.0.1", "--port", "0", "--auth", "password"];
    const invocation = workBuddyInvocation(
      { CODEBUDDY_GATEWAY_PASSWORD: "copy-owned-password" },
      true,
      {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
        isFile: (candidate) => candidate.endsWith("codebuddy-lite-wb.mjs"),
      },
      args,
    );
    expect(invocation.arguments.slice(3)).toEqual(args);
    expect(invocation.environment.CODEBUDDY_GATEWAY_PASSWORD).toBe("copy-owned-password");
  });

  it("uses only the macOS app-owned Electron and CLI by default", () => {
    const seen: string[] = [];
    const invocation = workBuddyInvocation({ HOME: "/Users/test", PATH: "/ordinary/bin" }, true, {
      platform: "darwin",
      readProduct: internationalRelease,
      isExecutable: (candidate) => {
        seen.push(candidate);
        return [WORKBUDDY_MACOS_ELECTRON, WORKBUDDY_MACOS_CLI].includes(candidate);
      },
    });

    expect(invocation.command).toBe(WORKBUDDY_MACOS_ELECTRON);
    expect(invocation.bundledCliPath).toBe(WORKBUDDY_MACOS_CLI);
    expect(invocation.arguments).toEqual([
      "--eval",
      expect.any(String),
      WORKBUDDY_MACOS_CLI,
      "--acp",
      "--no-session-persistence",
    ]);
    expect(invocation.environment).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "/Users/test/.workbuddy-ai",
      WORKBUDDY_CONFIG_DIR: "/Users/test/.workbuddy-ai",
      ELECTRON_RUN_AS_NODE: "1",
      DISABLE_AUTOUPDATER: "1",
      CODEBUDDY_INCLUDE_TOPIC_MESSAGE: "1",
    });
    expect(invocation.environment).not.toHaveProperty("CODEBUDDY_HOST");
    expect(invocation.environment).not.toHaveProperty("WORKBUDDY_DATA_FOLDER_NAME");
    expect(seen).toEqual([WORKBUDDY_MACOS_ELECTRON, WORKBUDDY_MACOS_CLI]);
  });

  it("forwards WorkBuddy's private product snapshot to the bundled ACP CLI", () => {
    const productConfigPath = "/Users/test/.workbuddy-ai/cache/acc-product-config-v3.json";
    const invocation = workBuddyInvocation({ HOME: "/Users/test", PATH: "/ordinary/bin" }, true, {
      platform: "darwin",
      readProduct: internationalRelease,
      isExecutable: isBundledExecutable,
      lstat: (candidate: string) => {
        if (candidate === productConfigPath) return productConfigMetadata();
        expect(candidate).toMatch(/^\/Users\/test\/\.workbuddy-ai(?:\/cache)?$/);
        return productConfigDirectoryMetadata();
      },
      getuid: () => 501,
      readText: internationalSnapshot,
    });

    expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe(productConfigPath);
  });

  it("forwards the newest WorkBuddy 5.13 account snapshot from product-snapshots", () => {
    const root = "/Users/test/.workbuddy-ai";
    const directory = `${root}/product-snapshots`;
    const older = `${directory}/acc-product-config-v3-20261201.json`;
    const newer = `${directory}/acc-product-config-v3-20261224.json`;
    const snapshotMetadata = (mtimeMs: number) => ({ ...productConfigMetadata(), mtimeMs });
    const invocation = workBuddyInvocation({ HOME: "/Users/test" }, true, {
      platform: "darwin",
      readProduct: internationalRelease,
      isExecutable: isBundledExecutable,
      readDirectory: (candidate: string) => {
        expect(candidate).toBe(directory);
        return [
          "acc-product-config-v3-20261201.json",
          "acc-product-config-v3-20261224.json",
          "notes.json",
        ];
      },
      lstat: (candidate: string) => {
        if (candidate === older) return snapshotMetadata(100);
        if (candidate === newer) return snapshotMetadata(200);
        if (candidate === directory || candidate === root) return productConfigDirectoryMetadata();
        throw new Error("ENOENT");
      },
      getuid: () => 501,
      readText: internationalSnapshot,
    });

    expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe(newer);
  });

  it.each([
    ["a newer account snapshot", 100, 200, "snapshot"],
    ["a newer legacy cache snapshot", 300, 200, "legacy"],
  ] as const)(
    "orders the legacy cache snapshot and product-snapshots by modification time (%s)",
    (_name, legacyMtime, snapshotMtime, expected) => {
      const root = "/Users/test/.workbuddy-ai";
      const legacy = `${root}/cache/acc-product-config-v3.json`;
      const snapshot = `${root}/product-snapshots/acc-product-config-v3-1.json`;
      const snapshotMetadata = (mtimeMs: number) => ({ ...productConfigMetadata(), mtimeMs });
      const invocation = workBuddyInvocation({ HOME: "/Users/test" }, true, {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
        readDirectory: () => ["acc-product-config-v3-1.json"],
        lstat: (candidate: string) => {
          if (candidate === legacy) return snapshotMetadata(legacyMtime);
          if (candidate === snapshot) return snapshotMetadata(snapshotMtime);
          if (
            candidate === root ||
            candidate === `${root}/cache` ||
            candidate === `${root}/product-snapshots`
          )
            return productConfigDirectoryMetadata();
          throw new Error("ENOENT");
        },
        getuid: () => 501,
        readText: internationalSnapshot,
      });

      expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe(
        expected === "snapshot" ? snapshot : legacy,
      );
    },
  );

  it("rejects a foreign product snapshot under product-snapshots", () => {
    const root = "/Users/test/.workbuddy-ai";
    const directory = `${root}/product-snapshots`;
    const snapshot = `${directory}/acc-product-config-v3-1.json`;
    expect(() =>
      workBuddyInvocation({ HOME: "/Users/test" }, true, {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
        readDirectory: () => ["acc-product-config-v3-1.json"],
        lstat: (candidate: string) => {
          if (candidate === snapshot) return { ...productConfigMetadata(), mtimeMs: 1 };
          if (candidate === directory || candidate === root)
            return productConfigDirectoryMetadata();
          throw new Error("ENOENT");
        },
        getuid: () => 501,
        readText: () =>
          JSON.stringify({ dataFolderName: ".workbuddy", endpoint: "https://www.workbuddy.cn" }),
      }),
    ).toThrow("The product snapshot in this WorkBuddy root declares WorkBuddy CN, not WorkBuddy");
  });

  it("forwards the Linux product snapshot from the app data root", () => {
    const productConfigPath = "/home/test/.workbuddy-ai/cache/acc-product-config-v3.json";
    const executable = "/opt/WorkBuddy/workbuddy";
    const cli = "/opt/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy";
    const invocation = workBuddyInvocation({ HOME: "/home/test" }, true, {
      platform: "linux",
      readProduct: internationalRelease,
      isExecutable: (candidate) => [executable, cli].includes(candidate),
      lstat: (candidate: string) =>
        candidate === productConfigPath
          ? productConfigMetadata()
          : productConfigDirectoryMetadata(),
      getuid: () => 501,
      readText: internationalSnapshot,
    });

    expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe(productConfigPath);
  });

  it("resolves the product snapshot from an explicit WorkBuddy root", () => {
    const root = "/private/workbuddy";
    const productConfigPath = `${root}/cache/acc-product-config-v3.json`;
    const invocation = workBuddyInvocation(
      { HOME: "/Users/test", WORKBUDDY_CONFIG_DIR: root },
      true,
      {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
        lstat: (candidate) =>
          candidate === productConfigPath
            ? productConfigMetadata()
            : productConfigDirectoryMetadata(),
        getuid: () => 501,
        readText: internationalSnapshot,
      },
    );

    expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe(productConfigPath);
  });

  it.each([
    ["ACC_PRODUCT_CONFIG_PATH", "/explicit/product.json"],
    ["ACC_PRODUCT_CONFIG_V3", '{"models":[]}'],
    ["ACC_PRODUCT_CONFIG_V2", '{"models":[]}'],
    ["ACC_PRODUCT_CONFIG", '{"models":[]}'],
  ])("preserves an explicit %s override while checking the selected root", (name, value) => {
    const root = "/Users/test/.workbuddy-ai";
    const snapshot = `${root}/cache/acc-product-config-v3.json`;
    let readRootSnapshot = false;
    const invocation = workBuddyInvocation(
      { HOME: "/Users/test", WORKBUDDY_CONFIG_DIR: root, [name]: value },
      true,
      {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
        readText: (candidate) => {
          if (candidate === snapshot) readRootSnapshot = true;
          return internationalSnapshot();
        },
      },
    );

    expect(invocation.environment[name]).toBe(value);
    expect(readRootSnapshot).toBe(true);
    expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe(
      name === "ACC_PRODUCT_CONFIG_PATH" ? value : undefined,
    );
  });

  it("preserves explicitly combined path and inline product snapshots", () => {
    const invocation = workBuddyInvocation(
      {
        HOME: "/Users/test",
        ACC_PRODUCT_CONFIG_PATH: "/explicit/product.json",
        ACC_PRODUCT_CONFIG_V3: '{"models":["v3"]}',
        ACC_PRODUCT_CONFIG_V2: '{"models":["v2"]}',
        ACC_PRODUCT_CONFIG: '{"models":["legacy"]}',
      },
      true,
      {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
        readText: partialModelConfig,
      },
    );

    expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe("/explicit/product.json");
    expect(invocation.environment.ACC_PRODUCT_CONFIG_V3).toBe('{"models":["v3"]}');
    expect(invocation.environment.ACC_PRODUCT_CONFIG_V2).toBe('{"models":["v2"]}');
    expect(invocation.environment.ACC_PRODUCT_CONFIG).toBe('{"models":["legacy"]}');
  });

  it.each([
    ["a directory", productConfigMetadata({ file: false })],
    ["a symlink", productConfigMetadata({ symbolicLink: true })],
    ["an empty file", productConfigMetadata({ size: 0 })],
    ["a broadly readable file", productConfigMetadata({ mode: 0o100644 })],
    ["a file owned by another user", productConfigMetadata({ uid: 502 })],
  ])("does not forward %s as the product snapshot", (_description, metadata) => {
    const productConfigPath = "/Users/test/.workbuddy-ai/cache/acc-product-config-v3.json";
    const invocation = workBuddyInvocation({ HOME: "/Users/test" }, true, {
      platform: "darwin",
      readProduct: internationalRelease,
      isExecutable: isBundledExecutable,
      lstat: (candidate) =>
        candidate === productConfigPath ? metadata : productConfigDirectoryMetadata(),
      getuid: () => 501,
      readText: internationalSnapshot,
    });

    expect(invocation.environment).not.toHaveProperty("ACC_PRODUCT_CONFIG_PATH");
  });

  it.each([
    ["a symlinked root", "/Users/test/.workbuddy-ai", { symbolicLink: true }],
    ["a group-writable cache", "/Users/test/.workbuddy-ai/cache", { mode: 0o40720 }],
    ["a cache owned by another user", "/Users/test/.workbuddy-ai/cache", { uid: 502 }],
  ])("does not forward a snapshot from %s", (_description, rejectedPath, overrides) => {
    const productConfigPath = "/Users/test/.workbuddy-ai/cache/acc-product-config-v3.json";
    const invocation = workBuddyInvocation({ HOME: "/Users/test" }, true, {
      platform: "darwin",
      readProduct: internationalRelease,
      isExecutable: isBundledExecutable,
      lstat: (candidate) => {
        if (candidate === rejectedPath)
          return productConfigMetadata({
            directory: true,
            file: false,
            mode: 0o40700,
            ...overrides,
          });
        if (candidate === productConfigPath) return productConfigMetadata();
        return productConfigDirectoryMetadata();
      },
      getuid: () => 501,
      readText: internationalSnapshot,
    });

    expect(invocation.environment).not.toHaveProperty("ACC_PRODUCT_CONFIG_PATH");
  });

  it("keeps a missing product snapshot as the bundled CLI fallback", () => {
    const productConfigPath = "/Users/test/.workbuddy-ai/cache/acc-product-config-v3.json";
    const invocation = workBuddyInvocation({ HOME: "/Users/test" }, true, {
      platform: "darwin",
      readProduct: internationalRelease,
      isExecutable: isBundledExecutable,
      lstat: (candidate) => {
        if (candidate === productConfigPath) throw new Error("ENOENT");
        return productConfigDirectoryMetadata();
      },
      getuid: () => 501,
      readText: internationalSnapshot,
    });

    expect(invocation.environment).not.toHaveProperty("ACC_PRODUCT_CONFIG_PATH");
  });

  it("honors the explicit WorkBuddy command without adding the bundled script", () => {
    const invocation = workBuddyInvocation(
      {
        HOME: "/Users/test",
        CODEXHOST_WORKBUDDY_COMMAND: "/custom/workbuddy-cli",
        CODEBUDDY_CONFIG_DIR: "/custom/codebuddy-root",
        WORKBUDDY_CONFIG_DIR: "/custom/workbuddy-root",
      },
      false,
      {
        platform: "darwin",
        readProduct: () => ({ dataFolderName: ".workbuddy-ai" }),
        isExecutable: (candidate) => candidate === "/custom/workbuddy-cli",
      },
    );

    expect(invocation.command).toBe("/custom/workbuddy-cli");
    expect(invocation.bundledCliPath).toBeUndefined();
    expect(invocation.arguments).toEqual(["--acp"]);
    expect(invocation.environment).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "/custom/workbuddy-root",
      WORKBUDDY_CONFIG_DIR: "/custom/workbuddy-root",
    });
    expect(invocation.environment).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    expect(invocation.environment).not.toHaveProperty("CODEBUDDY_INCLUDE_TOPIC_MESSAGE");
  });

  it("does not infer a private product snapshot for an explicit command", () => {
    let inspected = false;
    const invocation = workBuddyInvocation(
      {
        HOME: "/Users/test",
        CODEXHOST_WORKBUDDY_COMMAND: "/custom/workbuddy-cli",
      },
      false,
      {
        platform: "darwin",
        readProduct: () => ({ dataFolderName: ".workbuddy-ai" }),
        isExecutable: (candidate) => candidate === "/custom/workbuddy-cli",
        lstat: () => {
          inspected = true;
          return productConfigMetadata();
        },
        getuid: () => 501,
        readText: internationalSnapshot,
      },
    );

    expect(invocation.environment).not.toHaveProperty("ACC_PRODUCT_CONFIG_PATH");
    expect(inspected).toBe(false);
  });

  it("keeps the WorkBuddy executable while replacing ACP arguments for native administration", () => {
    const invocation = workBuddyInvocation(
      { HOME: "/Users/test" },
      false,
      {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: (candidate) =>
          [WORKBUDDY_MACOS_ELECTRON, WORKBUDDY_MACOS_CLI].includes(candidate),
      },
      ["--resume", "source", "--fork-session", "--session-id", "target"],
    );

    expect(invocation.command).toBe(WORKBUDDY_MACOS_ELECTRON);
    expect(invocation.arguments).toEqual([
      "--eval",
      expect.any(String),
      WORKBUDDY_MACOS_CLI,
      "--resume",
      "source",
      "--fork-session",
      "--session-id",
      "target",
    ]);
  });

  it("does not fall back to a PATH CodeBuddy on unsupported platforms", () => {
    expect(() =>
      workBuddyInvocation({ HOME: "/home/test", PATH: "/ordinary/codebuddy/bin" }, false, {
        platform: "freebsd",
        readProduct: internationalRelease,
        isExecutable: () => true,
      }),
    ).toThrow("CODEXHOST_WORKBUDDY_COMMAND");
  });

  it("uses WorkBuddy's root when only WORKBUDDY_CONFIG_DIR is configured", () => {
    expect(
      workBuddyEnvironment({ HOME: "/Users/test", WORKBUDDY_CONFIG_DIR: "/workbuddy" }, "darwin"),
    ).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "/workbuddy",
      WORKBUDDY_CONFIG_DIR: "/workbuddy",
    });
    expect(workBuddyEnvironment({ HOME: "/Users/test" }, "darwin").CODEBUDDY_CONFIG_DIR).toBe(
      "/Users/test/.workbuddy-ai",
    );
  });

  it("uses Windows paths for configured and default WorkBuddy roots", () => {
    expect(
      workBuddyEnvironment({ WORKBUDDY_CONFIG_DIR: "C:/WorkBuddy/config" }, "win32"),
    ).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "C:\\WorkBuddy\\config",
      WORKBUDDY_CONFIG_DIR: "C:\\WorkBuddy\\config",
    });
    expect(workBuddyEnvironment({ USERPROFILE: "C:\\Users\\test" }, "win32")).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "C:\\Users\\test\\.workbuddy-ai",
      WORKBUDDY_CONFIG_DIR: "C:\\Users\\test\\.workbuddy-ai",
    });
  });

  it("uses the Linux app's own WorkBuddy data root", () => {
    expect(workBuddyEnvironment({ HOME: "/home/test" }, "linux")).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "/home/test/.workbuddy-ai",
      WORKBUDDY_CONFIG_DIR: "/home/test/.workbuddy-ai",
    });
    expect(
      workBuddyEnvironment({ HOME: "/home/test", WORKBUDDY_CONFIG_DIR: "/srv/workbuddy" }, "linux"),
    ).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "/srv/workbuddy",
      WORKBUDDY_CONFIG_DIR: "/srv/workbuddy",
    });
  });

  it("makes a relative WorkBuddy root stable across Host and ACP working directories", () => {
    const root = path.posix.resolve("relative-workbuddy-root");
    const productConfigPath = path.posix.join(root, "cache", "acc-product-config-v3.json");
    const invocation = workBuddyInvocation(
      { HOME: "/Users/test", WORKBUDDY_CONFIG_DIR: "relative-workbuddy-root" },
      true,
      {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
        lstat: (candidate) =>
          candidate === productConfigPath
            ? productConfigMetadata()
            : productConfigDirectoryMetadata(),
        getuid: () => 501,
        readText: internationalSnapshot,
      },
    );

    expect(invocation.environment.WORKBUDDY_CONFIG_DIR).toBe(root);
    expect(invocation.environment.CODEBUDDY_CONFIG_DIR).toBe(root);
    expect(invocation.environment.ACC_PRODUCT_CONFIG_PATH).toBe(productConfigPath);
  });

  it("does not inherit a global CodeBuddy history root or overwrite updater policy", () => {
    expect(
      workBuddyEnvironment(
        {
          HOME: "/Users/test",
          CODEBUDDY_CONFIG_DIR: "/ordinary-codebuddy",
          DISABLE_AUTOUPDATER: "0",
        },
        "darwin",
      ),
    ).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "/Users/test/.workbuddy-ai",
      WORKBUDDY_CONFIG_DIR: "/Users/test/.workbuddy-ai",
      DISABLE_AUTOUPDATER: "0",
    });
  });

  it.each(["", "   "])("treats an empty WorkBuddy root %j as unset", (configuredRoot) => {
    expect(
      workBuddyEnvironment({ HOME: "/Users/test", WORKBUDDY_CONFIG_DIR: configuredRoot }, "darwin"),
    ).toMatchObject({
      CODEBUDDY_CONFIG_DIR: "/Users/test/.workbuddy-ai",
      WORKBUDDY_CONFIG_DIR: "/Users/test/.workbuddy-ai",
    });
  });
});

describe("WorkBuddy model-free history copy startup", () => {
  const copyArguments = [
    "--resume",
    "source",
    "--fork-session",
    "--session-id",
    "target",
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ];
  const dependencies = {
    platform: "darwin" as const,
    readProduct: internationalRelease,
    isExecutable: isBundledExecutable,
  };

  it("skips telemetry initialization only for the bundled print-copy process", () => {
    const environment = { HOME: "/Users/test" };
    const copy = workBuddyInvocation(environment, false, dependencies, copyArguments);
    expect(copy.environment.DISABLE_TELEMETRY).toBe("1");
    expect(copy.arguments).toEqual([
      "--eval",
      expect.any(String),
      WORKBUDDY_MACOS_CLI,
      ...copyArguments,
    ]);
    expect(environment).not.toHaveProperty("DISABLE_TELEMETRY");
    for (const args of [undefined, ["--acp", "--serve"], ["--print"], ["--fork-session"]]) {
      expect(
        workBuddyInvocation(environment, false, dependencies, args).environment,
      ).not.toHaveProperty("DISABLE_TELEMETRY");
    }
  });

  it.each(["", "0", "1"])("preserves explicit telemetry setting %j", (value) => {
    expect(
      workBuddyInvocation(
        { HOME: "/Users/test", DISABLE_TELEMETRY: value },
        false,
        dependencies,
        copyArguments,
      ).environment.DISABLE_TELEMETRY,
    ).toBe(value);
  });

  it("does not assume that a custom runtime supports the bundled telemetry switch", () => {
    const copy = workBuddyInvocation(
      { HOME: "/Users/test", CODEXHOST_WORKBUDDY_COMMAND: "/custom/workbuddy" },
      false,
      {
        platform: "darwin",
        readProduct: () => ({ dataFolderName: ".workbuddy-ai" }),
        isExecutable: (candidate) => candidate === "/custom/workbuddy",
      },
      copyArguments,
    );
    expect(copy.environment).not.toHaveProperty("DISABLE_TELEMETRY");
  });
});

describe("WorkBuddy macOS TCC disclaim wrapping", () => {
  const launcher = "/Applications/codexhost.app/Contents/MacOS/codexhost";

  it("wraps bundled macOS WorkBuddy Electron via internal exec-disclaimed when launcher capability is present", () => {
    const invocation = workBuddyInvocation(
      {
        HOME: "/Users/test",
        CODEXHOST_LAUNCHER_EXECUTABLE: launcher,
        CODEXHOST_LAUNCHER_EXEC_DISCLAIMED: "1",
      },
      true,
      {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
      },
    );

    expect(invocation.command).toBe(launcher);
    expect(invocation.bundledCliPath).toBe(WORKBUDDY_MACOS_CLI);
    expect(invocation.arguments).toEqual([
      "internal",
      "exec-disclaimed",
      "--",
      WORKBUDDY_MACOS_ELECTRON,
      "--eval",
      expect.any(String),
      WORKBUDDY_MACOS_CLI,
      "--acp",
      "--no-session-persistence",
    ]);
    expect(invocation.windowsVerbatimArguments).toBe(false);
  });

  it("does not wrap when launcher capability marker is absent or for standalone CLI", () => {
    const withoutFlag = workBuddyInvocation(
      {
        HOME: "/Users/test",
        CODEXHOST_LAUNCHER_EXECUTABLE: launcher,
      },
      true,
      {
        platform: "darwin",
        readProduct: internationalRelease,
        isExecutable: isBundledExecutable,
      },
    );
    expect(withoutFlag.command).toBe(WORKBUDDY_MACOS_ELECTRON);

    const standaloneCli = workBuddyInvocation(
      {
        HOME: "/Users/test",
        CODEXHOST_WORKBUDDY_COMMAND: "/custom/workbuddy-cli",
        CODEXHOST_LAUNCHER_EXECUTABLE: launcher,
        CODEXHOST_LAUNCHER_EXEC_DISCLAIMED: "1",
      },
      false,
      {
        platform: "darwin",
        readProduct: () => ({ dataFolderName: ".workbuddy-ai" }),
        isExecutable: (candidate) => candidate === "/custom/workbuddy-cli",
      },
    );
    expect(standaloneCli.command).toBe("/custom/workbuddy-cli");
    expect(standaloneCli.arguments).toEqual(["--acp"]);
  });
});
