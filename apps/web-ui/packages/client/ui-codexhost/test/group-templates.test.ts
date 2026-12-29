import { describe, expect, it, vi } from "vitest";
import {
  GROUP_MEMORY_BYTES_PER_KB,
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_MEMORY_MAX_KB,
  GROUP_MEMORY_MIN_BYTES,
  GROUP_MEMORY_MIN_KB,
} from "@codexhost/shared-contracts";
import type { GroupCreateSeed } from "../src/client/groups/group-create-seed.ts";
import {
  reconcileRoleDraftHarnesses,
  resolveDraftModelSubmit,
  resolveRoleDraftModelLabel,
  resolveRoleListState,
  resolveRoleSubmitModelFields,
  resolveRoleSubmitPermissionModeId,
  rolePermissionControlState,
  rolePermissionReady,
} from "../src/client/groups/group-editor-draft.ts";
import {
  openCreateModalFromRoom,
  openTemplateSaveFromRoom,
} from "../src/client/groups/group-room-template-actions.ts";

const inspectMock = vi.hoisted(() => vi.fn());
vi.mock("../src/client/groups/member-config-cache.ts", () => ({
  getRoomMemberConfigCache: () => ({ inspect: inspectMock }),
}));
import {
  applyMemberConfigToSeed,
  buildRoomCreateSeed,
  createTemplateDraftFromSeed,
  defaultTemplateMemoryLimitBytes,
  deleteGroupTemplate,
  loadGroupTemplates,
  memoryMaxBytesToKbInput,
  memoryMaxKbToBytes,
  normalizeTemplateMemoryMaxBytes,
  parseGroupTemplates,
  parseTemplateMemoryLimitInput,
  parseTemplateMemoryMaxKb,
  removeGroupTemplate,
  resolveTemplateMemoryLimit,
  resetGroupTemplatesCache,
  saveGroupTemplate,
  saveGroupTemplates,
  templateMemberFromDraft,
  templateMemberToDraft,
  templateToCreateSeed,
  upsertGroupTemplate,
  validateTemplateMemory,
  type GroupTemplate,
  type GroupTemplateInput,
} from "../src/client/groups/group-templates.ts";

function makeSeed(overrides: Partial<GroupCreateSeed> = {}): GroupCreateSeed {
  return {
    title: "Triage",
    defaultCwd: "/workspace/demo",
    leaderIndex: 0,
    lightweightMode: true,
    unmentionedPolicy: "last_speaker",
    allowAgentMentions: false,
    maxAgentHops: 7,
    members: [
      {
        displayName: "Lead",
        harnessId: "codex",
        roleSlug: "lead-role",
        roleSnapshot: { name: "Lead role" } as never,
        model: "gpt-5",
        thinkingOptionId: "high",
        permissionModeId: "full-access" as never,
      },
      {
        displayName: "Dev",
        harnessId: "claude-code",
        model: "claude-sonnet",
      },
    ],
    ...overrides,
  };
}

function makeInput(name = "Bug fix", overrides: Partial<GroupTemplateInput> = {}) {
  return createTemplateDraftFromSeed(
    name,
    makeSeed(),
    "Stage notes",
    8 * 1024,
  ) as GroupTemplateInput & {
    seed: { members: readonly unknown[] };
  };
}

function makeTemplate(overrides: Partial<GroupTemplate> = {}): GroupTemplate {
  const draft = makeInput();
  const [template] = upsertGroupTemplate([], draft);
  return { ...template!, ...overrides };
}

describe("group template parsing and persistence", () => {
  it("falls back to an empty list for malformed JSON and invalid structure", () => {
    expect(parseGroupTemplates("{not json")).toEqual([]);
    expect(parseGroupTemplates(null)).toEqual([]);
    expect(parseGroupTemplates(42)).toEqual([]);
    expect(parseGroupTemplates({ templates: "nope" })).toEqual([]);
    expect(parseGroupTemplates([])).toEqual([]);
  });

  it("keeps valid templates and drops malformed entries", () => {
    const valid = makeTemplate();
    const parsed = parseGroupTemplates(
      JSON.stringify([
        valid,
        { id: "bad", name: "Missing seed", seed: null, memory: "" },
        { id: "no-members", name: "Empty", seed: { members: [] }, memory: "" },
        { id: "x", name: "  ", seed: { members: [{ displayName: "A", harnessId: "codex" }] } },
      ]),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.id).toBe(valid.id);
    expect(parsed[0]!.seed.members[0]).toMatchObject({
      displayName: "Lead",
      harnessId: "codex",
      roleSlug: "lead-role",
      model: "gpt-5",
      thinkingOptionId: "high",
      permissionModeId: "full-access",
    });
    expect(parsed[0]!.memory).toBe("Stage notes");
    expect(parsed[0]!.memoryMaxBytes).toBe(8 * 1024);
  });

  it("degrades safely without localStorage and round-trips through storage", () => {
    expect(loadGroupTemplates()).toEqual([]);
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    try {
      const template = makeTemplate();
      expect(saveGroupTemplates([template])).toBe(true);
      resetGroupTemplatesCache();
      expect(loadGroupTemplates()).toEqual([template]);
      expect(saveGroupTemplates([])).toBe(true);
      resetGroupTemplatesCache();
      expect(loadGroupTemplates()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      resetGroupTemplatesCache();
    }
  });
});

describe("group template CRUD", () => {
  it("creates a template and updates a same-name template in place", () => {
    const created = upsertGroupTemplate([], makeInput("Review"));
    expect(created).toHaveLength(1);
    expect(created[0]!.id).toBeTruthy();
    expect(created[0]!.createdAt).toBe(created[0]!.updatedAt);

    const updated = upsertGroupTemplate(created, {
      ...makeInput("  Review "),
      memory: "Replaced memory",
    });
    expect(updated).toHaveLength(1);
    expect(updated[0]!.id).toBe(created[0]!.id);
    expect(updated[0]!.createdAt).toBe(created[0]!.createdAt);
    expect(updated[0]!.memory).toBe("Replaced memory");

    const second = upsertGroupTemplate(updated, makeInput("Release"));
    expect(second).toHaveLength(2);
    expect(second[1]!.name).toBe("Release");
    expect(second[1]!.id).not.toBe(created[0]!.id);
  });

  it("updates by explicit id even when renamed and ignores blank names", () => {
    const templates = upsertGroupTemplate([], makeInput("Flow"));
    const id = templates[0]!.id;
    const renamed = upsertGroupTemplate(templates, { ...makeInput("Flow v2"), id });
    expect(renamed).toHaveLength(1);
    expect(renamed[0]!.id).toBe(id);
    expect(renamed[0]!.name).toBe("Flow v2");
    expect(upsertGroupTemplate(renamed, makeInput("   "))).toHaveLength(1);
  });

  it("deletes by id", () => {
    const first = upsertGroupTemplate([], makeInput("One"));
    const two = upsertGroupTemplate(first, makeInput("Two"));
    const remaining = deleteGroupTemplate(two, first[0]!.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.name).toBe("Two");
    expect(deleteGroupTemplate(two, "missing")).toHaveLength(2);
  });
});

describe("template <-> create seed and draft mapping", () => {
  it("strips initialMemory/memoryMaxBytes from the template seed and stores memory separately", () => {
    const seed = makeSeed({ initialMemory: "ignored", memoryMaxBytes: 4096 });
    const draft = createTemplateDraftFromSeed(" Flow ", seed, "Initial notes", 16 * 1024);
    expect(draft.name).toBe("Flow");
    expect(draft.memory).toBe("Initial notes");
    expect(draft.memoryMaxBytes).toBe(16 * 1024);
    expect("initialMemory" in draft.seed).toBe(false);
    expect("memoryMaxBytes" in draft.seed).toBe(false);
  });

  it("expands a template back into a fresh create seed with members, policies and memory", () => {
    const template = makeTemplate();
    const seed = templateToCreateSeed(template);
    expect(seed.leaderIndex).toBe(0);
    expect(seed.lightweightMode).toBe(true);
    expect(seed.unmentionedPolicy).toBe("last_speaker");
    expect(seed.allowAgentMentions).toBe(false);
    expect(seed.maxAgentHops).toBe(7);
    expect(seed.defaultCwd).toBe("/workspace/demo");
    expect(seed.initialMemory).toBe("Stage notes");
    expect(seed.memoryMaxBytes).toBe(8 * 1024);
    expect(seed.members[0]).toMatchObject({
      displayName: "Lead",
      harnessId: "codex",
      roleSlug: "lead-role",
      model: "gpt-5",
      thinkingOptionId: "high",
      permissionModeId: "full-access",
    });
    expect(seed.members[1]).toMatchObject({
      displayName: "Dev",
      harnessId: "claude-code",
      model: "claude-sonnet",
    });
    expect("roleSlug" in seed.members[1]!).toBe(false);
  });

  it("maps template members to fresh draft rows and back", () => {
    const template = makeTemplate();
    const draft = templateMemberToDraft(template.seed.members[0]!, "draft-1", 0);
    expect(draft).toMatchObject({
      key: "draft-1",
      copyIndex: 0,
      kind: "role",
      roleSlug: "lead-role",
      harnessId: "codex",
      displayName: "Lead",
      defaultName: "Lead",
      model: "gpt-5",
      thinkingOptionId: "high",
      permissionModeId: "full-access",
      permissionTouched: true,
      worktree: false,
    });
    const roundTripped = templateMemberFromDraft(draft);
    expect(roundTripped).toMatchObject({
      displayName: "Lead",
      harnessId: "codex",
      roleSlug: "lead-role",
      permissionModeId: "full-access",
    });
    const harnessDraft = templateMemberToDraft(template.seed.members[1]!, "draft-2", 1);
    expect(harnessDraft.kind).toBe("harness");
    expect(templateMemberFromDraft(harnessDraft)).toMatchObject({
      displayName: "Dev",
      harnessId: "claude-code",
      model: "claude-sonnet",
    });
  });
});

describe("template memory bounds", () => {
  it("parses memory limit KB within supported bounds", () => {
    expect(parseTemplateMemoryMaxKb(String(GROUP_MEMORY_MIN_KB))).toBe(GROUP_MEMORY_MIN_KB);
    expect(parseTemplateMemoryMaxKb(String(GROUP_MEMORY_MAX_KB))).toBe(GROUP_MEMORY_MAX_KB);
    expect(parseTemplateMemoryMaxKb(" 8 ")).toBe(8);
    expect(parseTemplateMemoryMaxKb("")).toBeNull();
    expect(parseTemplateMemoryMaxKb("0")).toBeNull();
    expect(parseTemplateMemoryMaxKb("0.5")).toBeNull();
    expect(parseTemplateMemoryMaxKb("4.5")).toBe(4.5);
    expect(parseTemplateMemoryMaxKb("1.001")).toBe(1.001);
    expect(parseTemplateMemoryMaxKb("1.0001")).toBeNull();
    expect(parseTemplateMemoryMaxKb("abc")).toBeNull();
    expect(parseTemplateMemoryMaxKb(String(GROUP_MEMORY_MAX_KB + 1))).toBeNull();
    expect(parseTemplateMemoryMaxKb("256.001")).toBeNull();
  });

  it("converts between KB input and bytes", () => {
    expect(memoryMaxKbToBytes(8)).toBe(8 * GROUP_MEMORY_BYTES_PER_KB);
    expect(memoryMaxBytesToKbInput(undefined)).toBe("");
    expect(memoryMaxBytesToKbInput(8 * GROUP_MEMORY_BYTES_PER_KB)).toBe("8");
    expect(memoryMaxBytesToKbInput(1536)).toBe("1.5");
    expect(memoryMaxBytesToKbInput(1025)).toBe("1.001");
    expect(memoryMaxKbToBytes(1.5)).toBe(1536);
    expect(memoryMaxKbToBytes(1.001)).toBe(1025);
    expect(parseTemplateMemoryLimitInput("1.5")).toEqual({ valid: true, bytes: 1536 });
    expect(parseTemplateMemoryLimitInput("1.001")).toEqual({ valid: true, bytes: 1025 });
    expect(parseTemplateMemoryLimitInput(" ")).toEqual({ valid: true });
    expect(parseTemplateMemoryLimitInput("257")).toEqual({ valid: false });
    expect(normalizeTemplateMemoryMaxBytes(GROUP_MEMORY_MIN_BYTES)).toBe(GROUP_MEMORY_MIN_BYTES);
    expect(normalizeTemplateMemoryMaxBytes(GROUP_MEMORY_HARD_MAX_BYTES)).toBe(
      GROUP_MEMORY_HARD_MAX_BYTES,
    );
    expect(normalizeTemplateMemoryMaxBytes(GROUP_MEMORY_MIN_BYTES - 1)).toBeUndefined();
    expect(normalizeTemplateMemoryMaxBytes(GROUP_MEMORY_HARD_MAX_BYTES + 1)).toBeUndefined();
    expect(normalizeTemplateMemoryMaxBytes(Number.NaN)).toBeUndefined();
  });
});

describe("template validation and live member config", () => {
  it("keeps unlimited relay hops (0) and falls back on invalid hop values", () => {
    const unlimited = makeTemplate();
    const [updated] = upsertGroupTemplate([], {
      ...makeInput("Unlimited"),
      seed: { ...makeSeed({ maxAgentHops: 0 }) },
    });
    expect(updated!.seed.maxAgentHops).toBe(0);
    const parsed = parseGroupTemplates(
      JSON.stringify([{ ...unlimited, seed: { ...unlimited.seed, maxAgentHops: 0 } }]),
    );
    expect(parsed[0]!.seed.maxAgentHops).toBe(0);
    const bad = parseGroupTemplates(
      JSON.stringify([{ ...unlimited, seed: { ...unlimited.seed, maxAgentHops: -1 } }]),
    );
    expect(bad[0]!.seed.maxAgentHops).toBe(10);
  });

  it("rejects the whole template when any member entry is malformed", () => {
    const template = makeTemplate();
    const parsed = parseGroupTemplates(
      JSON.stringify([
        {
          ...template,
          seed: {
            ...template.seed,
            leaderIndex: 1,
            members: [{ displayName: "Bad" }, template.seed.members[0]],
          },
        },
      ]),
    );
    expect(parsed).toEqual([]);
  });

  it("validates shared memory UTF-8 bytes against the default or selected limit", () => {
    expect(defaultTemplateMemoryLimitBytes()).toBe(4096);
    expect(validateTemplateMemory("a".repeat(4096), undefined)).toBeNull();
    expect(validateTemplateMemory("a".repeat(4097), undefined)).toBe("tooLarge");
    expect(validateTemplateMemory("中".repeat(342), 1024)).toBe("tooLarge");
    expect(validateTemplateMemory("中".repeat(341), 1024)).toBeNull();
    expect(validateTemplateMemory("a".repeat(1536), 1536)).toBeNull();
  });

  it("saves explicit permissions only and re-enables auto permission otherwise", () => {
    const draft = templateMemberToDraft(
      { displayName: "Dev", harnessId: "codex", model: "gpt-5" },
      "draft-1",
      0,
    );
    expect(draft.permissionTouched).toBe(false);
    expect(templateMemberFromDraft(draft)).not.toHaveProperty("permissionModeId");
    const explicit = templateMemberToDraft(
      {
        displayName: "Dev",
        harnessId: "codex",
        permissionModeId: "full-access" as never,
      },
      "draft-2",
      0,
    );
    expect(explicit.permissionTouched).toBe(true);
    expect(templateMemberFromDraft(explicit)).toMatchObject({
      permissionModeId: "full-access",
    });
    const untouched = templateMemberFromDraft({
      ...explicit,
      permissionTouched: false,
    });
    expect(untouched).not.toHaveProperty("permissionModeId");

    // Explicitly choosing the default permission (touched=true, no id) must survive a round trip.
    const explicitDefault = templateMemberToDraft(
      { displayName: "Dev", harnessId: "codex", permissionTouched: true },
      "draft-3",
      0,
    );
    expect(explicitDefault.permissionTouched).toBe(true);
    expect(explicitDefault.permissionModeId).toBeUndefined();
    const savedDefault = templateMemberFromDraft(explicitDefault);
    expect(savedDefault).toMatchObject({ permissionTouched: true });
    expect(savedDefault).not.toHaveProperty("permissionModeId");
    const reloadedDefault = templateMemberToDraft(savedDefault, "draft-4", 0);
    expect(reloadedDefault.permissionTouched).toBe(true);
    expect(reloadedDefault.permissionModeId).toBeUndefined();
  });

  it("keeps model and thinking overrides for Role members", () => {
    const draft = templateMemberToDraft(
      {
        displayName: "Lead",
        harnessId: "codex",
        roleSlug: "lead-role",
        model: "gpt-5",
        thinkingOptionId: "high",
      },
      "draft-role",
      0,
    );
    expect(draft).toMatchObject({
      kind: "role",
      roleSlug: "lead-role",
      model: "gpt-5",
      thinkingOptionId: "high",
    });
    const saved = templateMemberFromDraft(draft);
    expect(saved).toMatchObject({
      roleSlug: "lead-role",
      model: "gpt-5",
      thinkingOptionId: "high",
    });
    const room = {
      roomId: "r-role",
      title: "Room",
      defaultCwd: "/w",
      members: [
        {
          memberId: "m1",
          threadId: "t1",
          handle: "m1",
          displayName: "Lead",
          harnessId: "codex",
          roleSlug: "lead-role",
          status: "active",
        },
      ],
    } as never;
    const seed = buildRoomCreateSeed(room, {
      memberConfig: {
        m1: { harnessId: "codex", model: "gpt-5", thinkingOptionId: "high" },
      },
    });
    expect(seed.members[0]).toMatchObject({
      roleSlug: "lead-role",
      model: "gpt-5",
      thinkingOptionId: "high",
    });
    const mismatched = buildRoomCreateSeed(room, {
      memberConfig: {
        m1: { harnessId: "claude-code", model: "other", thinkingOptionId: "low" },
      },
    });
    expect(mismatched.members[0]).not.toHaveProperty("model");
  });

  it("keeps full role snapshots and existing-role identity when saving templates", () => {
    const snapshot = {
      slug: "lead-role",
      name: "Lead role",
      avatar: { kind: "builtin", id: "otter" },
      accentColor: "teal",
    } as never;
    const draft = templateMemberToDraft(
      { displayName: "Lead", harnessId: "codex", roleSlug: "lead-role", roleSnapshot: snapshot },
      "draft-role-snap",
      0,
    );
    expect(draft.roleSnapshot).toEqual(snapshot);
    const saved = templateMemberFromDraft(draft);
    expect(saved.roleSnapshot).toEqual(snapshot);
    expect(saved.roleSlug).toBe("lead-role");
    const existing = templateMemberFromDraft({
      kind: "existing",
      displayName: "Existing Role",
      defaultName: "Existing Role",
      harnessId: "codex",
      roleSlug: "lead-role",
      roleSnapshot: snapshot,
    });
    expect(existing).toMatchObject({ roleSlug: "lead-role", roleSnapshot: snapshot });
    expect(existing).not.toHaveProperty("threadId");
    const unresolved = templateMemberFromDraft({
      kind: "existing",
      displayName: "Plain",
      defaultName: "Plain",
      harnessId: "codex",
    });
    expect(unresolved).not.toHaveProperty("roleSlug");
  });

  it("keeps thinking while the Model catalog is loading and resolves Fast efforts", () => {
    const loading = { id: "codex", models: [] } as never;
    expect(
      resolveDraftModelSubmit({ model: "fast-key", thinkingOptionId: "high" }, loading),
    ).toEqual({ model: "fast-key", thinkingOptionId: "high" });
    const loaded = {
      id: "codex",
      models: [
        {
          id: "gpt-5",
          fastModel: "gpt-5-priority",
          reasoning: { efforts: [{ id: "high" }] },
        },
      ],
    } as never;
    expect(
      resolveDraftModelSubmit({ model: "gpt-5-priority", thinkingOptionId: "high" }, loaded),
    ).toEqual({ model: "gpt-5-priority", thinkingOptionId: "high" });
    expect(resolveDraftModelSubmit({ model: "gpt-5", thinkingOptionId: "bogus" }, loaded)).toEqual({
      model: "gpt-5",
    });
  });

  it("preserves unobserved thinking options for deferredThinkingValidation models", () => {
    const group = {
      id: "claude-code",
      name: "Claude Code",
      defaultModelId: "claude-opus",
      models: [
        {
          id: "claude-sonnet",
          name: "Claude Sonnet",
          reasoning: { efforts: [{ id: "low", name: "Low" }] },
        },
        {
          id: "claude-opus",
          name: "Claude Opus",
          fastModel: "claude-opus\u001fpriority",
          deferredThinkingValidation: true as const,
          reasoning: { efforts: [{ id: "low", name: "Low" }] },
        },
      ],
    };
    expect(
      resolveDraftModelSubmit({ model: "claude-opus", thinkingOptionId: "max" }, group),
    ).toEqual({
      model: "claude-opus",
      thinkingOptionId: "max",
    });
    expect(
      resolveDraftModelSubmit(
        { model: "claude-opus\u001fpriority", thinkingOptionId: "max" },
        group,
      ),
    ).toEqual({
      model: "claude-opus~fast",
      thinkingOptionId: "max",
    });
    expect(resolveDraftModelSubmit({ thinkingOptionId: "max" }, group)).toEqual({
      thinkingOptionId: "max",
    });
    expect(
      resolveDraftModelSubmit({ model: "claude-sonnet", thinkingOptionId: "max" }, group),
    ).toEqual({
      model: "claude-sonnet",
    });
  });

  it("hides unresolved role model overrides until the Role list resolves", () => {
    expect(
      resolveRoleDraftModelLabel(
        null,
        { model: "old-model", harnessId: "codex", roleModelLabel: "Role default" },
        undefined,
      ),
    ).toBe("Role default");
    expect(
      resolveRoleDraftModelLabel(null, { model: "old-model", harnessId: "codex" }, undefined),
    ).toBeUndefined();
    expect(
      resolveRoleDraftModelLabel(
        null,
        { model: "old-model", harnessId: "codex" },
        { harnessId: "claude-code", model: "default-model" },
      ),
    ).toBe("default-model");
  });

  it("preserves 1131-byte limits through form save and manager rename", () => {
    const display = memoryMaxBytesToKbInput(1131);
    expect(display).toBe("1.104");
    expect(resolveTemplateMemoryLimit(display, 1131, display)).toEqual({
      valid: true,
      bytes: 1131,
    });
    const memory = "a".repeat(1131);
    expect(validateTemplateMemory(memory, 1131)).toBeNull();
    // Form save path: same display string -> original 1131 bytes stored, no overflow error.
    const formLimit = resolveTemplateMemoryLimit(display, 1131, display);
    const formInput = createTemplateDraftFromSeed("Form", makeSeed(), memory, formLimit.bytes);
    expect(formInput.memoryMaxBytes).toBe(1131);
    // Manager rename path: template loaded with 1131 bytes, KB untouched -> keeps 1131.
    const stored = upsertGroupTemplate([], formInput)[0]!;
    const renameLimit = resolveTemplateMemoryLimit(
      memoryMaxBytesToKbInput(stored.memoryMaxBytes),
      stored.memoryMaxBytes,
      memoryMaxBytesToKbInput(stored.memoryMaxBytes),
    );
    const renamed = upsertGroupTemplate([stored], {
      ...createTemplateDraftFromSeed(
        "Form renamed",
        templateToCreateSeed(stored),
        stored.memory,
        renameLimit.bytes,
      ),
      id: stored.id,
    })[0]!;
    expect(renamed.memoryMaxBytes).toBe(1131);
    expect(renamed.name).toBe("Form renamed");
  });

  it("preserves untouched exact bytes and parses edited fractional KB", () => {
    expect(memoryMaxBytesToKbInput(1131)).toBe("1.104");
    expect(parseTemplateMemoryMaxKb("1.104")).toBe(1.104);
    expect(memoryMaxKbToBytes(1.104)).toBe(1130);
    expect(resolveTemplateMemoryLimit(" 1.104 ", 1131, "1.104")).toEqual({
      valid: true,
      bytes: 1131,
    });
    expect(resolveTemplateMemoryLimit("1.5", 1131, "1.104")).toEqual({
      valid: true,
      bytes: 1536,
    });
    expect(resolveTemplateMemoryLimit("", 1131, "1.104")).toEqual({ valid: true });
    expect(resolveTemplateMemoryLimit("bad", 1131, "1.104")).toEqual({ valid: false });
  });

  it("rejects saving a zero-member template over an existing same-name template", () => {
    const existing = upsertGroupTemplate([], makeInput("Flow"));
    const emptySeed: GroupCreateSeed = { ...makeSeed(), members: [] };
    const draft = createTemplateDraftFromSeed("Flow", emptySeed, "new", undefined);
    expect(upsertGroupTemplate(existing, draft)).toEqual(existing);
  });

  it("overlays live member model/thinking config onto copied seeds and templates", () => {
    const room = {
      roomId: "r1",
      title: "Room",
      defaultCwd: "/w",
      members: [
        {
          memberId: "m1",
          threadId: "t1",
          handle: "m1",
          displayName: "Dev",
          harnessId: "codex",
          status: "active",
        },
      ],
    } as never;
    const config = { m1: { model: "gpt-5", thinkingOptionId: "high" } };
    const seed = buildRoomCreateSeed(room, { initialMemory: "notes", memberConfig: config });
    expect(seed.members[0]).toMatchObject({ model: "gpt-5", thinkingOptionId: "high" });
    expect(seed.initialMemory).toBe("notes");
    expect(applyMemberConfigToSeed(seed, room, undefined)).toBe(seed);
  });

  it("reports persistence failures and saves against the latest storage state", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key && value === "fail") throw new Error("quota");
        store.set(key, value);
      },
      removeItem: (key: string) => void store.delete(key),
    });
    try {
      resetGroupTemplatesCache();
      const first = saveGroupTemplate(makeInput("First"));
      expect(first.persisted).toBe(true);
      // Simulate another tab writing directly to storage between saves.
      const stored = JSON.parse([...store.values()][0]!);
      saveGroupTemplates([...stored, { ...makeTemplate(), id: "other", name: "Other" }]);
      resetGroupTemplatesCache();
      const second = saveGroupTemplate(makeInput("Second"));
      expect(second.templates.map((item) => item.name).sort()).toEqual([
        "First",
        "Other",
        "Second",
      ]);
      const removed = removeGroupTemplate(second.templates[0]!.id);
      expect(removed.persisted).toBe(true);
      expect(removed.templates.some((item) => item.id === second.templates[0]!.id)).toBe(false);
      vi.stubGlobal("localStorage", {
        getItem: () => null,
        setItem: () => {
          throw new Error("quota");
        },
        removeItem: () => {},
      });
      resetGroupTemplatesCache();
      const failed = saveGroupTemplate(makeInput("Fails"));
      expect(failed.persisted).toBe(false);
      expect(failed.templates.some((item) => item.name === "Fails")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      resetGroupTemplatesCache();
    }
  });
});

describe("room template actions member config failures", () => {
  const room = {
    roomId: "room-1",
    title: "Room",
    defaultCwd: "/workspace/demo",
    members: [
      {
        memberId: "m1",
        threadId: "t1",
        handle: "m1",
        displayName: "Dev",
        harnessId: "codex",
        status: "active",
      },
    ],
  } as never;

  function makeStore() {
    const openCreateModal = vi.fn();
    const openTemplateSaveModal = vi.fn();
    const store = {
      store: { getSnapshot: () => ({ rooms: [room] }) },
      readMemory: async () => ({ content: "notes", memoryVersion: 1 }),
      openCreateModal,
      openTemplateSaveModal,
    } as never;
    return { store, openCreateModal, openTemplateSaveModal };
  }

  it("reports configFailed when member config inspect rejects while still opening", async () => {
    inspectMock.mockRejectedValueOnce(new Error("inspect failed"));
    const { store, openCreateModal } = makeStore();
    const result = await openCreateModalFromRoom(store, "room-1");
    expect(result).toEqual({ opened: true, memoryFailed: false, configFailed: true });
    expect(openCreateModal).toHaveBeenCalledTimes(1);

    inspectMock.mockResolvedValueOnce({ status: "ready", snapshots: {} });
    const ok = await openCreateModalFromRoom(store, "room-1");
    expect(ok).toEqual({ opened: true, memoryFailed: false, configFailed: false });

    inspectMock.mockRejectedValueOnce(new Error("inspect failed"));
    const { store: saveStore, openTemplateSaveModal } = makeStore();
    const saved = await openTemplateSaveFromRoom(saveStore, "room-1");
    expect(saved).toEqual({ opened: true, memoryFailed: false, configFailed: true });
    expect(openTemplateSaveModal).toHaveBeenCalledWith("room-1", "notes", {
      memberConfig: undefined,
      configFailed: true,
    });
  });

  it("reports configFailed for unsupported cache snapshots and partial member errors while keeping valid configs", async () => {
    inspectMock.mockResolvedValueOnce({ status: "unsupported", snapshots: {} });
    const { store: unsupportedCreateStore, openCreateModal: openUnsupportedCreate } = makeStore();
    const unsupportedCreate = await openCreateModalFromRoom(unsupportedCreateStore, "room-1");
    expect(unsupportedCreate).toEqual({ opened: true, memoryFailed: false, configFailed: true });
    expect(openUnsupportedCreate).toHaveBeenCalledWith(room, {
      initialMemory: "notes",
      memberConfig: undefined,
    });

    inspectMock.mockResolvedValueOnce({ status: "unsupported", snapshots: {} });
    const { store: unsupportedSaveStore, openTemplateSaveModal: openUnsupportedSave } = makeStore();
    const unsupportedSave = await openTemplateSaveFromRoom(unsupportedSaveStore, "room-1");
    expect(unsupportedSave).toEqual({ opened: true, memoryFailed: false, configFailed: true });
    expect(openUnsupportedSave).toHaveBeenCalledWith("room-1", "notes", {
      memberConfig: undefined,
      configFailed: true,
    });

    const partialSnapshots = {
      status: "ready",
      snapshots: {
        m1: {
          memberId: "m1",
          threadId: "t1",
          harnessId: "codex",
          effectiveModel: { id: "gpt-5" },
          effectiveThinkingOptionId: "high",
        },
        m2: {
          memberId: "m2",
          threadId: "t2",
          harnessId: "claude-code",
          error: "Unable to inspect member Thread",
        },
      },
    };
    inspectMock.mockResolvedValueOnce(partialSnapshots);
    const { store: partialCreateStore, openCreateModal: openPartialCreate } = makeStore();
    const partialCreate = await openCreateModalFromRoom(partialCreateStore, "room-1");
    expect(partialCreate).toEqual({ opened: true, memoryFailed: false, configFailed: true });
    expect(openPartialCreate).toHaveBeenCalledWith(room, {
      initialMemory: "notes",
      memberConfig: {
        m1: { harnessId: "codex", model: "gpt-5", thinkingOptionId: "high" },
      },
    });

    inspectMock.mockResolvedValueOnce(partialSnapshots);
    const { store: partialSaveStore, openTemplateSaveModal: openPartialSave } = makeStore();
    const partialSave = await openTemplateSaveFromRoom(partialSaveStore, "room-1");
    expect(partialSave).toEqual({ opened: true, memoryFailed: false, configFailed: true });
    expect(openPartialSave).toHaveBeenCalledWith("room-1", "notes", {
      memberConfig: {
        m1: { harnessId: "codex", model: "gpt-5", thinkingOptionId: "high" },
      },
      configFailed: true,
    });
  });
});

describe("role permission and model submit guards", () => {
  const item = {
    roleSlug: "lead",
    harnessId: "codex",
    permissionModeId: "full-access" as never,
    model: "gpt-5",
    thinkingOptionId: "high",
  };
  const loading = { status: "loading", roles: [] };
  const ready = { status: "ready", roles: [{ slug: "lead", harnessId: "codex" }] };
  const mismatch = { status: "ready", roles: [{ slug: "lead", harnessId: "claude-code" }] };

  it("omits stale role permission and model overrides until roles are ready and harness matches", () => {
    expect(rolePermissionReady(item, loading)).toBe(false);
    expect(rolePermissionReady(item, mismatch)).toBe(false);
    expect(resolveRoleSubmitPermissionModeId(item.permissionModeId, item, loading)).toBeUndefined();
    expect(
      resolveRoleSubmitPermissionModeId(item.permissionModeId, item, mismatch),
    ).toBeUndefined();
    expect(resolveRoleSubmitModelFields(item, loading, undefined)).toEqual({});
    expect(resolveRoleSubmitModelFields(item, mismatch, undefined)).toEqual({});
    expect(rolePermissionReady(item, ready)).toBe(true);
    expect(resolveRoleSubmitPermissionModeId(item.permissionModeId, item, ready)).toBe(
      "full-access",
    );
    expect(resolveRoleSubmitModelFields(item, ready, undefined)).toEqual({
      model: "gpt-5",
      thinkingOptionId: "high",
    });
  });
});

describe("host-scoped role list resolution", () => {
  const localState = { status: "ready", roles: [{ slug: "lead", harnessId: "codex" }] };
  const remoteItem = {
    roleSlug: "remote-only",
    harnessId: "codex",
    permissionModeId: "read-only" as never,
    model: "gpt-5",
    thinkingOptionId: "high",
  };

  it("uses the local list for local members and keeps overrides for ready remote roles", () => {
    expect(resolveRoleListState(undefined, localState, {})).toBe(localState);
    expect(resolveRoleListState("remote-1", localState, {})).toEqual({ status: "idle", roles: [] });

    const readyRemote = resolveRoleListState("remote-1", localState, {
      "remote-1": { status: "ready", roles: [{ slug: "remote-only", harnessId: "codex" }] },
    });
    expect(rolePermissionReady(remoteItem, readyRemote)).toBe(true);
    expect(
      resolveRoleSubmitPermissionModeId(remoteItem.permissionModeId, remoteItem, readyRemote),
    ).toBe("read-only");
    expect(resolveRoleSubmitModelFields(remoteItem, readyRemote, undefined)).toEqual({
      model: "gpt-5",
      thinkingOptionId: "high",
    });
  });

  it("omits overrides while the member host role list is not ready", () => {
    const loadingRemote = resolveRoleListState("remote-1", localState, {
      "remote-1": { status: "loading", roles: [{ slug: "remote-only", harnessId: "codex" }] },
    });
    expect(loadingRemote).toEqual({ status: "loading", roles: [] });
    expect(rolePermissionReady(remoteItem, loadingRemote)).toBe(false);
    expect(
      resolveRoleSubmitPermissionModeId(remoteItem.permissionModeId, remoteItem, loadingRemote),
    ).toBeUndefined();
    expect(resolveRoleSubmitModelFields(remoteItem, loadingRemote, undefined)).toEqual({});
  });

  it("resets stale role overrides when the resolved Role targets another Harness", () => {
    const draft = templateMemberToDraft(
      {
        displayName: "Lead",
        harnessId: "codex",
        roleSlug: "lead",
        model: "gpt-5",
        thinkingOptionId: "high",
        permissionModeId: "full-access" as never,
      },
      "draft-sync",
      0,
    );
    const synced = reconcileRoleDraftHarnesses([draft], () => ({
      status: "ready",
      roles: [{ slug: "lead", harnessId: "claude-code", name: "Lead" } as never],
    }));
    expect(synced[0]).toMatchObject({
      harnessId: "claude-code",
      permissionTouched: true,
    });
    expect(synced[0]!.model).toBeUndefined();
    expect(synced[0]!.thinkingOptionId).toBeUndefined();
    expect(synced[0]!.permissionModeId).toBeUndefined();
  });
});

describe("role permission control state", () => {
  const item = { roleSlug: "lead", harnessId: "codex" };
  it("distinguishes ready, loading and local error states for retry affordance", () => {
    expect(
      rolePermissionControlState(
        item,
        { status: "ready", roles: [{ slug: "lead", harnessId: "codex" }] },
        undefined,
      ),
    ).toBe("ready");
    expect(rolePermissionControlState(item, { status: "loading", roles: [] }, undefined)).toBe(
      "loading",
    );
    expect(rolePermissionControlState(item, { status: "error", roles: [] }, undefined)).toBe(
      "error",
    );
    // Remote role lists have no error state yet; keep them on the loading copy.
    expect(rolePermissionControlState(item, { status: "error", roles: [] }, "remote-1")).toBe(
      "loading",
    );
  });
});
