import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { BUILTIN_ROLE_AVATAR_IDS, roleAccentColorSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { runDelegationCli } from "../src/delegation-cli.js";

const homes: string[] = [];

async function createHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-role-cli-"));
  homes.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function captureStream(): { stream: Writable; read: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return { stream, read: () => chunks.join("") };
}

async function runCli(
  args: string[],
  codexhostHome: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runDelegationCli({
    arguments: args,
    environment: { ...process.env, CODEXHOST_DATA_DIR: codexhostHome },
    output: stdout.stream,
    diagnosticOutput: stderr.stream,
  });
  return { code, stdout: stdout.read(), stderr: stderr.read() };
}

function validRoleMarkdown(overrides: Partial<Record<string, string>> = {}): string {
  const fields: Record<string, string> = {
    name: "Code Reviewer",
    description: "Static code review.",
    harnessId: "codex",
    avatar: "builtin:reviewer-otter",
    accentColor: "sage",
    model: "gpt-5.4",
    thinkingOptionId: "high",
    ...overrides,
  };
  const header = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `---\n${header}\n---\n\n# Instructions\nReview carefully.\n`;
}

describe("codexhost role CLI", () => {
  it("prints self-describing help with format rules, dynamic avatar IDs, accent colors, and harness hints", async () => {
    const home = await createHome();
    for (const args of [
      ["role", "--help"],
      ["role", "list", "--help"],
      ["role", "check", "--help"],
    ]) {
      const result = await runCli(args, home);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("codexhost role");
      expect(result.stdout).toContain("harnessId:");
      expect(result.stdout).toContain("codexhost harness list");
      expect(result.stdout).toContain("codexhost harness inspect");
      expect(result.stdout).toContain("ask the user which Agent (Harness) and model");
      for (const avatarId of BUILTIN_ROLE_AVATAR_IDS) {
        expect(result.stdout).toContain(`builtin:${avatarId}`);
      }
      for (const accent of roleAccentColorSchema.options) {
        expect(result.stdout).toContain(accent);
      }
    }
  });

  it("lists valid roles, reports malformed/invalid-slug files, and ignores metadata files without seeding", async () => {
    const home = await createHome();
    const empty = await runCli(["role", "list"], home);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual({
      directory: join(home, "roles"),
      roles: [],
      invalid: [],
    });

    const rolesDir = join(home, "roles");
    await mkdir(rolesDir, { recursive: true });
    await writeFile(join(rolesDir, "reviewer.md"), validRoleMarkdown());
    await writeFile(join(rolesDir, "broken.md"), "---\nname: [\n---\nbody");
    await writeFile(join(rolesDir, "Bad_Slug.md"), validRoleMarkdown({ name: "Bad" }));
    await writeFile(join(rolesDir, ".initialized.json"), '{"formatVersion":1}\n');
    await writeFile(join(rolesDir, ".write.lock"), "");
    await writeFile(join(rolesDir, ".catalog-cache.json"), "{}");
    await writeFile(join(rolesDir, ".likes.json"), "{}");
    await writeFile(join(rolesDir, ".hidden.md"), validRoleMarkdown());
    await writeFile(join(rolesDir, "reviewer.md.123.tmp"), "temp");

    const jsonResult = await runCli(["role", "list", "--format", "json"], home);
    expect(jsonResult.code).toBe(0);
    const parsed = JSON.parse(jsonResult.stdout) as {
      directory: string;
      roles: Array<{
        slug: string;
        name: string;
        harnessId: string;
        model?: string;
        filePath: string;
      }>;
      invalid: Array<{ fileName: string; filePath: string; error: string }>;
    };
    expect(parsed.directory).toBe(rolesDir);
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0]).toMatchObject({
      slug: "reviewer",
      name: "Code Reviewer",
      harnessId: "codex",
      model: "gpt-5.4",
      filePath: join(rolesDir, "reviewer.md"),
    });
    expect(parsed.invalid.map((item) => item.fileName)).toEqual(["Bad_Slug.md", "broken.md"]);

    const textResult = await runCli(["role", "list", "--format", "text"], home);
    expect(textResult.code).toBe(0);
    expect(textResult.stdout).toContain(`directory: ${rolesDir}`);
    expect(textResult.stdout).toContain("reviewer");
    expect(textResult.stdout).toContain("broken.md");
    expect(textResult.stdout).toContain("Bad_Slug.md");

    const compactResult = await runCli(["role", "list", "--format", "compact"], home);
    expect(compactResult.code).toBe(0);
    expect(compactResult.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(compactResult.stdout)).toMatchObject({
      directory: rolesDir,
      roles: [
        {
          slug: "reviewer",
          name: "Code Reviewer",
          harnessId: "codex",
          model: "gpt-5.4",
          filePath: join(rolesDir, "reviewer.md"),
        },
      ],
    });
  });

  it("validates all roles or a single slug/file and returns non-zero on failures or missing targets", async () => {
    const home = await createHome();
    const rolesDir = join(home, "roles");
    await mkdir(rolesDir, { recursive: true });
    const reviewerFile = join(rolesDir, "reviewer.md");
    await writeFile(reviewerFile, validRoleMarkdown());

    const allOk = await runCli(["role", "check"], home);
    expect(allOk.code).toBe(0);
    expect(JSON.parse(allOk.stdout)).toMatchObject({
      ok: true,
      checked: 1,
      valid: [{ slug: "reviewer", filePath: reviewerFile }],
      invalid: [],
    });

    const bySlugOk = await runCli(["role", "check", "reviewer", "--format", "text"], home);
    expect(bySlugOk.code).toBe(0);
    expect(bySlugOk.stdout).toContain("OK");
    expect(bySlugOk.stdout).toContain("reviewer");

    const byPathOk = await runCli(["role", "check", reviewerFile], home);
    expect(byPathOk.code).toBe(0);
    expect(JSON.parse(byPathOk.stdout)).toMatchObject({ ok: true, checked: 1 });

    // Missing required field (name omitted)
    await writeFile(
      join(rolesDir, "missing-name.md"),
      "---\ndescription: test\nharnessId: codex\navatar: builtin:reviewer-otter\naccentColor: sage\n---\n\nbody\n",
    );
    const missingName = await runCli(["role", "check", "missing-name"], home);
    expect(missingName.code).toBe(1);
    expect(JSON.parse(missingName.stdout)).toMatchObject({
      ok: false,
      invalid: [{ fileName: "missing-name.md", error: expect.stringContaining("name") }],
    });

    // Invalid avatar ID
    await writeFile(
      join(rolesDir, "bad-avatar.md"),
      validRoleMarkdown({ avatar: "builtin:not-a-real-otter" }),
    );
    const badAvatar = await runCli(["role", "check", "bad-avatar"], home);
    expect(badAvatar.code).toBe(1);
    expect(JSON.parse(badAvatar.stdout)).toMatchObject({
      ok: false,
      invalid: [{ fileName: "bad-avatar.md", error: expect.stringContaining("avatar") }],
    });

    // Checking whole directory now reports 1 valid + 2 invalid and returns 1
    const allFail = await runCli(["role", "check"], home);
    expect(allFail.code).toBe(1);
    const allFailJson = JSON.parse(allFail.stdout) as {
      ok: boolean;
      valid: unknown[];
      invalid: Array<{ fileName: string }>;
    };
    expect(allFailJson.ok).toBe(false);
    expect(allFailJson.valid).toHaveLength(1);
    expect(allFailJson.invalid.map((item) => item.fileName)).toEqual([
      "bad-avatar.md",
      "missing-name.md",
    ]);

    // Non-existent slug returns non-zero
    const missing = await runCli(["role", "check", "does-not-exist"], home);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      ok: false,
      invalid: [{ fileName: "does-not-exist.md", error: "Role file not found" }],
    });
  });
});
