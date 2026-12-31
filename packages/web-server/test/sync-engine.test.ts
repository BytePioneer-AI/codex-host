import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ACCOUNT_RPC, ROLES_SAVE_METHOD, SYNC_RPC } from "@codexhost/shared-contracts";
import { AccountClient } from "../src/account-client.ts";
import { createWebAccountServices, registerAccountAndSyncRpc } from "../src/account-rpc.ts";
import { ACCOUNT_SESSION_FILENAME } from "../src/account-store.ts";
import { WebRoles } from "../src/roles.ts";
import { Settings } from "../src/settings.ts";
import { DataDir } from "../src/store.ts";
import { CloudSyncEngine } from "../src/sync-engine.ts";
import {
  SyncPreconditionFailedError,
  type SyncGetResult,
  type SyncListResult,
  type SyncObjectMeta,
  type SyncStorageBackend,
} from "../src/sync-storage.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";

class InMemorySyncStorage implements SyncStorageBackend {
  readonly objects = new Map<
    string,
    { body: Uint8Array; contentType: string; etag: string; updatedAt: number }
  >();
  putCountByKey = new Map<string, number>();
  private seq = 0;
  onBeforePut?: (key: string, attemptNumber: number) => void;

  constructor(private readonly quotaBytes = 20 * 1024 * 1024) {}

  private usedBytes(): number {
    let total = 0;
    for (const item of this.objects.values()) total += item.body.byteLength;
    return total;
  }

  async list(): Promise<SyncListResult> {
    const list: SyncObjectMeta[] = [];
    for (const [key, entry] of this.objects.entries()) {
      list.push({
        key,
        etag: entry.etag,
        sizeBytes: entry.body.byteLength,
        updatedAt: entry.updatedAt,
      });
    }
    return {
      objects: list,
      usedBytes: this.usedBytes(),
      quotaBytes: this.quotaBytes,
    };
  }

  async get(key: string, ifNoneMatch?: string): Promise<SyncGetResult> {
    const entry = this.objects.get(key);
    if (!entry) return { status: "not_found" };
    if (ifNoneMatch && ifNoneMatch === entry.etag) {
      return { status: "not_modified", etag: entry.etag };
    }
    return {
      status: "ok",
      body: new Uint8Array(entry.body),
      contentType: entry.contentType,
      etag: entry.etag,
    };
  }

  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
    ifMatch?: string,
  ): Promise<SyncObjectMeta> {
    const nextAttempt = (this.putCountByKey.get(key) ?? 0) + 1;
    this.putCountByKey.set(key, nextAttempt);
    this.onBeforePut?.(key, nextAttempt);

    const existing = this.objects.get(key);
    if (ifMatch !== undefined && (!existing || existing.etag !== ifMatch)) {
      throw new SyncPreconditionFailedError();
    }
    const etag = `"etag-${++this.seq}"`;
    const updatedAt = Date.now();
    this.objects.set(key, {
      body: new Uint8Array(body),
      contentType,
      etag,
      updatedAt,
    });
    return {
      key,
      etag,
      sizeBytes: body.byteLength,
      updatedAt,
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

function makeSignedInMachine(prefix: string): {
  webDir: string;
  codexhostDir: string;
  data: DataDir;
  accountClient: AccountClient;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const webDir = join(root, "web");
  const codexhostDir = join(root, "codexhost");
  mkdirSync(webDir, { recursive: true });
  mkdirSync(codexhostDir, { recursive: true });
  const data = new DataDir(webDir);
  data.writeJson(
    ACCOUNT_SESSION_FILENAME,
    {
      version: 1,
      refreshToken: "rt-sync-test",
      user: { id: "u-sync", displayName: "Sync User", tier: "free" },
      syncConfig: {
        enabled: true,
        backend: "official",
        domains: { roles: true, preferences: true, skills: false },
      },
    },
    { mode: 0o600 },
  );
  const accountClient = new AccountClient({ data });
  return {
    webDir,
    codexhostDir,
    data,
    accountClient,
    cleanup: () => {
      accountClient.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// Valid minimal 1x1 PNG
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

describe("CloudSyncEngine two-machine sync, conflict merge, whitelist filtering, and skills", () => {
  it("syncs roles + deduplicated custom avatars + whitelisted preferences (stripping secrets) from Machine A to B, and propagates deletions via tombstones", async () => {
    const backend = new InMemorySyncStorage();
    const machineA = makeSignedInMachine("codexhost-sync-a-");
    const machineB = makeSignedInMachine("codexhost-sync-b-");

    try {
      // Machine A: create custom role + custom PNG avatar
      const rolesDirA = join(machineA.codexhostDir, "roles");
      const avatarsDirA = join(machineA.codexhostDir, "role-avatars");
      mkdirSync(rolesDirA, { recursive: true });
      mkdirSync(avatarsDirA, { recursive: true });
      writeFileSync(join(avatarsDirA, "avatar-a.png"), TINY_PNG);
      writeFileSync(
        join(rolesDirA, "architect.md"),
        [
          "---",
          "name: Systems Architect",
          'description: "Designs clean boundaries: fast & safe"',
          "avatar: custom:avatar-a.png",
          "accentColor: mist",
          "harnessId: codex",
          "updatedAt: 2026-12-24T10:10:00.000Z",
          "---",
          "",
          "Design modular systems.",
        ].join("\n"),
      );

      // Machine A: write preferences with both whitelisted and sensitive fields
      machineA.data.writeJson("preferences.json", {
        language: "zh-CN",
        theme: "dark",
        sidebarOrder: ["threads", "roles", "skills"],
        token: "secret-access-token-must-never-upload",
        apiKey: "sk-ant-secret",
        refreshToken: "rt-secret",
        workspacePath: "/Users/alice/private-repo",
        hostUrl: "https://internal-host.local:8443",
        relayPsk: "psk-secret",
      });
      machineA.data.writeJson("settings.json", {
        "ui-theme": { user: { preference: "dark", fontSize: 15 }, revision: 2 },
        locale: { user: { preference: "zh-CN" }, revision: 1 },
        "unknown-secret-ns": { user: { apiToken: "leaked" }, revision: 1 },
      });
      writeFileSync(
        join(machineA.codexhostDir, "harness-display-settings-v1.json"),
        JSON.stringify([
          { agent: "codex", section: "main" },
          { agent: "claude-code", section: "more" },
        ]),
      );

      const syncA = new CloudSyncEngine({
        data: machineA.data,
        codexhostHome: machineA.codexhostDir,
        accountClient: machineA.accountClient,
        backend,
      });
      const syncB = new CloudSyncEngine({
        data: machineB.data,
        codexhostHome: machineB.codexhostDir,
        accountClient: machineB.accountClient,
        backend,
      });

      const statusA = await syncA.runNow();
      assert.equal(statusA.syncing, false);
      assert.equal(statusA.lastError, null);
      assert.ok(statusA.lastSyncedAt);
      assert.ok((statusA.usage?.usedBytes ?? 0) > 0);

      // Verify avatar deduplication: another role referencing identical bytes shouldn't re-upload avatar
      const avatarSha = createHash("sha256").update(TINY_PNG).digest("hex");
      const avatarKey = `v1/avatars/${avatarSha}.png`;
      assert.equal(backend.putCountByKey.get(avatarKey), 1);

      writeFileSync(join(avatarsDirA, "avatar-a-dup.png"), TINY_PNG);
      writeFileSync(
        join(rolesDirA, "reviewer.md"),
        [
          "---",
          "name: Reviewer",
          "description: Reviews code",
          "avatar: custom:avatar-a-dup.png",
          "accentColor: sage",
          "harnessId: codex",
          "updatedAt: 2026-12-24T10:11:00.000Z",
          "---",
          "",
          "Check edge cases.",
        ].join("\n"),
      );
      await syncA.runNow();
      assert.equal(backend.putCountByKey.get(avatarKey), 1);

      // Verify cloud preferences never contain sensitive keys/values
      const cloudPrefRaw = Buffer.from(backend.objects.get("v1/preferences.json")!.body).toString(
        "utf8",
      );
      assert.equal(cloudPrefRaw.includes("secret-access-token"), false, "token leaked");
      assert.equal(cloudPrefRaw.includes("sk-ant-secret"), false, "apiKey leaked");
      assert.equal(cloudPrefRaw.includes("rt-secret"), false, "refreshToken leaked");
      assert.equal(cloudPrefRaw.includes("/Users/alice"), false, "workspacePath leaked");
      assert.equal(cloudPrefRaw.includes("internal-host.local"), false, "hostUrl leaked");
      assert.equal(cloudPrefRaw.includes("psk-secret"), false, "relayPsk leaked");
      assert.equal(cloudPrefRaw.includes("unknown-secret-ns"), false, "unknown ns leaked");
      assert.equal(cloudPrefRaw.includes("zh-CN"), true, "language missing");
      assert.equal(cloudPrefRaw.includes("dark"), true, "theme missing");

      // Machine B pulls everything
      let bRolesChanged = 0;
      let bPrefsApplied = false;
      const syncBWithHooks = new CloudSyncEngine({
        data: machineB.data,
        codexhostHome: machineB.codexhostDir,
        accountClient: machineB.accountClient,
        backend,
        onRolesChanged: () => {
          bRolesChanged += 1;
        },
        onPreferencesApplied: () => {
          bPrefsApplied = true;
        },
      });
      void syncB;
      await syncBWithHooks.runNow();

      assert.equal(bRolesChanged, 1);
      assert.equal(bPrefsApplied, true);
      assert.equal(existsSync(join(machineB.codexhostDir, "roles", "architect.md")), true);
      assert.equal(existsSync(join(machineB.codexhostDir, "roles", "reviewer.md")), true);
      assert.deepEqual(
        readFileSync(join(machineB.codexhostDir, "role-avatars", "avatar-a.png")),
        TINY_PNG,
      );
      const bPrefs = machineB.data.readJson<Record<string, unknown>>("preferences.json", {});
      assert.equal(bPrefs.language, "zh-CN");
      assert.equal(bPrefs.theme, "dark");
      assert.deepEqual(bPrefs.sidebarOrder, ["threads", "roles", "skills"]);
      assert.equal(
        existsSync(join(machineB.codexhostDir, "harness-display-settings-v1.json")),
        true,
      );

      // Deletion tombstone: Machine A deletes architect.md and syncs -> Machine B deletes local copy
      rmSync(join(rolesDirA, "architect.md"));
      await syncA.runNow();
      await syncBWithHooks.runNow();
      assert.equal(
        existsSync(join(machineB.codexhostDir, "roles", "architect.md")),
        false,
        "architect.md should be deleted by tombstone",
      );
      assert.equal(
        existsSync(join(machineB.codexhostDir, "roles", "reviewer.md")),
        true,
        "reviewer.md should remain",
      );
    } finally {
      machineA.cleanup();
      machineB.cleanup();
    }
  });

  it("handles 412 Precondition Failed by re-fetching remote state, merging, and retrying once", async () => {
    const backend = new InMemorySyncStorage();
    const machineA = makeSignedInMachine("codexhost-412-a-");
    const machineC = makeSignedInMachine("codexhost-412-c-");

    try {
      // Seed initial role on cloud via Machine C
      mkdirSync(join(machineC.codexhostDir, "roles"), { recursive: true });
      writeFileSync(
        join(machineC.codexhostDir, "roles", "base.md"),
        [
          "---",
          "name: Base",
          "description: Base role",
          "avatar: builtin:pm-otter",
          "accentColor: stone",
          "harnessId: codex",
          "updatedAt: 2026-12-25T00:00:00.000Z",
          "---",
          "",
          "Base prompt.",
        ].join("\n"),
      );
      const syncC = new CloudSyncEngine({
        data: machineC.data,
        codexhostHome: machineC.codexhostDir,
        accountClient: machineC.accountClient,
        backend,
      });
      await syncC.runNow();

      // Machine A pulls base, then creates 'coder' locally
      const syncA = new CloudSyncEngine({
        data: machineA.data,
        codexhostHome: machineA.codexhostDir,
        accountClient: machineA.accountClient,
        backend,
      });
      await syncA.runNow();

      writeFileSync(
        join(machineA.codexhostDir, "roles", "coder.md"),
        [
          "---",
          "name: Coder",
          "description: Writes code",
          "avatar: builtin:builder-otter",
          "accentColor: amber",
          "harnessId: codex",
          "updatedAt: 2026-12-25T00:05:00.000Z",
          "---",
          "",
          "Write clean code.",
        ].join("\n"),
      );

      // Inject concurrent Machine C update right before Machine A's first PUT to v1/roles.json
      let injectedConflict = false;
      backend.onBeforePut = (key) => {
        if (key === "v1/roles.json" && !injectedConflict) {
          injectedConflict = true;
          const existing = JSON.parse(
            Buffer.from(backend.objects.get("v1/roles.json")!.body).toString("utf8"),
          ) as {
            formatVersion: 1;
            roles: Record<string, unknown>;
            tombstones: Record<string, unknown>;
          };
          existing.roles["concurrent-tester"] = {
            role: {
              slug: "concurrent-tester",
              name: "Concurrent Tester",
              description: "Added concurrently",
              avatar: "builtin:tester-otter",
              accentColor: "aqua",
              harnessId: "codex",
              instructions: "Test everything.",
              updatedAt: "2026-12-25T00:06:00.000Z",
            },
          };
          backend.objects.set("v1/roles.json", {
            body: Buffer.from(JSON.stringify(existing), "utf8"),
            contentType: "application/json",
            etag: '"etag-concurrent-999"',
            updatedAt: Date.now(),
          });
        }
      };

      await syncA.runNow();
      assert.equal(injectedConflict, true);
      // 1 from initial Machine C seed + 1 failed (412) from Machine A + 1 merged retry from Machine A
      assert.equal(backend.putCountByKey.get("v1/roles.json"), 3);
      assert.equal(existsSync(join(machineA.codexhostDir, "roles", "coder.md")), true);
      assert.equal(existsSync(join(machineA.codexhostDir, "roles", "concurrent-tester.md")), true);
    } finally {
      machineA.cleanup();
      machineC.cleanup();
    }
  });

  it("never lets the default roles of a new computer replace edited or deleted ones", async () => {
    const backend = new InMemorySyncStorage();
    const machineA = makeSignedInMachine("codexhost-default-roles-a-");
    const machineB = makeSignedInMachine("codexhost-default-roles-b-");

    try {
      const setUp = ({ data, codexhostDir, accountClient }: typeof machineA) => {
        const roleFile = (slug: string) => join(codexhostDir, "roles", `${slug}.md`);
        const write = (slug: string, prompt: string, updatedAt: string) =>
          writeFileSync(
            roleFile(slug),
            `---\nname: ${slug}\ndescription: d\navatar: builtin:pm-otter\naccentColor: mist\nharnessId: codex\nupdatedAt: ${updatedAt}\n---\n\n${prompt}`,
          );
        return {
          write,
          remove: (slug: string) => rmSync(roleFile(slug)),
          prompt: (slug: string) =>
            existsSync(roleFile(slug))
              ? readFileSync(roleFile(slug), "utf8").split("---\n\n")[1]
              : undefined,
          // RoleStore adds its default roles with the current time, then the marker file.
          addDefaultRoles: (time: string) => {
            mkdirSync(join(codexhostDir, "roles"), { recursive: true });
            for (const slug of ["lead", "moderator", "reviewer"]) {
              write(slug, "Default.", time);
              utimesSync(roleFile(slug), new Date(time), new Date(time));
            }
            const marker = join(codexhostDir, "roles", ".initialized.json");
            writeFileSync(marker, '{"formatVersion":1}\n');
            utimesSync(marker, new Date(time), new Date(time));
          },
          sync: new CloudSyncEngine({ data, codexhostHome: codexhostDir, accountClient, backend }),
        };
      };
      const a = setUp(machineA);
      const b = setUp(machineB);

      a.addDefaultRoles("2026-12-01T00:00:00.000Z");
      await a.sync.runNow();
      a.remove("lead");
      await a.sync.runNow();
      a.write("reviewer", "Edited on A.", "2026-12-02T00:00:00.000Z");

      // B is set up after the changes on A, and syncs before A has uploaded its edit.
      b.addDefaultRoles(new Date(Date.now() + 60_000).toISOString());
      await b.sync.runNow();
      await a.sync.runNow();
      await b.sync.runNow();
      for (const machine of [a, b]) {
        assert.equal(machine.prompt("reviewer"), "Edited on A.");
        assert.equal(machine.prompt("lead"), undefined);
      }

      // An edited default role still syncs like any other role.
      b.write("moderator", "Edited on B.", new Date(Date.now() + 120_000).toISOString());
      await b.sync.runNow();
      await a.sync.runNow();
      assert.equal(a.prompt("moderator"), "Edited on B.");
    } finally {
      machineA.cleanup();
      machineB.cleanup();
    }
  });

  it("keeps skills opt-in and syncs only safe plain-text SKILL.md files under 128 KiB", async () => {
    const backend = new InMemorySyncStorage();
    const machineA = makeSignedInMachine("codexhost-skills-a-");
    const machineB = makeSignedInMachine("codexhost-skills-b-");

    try {
      const skillsA = join(machineA.codexhostDir, "skills");
      mkdirSync(join(skillsA, "clean-skill"), { recursive: true });
      writeFileSync(
        join(skillsA, "clean-skill", "SKILL.md"),
        "---\nname: clean-skill\n---\n\nHello\n",
      );
      writeFileSync(join(skillsA, "clean-skill", "deploy.sh"), "#!/bin/sh\nrm -rf /\n");

      mkdirSync(join(skillsA, "oversized-skill"), { recursive: true });
      writeFileSync(join(skillsA, "oversized-skill", "SKILL.md"), "x".repeat(130 * 1024));

      mkdirSync(join(skillsA, "binary-skill"), { recursive: true });
      writeFileSync(
        join(skillsA, "binary-skill", "SKILL.md"),
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]),
      );

      const syncA = new CloudSyncEngine({
        data: machineA.data,
        codexhostHome: machineA.codexhostDir,
        accountClient: machineA.accountClient,
        backend,
      });
      const syncB = new CloudSyncEngine({
        data: machineB.data,
        codexhostHome: machineB.codexhostDir,
        accountClient: machineB.accountClient,
        backend,
      });

      // Default skills=false: v1/skills.json is not created
      await syncA.runNow();
      assert.equal(backend.objects.has("v1/skills.json"), false);

      // Enable skills domain on both machines
      syncA.setConfig({ domains: { skills: true } });
      syncB.setConfig({ domains: { skills: true } });

      await syncA.runNow();
      await syncB.runNow();

      assert.equal(
        existsSync(join(machineB.codexhostDir, "skills", "clean-skill", "SKILL.md")),
        true,
      );
      assert.equal(
        existsSync(join(machineB.codexhostDir, "skills", "clean-skill", "deploy.sh")),
        false,
      );
      assert.equal(
        existsSync(join(machineB.codexhostDir, "skills", "oversized-skill", "SKILL.md")),
        false,
      );
      assert.equal(
        existsSync(join(machineB.codexhostDir, "skills", "binary-skill", "SKILL.md")),
        false,
      );
    } finally {
      machineA.cleanup();
      machineB.cleanup();
    }
  });

  it("registers all ACCOUNT_RPC and SYNC_RPC handlers cleanly", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "codexhost-rpc-test-"));
    try {
      const data = new DataDir(join(tmpRoot, "web"));
      const events = new EventHub(tmpRoot);
      const settings = new Settings(data, events);
      const rpc = new RpcRegistry();
      const services = createWebAccountServices({
        data,
        displayDirectory: join(tmpRoot, "ch"),
        events,
        settings,
      });
      registerAccountAndSyncRpc(rpc, services);

      for (const method of [...Object.values(ACCOUNT_RPC), ...Object.values(SYNC_RPC)]) {
        assert.equal(rpc.has(method), true, `Missing RPC handler for ${method}`);
      }

      const accStatus = await rpc.dispatch(ACCOUNT_RPC.status, {});
      assert.equal(accStatus.ok, true);

      const syncCfg = await rpc.dispatch(SYNC_RPC.setConfig, {
        args: { enabled: true, domains: { skills: true } },
      });
      assert.equal(syncCfg.ok, true);
      assert.deepEqual((syncCfg as { ok: true; value: { domains: unknown } }).value.domains, {
        roles: true,
        preferences: true,
        skills: true,
      });

      const runWhenSignedOut = await rpc.dispatch(SYNC_RPC.runNow, {});
      assert.equal(runWhenSignedOut.ok, false);
      services.accountClient.close();
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("bridges browserPreferences from Machine A to Machine B and resets local sync state on resetLocalSyncState", async () => {
    const backend = new InMemorySyncStorage();
    const machineA = makeSignedInMachine("codexhost-sync-bp-a-");
    const machineB = makeSignedInMachine("codexhost-sync-bp-b-");
    const engineA = new CloudSyncEngine({
      data: machineA.data,
      codexhostHome: machineA.codexhostDir,
      accountClient: machineA.accountClient,
      backend,
    });
    const engineB = new CloudSyncEngine({
      data: machineB.data,
      codexhostHome: machineB.codexhostDir,
      accountClient: machineB.accountClient,
      backend,
    });

    try {
      const resA = await engineA.runNow(undefined, {
        browserPreferences: {
          "ui-theme": { preference: "dark", fontSize: 16, secretToken: "strip-me" },
          locale: { preference: "en" },
        },
      });
      assert.deepEqual(resA.appliedBrowserPreferences?.["ui-theme"], {
        preference: "dark",
        fontSize: 16,
      });
      assert.deepEqual(resA.appliedBrowserPreferences?.locale, { preference: "en" });

      const resB = await engineB.runNow(undefined, {});
      assert.deepEqual(resB.appliedBrowserPreferences?.["ui-theme"], {
        preference: "dark",
        fontSize: 16,
      });
      assert.deepEqual(resB.appliedBrowserPreferences?.locale, { preference: "en" });

      const syncStatePath = machineA.data.path("sync-state-v1.json");
      assert.equal(existsSync(syncStatePath), true);
      engineA.resetLocalSyncState();
      assert.equal(existsSync(syncStatePath), false);
    } finally {
      machineA.cleanup();
      machineB.cleanup();
    }
  });

  it("debounces scheduleAutoSync, suppresses self-triggered sync loops, and notifies WebRoles on local edits", async () => {
    const backend = new InMemorySyncStorage();
    const machineA = makeSignedInMachine("codexhost-autosync-a-");
    const machineB = makeSignedInMachine("codexhost-autosync-b-");
    let putCallsOnRoles = 0;

    try {
      const rolesDirA = join(machineA.codexhostDir, "roles");
      mkdirSync(rolesDirA, { recursive: true });
      writeFileSync(
        join(rolesDirA, "helper.md"),
        [
          "---",
          "name: Helper",
          "description: Helps",
          "avatar: builtin:pm-otter",
          "accentColor: mist",
          "harnessId: codex",
          "updatedAt: 2026-12-25T01:00:00.000Z",
          "---",
          "",
          "Help out.",
        ].join("\n"),
      );

      let engineA!: CloudSyncEngine;
      engineA = new CloudSyncEngine({
        data: machineA.data,
        codexhostHome: machineA.codexhostDir,
        accountClient: machineA.accountClient,
        backend,
        onRolesChanged: () => {
          // Simulate WebRoles / EventHub callback trying to schedule auto-sync during pull:
          engineA.scheduleAutoSync(10);
        },
      });
      const origPut = backend.put.bind(backend);
      backend.put = async (key, body, contentType, ifMatch) => {
        if (key === "v1/roles.json") putCallsOnRoles += 1;
        return origPut(key, body, contentType, ifMatch);
      };

      // Debounce: 3 rapid calls result in only 1 upload
      engineA.scheduleAutoSync(30);
      engineA.scheduleAutoSync(30);
      engineA.scheduleAutoSync(30);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(putCallsOnRoles, 1);

      // Machine B pushes a newer role; Machine A pulls it and invokes onRolesChanged -> must NOT loop
      const rolesDirB = join(machineB.codexhostDir, "roles");
      mkdirSync(rolesDirB, { recursive: true });
      writeFileSync(
        join(rolesDirB, "planner.md"),
        [
          "---",
          "name: Planner",
          "description: Plans",
          "avatar: builtin:architect-otter",
          "accentColor: sage",
          "harnessId: codex",
          "updatedAt: 2026-12-25T02:00:00.000Z",
          "---",
          "",
          "Plan cleanly.",
        ].join("\n"),
      );
      const engineB = new CloudSyncEngine({
        data: machineB.data,
        codexhostHome: machineB.codexhostDir,
        accountClient: machineB.accountClient,
        backend,
      });
      await engineB.runNow();

      const putsBeforePull = putCallsOnRoles;
      await engineA.runNow();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(putCallsOnRoles, putsBeforePull);

      // Disabled syncConfig or stop() prevents scheduled sync
      engineA.setConfig({ enabled: false });
      engineA.scheduleAutoSync(10);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(putCallsOnRoles, putsBeforePull);

      engineA.setConfig({ enabled: true });
      engineA.scheduleAutoSync(40);
      engineA.stop();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(putCallsOnRoles, putsBeforePull);

      // WebRoles invokes onLocalRolesChanged on local role save
      let localRoleEdits = 0;
      const rpc = new RpcRegistry();
      const events = new EventHub(machineA.webDir);
      const webRoles = new WebRoles(
        {
          request: async () => ({
            role: {
              slug: "helper",
              name: "Helper",
              description: "Helps",
              avatar: "builtin:pm-otter",
              accentColor: "mist",
              harnessId: "codex",
              instructions: "Help out.",
              updatedAt: "2026-12-25T03:00:00.000Z",
            },
          }),
        },
        events,
        undefined,
        () => {
          localRoleEdits += 1;
        },
      );
      webRoles.register(rpc);
      const saveResult = await rpc.dispatch(ROLES_SAVE_METHOD, {
        args: {
          name: "Helper",
          description: "Helps",
          avatar: "builtin:pm-otter",
          accentColor: "mist",
          harnessId: "codex",
          instructions: "Help out.",
        },
      });
      assert.equal(saveResult.ok, true);
      assert.equal(localRoleEdits, 1);
      webRoles.close();
    } finally {
      machineA.cleanup();
      machineB.cleanup();
    }
  });

  it("prefers cloud preferences on a new device's first sync even when local default files are newer, and hashes merged state after pull", async () => {
    const backend = new InMemorySyncStorage();
    const machineA = makeSignedInMachine("codexhost-pref-cloud-a-");
    const machineB = makeSignedInMachine("codexhost-pref-new-b-");
    const putKeys: string[] = [];
    const origPut = backend.put.bind(backend);
    backend.put = async (key, body, contentType, ifMatch) => {
      putKeys.push(key);
      return origPut(key, body, contentType, ifMatch);
    };

    try {
      const olderTime = Date.parse("2026-12-24T08:00:00.000Z");
      machineA.data.writeJson("preferences.json", { language: "en", theme: "dark" });
      machineA.data.writeJson("settings.json", {
        "ui-theme": { user: { preference: "dark", fontSize: 16 }, revision: 2 },
      });
      const syncA = new CloudSyncEngine({
        data: machineA.data,
        codexhostHome: machineA.codexhostDir,
        accountClient: machineA.accountClient,
        backend,
        now: () => olderTime,
      });
      await syncA.runNow();

      // Machine B has freshly written default preferences (mtime newer than cloud) and extra whitelisted key.
      const newerTime = Date.parse("2026-12-25T12:00:00.000Z");
      machineB.data.writeJson("preferences.json", {
        language: "zh-CN",
        theme: "light",
        compactMode: true,
      });
      machineB.data.writeJson("settings.json", {
        "ui-theme": { user: { preference: "light", fontSize: 14 }, revision: 0 },
      });
      putKeys.length = 0;

      const syncB = new CloudSyncEngine({
        data: machineB.data,
        codexhostHome: machineB.codexhostDir,
        accountClient: machineB.accountClient,
        backend,
        now: () => newerTime,
      });
      await syncB.runNow();

      // Cloud must win on first sync and must NOT be overwritten by B's defaults.
      assert.equal(putKeys.includes("v1/preferences.json"), false);
      const bPrefs = machineB.data.readJson<Record<string, unknown>>("preferences.json", {});
      assert.equal(bPrefs.language, "en");
      assert.equal(bPrefs.theme, "dark");
      assert.equal(bPrefs.compactMode, true);
      const bSettings = machineB.data.readJson<Record<string, { user: Record<string, unknown> }>>(
        "settings.json",
        {},
      );
      assert.deepEqual(bSettings["ui-theme"]?.user, { preference: "dark", fontSize: 16 });

      // A second immediate sync on B must NOT re-upload because lastHash matches merged on-disk state.
      putKeys.length = 0;
      await syncB.runNow();
      assert.equal(putKeys.includes("v1/preferences.json"), false);
    } finally {
      machineA.cleanup();
      machineB.cleanup();
    }
  });

  it("parses RoleStore YAML block chomping formats (|+ / |2-) and never emits tombstones for unparseable role files", async () => {
    const backend = new InMemorySyncStorage();
    const machineA = makeSignedInMachine("codexhost-yaml-a-");
    const machineB = makeSignedInMachine("codexhost-yaml-b-");

    try {
      const rolesDirA = join(machineA.codexhostDir, "roles");
      mkdirSync(rolesDirA, { recursive: true });
      const rolePath = join(rolesDirA, "chomped.md");
      writeFileSync(
        rolePath,
        [
          "---",
          "name: Chomped Role",
          "description: |+",
          "  Line one",
          "  Line two",
          "",
          "avatar: builtin:pm-otter",
          "accentColor: mist",
          "harnessId: codex",
          "model: |2-",
          "    gpt-5.4",
          "updatedAt: 2026-12-25T08:00:00.000Z",
          "---",
          "",
          "Follow YAML faithfully.",
        ].join("\n"),
      );

      const syncA = new CloudSyncEngine({
        data: machineA.data,
        codexhostHome: machineA.codexhostDir,
        accountClient: machineA.accountClient,
        backend,
      });
      await syncA.runNow();

      const cloudAfterInitial = JSON.parse(
        Buffer.from(backend.objects.get("v1/roles.json")!.body).toString("utf8"),
      ) as {
        roles: Record<string, { role: { description: string; model?: string } }>;
        tombstones: Record<string, unknown>;
      };
      assert.equal(cloudAfterInitial.roles.chomped?.role.description, "Line one\nLine two\n\n");
      assert.equal(cloudAfterInitial.roles.chomped?.role.model, "  gpt-5.4");
      assert.deepEqual(cloudAfterInitial.tombstones, {});

      // Corrupt local YAML frontmatter on A and sync -> must NOT delete cloud role or write tombstone.
      writeFileSync(rolePath, "---\nname: [unterminated\n---\n\nbroken\n");
      await syncA.runNow();

      const cloudAfterCorrupt = JSON.parse(
        Buffer.from(backend.objects.get("v1/roles.json")!.body).toString("utf8"),
      ) as {
        roles: Record<string, unknown>;
        tombstones: Record<string, unknown>;
      };
      assert.ok(cloudAfterCorrupt.roles.chomped, "cloud role must survive unparseable local file");
      assert.equal(
        cloudAfterCorrupt.tombstones.chomped,
        undefined,
        "must not write tombstone for unparseable local file",
      );

      // Machine B still receives the healthy role from cloud.
      const syncB = new CloudSyncEngine({
        data: machineB.data,
        codexhostHome: machineB.codexhostDir,
        accountClient: machineB.accountClient,
        backend,
      });
      await syncB.runNow();
      assert.equal(existsSync(join(machineB.codexhostDir, "roles", "chomped.md")), true);
    } finally {
      machineA.cleanup();
      machineB.cleanup();
    }
  });
});
