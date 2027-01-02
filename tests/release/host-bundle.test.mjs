import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { build as esbuildBuild } from "esbuild";
import { describe, expect, it } from "vitest";

import {
  auditDesktopMcpClientMetafile,
  auditHostBundleMetafile,
  auditHostBundleSource,
  buildReleaseHostBundle,
} from "../../packages/host-runtime/scripts/build-release.mjs";
import {
  buildPreinstalledHarnessPlugins,
  preinstalledHarnessPlugins,
} from "../../scripts/release/harness-plugins.mjs";

function validMetafile(extraInputs = {}) {
  return {
    inputs: {
      "packages/host-runtime/src/release-main.ts": {},
      "packages/host-runtime/src/app-server-host.ts": {},
      "packages/host-runtime/src/harness-plugin-loader.ts": {},
      "packages/host-runtime/src/installed-harness-plugins.ts": {},
      "packages/host-runtime/src/remote-app-server.ts": {},
      "packages/host-runtime/src/remote-control-app-server.ts": {},
      "packages/host-runtime/src/remote-socket-lock.ts": {},
      "packages/harness-broker/dist/index.js": {},
      "node_modules/zod/index.js": {},
      "node_modules/ws/index.js": {},
      ...extraInputs,
    },
  };
}

async function runPackagedHost(host, directory, requests, extraEnv = {}) {
  const official = path.join(directory, ".codex", "app-server");
  await mkdir(path.dirname(official), { recursive: true });
  const require = createRequire(import.meta.url);
  await writeFile(
    official,
    `
    const { WebSocketServer } = require(${JSON.stringify(require.resolve("ws"))});

    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
    server.on("connection", (socket) => {
      socket.on("message", (frame) => {
        const request = JSON.parse(frame.toString());
        if (request.id === undefined) return;
        const result = request.method === "account/read"
          ? { account: null, requiresOpenaiAuth: true }
          : { official: true };
        socket.send(JSON.stringify({ id: request.id, result }));
      });
    });
    server.on("listening", () => {
      const address = server.address();
      process.stderr.write("  listening on: ws://127.0.0.1:" + address.port + "\\n");
    });
  `,
  );
  const pricingCache = path.join(directory, "data", "pricing", "models-dev.json");
  await mkdir(path.dirname(pricingCache), { recursive: true });
  await writeFile(pricingCache, JSON.stringify({ fetchedAtMs: Date.now(), providers: {} }));
  const environment = { ...process.env };
  for (const key of Object.keys(environment))
    if (key.startsWith("CODEXHOST_") || key === "NODE_PATH") delete environment[key];
  Object.assign(environment, {
    HOME: directory,
    USERPROFILE: directory,
    PATH: "",
    CODEX_HOME: path.join(directory, ".codex"),
    CODEXHOST_DATA_DIR: path.join(directory, "data"),
    CODEXHOST_DISABLE_DEFAULT_EXTENSIONS: "1",
    CODEXHOST_EXTERNAL_CLIENT_PORT: "off",
    CODEXHOST_PLUGIN_DIRECTORY: path.join(directory, "user-plugins"),
    CODEXHOST_STOCK_CODEX_PATH: process.execPath,
    CODEXHOST_CLAUDE_COMMAND: path.join(directory, "missing-claude"),
    CODEXHOST_ANTIGRAVITY_COMMAND: path.join(directory, "missing-antigravity"),
    CODEXHOST_COPILOT_COMMAND: path.join(directory, "missing-copilot"),
  });
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete environment[key];
    else environment[key] = value;
  }
  const child = spawn(process.execPath, [host, "app-server"], {
    cwd: directory,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines = [];
  let buffer = "",
    stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
    if (requests.every(({ id }) => lines.some((line) => line.id === id))) child.stdin.end();
  });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  const timeout = setTimeout(() => child.kill(), 15_000);
  child.stdin.write(requests.map((request) => JSON.stringify(request)).join("\n") + "\n");
  try {
    const code = await closed;
    expect(code, stderr).toBe(0);
    return { lines, stderr };
  } finally {
    clearTimeout(timeout);
    child.kill();
  }
}

describe("release Host and independent plugin Bundles", () => {
  it("rejects generated plugin output paths that overlap source packages", async () => {
    const repositoryRoot = path.resolve(import.meta.dirname, "../..");
    for (const relative of [".", "packages/adapters/pi", "packages/adapters/pi/src"]) {
      await expect(
        buildPreinstalledHarnessPlugins({
          repositoryRoot,
          outputDirectory: path.resolve(repositoryRoot, relative),
        }),
      ).rejects.toThrow("must not overlap source packages");
    }
  });

  it("accepts a core-only closure", () => {
    expect(auditHostBundleMetafile(validMetafile())).toMatchObject({
      runtimePackages: ["ws", "zod"],
    });
  });

  it.each([
    "packages/adapters/pi/dist/plugin.js",
    "packages/adapters/claude-code/dist/plugin.js",
    "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
    "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/sdk.mjs",
    "node_modules/@opencode-ai/sdk/index.js",
    "node_modules/@deepseek-ai/dsh-session/index.js",
  ])("rejects a concrete Adapter or Harness SDK leaking into Host: %s", (input) => {
    expect(() => auditHostBundleMetafile(validMetafile({ [input]: {} }))).toThrow(
      "forbidden inputs",
    );
  });

  it("rejects unreviewed packages, source maps and missing public components", () => {
    expect(() =>
      auditHostBundleMetafile(validMetafile({ "node_modules/unreviewed/index.js": {} })),
    ).toThrow("unreviewed runtime packages");
    expect(() => auditHostBundleSource('//# sourceMappingURL="host-runtime.mjs.map"')).toThrow(
      "forbidden references",
    );
    for (const input of [
      "remote-socket-lock",
      "remote-control-app-server",
      "harness-plugin-loader",
      "installed-harness-plugins",
    ]) {
      const meta = validMetafile();
      delete meta.inputs[`packages/host-runtime/src/${input}.ts`];
      expect(() => auditHostBundleMetafile(meta)).toThrow("missing required input");
    }
  });

  it("enforces zero third-party packages in the Desktop MCP client helper bundle", () => {
    expect(
      auditDesktopMcpClientMetafile({
        inputs: {
          "packages/host-runtime/src/desktop-mcp-client-main.ts": {},
          "packages/host-runtime/src/desktop-mcp-client.ts": {},
        },
      }),
    ).toMatchObject({ runtimePackages: [] });
    expect(() =>
      auditDesktopMcpClientMetafile({
        inputs: {
          "packages/host-runtime/src/desktop-mcp-client-main.ts": {},
          "node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js": {},
        },
      }),
    ).toThrow("must not bundle third-party packages");
    expect(() =>
      auditDesktopMcpClientMetafile({
        inputs: {
          "packages/host-runtime/src/desktop-mcp-client-main.ts": {},
          "packages/host-runtime/src/app-server-host.ts": {},
        },
      }),
    ).toThrow("forbidden inputs");
    expect(() =>
      auditDesktopMcpClientMetafile({
        inputs: { "packages/host-runtime/src/desktop-mcp-client.ts": {} },
      }),
    ).toThrow("missing required input");
  });

  it("runs relocated release artifacts with the preinstalled set, an unknown plugin, and no plugins", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-plugin-release-"));
    const app = path.join(directory, "build", "app");
    const relocated = path.join(directory, "relocated runtime", "app");
    const repositoryRoot = path.resolve(import.meta.dirname, "../..");
    try {
      const hostAudit = await buildReleaseHostBundle({
        repositoryRoot,
        outputPath: path.join(app, "host-runtime.mjs"),
      });
      expect(hostAudit.runtimePackages).toEqual([
        "@deepseek-ai/cordis",
        "@deepseek-ai/cosmokit",
        "@modelcontextprotocol/sdk",
        "content-type",
        "cross-spawn",
        "diff",
        "graceful-fs",
        "isexe",
        "path-key",
        "proper-lockfile",
        "retry",
        "shebang-command",
        "shebang-regex",
        "signal-exit",
        "undici",
        "which",
        "ws",
        "yaml",
        "zod",
      ]);
      expect(hostAudit.desktopMcpClient.runtimePackages).toEqual([]);
      const clientHelperSource = await readFile(path.join(app, "desktop-mcp-client.mjs"), "utf8");
      expect(clientHelperSource).toContain("runDesktopMcpClient");
      const pluginAudits = await buildPreinstalledHarnessPlugins({
        repositoryRoot,
        outputDirectory: path.join(app, "plugins"),
      });
      const sharedChunks = await readdir(path.join(app, "plugins", "_shared"));
      expect(sharedChunks.length).toBeGreaterThan(0);
      expect(sharedChunks.every((name) => /^[A-Za-z0-9._-]+\.mjs$/u.test(name))).toBe(true);
      const preinstalled = preinstalledHarnessPlugins();
      const expectedIds = preinstalled.configuration.enabled;
      // Desktop hides Web-only Harnesses and factory plugins; only concrete instances are visible.
      const desktopIds = preinstalled.plugins
        .filter(
          ({ manifest }) => !manifest.factory && (manifest.surfaces?.includes("desktop") ?? true),
        )
        .map(({ manifest }) => manifest.id);
      expect(pluginAudits.map(({ id }) => id)).toEqual(expectedIds);
      for (const [id, packages] of Object.entries({
        "claude-code": ["@anthropic-ai/claude-agent-sdk"],
        opencode: ["@opencode-ai/sdk", "@opencode/client"],
        "qwen-code": ["@qwen-code/sdk"],
        copilot: ["@microsoft/copilot-sdk"],
        qoder: ["@qoder-ai/qoder-agent-sdk"],
        "qoder-cn": ["@qodercn-ai/qodercn-agent-sdk"],
      })) {
        const audit = pluginAudits.find((plugin) => plugin.id === id);
        expect(audit.runtimePackages).toEqual(expect.arrayContaining(packages));
        for (const sdk of packages) expect(audit.eagerRuntimePackages).not.toContain(sdk);
      }
      expect(pluginAudits.find(({ id }) => id === "grok").runtimePackages).toContain(
        "@agentclientprotocol/sdk",
      );
      expect(pluginAudits.find(({ id }) => id === "deepseek-harness").runtimePackages).toEqual([
        "diff",
        "ws",
        "yaml",
        "zod",
      ]);
      const source = await readFile(path.join(app, "host-runtime.mjs"), "utf8");
      expect(source).toMatch(/import\("\.\/host-chunk-/u);
      for (const file of (await readdir(app)).filter((name) => name.startsWith("host-"))) {
        const code = await readFile(path.join(app, file), "utf8");
        expect(code).not.toContain("class ClaudeCodeAdapter");
        expect(code).not.toContain("Claude Code is not installed");
        expect(code).not.toContain("claude-agent-sdk");
      }
      await mkdir(path.dirname(relocated), { recursive: true });
      await rename(app, relocated);
      const requests = [
        { id: 1, method: "codexhost/harness/plugins/list", params: {} },
        { id: 2, method: "initialize", params: {} },
      ];
      const first = await runPackagedHost(
        path.join(relocated, "host-runtime.mjs"),
        directory,
        requests,
      );
      expect(
        first.lines
          .find(({ id }) => id === 1)
          .result.plugins.map(({ id }) => id)
          .sort(),
      ).toEqual([...desktopIds].sort());
      expect(first.lines.find(({ id }) => id === 2)).toMatchObject({ result: { official: true } });
      expect(first.stderr).not.toMatch(/loadFailed|loadTimeout|Dynamic require/u);

      const userRoot = path.join(directory, "user-plugins");
      await mkdir(path.join(userRoot, "unknown-agent"), { recursive: true });
      await writeFile(
        path.join(userRoot, "enabled.json"),
        JSON.stringify({ version: 1, enabled: ["unknown-agent"] }),
      );
      await writeFile(
        path.join(userRoot, "unknown-agent", "manifest.json"),
        JSON.stringify({
          manifestVersion: 1,
          id: "unknown-agent",
          name: "Unknown Agent",
          version: "1",
          adapterApiVersion: 1,
          entry: "plugin.mjs",
        }),
      );
      await writeFile(
        path.join(userRoot, "unknown-agent", "plugin.mjs"),
        `
        export function createHarnessAdapter() {
          const error = { code: "unavailable", message: "synthetic", retryable: false };
          return { harnessId: "unknown-agent", inspect: async () => ({ status: "unavailable", error }), open: async () => ({ ok: false, error }), close: async () => {} };
        }
      `,
      );
      const extended = await runPackagedHost(
        path.join(relocated, "host-runtime.mjs"),
        directory,
        requests,
      );
      expect(
        extended.lines
          .find(({ id }) => id === 1)
          .result.plugins.map(({ id }) => id)
          .sort(),
      ).toEqual([...desktopIds, "unknown-agent"].sort());

      await rm(path.join(relocated, "plugins"), { recursive: true });
      await rm(userRoot, { recursive: true });
      const coreOnly = await runPackagedHost(
        path.join(relocated, "host-runtime.mjs"),
        directory,
        requests,
      );
      expect(coreOnly.lines.find(({ id }) => id === 1)).toMatchObject({ result: { plugins: [] } });
      expect(coreOnly.lines.find(({ id }) => id === 2)).toMatchObject({
        result: { official: true },
      });

      // Verify the relocated standalone Desktop MCP client helper bundle runs and rejects invalid args cleanly.
      const runClient = (entryPath) =>
        new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              entryPath,
              "--codexhost-desktop-mcp-client",
              "https://127.0.0.1:1/mcp",
              "Bearer synthetic",
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          let stderr = "";
          child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
          });
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stderr }));
          child.stdin.end();
        });
      const clientHelperRun = await runClient(path.join(relocated, "desktop-mcp-client.mjs"));
      expect(clientHelperRun.code).toBe(1);
      expect(clientHelperRun.stderr).toContain("loopback HTTP endpoint");

      // Removing the sibling helper leaves host-runtime.mjs able to handle the fallback CLI mode directly.
      await rm(path.join(relocated, "desktop-mcp-client.mjs"));
      const fallbackClientRun = await runClient(path.join(relocated, "host-runtime.mjs"));
      expect(fallbackClientRun.code).toBe(1);
      expect(fallbackClientRun.stderr).toContain("loopback HTTP endpoint");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 45_000);

  it("starts an enabled Host extension backend from the packaged host-runtime bundle", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-ext-backend-release-"));
    const repositoryRoot = path.resolve(import.meta.dirname, "../..");
    const hostPath = path.join(directory, "app", "host-runtime.mjs");
    try {
      await buildReleaseHostBundle({
        repositoryRoot,
        outputPath: hostPath,
      });

      const extensionId = "synthetic-backend";
      const activationId = "11111111-1111-4111-8111-111111111111";
      const extensionsRoot = path.join(directory, "data", "host-extensions");
      const extensionRoot = path.join(extensionsRoot, extensionId);
      const generationDir = path.join(extensionRoot, activationId);
      const backendDir = path.join(generationDir, "backend");
      await mkdir(backendDir, { recursive: true, mode: 0o700 });

      const manifestBytes = Buffer.from(
        JSON.stringify({
          manifestVersion: 2,
          id: extensionId,
          name: { en: "Synthetic Backend", "zh-CN": "Synthetic Backend" },
          version: "1.0.0",
          description: {
            en: "Synthetic Host extension backend for release bundle verification",
            "zh-CN": "Synthetic Host extension backend for release bundle verification",
          },
          backend: { apiVersion: 1, entry: "backend/index.mjs" },
        }),
      );
      const backendBytes = Buffer.from(
        'export function activate(ctx) {\n  ctx.handle("ping", () => ({ ok: true }));\n}\n',
      );
      const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
      const indexBytes = Buffer.from(
        JSON.stringify([
          ["backend/index.mjs", sha256(backendBytes)],
          ["manifest.json", sha256(manifestBytes)],
        ]),
      );

      await writeFile(path.join(generationDir, "manifest.json"), manifestBytes, { mode: 0o600 });
      await writeFile(path.join(backendDir, "index.mjs"), backendBytes, { mode: 0o600 });
      await writeFile(path.join(generationDir, ".host-extension-generation.json"), indexBytes, {
        mode: 0o600,
      });
      await writeFile(
        path.join(extensionRoot, "active.json"),
        JSON.stringify({
          activationId,
          generation: activationId,
          digest: sha256(indexBytes),
          installedAt: "2026-01-01T00:00:00.000Z",
        }),
        { mode: 0o600 },
      );
      await writeFile(
        path.join(extensionsRoot, "enabled.json"),
        JSON.stringify({ revision: 1, enabled: [extensionId] }),
        { mode: 0o600 },
      );

      const { lines, stderr } = await runPackagedHost(hostPath, directory, [
        { id: 1, method: "codexhost/extensions/list", params: {} },
        {
          id: 2,
          method: "codexhost/extensions/backend/invoke",
          params: { id: extensionId, method: "ping" },
        },
      ]);

      const listed = lines
        .find(({ id }) => id === 1)
        ?.result?.extensions?.find(({ id }) => id === extensionId);
      expect(listed, stderr).toMatchObject({
        id: extensionId,
        state: "valid",
        enabled: true,
        backendState: "running",
      });
      expect(listed?.backendError, stderr).toBeUndefined();
      expect(
        lines.find(({ id }) => id === 2),
        stderr,
      ).toMatchObject({
        result: { result: { ok: true } },
      });
      expect(stderr).not.toMatch(/Backend exited|ReferenceError/u);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 45_000);

  it("loads undici from a code-split ESM bundle and routes packaged Host catalog downloads through HTTPS_PROXY", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-proxy-split-release-"));
    const repositoryRoot = path.resolve(import.meta.dirname, "../..");
    const hostPath = path.join(directory, "app", "host-runtime.mjs");
    const connectTargets = [];
    const seenProxyUrls = [];
    let originHits = 0;

    const origin = http.createServer((_request, response) => {
      originHits += 1;
      response.setHeader("content-type", "application/octet-stream");
      response.end(Buffer.from("origin-split-bytes"));
    });
    const proxy = http.createServer((request, response) => {
      seenProxyUrls.push(request.url ?? "");
      response.setHeader("content-type", "application/octet-stream");
      response.end(Buffer.from("proxied-split-bytes"));
    });
    proxy.on("connect", (request, socket) => {
      connectTargets.push(request.url ?? "");
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });

    const listen = (server) =>
      new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const close = (server) =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );

    await Promise.all([listen(origin), listen(proxy)]);
    const originPort = origin.address().port;
    const proxyPort = proxy.address().port;

    try {
      // 1. Exercise downloadExtensionBytes directly in a code-split ESM bundle matching
      // build-release.mjs (splitting: true puts CommonJS undici into a default-only chunk).
      const harnessEntry = path.join(directory, "download-probe.ts");
      const harnessOutDir = path.join(directory, "download-probe-out");
      await writeFile(
        harnessEntry,
        `
        import { downloadExtensionBytes } from ${JSON.stringify(path.join(repositoryRoot, "packages/harness-plugin-files/src/desktop-extension-download.ts"))};

        const proxyEnvVars = {
          HTTP_PROXY: ${JSON.stringify(`http://127.0.0.1:${proxyPort}`)},
          NODE_USE_ENV_PROXY: "1",
        };
        const proxyEnv = {
          get: (name: string) =>
            name in proxyEnvVars ? { value: proxyEnvVars[name as keyof typeof proxyEnvVars] } : undefined,
        };
        const proxied = await downloadExtensionBytes(
          "http://catalog.example.test/asset.zip",
          1024,
          undefined,
          { allowUrl: () => true, proxyEnv },
        );
        const direct = await downloadExtensionBytes(
          ${JSON.stringify(`http://127.0.0.1:${originPort}/asset.zip`)},
          1024,
          undefined,
          { allowUrl: () => true, proxyEnv },
        );
        process.stdout.write(JSON.stringify({ proxied: proxied.toString("utf8"), direct: direct.toString("utf8") }));
        `,
      );
      await esbuildBuild({
        absWorkingDir: repositoryRoot,
        entryPoints: { probe: harnessEntry },
        outdir: harnessOutDir,
        outExtension: { ".js": ".mjs" },
        splitting: true,
        chunkNames: "host-chunk-[hash]",
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        packages: "bundle",
        minify: true,
        keepNames: false,
        treeShaking: true,
        banner: {
          js: 'import { createRequire as __codexhostCreateRequire } from "node:module"; const require = __codexhostCreateRequire(import.meta.url);',
        },
        logLevel: "silent",
      });
      const { stdout: probeOutput } = await promisify(execFile)(
        process.execPath,
        [path.join(harnessOutDir, "probe.mjs")],
        { encoding: "utf8" },
      );
      expect(JSON.parse(probeOutput)).toEqual({
        proxied: "proxied-split-bytes",
        direct: "origin-split-bytes",
      });
      expect(seenProxyUrls).toEqual(["http://catalog.example.test/asset.zip"]);
      expect(originHits).toBe(1);

      // 2. Exercise the real packaged host-runtime bundle via codexhost/extensions/catalog.
      await buildReleaseHostBundle({
        repositoryRoot,
        outputPath: hostPath,
      });
      const { stderr } = await runPackagedHost(
        hostPath,
        directory,
        [{ id: 1, method: "codexhost/extensions/catalog", params: { forceRefresh: true } }],
        {
          CODEXHOST_EXTERNAL_CLIENT_PORT: "off",
          CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL: "off",
          http_proxy: undefined,
          https_proxy: undefined,
          all_proxy: undefined,
          no_proxy: undefined,
          HTTP_PROXY: undefined,
          ALL_PROXY: undefined,
          NO_PROXY: undefined,
          HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
          NODE_USE_ENV_PROXY: "1",
          CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_URL: "https://catalog.example.test/index.json",
        },
      );
      expect(connectTargets, stderr).toContain("catalog.example.test:443");
      expect(stderr).not.toMatch(/is not a constructor|is not a function/u);
    } finally {
      origin.closeAllConnections();
      proxy.closeAllConnections();
      await Promise.all([close(origin), close(proxy)]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 45_000);
});
