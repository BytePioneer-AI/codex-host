import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ROLES_SUMMARY_RELATIVE_PATH,
  buildRolesSummaryMarkdown,
  roleSummaryStatus,
  writeRolesSummary,
  type SummaryRole,
} from "../src/roles-summary.js";

const roots: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-roles-summary-"));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const catalog: SummaryRole[] = [
  {
    slug: "planner",
    name: { en: "Planner", "zh-CN": "规划师" },
    description: {
      en: "Breaks down tasks and coordinates parallel work",
      "zh-CN": "拆解任务并协调并行工作",
    },
    recommendedHarnessId: "opencode",
    updatedAt: "2026-12-29T10:00:00.000Z",
  },
  {
    slug: "reviewer",
    name: { en: "Reviewer", "zh-CN": "审阅者" },
    description: { en: "Verifies changes", "zh-CN": "验收改动" },
    recommendedHarnessId: "codex",
    updatedAt: "2026-12-20T10:00:00.000Z",
  },
];

describe("roles summary markdown", () => {
  it("lists catalog and local roles with status, harness and compact description", () => {
    const installed: SummaryRole[] = [
      {
        slug: "planner",
        name: "规划师",
        description: "本地旧版",
        harnessId: "pi",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        slug: "reviewer",
        name: "审阅者",
        description: "本地版",
        harnessId: "codex",
        updatedAt: "2026-12-25T00:00:00.000Z",
      },
    ];
    const md = buildRolesSummaryMarkdown({
      catalog,
      installed,
      generatedAt: "2026-12-29T00:00:00.000Z",
    });
    expect(md).toContain("# Roles summary (read-only)");
    expect(md).toContain(
      "- **规划师** (planner) | harness: opencode | status: 可更新 | 拆解任务并协调并行工作",
    );
    expect(md).toContain("- **审阅者** (reviewer) | harness: codex | status: 已安装 | 验收改动");
    expect(md).not.toContain("instructions");
    expect(md).not.toContain("avatar");
  });

  it("marks catalog-only roles as not installed and falls back to the local harness", () => {
    const md = buildRolesSummaryMarkdown({
      catalog: [],
      installed: [
        {
          slug: "local-only",
          name: "本地角色",
          description:
            "Visit https://example.invalid/help [doc](https://example.invalid/doc) ![a](https://example.invalid/a.png)",
          harnessId: "pi",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ],
      generatedAt: "2026-12-29T00:00:00.000Z",
    });
    expect(md).toContain("- **本地角色** (local-only) | harness: pi | status: 已安装 | Visit doc");
    expect(md).not.toContain("http");
    expect(roleSummaryStatus(undefined, catalog[0])).toBe("未安装");
    expect(
      roleSummaryStatus({ slug: "planner", updatedAt: "2026-12-30T00:00:00.000Z" }, catalog[0]),
    ).toBe("已安装");
  });
});

describe("writeRolesSummary", () => {
  it("reads the local Role catalog cache and Role markdown files", async () => {
    const home = await tempDir();
    await mkdir(join(home, "roles"), { recursive: true });
    await writeFile(
      join(home, "roles", ".catalog-cache.json"),
      JSON.stringify({
        fetchedAt: new Date().toISOString(),
        document: {
          formatVersion: 1,
          generatedAt: new Date().toISOString(),
          roles: [
            {
              slug: "planner",
              name: { en: "Planner", "zh-CN": "规划师" },
              description: { en: "Coordinates", "zh-CN": "协调任务" },
              avatar: "builtin:pm-otter",
              accentColor: "mist",
              author: "tester",
              recommendedHarnessId: "opencode",
              instructions: "SECRET INSTRUCTIONS MUST NOT APPEAR",
              updatedAt: "2026-12-29T10:00:00.000Z",
            },
          ],
        },
      }),
    );
    const roleFile = join(home, "roles", "planner.md");
    await writeFile(
      roleFile,
      [
        "---",
        "avatar: builtin:pm-otter",
        "accentColor: mist",
        "name: 规划师",
        "description: 本地规划师",
        "harnessId: pi",
        "updatedAt: 2026-12-01T00:00:00.000Z",
        "---",
        "",
        "LOCAL INSTRUCTIONS MUST NOT APPEAR",
      ].join("\n"),
    );
    await utimes(
      roleFile,
      new Date("2026-12-01T00:00:00.000Z"),
      new Date("2026-12-01T00:00:00.000Z"),
    );

    await writeRolesSummary({ codexhostHome: home });
    const text = await readFile(join(home, ROLES_SUMMARY_RELATIVE_PATH), "utf8");
    expect(text).toContain(
      "- **规划师** (planner) | harness: opencode | status: 可更新 | 协调任务",
    );
    expect(text).not.toContain("SECRET INSTRUCTIONS");
    expect(text).not.toContain("LOCAL INSTRUCTIONS");
    expect((await stat(join(home, ROLES_SUMMARY_RELATIVE_PATH))).size).toBeGreaterThan(0);
  });

  it("skips invalid Role files and prefers frontmatter updatedAt over mtime", async () => {
    const home = await tempDir();
    await mkdir(join(home, "roles"), { recursive: true });
    const valid = join(home, "roles", "valid.md");
    await writeFile(
      valid,
      [
        "---",
        "avatar: builtin:pm-otter",
        "accentColor: mist",
        "name: 有效角色",
        "description: 可用",
        "harnessId: pi",
        "updatedAt: 2026-12-29T10:00:00.000Z",
        "---",
        "",
        "instructions",
      ].join("\n"),
    );
    await utimes(valid, new Date("2026-01-01T00:00:00.000Z"), new Date("2026-01-01T00:00:00.000Z"));
    await writeFile(
      join(home, "roles", "invalid.md"),
      ["---", "name: 无效角色", "---", "", "missing harnessId and avatar"].join("\n"),
    );
    await writeRolesSummary({
      codexhostHome: home,
      catalogRoles: [
        {
          slug: "valid",
          name: { en: "Valid", "zh-CN": "有效角色" },
          description: { en: "Ready", "zh-CN": "可用" },
          updatedAt: "2026-12-29T10:00:00.000Z",
        },
      ],
    });
    const text = await readFile(join(home, ROLES_SUMMARY_RELATIVE_PATH), "utf8");
    expect(text).toContain("**有效角色** (valid) | harness: pi | status: 已安装");
    expect(text).not.toContain("无效角色");
  });

  it("serializes concurrent refreshes so an older snapshot cannot overwrite newer state", async () => {
    const home = await tempDir();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paused!: () => void;
    const pausedPromise = new Promise<void>((resolve) => {
      paused = resolve;
    });
    const first = writeRolesSummary({
      codexhostHome: home,
      catalogRoles: [],
      installedRoles: [{ slug: "alpha", name: "Alpha", harnessId: "pi" }],
      hooks: {
        beforeWrite: async () => {
          paused();
          await gate;
        },
      },
    });
    await pausedPromise;
    const second = writeRolesSummary({
      codexhostHome: home,
      catalogRoles: [],
      installedRoles: [{ slug: "beta", name: "Beta", harnessId: "codex" }],
    });
    release();
    await Promise.all([first, second]);

    const text = await readFile(join(home, ROLES_SUMMARY_RELATIVE_PATH), "utf8");
    expect(text).toContain("**Beta** (beta) | harness: codex | status: 已安装");
    expect(text).not.toContain("**Alpha**");
  });

  it("retains the last known catalog when the disk cache is unreadable", async () => {
    const home = await tempDir();
    await mkdir(join(home, "roles"), { recursive: true });
    await writeRolesSummary({
      codexhostHome: home,
      catalogRoles: [
        {
          slug: "cached",
          name: { en: "Cached", "zh-CN": "缓存角色" },
          description: { en: "From memory", "zh-CN": "来自内存" },
          updatedAt: "2026-12-29T10:00:00.000Z",
        },
      ],
      catalogFetchedAt: "2026-12-29T10:00:00.000Z",
    });
    await writeFile(join(home, "roles", ".catalog-cache.json"), "{invalid json");
    await writeRolesSummary({
      codexhostHome: home,
      installedRoles: [
        {
          slug: "local",
          name: "本地角色",
          description: "本机",
          harnessId: "pi",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ],
    });
    const text = await readFile(join(home, ROLES_SUMMARY_RELATIVE_PATH), "utf8");
    expect(text).toContain("**缓存角色** (cached) | harness: - | status: 未安装");
    expect(text).toContain("**本地角色** (local) | harness: pi | status: 已安装");
  });

  it("never throws when the summary cannot be written", async () => {
    const home = await tempDir();
    const blocked = join(home, "blocked");
    await writeFile(blocked, "not a directory");
    const errors: unknown[] = [];
    await expect(
      writeRolesSummary({
        codexhostHome: blocked,
        onError: (error) => errors.push(error),
      }),
    ).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});
