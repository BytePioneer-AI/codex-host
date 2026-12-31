import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_EXTENSION_CATALOG_URL } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXTENSIONS_SUMMARY_RELATIVE_PATH,
  buildExtensionsSummaryMarkdown,
  extensionSummaryStatus,
  writeExtensionsSummary,
  type SummaryExtension,
} from "../src/host-extension-summary.js";

const roots: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-ext-summary-"));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function installFixture(dataDir: string, id: string, version: string): Promise<void> {
  const generation = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  await mkdir(join(dataDir, "host-extensions", id, generation), { recursive: true });
  await writeFile(
    join(dataDir, "host-extensions", id, "active.json"),
    JSON.stringify({ activationId: generation, digest: "a".repeat(64), generation }),
  );
  await writeFile(
    join(dataDir, "host-extensions", id, generation, "manifest.json"),
    JSON.stringify({
      manifestVersion: 2,
      id,
      name: { en: id, "zh-CN": id },
      version,
      description: { en: `${id} helper` },
      categories: ["tools"],
      page: { apiVersion: 1, entry: "page/index.mjs" },
    }),
  );
}

async function writeEnabled(dataDir: string, revision: number, enabled: string[]): Promise<void> {
  await writeFile(
    join(dataDir, "host-extensions", "enabled.json"),
    JSON.stringify({ revision, enabled }),
  );
}

const catalog: SummaryExtension[] = [
  {
    id: "alpha",
    name: { en: "Alpha", "zh-CN": "阿尔法" },
    description: { en: "Sidebar helper", "zh-CN": "侧栏助手" },
    categories: ["interface", "workflow"],
    targets: ["desktop", "web"],
    version: "1.2.0",
  },
  {
    id: "beta",
    name: { en: "Beta", "zh-CN": "贝塔" },
    description: { en: "Analytics", "zh-CN": "统计" },
    categories: ["analytics"],
    targets: ["web"],
    version: "2.0.0",
  },
  {
    id: "gamma",
    name: { en: "Gamma", "zh-CN": "伽马" },
    description: { en: "Disabled tool", "zh-CN": "已停用工具" },
    categories: ["tools"],
    targets: ["desktop"],
    version: "3.0.0",
  },
];

describe("extension summary markdown", () => {
  it("lists catalog entries with local status and only decision-relevant fields", () => {
    const installed = new Map<string, SummaryExtension>([
      ["alpha", { id: "alpha", version: "1.0.0", name: { en: "Alpha" } }],
      ["gamma", { id: "gamma", version: "3.0.0", name: { en: "Gamma" } }],
    ]);
    const md = buildExtensionsSummaryMarkdown({
      catalog,
      installed,
      enabled: new Set(["alpha"]),
      generatedAt: "2026-12-29T00:00:00.000Z",
    });
    expect(md).toContain("# Extensions summary (read-only)");
    expect(md).toContain(
      "- **阿尔法** (alpha) | categories: interface, workflow | platforms: desktop, web | status: update-available | 侧栏助手",
    );
    expect(md).toContain(
      "- **贝塔** (beta) | categories: analytics | platforms: web | status: not-installed | 统计",
    );
    expect(md).toContain(
      "- **伽马** (gamma) | categories: tools | platforms: desktop | status: installed-disabled | 已停用工具",
    );
    expect(md).not.toContain("downloadUrl");
    expect(md).not.toContain("sha256");
    expect(md).not.toContain("screenshots");
    expect(md).not.toContain("changelog");
  });

  it("includes locally installed extensions missing from the catalog", () => {
    const md = buildExtensionsSummaryMarkdown({
      catalog: [],
      installed: new Map([
        [
          "local-only",
          {
            id: "local-only",
            version: "0.1.0",
            name: { en: "Local Only", "zh-CN": "本地插件" },
            description: { en: "Installed from a folder" },
            categories: ["tools"],
            targets: ["desktop", "web"],
          },
        ],
      ]),
      enabled: new Set(["local-only"]),
      generatedAt: "2026-12-29T00:00:00.000Z",
    });
    expect(md).toContain(
      "- **本地插件** (local-only) | categories: tools | platforms: desktop, web | status: enabled | Installed from a folder",
    );
  });

  it("compacts long descriptions and strips images, links and URLs", () => {
    const long = [
      "![shot](https://example.invalid/a.png)",
      "[Docs](https://example.invalid/doc)",
      "Visit https://example.invalid/help for setup",
      "<https://example.invalid/angle>",
      "[ref]: https://example.invalid/ref",
      "keeps plain words",
      "x".repeat(300),
    ].join("\n");
    const md = buildExtensionsSummaryMarkdown({
      catalog: [
        {
          id: "noisy",
          name: { en: "Noisy | Name" },
          description: { en: long },
          version: "1.0.0",
        },
      ],
      installed: new Map(),
      enabled: new Set<string>(),
      generatedAt: "2026-12-29T00:00:00.000Z",
    });
    expect(md).not.toContain("![shot]");
    expect(md).not.toContain("http");
    expect(md).toContain("**Noisy Name**");
    expect(md).toContain("Docs");
    expect(md).toContain("Visit");
    expect(md).toContain("keeps plain words");
    expect(md).toMatch(/…$/mu);
  });

  it("treats unparseable versions as installed without update signal", () => {
    const installed = { id: "alpha", version: "nightly" };
    expect(
      extensionSummaryStatus(installed, { id: "alpha", version: "2.0.0" }, new Set<string>()),
    ).toBe("installed-disabled");
    expect(
      extensionSummaryStatus(installed, { id: "alpha", version: "2.0.0" }, new Set(["alpha"])),
    ).toBe("enabled");
    expect(
      extensionSummaryStatus(undefined, { id: "alpha", version: "2.0.0" }, new Set<string>()),
    ).toBe("not-installed");
  });
});

describe("writeExtensionsSummary", () => {
  it("writes cache/extensions-summary.md atomically from local Host state", async () => {
    const dataDir = await tempDir();
    const gen = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    await mkdir(join(dataDir, "host-extensions", "alpha", gen), { recursive: true });
    await writeFile(
      join(dataDir, "host-extensions", "enabled.json"),
      JSON.stringify({ revision: 3, enabled: ["alpha"] }),
    );
    await writeFile(
      join(dataDir, "host-extensions", "alpha", "active.json"),
      JSON.stringify({ activationId: gen, digest: "a".repeat(64), generation: gen }),
    );
    await writeFile(
      join(dataDir, "host-extensions", "alpha", gen, "manifest.json"),
      JSON.stringify({
        manifestVersion: 2,
        id: "alpha",
        name: { en: "Alpha", "zh-CN": "阿尔法" },
        version: "1.0.0",
        description: { en: "Sidebar helper", "zh-CN": "侧栏助手" },
        categories: ["interface"],
        page: { apiVersion: 1, entry: "page/index.mjs" },
      }),
    );

    const errors: unknown[] = [];
    await writeExtensionsSummary(dataDir, catalog, (error) => errors.push(error));
    expect(errors).toEqual([]);
    const file = join(dataDir, EXTENSIONS_SUMMARY_RELATIVE_PATH);
    const text = await readFile(file, "utf8");
    expect(text).toContain("status: update-available | 侧栏助手");
    expect(text).toContain("status: not-installed");
    const cacheEntries = await readdir(join(dataDir, "cache"));
    expect(cacheEntries).toEqual(["extensions-summary.md"]);
  });

  it("reuses the on-disk catalog cache when no catalog is passed", async () => {
    const dataDir = await tempDir();
    await mkdir(join(dataDir, "cache"), { recursive: true });
    await writeFile(
      join(dataDir, "cache", "host-extension-catalog.v2.json"),
      JSON.stringify({
        schemaVersion: 2,
        generatedAt: new Date().toISOString(),
        catalogUrl: HOST_EXTENSION_CATALOG_URL,
        fetchedAt: new Date().toISOString(),
        cached: false,
        extensions: [
          {
            id: "disk-only",
            format: "codexhost",
            name: { en: "Disk Only", "zh-CN": "缓存插件" },
            description: { en: "From disk cache", "zh-CN": "来自磁盘缓存" },
            author: "tester",
            repository: "https://example.invalid/repo",
            categories: ["tools"],
            targets: ["web"],
            apis: { web: 1 },
            version: "1.0.0",
            downloadUrl: "https://example.invalid/disk-only.zip",
            sha256: "a".repeat(64),
          },
        ],
      }),
    );

    await writeExtensionsSummary(dataDir);
    const text = await readFile(join(dataDir, EXTENSIONS_SUMMARY_RELATIVE_PATH), "utf8");
    expect(text).toContain(
      "- **缓存插件** (disk-only) | categories: tools | platforms: web | status: not-installed | 来自磁盘缓存",
    );
  });

  it("never throws when the summary cannot be written", async () => {
    const dir = await tempDir();
    const blocked = join(dir, "blocked");
    await writeFile(blocked, "not a directory");
    const errors: unknown[] = [];
    await expect(
      writeExtensionsSummary(blocked, catalog, (error) => errors.push(error)),
    ).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it("serializes concurrent refreshes so an older snapshot cannot overwrite newer state", async () => {
    const dataDir = await tempDir();
    await installFixture(dataDir, "alpha", "1.0.0");
    await installFixture(dataDir, "beta", "2.0.0");
    await writeEnabled(dataDir, 1, ["alpha"]);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paused!: () => void;
    const pausedPromise = new Promise<void>((resolve) => {
      paused = resolve;
    });
    const first = writeExtensionsSummary(dataDir, catalog, undefined, {
      beforeWrite: async () => {
        paused();
        await gate;
      },
    });
    await pausedPromise;
    // First refresh already built content with alpha enabled; change local state and
    // enqueue a second refresh while the first write is still paused.
    await writeEnabled(dataDir, 2, ["beta"]);
    const second = writeExtensionsSummary(dataDir, catalog);
    release();
    await Promise.all([first, second]);

    const text = await readFile(join(dataDir, EXTENSIONS_SUMMARY_RELATIVE_PATH), "utf8");
    expect(text).toContain(
      "(alpha) | categories: interface, workflow | platforms: desktop, web | status: update-available",
    );
    expect(text).toContain("(beta) | categories: analytics | platforms: web | status: enabled");
  });
});
