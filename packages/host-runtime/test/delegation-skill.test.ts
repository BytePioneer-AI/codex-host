import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  CODEXHOST_DELEGATION_SKILL,
  DELEGATION_SKILL_NAME,
  installDelegationSkills,
  managedDelegationSkillReference,
} from "../src/delegation-skill.js";

async function home(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "codexhost-skill-test-"));
}

function paths(root: string): string[] {
  return [
    path.join(root, ".agents", "skills", "codexhost-delegation", "SKILL.md"),
    path.join(root, ".claude", "skills", "codexhost-delegation", "SKILL.md"),
  ];
}

describe("delegation Skill installation", () => {
  it("atomically installs identical managed copies", async () => {
    const root = await home();
    const results = await installDelegationSkills({ homeDirectory: root });
    expect(results.map((result) => result.status)).toEqual(["installed", "installed"]);
    const [agents, claude] = await Promise.all(paths(root).map((file) => readFile(file, "utf8")));
    expect(agents).toBe(CODEXHOST_DELEGATION_SKILL);
    expect(claude).toBe(agents);
  });

  it("does not rewrite copies already at the current version", async () => {
    const root = await home();
    await installDelegationSkills({ homeDirectory: root });
    const file = paths(root)[0];
    if (!file) throw new Error("Missing Skill destination");
    const before = await stat(file);
    const results = await installDelegationSkills({ homeDirectory: root });
    const after = await stat(file);
    expect(results.map((result) => result.status)).toEqual(["current", "current"]);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("updates copies whose digest matches a previous managed version", async () => {
    const root = await home();
    const previous = "---\nname: codexhost-delegation\nversion: 0\n---\nold\n";
    const destinations = paths(root);
    for (const destination of destinations) {
      await import("node:fs/promises").then(({ mkdir }) =>
        mkdir(path.dirname(destination), { recursive: true }),
      );
      await writeFile(destination, previous, "utf8");
    }
    const { createHash } = await import("node:crypto");
    const results = await installDelegationSkills({
      homeDirectory: root,
      previousManagedDigests: [createHash("sha256").update(previous).digest("hex")],
    });
    expect(results.map((result) => result.status)).toEqual(["updated", "updated"]);
    await expect(readFile(destinations[0] ?? "", "utf8")).resolves.toBe(CODEXHOST_DELEGATION_SKILL);
  });

  it.each([
    ["v17 Skill before the pending-question relay guidance", "codexhost-delegation-v17.md"],
    [
      "v16 Skill before default delegate watch and watch-all guidance",
      "codexhost-delegation-v16.md",
    ],
    ["v15 Skill with broad delegation triggers", "codexhost-delegation-v15.md"],
    ["upstream v14 Skill with split CLI help", "codexhost-delegation-v14.md"],
    ["fork v13 Skill with question instructions", "codexhost-delegation-fork-v13.md"],
    ["v4 Skill shipped in v0.4.0-v0.6.0", "codexhost-delegation-v4.md"],
    ["v8 Skill that ran codexhost from PATH", "codexhost-delegation-v8.md"],
    ["v9 Skill without child-session name guidance", "codexhost-delegation-v9.md"],
    ["v10 Skill without external-client credentials", "codexhost-delegation-v10.md"],
  ])("updates the %s", async (_name, fixture) => {
    const root = await home();
    const shipped = await readFile(new URL(`./fixtures/${fixture}`, import.meta.url), "utf8");
    const destinations = paths(root);
    for (const destination of destinations) {
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, shipped, "utf8");
    }
    const results = await installDelegationSkills({ homeDirectory: root });
    expect(results.map((result) => result.status)).toEqual(["updated", "updated"]);
    for (const destination of destinations) {
      await expect(readFile(destination, "utf8")).resolves.toBe(CODEXHOST_DELEGATION_SKILL);
    }
  });

  it("preserves a user-modified copy while independently installing the other destination", async () => {
    const root = await home();
    const [agents] = paths(root);
    if (!agents) throw new Error("Missing Agent Skill destination");
    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(path.dirname(agents), { recursive: true }),
    );
    const edited =
      (await readFile(new URL("./fixtures/codexhost-delegation-v14.md", import.meta.url), "utf8")) +
      "\nUser instructions\n";
    await writeFile(agents, edited, "utf8");
    const results = await installDelegationSkills({ homeDirectory: root });
    expect(results.map((result) => result.status)).toEqual(["conflict", "installed"]);
    await expect(readFile(agents, "utf8")).resolves.toBe(edited);
  });

  it("briefly explains external integration and credentials without replacing Host access", () => {
    expect(CODEXHOST_DELEGATION_SKILL).toContain("suggest the external CLI, HTTP or MCP");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("~/.codexhost/cli-credentials.json");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("same-user CLI calls read them automatically");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("Authorization: Bearer <token>");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("codexhost client add <name>");
    expect(CODEXHOST_DELEGATION_SKILL).toContain(
      "Host-started sessions keep their injected credentials",
    );
  });

  it("uses existing Threads directly and keeps viewing requests read-only", () => {
    expect(CODEXHOST_DELEGATION_SKILL).toContain("For a new delegation, create an independent");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("operate on that Thread directly");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("is ambiguous, ask the user to identify it");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("session read-only");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("short task name that tells it apart");
  });

  it("scopes delegation requests to CodexHost and points execution to the authoritative help", () => {
    expect(CODEXHOST_DELEGATION_SKILL).toContain("version: 21");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("codexhost schedule --help");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("Use in a CodexHost-managed session");
    expect(CODEXHOST_DELEGATION_SKILL).toContain(
      "when the user explicitly requests\n  delegation or Thread operations through the codexhost CLI bridge",
    );
    expect(CODEXHOST_DELEGATION_SKILL).toContain("tasks to other coding agents (including @agent)");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("content, progress, or results");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("Not for recapping the current conversation");
    expect(CODEXHOST_DELEGATION_SKILL).toContain('"$CODEXHOST_CLI_PATH" delegate --help');
    expect(CODEXHOST_DELEGATION_SKILL).toContain("& $env:CODEXHOST_CLI_PATH delegate --help");
    expect(CODEXHOST_DELEGATION_SKILL).toContain('"%CODEXHOST_CLI_PATH%" delegate --help');
    expect(CODEXHOST_DELEGATION_SKILL).toContain("If CODEXHOST_CLI_PATH is unset, try");
    expect(CODEXHOST_DELEGATION_SKILL).not.toContain("CODEXHOST_CLI_NODE_PATH");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("send a follow-up");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("cancel,");
    expect(CODEXHOST_DELEGATION_SKILL).not.toContain("--timeout-ms");
  });

  it("teaches the pending-Question read, answer, and re-watch workflow", () => {
    expect(CODEXHOST_DELEGATION_SKILL).toContain("answer a pending question");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("stops or needs input");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("follow the answer command's help");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("do not ask the user the same Question again");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("past that Question");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("After answering, read or watch again");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("additional authorization belong to");
    expect(CODEXHOST_DELEGATION_SKILL).not.toContain("--answers-file");
    expect(CODEXHOST_DELEGATION_SKILL).not.toContain("pendingQuestions");
  });

  it("teaches default watch on managed delegate start and --watch false with thread watch-all", () => {
    expect(CODEXHOST_DELEGATION_SKILL).toContain(
      "In a CodexHost-managed session, `codexhost delegate start` already enables\nthread watch by default",
    );
    expect(CODEXHOST_DELEGATION_SKILL).toContain("no need to pass `--watch true`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("when `watch.state` is `watching`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("`alreadyTerminal` or `alreadyNeedsInput`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("is `notRegistered`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("bounded `thread wait`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("pass `--watch false` on each `delegate start`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("`codexhost thread watch-all <T1> <T2>...`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain(
      "failure, pending input, or cancellation still wakes you immediately",
    );
  });

  it("teaches group create and lifecycle CLI commands for multi-agent Group Chats", () => {
    expect(CODEXHOST_DELEGATION_SKILL).toContain("`codexhost group create`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("`group ack`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("`group delete --archive-threads`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("`codexhost group --help`");
    expect(CODEXHOST_DELEGATION_SKILL).toContain("`codexhost group create --help`");
  });

  it("resolves the managed Skill reference from environment HOME", async () => {
    const root = await home();
    await expect(
      managedDelegationSkillReference({ environment: { HOME: root } }),
    ).resolves.toBeNull();
    await installDelegationSkills({ environment: { HOME: root } });
    await expect(managedDelegationSkillReference({ environment: { HOME: root } })).resolves.toEqual(
      {
        name: DELEGATION_SKILL_NAME,
        path: paths(root)[0],
      },
    );
  });
});
