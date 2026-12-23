import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SkillLibrary, SKILL_LIBRARY_LIMITS as limits } from "../src/index.js";
import { scanRoot, within } from "../src/scan.js";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof fs>();
  return {
    ...actual,
    // A TMPDIR inside a checkout must not make that checkout part of the fixture.
    async stat(path: string) {
      if (path.endsWith(`${sep}.git`) && !path.startsWith(home + sep)) {
        throw Object.assign(new Error("No Git marker"), { code: "ENOENT" });
      }
      return actual.stat(path);
    },
  };
});

let home: string;
const libraries: SkillLibrary[] = [];
beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "skill-library-")));
});
afterEach(async () => {
  for (const library of libraries.splice(0)) library.dispose();
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});
function library() {
  const value = new SkillLibrary({ home, codexHome: join(home, ".codex") });
  libraries.push(value);
  return value;
}
async function skill(directory: string, name = "review", extra = "") {
  await fs.mkdir(directory, { recursive: true });
  const path = join(directory, "SKILL.md");
  await fs.writeFile(path, `---\nname: ${name}\ndescription: Explain changes\n---\n${extra}`);
  return path;
}
async function refresh(value: SkillLibrary, cwd?: string) {
  const change = vi.fn();
  const off = value.subscribe(change);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + limits.freshMs + 1);
  await value.list({ cwd });
  // A stale read returns its old snapshot; wait for the published replacement.
  await vi.waitFor(() => expect(change).toHaveBeenCalled());
  off();
  return value.list({ cwd });
}

describe("Skill Library", () => {
  it("includes all global sources without a workspace or installed plugins", async () => {
    await skill(join(home, ".pi/agent/skills/review"));
    const result = await library().list();
    expect(result.complete).toBe(true);
    expect(result.skills).toMatchObject([{ name: "review", source: "Pi", scope: "global" }]);
  });

  it("walks only cwd to the nearest Git file boundary, or cwd alone without Git", async () => {
    const repo = join(home, "repo");
    const cwd = join(repo, "app");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(join(repo, ".git"), "gitdir: test");
    await skill(join(repo, ".agents/skills/root"), "root");
    await skill(join(cwd, ".dsh/skills/local"), "local");
    await skill(join(home, ".dsh/skills/elsewhere"), "elsewhere");
    const value = library();
    expect((await value.list({ cwd })).skills.map((s) => s.name)).toEqual(["local", "root"]);
    await fs.rm(join(repo, ".git"));
    expect((await library().list({ cwd })).skills.map((s) => s.name)).toEqual(["local"]);
  });

  it("finds nested skills, stops below a skill, and bounds depth and ignored directories", async () => {
    const root = join(home, ".agents/skills");
    await skill(join(root, "group/review"));
    await skill(join(root, "group/review/hidden"), "below-skill");
    await skill(join(root, ".hidden/skip"), "hidden");
    await skill(join(root, "node_modules/skip"), "dependency");
    await skill(join(root, ...Array<string>(limits.depth).fill("a")), "at-limit");
    await skill(join(root, ...Array<string>(limits.depth).fill("b"), "too-deep"), "too-deep");
    expect((await library().list()).skills.map((s) => s.name)).toEqual(["at-limit", "review"]);
  });

  it("follows symbolic directories without loops and deduplicates real file paths", async () => {
    const directory = join(home, ".agents/skills/review");
    const path = await skill(directory);
    await fs.mkdir(join(home, ".claude/skills"), { recursive: true });
    await fs.symlink(directory, join(home, ".claude/skills/alias"), "junction");
    await fs.symlink(join(home, ".agents/skills"), join(home, ".agents/skills/loop"), "junction");
    expect((await library().list()).skills).toMatchObject([{ path }]);
    expect((await library().list()).skills).toHaveLength(1);
  });

  it("warns for missing/invalid names, malformed YAML and oversized frontmatter", async () => {
    const root = join(home, ".agents/skills");
    const aliasBomb = [
      "a: &a [1, 1]",
      "b: &b [*a, *a]",
      "c: &c [*b, *b]",
      "d: &d [*c, *c]",
      "e: &e [*d, *d]",
      "f: &f [*e, *e]",
      "g: &g [*f, *f]",
      "h: &h [*g, *g]",
      "name: bomb",
    ].join("\n");
    for (const [directory, frontmatter] of Object.entries({
      missing: "description: missing",
      space: "name: bad name",
      brackets: "name: '[bad]'",
      malformed: "name: [",
      oversized: `name: large\ndescription: ${"x".repeat(limits.frontmatterBytes)}`,
    })) {
      await fs.mkdir(join(root, directory), { recursive: true });
      await fs.writeFile(join(root, directory, "SKILL.md"), `---\n${frontmatter}\n---\n`);
    }
    const validPath = await skill(join(root, "valid"));
    const value = library();
    const result = await value.list();
    expect(result.skills).toHaveLength(1);
    expect(result.warnings).toHaveLength(5);

    await fs.writeFile(validPath, `---\n${aliasBomb}\n---\n`);
    const updated = await refresh(value);
    expect(updated.skills).toHaveLength(0);
    expect(updated.warnings).toContain(`${validPath}: Invalid YAML frontmatter`);
  });

  it("re-lists existing empty subdirectories and probes their newly created SKILL.md", async () => {
    const directory = join(home, ".agents/skills/new");
    await fs.mkdir(directory, { recursive: true });
    const value = library();
    const before = await value.list();
    await skill(directory);
    const result = await refresh(value);
    expect(result.skills).toHaveLength(1);
    expect(result.revision).toBeGreaterThan(before.revision);
    await fs.rm(join(directory, "SKILL.md"));
    expect((await refresh(value)).skills).toHaveLength(0);
  });

  it("retains same-name files with project first and distinguishable sources", async () => {
    await skill(join(home, ".agents/skills/review"));
    const cwd = join(home, "repo");
    await skill(join(cwd, ".pi/skills/review"));
    const result = await library().list({ cwd });
    expect(result.skills.map((s) => [s.name, s.scope, s.source])).toEqual([
      ["review", "project", "Pi"],
      ["review", "global", "Agents"],
    ]);
  });

  it("keeps old results on directory permissions failure and retries independently", async () => {
    const root = join(home, ".agents/skills");
    await skill(join(root, "known"));
    const value = library();
    await value.list();
    const original = fs.readdir;
    const readdir = vi
      .spyOn(fs, "readdir")
      .mockImplementation((...args: Parameters<typeof fs.readdir>) => {
        if (args[0] === root)
          return Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" }));
        return original(...args);
      });
    await skill(join(home, ".claude/skills/other"), "other");
    const result = await refresh(value);
    expect(result.skills.map((s) => s.name)).toEqual(["other", "review"]);
    expect(result.warnings?.join()).toContain("permission denied");
    readdir.mockRestore();
    expect((await refresh(value)).warnings).toBeUndefined();
  });

  it("does no file reads while fresh, coalesces stale scans, and reuses unchanged metadata", async () => {
    await skill(join(home, ".agents/skills/review"));
    const value = library();
    await value.list();
    const reads = vi.spyOn(fs, "open");
    const lists = vi.spyOn(fs, "readdir");
    await value.list();
    await value.list();
    expect(lists).not.toHaveBeenCalled();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + limits.freshMs + 1);
    await Promise.all(Array.from({ length: 10 }, () => value.list()));
    await vi.waitFor(() => expect(lists).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 50));
    expect(lists.mock.calls.filter(([path]) => path === join(home, ".agents/skills"))).toHaveLength(
      1,
    );
    expect(reads).not.toHaveBeenCalled();
  });

  it("returns a partial snapshot within the first-scan deadline", async () => {
    await skill(join(home, ".agents/skills/ready"));
    const original = fs.readdir;
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    vi.spyOn(fs, "readdir").mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
      if (args[0] === join(home, ".claude/skills")) await gate;
      return original(...args);
    });
    await fs.mkdir(join(home, ".claude/skills"), { recursive: true });
    const value = library();
    const start = performance.now();
    const result = await value.list();
    expect(performance.now() - start).toBeLessThan(limits.firstScanWaitMs + 300);
    expect(result.complete).toBe(false);
    expect(result.skills).toHaveLength(1);
    release();
    await vi.waitFor(async () => expect((await value.list()).complete).toBe(true));
  });

  it("evicts LRU workspaces and fences late results from an evicted generation", async () => {
    const cwd = join(home, "repo");
    await skill(join(cwd, ".agents/skills/old"), "old");
    const original = fs.open;
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let first = true;
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await original(...args);
      // Match either separator; Windows passes backslash paths to fs.open.
      if (/[\\/]old[\\/]/u.test(String(args[0])) && first) {
        first = false;
        await gate;
      }
      return handle;
    });
    const value = library();
    value.prepare(cwd);
    await vi.waitFor(() => expect(first).toBe(false));
    for (let i = 0; i < limits.workspaces; i++) value.prepare(join(home, `other-${i}`));
    await fs.rm(join(cwd, ".agents/skills/old"), { recursive: true });
    await skill(join(cwd, ".agents/skills/new"), "new");
    expect((await value.list({ cwd })).skills.map((s) => s.name)).toEqual(["new"]);
    release();
    await new Promise((done) => setTimeout(done, 50));
    expect((await value.list({ cwd })).skills.map((s) => s.name)).toEqual(["new"]);
  });

  it("discovers OMP global, project, and custom ompAgentDir skills", async () => {
    await skill(join(home, ".omp/agent/skills/omp-global"), "omp-global");
    const repo = join(home, "repo");
    const cwd = join(repo, "sub");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(join(repo, ".git"), "gitdir: test");
    await skill(join(repo, ".omp/skills/omp-project"), "omp-project");
    const result = await library().list({ cwd });
    expect(result.skills.map((s) => [s.name, s.scope, s.source])).toEqual([
      ["omp-project", "project", "OMP"],
      ["omp-global", "global", "OMP"],
    ]);

    const customAgentDir = join(home, "custom-omp-agent");
    await skill(join(customAgentDir, "skills/from-custom"), "from-custom");
    const custom = new SkillLibrary({
      home,
      codexHome: join(home, ".codex"),
      environment: { PI_CODING_AGENT_DIR: "~/custom-omp-agent" },
    });
    libraries.push(custom);
    expect((await custom.list()).skills).toMatchObject([
      { name: "from-custom", scope: "global", source: "OMP" },
    ]);
  });

  it.runIf(process.platform === "win32")("rejects plugin paths on another drive", () => {
    expect(within("D:/skills", "C:/pack")).toBe(false);
    expect(within("C:/pack/skills", "C:/pack")).toBe(true);
  });

  it("checks declared default roots and confines linked directories and files to the plugin", async () => {
    const plugin = join(home, "pack");
    await skill(join(plugin, "skills"), "declared");
    const outside = join(home, "outside");
    const file = await skill(outside, "escaped");
    await fs.mkdir(join(plugin, ".omp-plugin"));
    await fs.writeFile(
      join(plugin, ".omp-plugin/plugin.json"),
      JSON.stringify({ skills: ["./skills", "alias", "nested"] }),
    );
    await fs.symlink(outside, join(plugin, "alias"), "junction");
    await fs.mkdir(join(plugin, "nested"));
    await fs.symlink(outside, join(plugin, "nested/link"), "junction");
    if (process.platform !== "win32") {
      await fs.symlink(file, join(plugin, "nested/SKILL.md"));
    }
    await fs.mkdir(join(home, ".omp/plugins"), { recursive: true });
    await fs.writeFile(
      join(home, ".omp/plugins/installed_plugins.json"),
      JSON.stringify({ plugins: { pack: [{ installPath: plugin }] } }),
    );
    expect((await library().list()).skills.map((s) => s.name)).toEqual(["declared"]);
  });

  it("retains only unreadable OMP sources until their removal is confirmed", async () => {
    const plugin = join(home, "pack");
    await skill(join(plugin, "skills/tool"), "tool");
    await skill(join(home, "custom/other"), "other");
    await fs.mkdir(join(home, ".omp/plugins"), { recursive: true });
    await fs.mkdir(join(home, ".omp/agent"));
    const registry = join(home, ".omp/plugins/installed_plugins.json");
    await fs.writeFile(registry, JSON.stringify({ plugins: { pack: [{ installPath: plugin }] } }));
    const value = library();
    expect((await value.list()).skills.map((s) => s.name)).toEqual(["tool"]);
    const original = fs.open;
    const denied = vi
      .spyOn(fs, "open")
      .mockImplementation((...args: Parameters<typeof fs.open>) => {
        if (args[0] === registry)
          return Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }));
        return original(...args);
      });
    await fs.writeFile(
      join(home, ".omp/agent/config.yml"),
      "skills: { customDirectories: [~/custom] }",
    );
    const result = await refresh(value);
    expect(result.warnings?.join()).toContain("denied");
    expect(result.skills.map((s) => s.name)).toEqual(["other", "tool"]);
    denied.mockRestore();
    await fs.rm(registry);
    expect((await refresh(value)).skills.map((s) => s.name)).toEqual(["other"]);
  });

  it("discovers skills from OMP marketplace plugins and respects enabled state and manifest containment", async () => {
    const enabledPlugin = join(home, "plugins-cache/company-pack");
    await skill(join(enabledPlugin, "skills/shared-lint"), "shared-lint");
    await skill(join(enabledPlugin, "extra/single-skill"), "single-skill");
    await fs.mkdir(join(enabledPlugin, ".omp-plugin"), { recursive: true });
    await fs.writeFile(
      join(enabledPlugin, ".omp-plugin/plugin.json"),
      JSON.stringify({ skills: ["./extra/single-skill", "../../escape"] }),
    );

    const singleRootPlugin = join(home, "plugins-cache/one-skill");
    await skill(singleRootPlugin, "one-skill");

    const disabledPlugin = join(home, "plugins-cache/disabled-pack");
    await skill(join(disabledPlugin, "skills/should-skip"), "should-skip");

    const monorepo = join(home, "plugins-cache/marketplace-monorepo");
    await skill(join(monorepo, "skills/unselected"), "unselected");
    await skill(join(monorepo, "packs/team-a/deploy"), "team-deploy");
    await fs.mkdir(join(monorepo, ".omp-plugin"), { recursive: true });
    await fs.writeFile(
      join(monorepo, ".omp-plugin/marketplace.json"),
      JSON.stringify({
        plugins: [{ name: "team-a", source: "./", skills: ["./packs/team-a"] }],
      }),
    );

    await fs.mkdir(join(home, ".omp/plugins"), { recursive: true });
    await fs.writeFile(
      join(home, ".omp/plugins/installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "company-pack@corp": [{ installPath: enabledPlugin, enabled: true }],
          "one-skill@corp": [{ installPath: singleRootPlugin, enabled: true }],
          "disabled-pack@corp": [{ installPath: disabledPlugin, enabled: false }],
          "team-a@corp": [{ installPath: monorepo, enabled: true }],
        },
      }),
    );

    const result = await library().list();
    expect(result.skills.map((s) => [s.name, s.scope, s.source])).toEqual([
      ["one-skill", "global", "OMP Plugin"],
      ["shared-lint", "global", "OMP Plugin"],
      ["single-skill", "global", "OMP Plugin"],
      ["team-deploy", "global", "OMP Plugin"],
    ]);
    expect(result.warnings?.join("\n")).toContain("Ignoring skills path outside plugin root");

    await fs.writeFile(join(monorepo, ".omp-plugin/marketplace.json"), "{");
    const degraded = await library().list();
    expect(degraded.skills.map((s) => s.name)).toEqual([
      "one-skill",
      "shared-lint",
      "single-skill",
    ]);
    expect(degraded.warnings?.join()).toContain("Invalid JSON");
  });

  it("discovers skills from OMP node_modules plugins, linked plugins, and project overrides", async () => {
    const globalPlugins = join(home, ".omp/plugins");
    const npmPkg = join(globalPlugins, "node_modules/@corp/omp-tools");
    await fs.mkdir(npmPkg, { recursive: true });
    await fs.writeFile(
      join(npmPkg, "package.json"),
      JSON.stringify({ name: "@corp/omp-tools", version: "1.0.0", omp: {} }),
    );
    await skill(join(npmPkg, "skills/corp-release"), "corp-release");

    const nonPlugin = join(globalPlugins, "node_modules/plain-dep");
    await fs.mkdir(nonPlugin, { recursive: true });
    await fs.writeFile(
      join(nonPlugin, "package.json"),
      JSON.stringify({ name: "plain-dep", version: "1.0.0" }),
    );
    await skill(join(nonPlugin, "skills/ignore-plain"), "ignore-plain");

    const disabledPkg = join(globalPlugins, "node_modules/disabled-plugin");
    await fs.mkdir(disabledPkg, { recursive: true });
    await fs.writeFile(
      join(disabledPkg, "package.json"),
      JSON.stringify({ name: "disabled-plugin", version: "1.0.0", pi: {} }),
    );
    await skill(join(disabledPkg, "skills/ignore-disabled"), "ignore-disabled");

    const linkedTarget = join(home, "local-linked-plugin");
    await fs.mkdir(linkedTarget, { recursive: true });
    await fs.writeFile(
      join(linkedTarget, "package.json"),
      JSON.stringify({ name: "linked-plugin", version: "1.0.0", omp: {} }),
    );
    await skill(join(linkedTarget, "skills/linked-skill"), "linked-skill");
    await fs.symlink(linkedTarget, join(globalPlugins, "node_modules/linked-plugin"), "junction");

    await fs.writeFile(
      join(globalPlugins, "package.json"),
      JSON.stringify({
        dependencies: {
          "@corp/omp-tools": "^1.0.0",
          "plain-dep": "^1.0.0",
          "disabled-plugin": "^1.0.0",
        },
      }),
    );
    await fs.writeFile(
      join(globalPlugins, "omp-plugins.lock.json"),
      JSON.stringify({
        plugins: {
          "disabled-plugin": { version: "1.0.0", enabled: false, enabledFeatures: null },
          "linked-plugin": { version: "1.0.0", enabled: true, enabledFeatures: null },
        },
      }),
    );

    const repo = join(home, "repo");
    const projectPlugins = join(repo, ".omp/plugins");
    const projectEnabled = join(projectPlugins, "node_modules/proj-plugin");
    await fs.mkdir(projectEnabled, { recursive: true });
    await fs.writeFile(
      join(projectEnabled, "package.json"),
      JSON.stringify({ name: "proj-plugin", version: "1.0.0", omp: {} }),
    );
    await skill(join(projectEnabled, "skills/proj-skill"), "proj-skill");

    const projectDisabled = join(projectPlugins, "node_modules/proj-disabled");
    await fs.mkdir(projectDisabled, { recursive: true });
    await fs.writeFile(
      join(projectDisabled, "package.json"),
      JSON.stringify({ name: "proj-disabled", version: "1.0.0", omp: {} }),
    );
    await skill(join(projectDisabled, "skills/proj-disabled-skill"), "proj-disabled-skill");

    await fs.writeFile(
      join(projectPlugins, "package.json"),
      JSON.stringify({
        dependencies: { "proj-plugin": "^1.0.0", "proj-disabled": "^1.0.0" },
      }),
    );
    await fs.writeFile(
      join(repo, ".omp/plugin-overrides.json"),
      JSON.stringify({ disabled: ["proj-disabled"] }),
    );

    await fs.writeFile(
      join(projectPlugins, "installed_plugins.json"),
      JSON.stringify({ plugins: { "proj-disabled@corp": [{ installPath: projectDisabled }] } }),
    );
    const result = await library().list({ cwd: repo });
    expect(result.skills.map((s) => [s.name, s.scope, s.source])).toEqual([
      ["proj-skill", "project", "OMP Plugin"],
      ["corp-release", "global", "OMP Plugin"],
      ["linked-skill", "global", "OMP Plugin"],
    ]);
    await fs.writeFile(join(projectPlugins, "../plugin-overrides.json"), "{");
    await fs.writeFile(join(globalPlugins, "omp-plugins.lock.json"), "{");
    expect((await library().list({ cwd: repo })).skills).toEqual([]);
  });

  it("discovers OMP config.yml customDirectories and extensions without failing on malformed registries", async () => {
    await fs.mkdir(join(home, ".omp/agent"), { recursive: true });
    await fs.mkdir(join(home, ".omp/plugins"), { recursive: true });
    await fs.writeFile(join(home, ".omp/plugins/installed_plugins.json"), "{broken json");
    await skill(join(home, "custom-skills/from-custom-dir"), "from-custom-dir");
    await skill(join(home, "my-ext/skills/from-ext"), "from-ext");
    await fs.writeFile(
      join(home, ".omp/agent/config.yml"),
      [
        "skills:",
        "  customDirectories:",
        "    - ~/custom-skills",
        "extensions:",
        "  - ~/my-ext",
      ].join("\n"),
    );

    const result = await library().list();
    expect(result.skills.map((s) => [s.name, s.scope, s.source])).toEqual([
      ["from-custom-dir", "global", "OMP"],
      ["from-ext", "global", "OMP Plugin"],
    ]);
    expect(result.warnings?.join("\n")).toContain("Invalid JSON");
  });

  it("tolerates unquoted colons in single-line frontmatter descriptions and deduplicates symlinked warnings", async () => {
    const colonDir = join(home, ".agents/skills/relay-edge-tunnel");
    await fs.mkdir(colonDir, { recursive: true });
    await fs.writeFile(
      join(colonDir, "SKILL.md"),
      [
        "---",
        "name: relay-edge-tunnel",
        "description: Edge tunnel (v1: relay.example.com; v2: app.example.com)",
        "---",
        "",
      ].join("\n"),
    );

    const brokenDir = join(home, ".agents/skills/broken");
    await fs.mkdir(brokenDir, { recursive: true });
    const brokenFile = join(brokenDir, "SKILL.md");
    await fs.writeFile(brokenFile, "---\nname: [\n---\n");
    await fs.mkdir(join(home, ".claude/skills"), { recursive: true });
    await fs.symlink(brokenDir, join(home, ".claude/skills/broken"), "junction");

    const result = await library().list();
    expect(result.skills).toMatchObject([
      {
        name: "relay-edge-tunnel",
        description: "Edge tunnel (v1: relay.example.com; v2: app.example.com)",
        scope: "global",
        source: "Agents",
      },
    ]);
    expect(result.warnings).toEqual([`${brokenFile}: Invalid YAML frontmatter`]);
  });

  it("measures full discovery and unchanged-file validation on 116 temporary skills", async () => {
    await Promise.all(
      Array.from({ length: 116 }, (_, i) =>
        skill(join(home, ".agents/skills", `skill-${i}`), `skill-${i}`),
      ),
    );
    const root = { path: join(home, ".agents/skills"), scope: "global" as const, source: "Agents" };
    const start = performance.now();
    const snapshot = await scanRoot(root);
    expect(snapshot.files.size).toBe(116);
    const scanned = performance.now();
    await scanRoot(root, snapshot);
    console.info(
      `Skill Library (116 temporary skills): initial ${(scanned - start).toFixed(1)} ms; validation ${(performance.now() - scanned).toFixed(1)} ms`,
    );
  });
});
