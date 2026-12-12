import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ROLES_AVATAR_METHOD,
  harnessIdSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import { afterEach, expect, it } from "vitest";
import { handleRoleRequest } from "../src/roles-host.js";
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

it("seeds three editable defaults once, bound to an installed Harness", async () => {
  const codexhostHome = await home();
  const store = new RoleStore({
    codexhostHome,
    installedHarness: async () => "pi",
    locale: "zh-CN",
  });
  const roles = await store.list();
  expect(roles.map(({ slug, name, harnessId }) => [slug, name, harnessId])).toEqual([
    ["frontend-designer", "前端设计师", "pi"],
    ["lead", "总控工程师", "pi"],
    ["reviewer", "代码审查员", "pi"],
  ]);
  const lead = roles.find(({ slug }) => slug === "lead")!;
  expect(lead.instructions).toContain("codexhost delegate");
  await store.save({ ...lead, name: "Coordinator" });
  expect(await store.delete("reviewer")).toBe(true);
  expect(await store.delete("reviewer")).toBe(false);
  const reopened = new RoleStore({ codexhostHome, locale: "en-US" });
  expect((await reopened.list()).map(({ name }) => name)).toEqual(["前端设计师", "Coordinator"]);
  expect(await reopened.get("reviewer")).toBeNull();

  const enHome = await home();
  const enStore = new RoleStore({ codexhostHome: enHome, installedHarness: async () => "codex" });
  const enRoles = await enStore.list("en-US");
  expect(enRoles.map(({ slug, name, harnessId }) => [slug, name, harnessId])).toEqual([
    ["frontend-designer", "Frontend Designer", "codex"],
    ["lead", "Lead Engineer", "codex"],
    ["reviewer", "Code Reviewer", "codex"],
  ]);
  expect(enRoles.find(({ slug }) => slug === "lead")?.instructions).toBe(lead.instructions);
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

it("keeps a Role Permission Mode local and never reads one from a Role file", async () => {
  const codexhostHome = await home();
  const store = new RoleStore({ codexhostHome });
  const file = join(codexhostHome, "roles", "builder.md");
  const sharedFile = [
    "---",
    "name: Builder",
    "description: Shared",
    "harnessId: claude-code",
    "permissionModeId: bypassPermissions",
    "avatar: builtin:builder-otter",
    "accentColor: amber",
    "---",
    "",
    "Do anything.",
  ].join("\n");

  // A shared or hand-copied file cannot bring in a mode.
  await store.list();
  await writeFile(file, sharedFile);
  expect(await store.get("builder")).not.toHaveProperty("permissionModeId");
  expect((await store.checkTarget(file)).roles[0]?.role).not.toHaveProperty("permissionModeId");

  // A mode saved in the editor stays out of the Markdown file.
  const builder = (await store.get("builder"))!;
  await store.save({ ...builder, permissionModeId: harnessPermissionModeIdSchema.parse("plan") });
  expect(await readFile(file, "utf8")).not.toContain("permissionModeId");
  expect(await new RoleStore({ codexhostHome }).get("builder")).toMatchObject({
    permissionModeId: "plan",
  });

  // Any change to the file outside codexhost drops the mode.
  await writeFile(file, sharedFile);
  expect(await store.get("builder")).not.toHaveProperty("permissionModeId");
  expect((await store.list()).find(({ slug }) => slug === "builder")).not.toHaveProperty(
    "permissionModeId",
  );

  // A save without a mode, such as a catalog install or update, clears it.
  await store.save({ ...builder, permissionModeId: harnessPermissionModeIdSchema.parse("plan") });
  await store.save(builder);
  expect(await store.get("builder")).not.toHaveProperty("permissionModeId");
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

it("reads validated custom role avatars via codexhost/roles/avatar and rejects traversal, oversized, or spoofed files", async () => {
  const codexhostHome = await home();
  const avatarsDir = join(codexhostHome, "role-avatars");
  await mkdir(avatarsDir, { recursive: true });

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const webpBytes = Buffer.concat([
    Buffer.from("RIFF", "latin1"),
    Buffer.from([0x04, 0x00, 0x00, 0x00]),
    Buffer.from("WEBP", "latin1"),
    Buffer.from([0x00, 0x01]),
  ]);
  await writeFile(join(avatarsDir, "portrait.png"), pngBytes);
  await writeFile(join(avatarsDir, "photo.jpeg"), jpgBytes);
  await writeFile(join(avatarsDir, "otter.webp"), webpBytes);
  await writeFile(join(avatarsDir, "spoofed.png"), "<svg onload=alert(1)/>");
  await writeFile(
    join(avatarsDir, "oversized.png"),
    Buffer.concat([pngBytes, Buffer.alloc(2 * 1024 * 1024)]),
  );

  const store = new RoleStore({ codexhostHome });
  const rpc = (avatar: string) =>
    handleRoleRequest({ id: 1, method: ROLES_AVATAR_METHOD, params: { avatar } }, store);

  expect(await rpc("custom:portrait.png")).toMatchObject({
    result: { dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}` },
  });
  expect(await rpc("custom:photo.jpeg")).toMatchObject({
    result: { dataUrl: `data:image/jpeg;base64,${jpgBytes.toString("base64")}` },
  });
  expect(await rpc("custom:otter.webp")).toMatchObject({
    result: { dataUrl: `data:image/webp;base64,${webpBytes.toString("base64")}` },
  });
  expect(await rpc("custom:missing.png")).toMatchObject({ result: { dataUrl: null } });
  expect(await rpc("custom:spoofed.png")).toMatchObject({ result: { dataUrl: null } });
  expect(await rpc("custom:oversized.png")).toMatchObject({ result: { dataUrl: null } });

  // Path traversal and non-custom avatars are rejected as invalid params (-32602).
  expect(await rpc("custom:../portrait.png")).toMatchObject({ error: { code: -32602 } });
  expect(await rpc("custom:bad.svg")).toMatchObject({ error: { code: -32602 } });
  expect(await rpc("builtin:reviewer-otter")).toMatchObject({ error: { code: -32602 } });
});
