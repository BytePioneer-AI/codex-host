import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  CODEXHOST_BROWSER_SKILL,
  PREVIOUS_MANAGED_DIGESTS,
  SIDEBAR_BROWSER_SKILL_NAME,
  installSidebarBrowserSkill,
  sidebarBrowserSkillPath,
} from "../src/sidebar-browser-skill.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("sidebar-browser-skill", () => {
  it("installs strictly under <codexhostDataDir>/skills/codexhost-browser/SKILL.md and never touches global skill directories", async () => {
    const fakeHome = await makeTempDir("ch-sb-home-");
    const dataDir = path.join(fakeHome, ".codexhost");
    const env = { HOME: fakeHome, USERPROFILE: fakeHome, CODEXHOST_DATA_DIR: dataDir };

    const first = await installSidebarBrowserSkill({ environment: env });
    const expectedPath = path.join(dataDir, "skills", SIDEBAR_BROWSER_SKILL_NAME, "SKILL.md");

    expect(first.status).toBe("installed");
    expect(first.path).toBe(expectedPath);
    expect(await readFile(expectedPath, "utf8")).toBe(CODEXHOST_BROWSER_SKILL);

    // Must never write to ~/.agents/skills/ or ~/.claude/skills/
    await expect(
      access(path.join(fakeHome, ".agents", "skills", SIDEBAR_BROWSER_SKILL_NAME, "SKILL.md")),
    ).rejects.toThrow();
    await expect(
      access(path.join(fakeHome, ".claude", "skills", SIDEBAR_BROWSER_SKILL_NAME, "SKILL.md")),
    ).rejects.toThrow();

    // Idempotent second run reports current
    const second = await installSidebarBrowserSkill({ environment: env });
    expect(second.status).toBe("current");
    expect(second.path).toBe(expectedPath);
  });

  it("updates previously managed copies and preserves user-modified copies as conflict", async () => {
    const dataDir = await makeTempDir("ch-sb-data-");
    const target = sidebarBrowserSkillPath({ dataDirectory: dataDir });
    await mkdir(path.dirname(target), { recursive: true });

    const oldManaged = "---\nname: codexhost-browser\nversion: 0\n---\nOld managed skill\n";
    const oldDigest = createHash("sha256").update(oldManaged).digest("hex");
    await writeFile(target, oldManaged, "utf8");

    const updated = await installSidebarBrowserSkill({
      dataDirectory: dataDir,
      previousManagedDigests: [oldDigest],
    });
    expect(updated.status).toBe("updated");
    expect(updated.version).toBe(11);
    expect(await readFile(target, "utf8")).toBe(CODEXHOST_BROWSER_SKILL);

    // Previous v6, v7, and v8 managed digests are recorded for automatic migration.
    expect(PREVIOUS_MANAGED_DIGESTS).toContain(
      "c67da95df5d9295f0bb1165d36b4b797dbdadd4239bf9d87fd0d439603d47ea6",
    );
    expect(PREVIOUS_MANAGED_DIGESTS).toContain(
      "e1ccf041c563e9e109a8386528aa3aa6e4db35f295c41679ba2b0d104e5501b5",
    );
    expect(PREVIOUS_MANAGED_DIGESTS).toContain(
      "d5218587837f6a6b8d0cbc5b9e093fb43fcfffe1b1d725ad2e716d7f529d4aee",
    );

    const userCustom = "---\nname: codexhost-browser\nversion: 99\n---\nCustom user edits\n";
    await writeFile(target, userCustom, "utf8");

    const conflict = await installSidebarBrowserSkill({ dataDirectory: dataDir });
    expect(conflict.status).toBe("conflict");
    expect(conflict.version).toBe(99);
    expect(await readFile(target, "utf8")).toBe(userCustom);
  });

  it("formats native paths for POSIX and Windows and documents cross-platform shells & best practices", () => {
    const posixPath = sidebarBrowserSkillPath({
      dataDirectory: "/Users/dev/.codexhost",
      platform: "darwin",
    });
    expect(posixPath).toBe("/Users/dev/.codexhost/skills/codexhost-browser/SKILL.md");

    const winPath = sidebarBrowserSkillPath({
      dataDirectory: "C:\\Users\\dev\\.codexhost",
      platform: "win32",
    });
    expect(winPath).toBe("C:\\Users\\dev\\.codexhost\\skills\\codexhost-browser\\SKILL.md");

    // Cross-platform shell invocation forms
    expect(CODEXHOST_BROWSER_SKILL).toContain('"$CODEXHOST_CLI_PATH" browser');
    expect(CODEXHOST_BROWSER_SKILL).toContain("& $env:CODEXHOST_CLI_PATH browser");
    expect(CODEXHOST_BROWSER_SKILL).toContain('"%CODEXHOST_CLI_PATH%" browser');

    // Key workflow and safety rules
    expect(CODEXHOST_BROWSER_SKILL).toContain("modalScoped");
    expect(CODEXHOST_BROWSER_SKILL).toContain("run --steps");
    expect(CODEXHOST_BROWSER_SKILL).toContain("--since-open");
    expect(CODEXHOST_BROWSER_SKILL).toContain("--device phone");
    expect(CODEXHOST_BROWSER_SKILL).toContain("--viewport auto");
    expect(CODEXHOST_BROWSER_SKILL).toContain("browser dialog accept");
    expect(CODEXHOST_BROWSER_SKILL).toContain('"action":"select"');
    expect(CODEXHOST_BROWSER_SKILL).toContain('"value":"available"');
    expect(CODEXHOST_BROWSER_SKILL).toContain('"values":["a","b"]');
    expect(CODEXHOST_BROWSER_SKILL).toContain("[OPENED TABS]");
    expect(CODEXHOST_BROWSER_SKILL).toContain('"action":"drag"');
    expect(CODEXHOST_BROWSER_SKILL).toContain('"urlIncludes"');
    expect(CODEXHOST_BROWSER_SKILL).toContain("dragTo(target, opts?)");
    expect(CODEXHOST_BROWSER_SKILL).toContain("run-code");
    expect(CODEXHOST_BROWSER_SKILL).toContain("open --no-snapshot");
    expect(CODEXHOST_BROWSER_SKILL).toContain("run-code --settle-ms 0");
    expect(CODEXHOST_BROWSER_SKILL).toContain("page.screenshot({ path | out })");
    expect(CODEXHOST_BROWSER_SKILL).toContain("--no-snapshot");
    expect(CODEXHOST_BROWSER_SKILL).toContain("screenshot(opts?)");
    expect(CODEXHOST_BROWSER_SKILL).toContain("setViewport");
    expect(CODEXHOST_BROWSER_SKILL).toContain("waitForFunction");
    expect(CODEXHOST_BROWSER_SKILL).toContain("allInnerTexts");
    expect(CODEXHOST_BROWSER_SKILL).toContain("allTextContents");
    expect(CODEXHOST_BROWSER_SKILL).toContain("6s fast-fail");
    expect(CODEXHOST_BROWSER_SKILL).toContain("--timeout-ms");
    expect(CODEXHOST_BROWSER_SKILL).toContain("120000");
    expect(CODEXHOST_BROWSER_SKILL).toContain("USER_TOOK_OVER");
    expect(CODEXHOST_BROWSER_SKILL).toContain("USER_IN_CONTROL");
    expect(CODEXHOST_BROWSER_SKILL).toContain("STALE_AFTER_HANDOFF");
    expect(CODEXHOST_BROWSER_SKILL).toContain("automatically releases the takeover lock");
    expect(CODEXHOST_BROWSER_SKILL).toContain("version: 11");
    expect(CODEXHOST_BROWSER_SKILL).toContain("--target chrome");
    expect(CODEXHOST_BROWSER_SKILL).toContain("hasErrors === true");
    expect(CODEXHOST_BROWSER_SKILL).toContain("When the User Must Act");
    expect(CODEXHOST_BROWSER_SKILL).toContain("two-factor authentication (2FA)");
    expect(CODEXHOST_BROWSER_SKILL).toContain("browser handoff --reason");
    expect(CODEXHOST_BROWSER_SKILL).toContain("awaiting_user");
    expect(CODEXHOST_BROWSER_SKILL).toContain("Never guess credentials");
    expect(CODEXHOST_BROWSER_SKILL).toContain("keep the collaborative tab open");
  });
});
