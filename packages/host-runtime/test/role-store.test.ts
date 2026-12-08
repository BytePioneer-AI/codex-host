import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  harnessIdSchema,
  harnessThinkingOptionIdSchema,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import { afterEach, expect, it } from "vitest";
import { RoleStore } from "../src/role-store.js";

const homes: string[] = [];
async function home() {
  const directory = await mkdtemp(join(tmpdir(), "codexhost-roles-"));
  homes.push(directory);
  return directory;
}
afterEach(async () => {
  await Promise.all(
    homes.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

it("seeds four editable defaults once, bound to an installed Harness", async () => {
  const codexhostHome = await home();
  const store = new RoleStore({
    codexhostHome,
    installedHarness: async () => "pi",
    locale: "zh-CN",
  });
  const roles = await store.list();
  expect(roles.map(({ slug, name, harnessId }) => [slug, name, harnessId])).toEqual([
    ["frontend-designer", "前端设计师", "pi"],
    ["group-lead", "群聊领队", "pi"],
    ["lead", "总控工程师", "pi"],
    ["reviewer", "代码审查员", "pi"],
  ]);
  const lead = roles.find(({ slug }) => slug === "lead")!;
  expect(lead.instructions).toContain("codexhost delegate");
  const groupLead = roles.find(({ slug }) => slug === "group-lead")!;
  expect(groupLead.instructions).toContain("60%");
  expect(groupLead.instructions).toContain("delegate start --role");
  expect(groupLead.instructions).toContain('group memory update <roomId> --content "..."');
  await store.save({ ...lead, name: "Coordinator" });
  expect(await store.delete("reviewer")).toBe(true);
  expect(await store.delete("reviewer")).toBe(false);
  expect(await store.delete("group-lead")).toBe(true);
  const reopened = new RoleStore({ codexhostHome, locale: "en-US" });
  expect((await reopened.list()).map(({ name }) => name)).toEqual(["前端设计师", "Coordinator"]);
  expect(await reopened.get("reviewer")).toBeNull();
  expect(await reopened.get("group-lead")).toBeNull();

  const enHome = await home();
  const enStore = new RoleStore({ codexhostHome: enHome, installedHarness: async () => "codex" });
  const enRoles = await enStore.list("en-US");
  expect(enRoles.map(({ slug, name, harnessId }) => [slug, name, harnessId])).toEqual([
    ["frontend-designer", "Frontend Designer", "codex"],
    ["group-lead", "Group Lead", "codex"],
    ["lead", "Lead Engineer", "codex"],
    ["reviewer", "Code Reviewer", "codex"],
  ]);
  expect(enRoles.find(({ slug }) => slug === "lead")?.instructions).toBe(lead.instructions);
  expect(enRoles.find(({ slug }) => slug === "group-lead")?.instructions).toContain(
    "Hands-Off Fast Dispatch",
  );
});

it("incrementally seeds group-lead when upgrading a v1 marker without resurrecting deleted legacy roles", async () => {
  const codexhostHome = await home();
  const rolesDir = join(codexhostHome, "roles");
  const v1Store = new RoleStore({
    codexhostHome,
    installedHarness: async () => "pi",
    locale: "zh-CN",
  });
  await v1Store.list();
  // Simulate a v1 install where the user had deleted reviewer and group-lead did not exist yet.
  await rm(join(rolesDir, "reviewer.md"));
  await rm(join(rolesDir, "group-lead.md"));
  await writeFile(join(rolesDir, ".initialized.json"), '{"formatVersion":1}\n');

  const upgraded = new RoleStore({
    codexhostHome,
    installedHarness: async () => "pi",
    locale: "zh-CN",
  });
  const roles = await upgraded.list();
  expect(roles.map(({ slug }) => slug)).toEqual(["frontend-designer", "group-lead", "lead"]);
  expect(await upgraded.get("reviewer")).toBeNull();

  const marker = JSON.parse(await readFile(join(rolesDir, ".initialized.json"), "utf8")) as {
    formatVersion: number;
    seededSlugs: string[];
  };
  expect(marker.formatVersion).toBe(2);
  expect(marker.seededSlugs).toEqual(
    expect.arrayContaining(["lead", "group-lead", "reviewer", "frontend-designer"]),
  );

  // Deleting group-lead after v2 upgrade must not resurrect it on restart.
  expect(await upgraded.delete("group-lead")).toBe(true);
  const restarted = new RoleStore({ codexhostHome, locale: "zh-CN" });
  expect((await restarted.list()).map(({ slug }) => slug)).toEqual(["frontend-designer", "lead"]);
});

it("recovers from corrupted .initialized.json without resurrecting deleted legacy roles and preserves existing group-lead.md on v1->v2 upgrade", async () => {
  const codexhostHome = await home();
  const rolesDir = join(codexhostHome, "roles");
  const initialStore = new RoleStore({
    codexhostHome,
    installedHarness: async () => "pi",
    locale: "zh-CN",
  });
  await initialStore.list();

  // Delete reviewer and group-lead, and corrupt .initialized.json.
  await rm(join(rolesDir, "reviewer.md"));
  await rm(join(rolesDir, "group-lead.md"));
  await writeFile(join(rolesDir, ".initialized.json"), "{not-valid-json");

  const recovered = new RoleStore({
    codexhostHome,
    installedHarness: async () => "pi",
    locale: "zh-CN",
  });
  const recoveredRoles = await recovered.list();
  expect(recoveredRoles.map(({ slug }) => slug)).toEqual(["frontend-designer", "lead"]);
  expect(await recovered.get("reviewer")).toBeNull();
  expect(await recovered.get("group-lead")).toBeNull();

  // Existing user-customized group-lead.md is preserved untouched during a v1 -> v2 upgrade.
  const customHome = await home();
  const customDir = join(customHome, "roles");
  const customStore = new RoleStore({ codexhostHome: customHome, locale: "en-US" });
  await customStore.list();
  const customized = await customStore.save({
    slug: "group-lead",
    name: "Custom Squad Lead",
    description: "Custom description",
    harnessId: harnessIdSchema.parse("codex"),
    avatar: "builtin:pm-otter",
    accentColor: "amber",
    instructions: "# Custom instructions\nKeep intact.",
  });
  await writeFile(join(customDir, ".initialized.json"), '{"formatVersion":1}\n');

  const upgradedCustom = new RoleStore({ codexhostHome: customHome, locale: "zh-CN" });
  await upgradedCustom.list();
  const preserved = await upgradedCustom.get("group-lead");
  expect(preserved?.name).toBe(customized.name);
  expect(preserved?.instructions).toBe("# Custom instructions\nKeep intact.");
});

it("atomically replaces YAML and preserves the full Markdown body and Unicode metadata", async () => {
  const codexhostHome = await home();
  const store = new RoleStore({ codexhostHome });
  const input: SaveAgentRoleInput = {
    name: "写作助手",
    description: 'Responsibility: "write"\n下一行\n',
    harnessId: harnessIdSchema.parse("pi"),
    model: "provider:model",
    thinkingOptionId: harnessThinkingOptionIdSchema.parse("medium"),
    avatar: "custom:my-otter.webp",
    accentColor: "rose",
    instructions:
      '\n# "Guidelines":\r\n---\r\n' + "| 标题 | 描述 |\r\n".repeat(8_000) + "\n---\n  ",
  };
  const [first, second] = await Promise.all([store.save(input), store.save(input)]);
  expect(first.slug).toMatch(/^role-[a-f0-9]{8}$/u);
  expect(second.slug).not.toBe(first.slug);
  const file = join(codexhostHome, "roles", `${first.slug}.md`);
  const inode = (await stat(file)).ino;
  const edited = await store.save({ ...first, name: '作者: "Editor"' });
  expect((await stat(file)).ino).not.toBe(inode);
  expect(await readFile(file, "utf8")).toMatch(/^---\nname:/u);
  expect(await new RoleStore({ codexhostHome }).get(first.slug)).toEqual(edited);
  expect(
    (await readdir(join(codexhostHome, "roles"))).every(
      (entry) => entry.endsWith(".md") || entry === ".initialized.json",
    ),
  ).toBe(true);
});

it("reports malformed files while reading hand-authored Role frontmatter", async () => {
  const codexhostHome = await home();
  const warnings: string[] = [];
  const store = new RoleStore({ codexhostHome, diagnose: (warning) => warnings.push(warning) });
  expect(await store.get("lead")).toMatchObject({ harnessId: "codex" });
  await writeFile(join(codexhostHome, "roles", "broken.md"), "---\nname: [\n---\nbody");
  await writeFile(
    join(codexhostHome, "roles", "manual.md"),
    [
      "---",
      'name: "Editor: 提案"',
      "description: |-",
      "  Line one",
      "  Line two",
      "harnessId: pi",
      "avatar: builtin:writer-otter",
      "accentColor: mist",
      "---",
      "",
      "# Manual",
      "---",
      "end",
    ].join("\n"),
  );
  expect((await store.list()).find(({ slug }) => slug === "manual")).toMatchObject({
    description: "Line one\nLine two",
    instructions: "# Manual\n---\nend",
  });
  expect(warnings).toEqual([expect.stringContaining("broken.md")]);
});

it("watches roles/*.md with debounce, ignores metadata/temp files, and stops on dispose", async () => {
  const codexhostHome = await home();
  const store = new RoleStore({ codexhostHome });
  const rolesDir = store.directory;
  let calls = 0;
  const stop = store.watch(
    () => {
      calls += 1;
    },
    { debounceMs: 40 },
  );
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitForCount = async (target: number) => {
    const deadline = Date.now() + 2_000;
    while (calls < target && Date.now() < deadline) {
      await wait(25);
    }
    expect(calls).toBe(target);
  };
  try {
    // Hidden metadata and temporary files must not trigger notifications.
    await writeFile(join(rolesDir, ".write.lock"), "");
    await writeFile(join(rolesDir, ".initialized.json"), '{"formatVersion":1}\n');
    await writeFile(join(rolesDir, ".catalog-cache.json"), "{}");
    await writeFile(join(rolesDir, ".likes.json"), "{}");
    await writeFile(join(rolesDir, "draft.md.tmp"), "temp");
    await wait(120);
    expect(calls).toBe(0);

    // Burst writes to .md coalesce into a single debounced callback.
    await writeFile(join(rolesDir, "alpha.md"), "---\nname: Alpha\n---\n");
    await writeFile(join(rolesDir, "alpha.md"), "---\nname: Alpha 2\n---\n");
    await waitForCount(1);

    // Deleting a .md file also triggers a notification.
    await rm(join(rolesDir, "alpha.md"));
    await waitForCount(2);

    // After dispose, further .md changes do not trigger notifications.
    stop();
    await writeFile(join(rolesDir, "beta.md"), "---\nname: Beta\n---\n");
    await wait(120);
    expect(calls).toBe(2);
  } finally {
    stop();
  }
});
