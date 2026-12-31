import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  ModelCatalog,
  ModelSelectionProjection,
} from "@deepseek-ai/dsh-api-session-controller/types";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import type { ModelCatalogDirectory } from "../src/client/catalog.ts";
import { ModelDirectory } from "../src/client/directory.ts";
import { AgentRoleStore, roleModelSelection, type AgentRole } from "../src/client/roles.ts";
import { ModelDirectoryResolver } from "../src/client/service.ts";

it("shares concurrent Role reads but refetches after an explicit invalidation", async () => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(url);
    return Response.json({ result: { ok: true, value: { roles: [] } } });
  });
  try {
    const store = new AgentRoleStore();
    await Promise.all([store.load(), store.load(true)]);
    expect(requests).toEqual(["api/codexhost/roles/list"]);
    await Promise.all([store.refresh(), store.refresh()]);
    await store.load();
    expect(requests).toEqual(Array(3).fill("api/codexhost/roles/list"));
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["save", "delete"] as const)(
  "keeps a successful Role %s visible when an older list response arrives later",
  async (mutation) => {
    const role: AgentRole = {
      slug: "sample",
      name: "Sample",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      description: "Sample role",
      harnessId: "codex",
      instructions: "Review a sample",
      updatedAt: "2026-12-30T00:00:00Z",
    };
    const updated: AgentRole = { ...role, name: "Updated Sample" };
    const before = [role];
    const after = mutation === "save" ? [updated] : [];
    const delayed = Promise.withResolvers<Response>();
    const refreshed = Promise.withResolvers<Response>();
    let lists = 0;
    const valueResponse = (value: object) => Response.json({ result: { ok: true, value } });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/list")) {
        switch (++lists) {
          case 1:
            return valueResponse({ roles: before });
          case 2:
            return delayed.promise;
          default:
            return refreshed.promise;
        }
      }
      if (url.endsWith("/save")) return valueResponse({ role: updated });
      if (url.endsWith("/delete")) return valueResponse({ deleted: true });
      throw new Error(`unexpected Role request: ${url}`);
    });
    try {
      const store = new AgentRoleStore();
      await store.load();
      const olderRead = store.refresh();
      if (mutation === "save") {
        const { updatedAt: _ignored, ...input } = updated;
        await store.save(input);
      } else await store.remove(role.slug);
      expect(store.store.getSnapshot().roles).toEqual(after);
      // Save gets a coalesced change notification; delete also works if the notification is lost.
      if (mutation === "save") void store.refresh();
      delayed.resolve(valueResponse({ roles: before }));
      await olderRead;
      expect(store.store.getSnapshot().roles).toEqual(after);
      refreshed.resolve(valueResponse({ roles: after }));
      await store.load();
      expect(store.store.getSnapshot().roles).toEqual(after);
      expect(lists).toBe(3);
    } finally {
      delayed.resolve(valueResponse({ roles: before }));
      refreshed.resolve(valueResponse({ roles: after }));
      vi.unstubAllGlobals();
    }
  },
);

const catalogValue: ModelCatalog = {
  default: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" },
  groups: [
    {
      id: "codex",
      name: "Codex",
      models: [
        {
          id: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          reasoning: {
            efforts: [{ id: "medium", name: "Medium" }],
            defaultEffort: "medium",
          },
        },
      ],
    },
    {
      id: "antigravity-cli",
      name: "Antigravity CLI",
      models: [
        {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          reasoning: {
            efforts: [{ id: "xhigh", name: "XHigh" }],
            defaultEffort: "xhigh",
          },
        },
      ],
    },
  ],
  routableProviders: ["codex", "antigravity-cli"],
  failures: [],
  notInstalled: [],
};

function makeCatalog(): ModelCatalogDirectory {
  const store = createSnapshotStore({
    value: catalogValue,
    status: "ready" as const,
    error: null,
  });
  return {
    store,
    load: async () => catalogValue,
    reasoningFor: (selection) =>
      catalogValue.groups
        .find((g) => g.id === selection.provider)
        ?.models.find((m) => m.id === selection.model)?.reasoning,
  } as unknown as ModelCatalogDirectory;
}

describe("ModelDirectory non-blank projection handling", () => {
  it("never falls back to the blank-draft Codex default while a non-blank thread's modelSelection is unset", () => {
    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    });
    const directory = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: { selected: catalogValue.default! } }) },
      SessionId("thread-role-1"),
      () => true,
      makeCatalog(),
      projected,
      () => false,
    );

    expect(directory.store.getSnapshot()).toMatchObject({
      isBlank: false,
      status: "loading",
      current: null,
      boundHarnessId: null,
    });

    const roleSelection = {
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      reasoningEffort: "xhigh",
    };
    projected.set({ lastUsed: roleSelection, next: roleSelection });

    expect(directory.store.getSnapshot()).toMatchObject({
      isBlank: false,
      status: "ready",
      current: roleSelection,
      boundHarnessId: "antigravity-cli",
      routable: true,
    });

    directory.dispose();
  });

  it("uses a normalized effort acknowledgement only until a newer projection is available", async () => {
    const old = catalogValue.default!;
    const requested = { ...old, reasoningEffort: "xhigh" };
    const confirmed = { ...old, reasoningEffort: "high" };
    const newer = { ...old, model: "changed-model", reasoningEffort: "low" };
    const projected = createSnapshotStore({ lastUsed: old, next: old });
    const directory = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: { selected: confirmed } }) },
      SessionId("thread-ack"),
      () => true,
      makeCatalog(),
      projected,
      () => false,
    );

    await directory.select(requested);
    expect(directory.store.getSnapshot()).toMatchObject({ current: confirmed, pending: null });
    const later = directory.select(requested);
    projected.set({ lastUsed: newer, next: newer });
    await later;
    expect(directory.store.getSnapshot()).toMatchObject({ current: newer, pending: null });
    directory.dispose();
  });

  it("still uses the catalog default for a blank draft with empty modelSelection", () => {
    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    });
    const directory = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: { selected: catalogValue.default! } }) },
      SessionId("draft-1"),
      () => true,
      makeCatalog(),
      projected,
      () => true,
    );

    expect(directory.store.getSnapshot()).toMatchObject({
      isBlank: true,
      status: "ready",
      current: catalogValue.default,
      boundHarnessId: null,
    });

    directory.dispose();
  });

  it("retains a Role alias ahead of remembered and default Thinking until Host normalization", () => {
    const group = {
      id: "pi",
      name: "Pi",
      models: [
        {
          id: "m",
          name: "Model",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "low",
          },
        },
      ],
    };
    expect(
      roleModelSelection({ harnessId: "pi", model: "m", thinkingOptionId: "legacy-high" }, group, {
        provider: "pi",
        model: "m",
        reasoningEffort: "low",
      }),
    ).toEqual({ provider: "pi", model: "m", reasoningEffort: "legacy-high" });
  });

  it("defers external Role Thinking to the Host when the target model in the catalog has no reasoning efforts", () => {
    const group = {
      id: "antigravity",
      name: "Antigravity",
      models: [
        { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
        {
          id: "gemini-3.1-pro",
          name: "Gemini 3.1 Pro",
          reasoning: { efforts: [{ id: "high", name: "High" }], defaultEffort: "high" },
        },
      ],
    };
    expect(
      roleModelSelection(
        { harnessId: "antigravity", model: "orchestrator-neon", thinkingOptionId: "high" },
        group,
      ),
    ).toEqual({
      provider: "antigravity",
      model: "orchestrator-neon",
      reasoningEffort: "high",
    });
    expect(
      roleModelSelection({ harnessId: "antigravity", thinkingOptionId: "high" }, group),
    ).toEqual({
      provider: "antigravity",
      model: "orchestrator-neon",
      reasoningEffort: "high",
    });
  });

  it("matches Fast Role models against fastModel routes and resolves defaultModelId when Role model is unset", () => {
    const codexGroup = {
      id: "codex",
      name: "Codex",
      defaultModelId: "gpt-6.2-sol",
      models: [
        { id: "o3-mini", name: "o3-mini" },
        {
          id: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          fastModel: "gpt-6.2-sol\u001fpriority",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "medium", name: "Medium" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "medium",
          },
        },
      ],
    };

    // Fast role keeps Fast selection key AND its supported thinkingOptionId.
    expect(
      roleModelSelection(
        { harnessId: "codex", model: "gpt-6.2-sol~fast", thinkingOptionId: "high" },
        codexGroup,
      ),
    ).toEqual({
      provider: "codex",
      model: "gpt-6.2-sol\u001fpriority",
      reasoningEffort: "high",
    });

    // Fast role without explicit thinkingOptionId inherits base model's defaultEffort.
    expect(
      roleModelSelection({ harnessId: "codex", model: "gpt-6.2-sol~fast" }, codexGroup),
    ).toEqual({
      provider: "codex",
      model: "gpt-6.2-sol\u001fpriority",
      reasoningEffort: "medium",
    });

    // Fast role with unsupported thinkingOptionId drops it and falls back to defaultEffort.
    expect(
      roleModelSelection(
        { harnessId: "codex", model: "gpt-6.2-sol~fast", thinkingOptionId: "xhigh" },
        codexGroup,
      ),
    ).toEqual({
      provider: "codex",
      model: "gpt-6.2-sol\u001fpriority",
      reasoningEffort: "medium",
    });

    // Role with default model (unset) resolves via group.defaultModelId instead of models[0].
    expect(
      roleModelSelection({ harnessId: "codex", thinkingOptionId: "high" }, codexGroup),
    ).toEqual({
      provider: "codex",
      model: "gpt-6.2-sol",
      reasoningEffort: "high",
    });
  });

  it("drops retainedEffort when the selected model is routable without reasoning metadata, and keeps it only when unroutable", () => {
    const withUnreasoned: ModelCatalog = {
      ...catalogValue,
      groups: [
        ...catalogValue.groups,
        {
          id: "hermes",
          name: "Hermes",
          models: [{ id: "google-ai-ultra:gemini-4-neon", name: "Gemini 4 Neon" }],
        },
      ],
      routableProviders: [...catalogValue.routableProviders, "hermes"],
    };
    const catalogStore = createSnapshotStore({
      value: withUnreasoned,
      status: "ready" as const,
      error: null,
    });
    const catalog = {
      store: catalogStore,
      load: async () => withUnreasoned,
      reasoningFor: (selection: { provider: string; model: string }) =>
        withUnreasoned.groups
          .find((g) => g.id === selection.provider)
          ?.models.find((m) => m.id === selection.model)?.reasoning,
    } as unknown as ModelCatalogDirectory;

    const routableSelection = {
      provider: "hermes",
      model: "google-ai-ultra:gemini-4-neon",
      reasoningEffort: "high",
    };
    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: routableSelection,
      next: routableSelection,
    });
    const directory = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: { selected: routableSelection } }) },
      SessionId("thread-hermes-1"),
      () => true,
      catalog,
      projected,
      () => false,
    );

    expect(directory.store.getSnapshot()).toMatchObject({
      current: routableSelection,
      routable: true,
    });
    expect(directory.store.getSnapshot().retainedEffort).toBeUndefined();

    const unroutableSelection = {
      provider: "hermes",
      model: "google-ai-ultra:retired-model",
      reasoningEffort: "high",
    };
    projected.set({ lastUsed: unroutableSelection, next: unroutableSelection });

    expect(directory.store.getSnapshot()).toMatchObject({
      current: unroutableSelection,
      routable: false,
      retainedEffort: "high",
    });

    directory.dispose();
  });

  it("refreshes the session catalog after switching models on a non-blank session, but not on effort-only changes or blank drafts", async () => {
    const refreshBound = vi.fn();
    const boundCatalog = Object.assign(makeCatalog(), { refresh: refreshBound });
    const boundProjection = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" },
      next: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" },
    });
    const boundDir = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: undefined }) },
      SessionId("thread-bound-refresh"),
      () => true,
      boundCatalog,
      boundProjection,
      () => false,
    );

    // Effort-only update on the same model must not trigger a catalog refresh.
    await boundDir.select({
      provider: "codex",
      model: "gpt-6.2-sol",
      reasoningEffort: "high",
    });
    expect(refreshBound).not.toHaveBeenCalled();

    // Switching to another model on a non-blank session refreshes the session catalog.
    await boundDir.select({
      provider: "codex",
      model: "gpt-6.3-pro",
      reasoningEffort: "high",
    });
    expect(refreshBound).toHaveBeenCalledTimes(1);
    boundDir.dispose();

    // Switching models on a blank draft must not trigger a catalog refresh.
    const refreshDraft = vi.fn();
    const draftCatalog = Object.assign(makeCatalog(), { refresh: refreshDraft });
    const draftProjection = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    });
    const draftDir = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: undefined }) },
      SessionId("draft-refresh"),
      () => true,
      draftCatalog,
      draftProjection,
      () => true,
    );
    await draftDir.select({
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      reasoningEffort: "xhigh",
    });
    expect(refreshDraft).not.toHaveBeenCalled();
    draftDir.dispose();
  });

  it("applies optimistic draft switching immediately, coalesces rapid clicks, and rolls back on failure", async () => {
    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" },
    });
    const requests: Array<{ provider: string; model: string }> = [];
    const gates: Array<
      ReturnType<
        typeof Promise.withResolvers<
          { ok: true; value: undefined } | { ok: false; error: { code: string; message: string } }
        >
      >
    > = [];
    const directory = new ModelDirectory(
      {
        selectModel: (input) => {
          requests.push({ provider: input.provider, model: input.model });
          const gate = Promise.withResolvers<
            { ok: true; value: undefined } | { ok: false; error: { code: string; message: string } }
          >();
          gates.push(gate);
          return gate.promise as never;
        },
      },
      SessionId("draft-optimistic"),
      () => true,
      makeCatalog(),
      projected,
      () => true,
    );

    // First click switches optimistically to antigravity-cli immediately before RPC settles.
    const first = directory.select({
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      reasoningEffort: "xhigh",
    });
    expect(directory.store.getSnapshot()).toMatchObject({
      current: { provider: "antigravity-cli", model: "gemini-4-neon", reasoningEffort: "xhigh" },
      groups: [expect.objectContaining({ id: "antigravity-cli" })],
      status: "selecting",
      optimistic: true,
      pendingSource: "harness",
    });

    // Rapid second and third clicks while first RPC is in flight coalesce so only the latest runs next.
    const second = directory.select({
      provider: "codex",
      model: "gpt-6.2-sol",
      reasoningEffort: "medium",
    });
    const third = directory.select({
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      reasoningEffort: "xhigh",
    });
    expect(requests).toHaveLength(1);
    expect(directory.store.getSnapshot().current?.provider).toBe("antigravity-cli");

    gates[0]!.resolve({ ok: true, value: undefined });
    await first;
    await second;
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({ provider: "antigravity-cli", model: "gemini-4-neon" });

    // If the latest RPC fails, optimistic selection rolls back to the server projection.
    gates[1]!.resolve({
      ok: false,
      error: { code: "session/model-unavailable", message: "Unavailable" },
    });
    const outcome = await third;
    expect(outcome.ok).toBe(false);
    expect(directory.store.getSnapshot()).toMatchObject({
      current: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" },
      groups: [expect.objectContaining({ id: "codex" })],
      status: "error",
      pending: null,
      optimistic: false,
      pendingSource: null,
    });

    // Switching only the model on the same Harness tags pendingSource as "model".
    const modelSwitch = directory.select({
      provider: "codex",
      model: "gpt-6.2-sol",
      reasoningEffort: "medium",
    });
    expect(directory.store.getSnapshot().pendingSource).toBe("model");
    gates[2]!.resolve({ ok: true, value: undefined });
    await modelSwitch;
    directory.dispose();
  });

  it("preserves queued roleSlug across model edits, honors roleSlug: null, and waits for settlement", async () => {
    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" },
    });
    const requests: Array<{ provider: string; model: string; roleSlug?: string | null }> = [];
    const gates: Array<
      ReturnType<
        typeof Promise.withResolvers<
          { ok: true; value: undefined } | { ok: false; error: { code: string; message: string } }
        >
      >
    > = [];
    const directory = new ModelDirectory(
      {
        selectModel: (input) => {
          requests.push({
            provider: input.provider,
            model: input.model,
            ...(input.roleSlug === undefined ? {} : { roleSlug: input.roleSlug }),
          });
          const gate = Promise.withResolvers<
            { ok: true; value: undefined } | { ok: false; error: { code: string; message: string } }
          >();
          gates.push(gate);
          return gate.promise as never;
        },
      },
      SessionId("draft-role-queue"),
      () => true,
      makeCatalog(),
      projected,
      () => true,
    );

    const first = directory.select({ provider: "antigravity-cli", model: "gemini-4-neon" });
    const roleBind = directory.select(
      { provider: "antigravity-cli", model: "gemini-4-neon" },
      "architect",
    );
    const modelTweak = directory.select({
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    const waiter = directory.waitForPendingDraftSelect();
    let settled = false;
    void waiter.then(() => {
      settled = true;
    });

    gates[0]!.resolve({ ok: true, value: undefined });
    await first;
    await roleBind;
    expect(settled).toBe(false);
    expect(requests[1]).toEqual({
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      roleSlug: "architect",
    });

    gates[1]!.resolve({ ok: true, value: undefined });
    await modelTweak;
    expect(await waiter).toEqual({ ok: true, value: undefined });
    expect(settled).toBe(true);

    // Explicit roleSlug: null still clears a previously queued Role binding.
    const nextSwitch = directory.select({ provider: "codex", model: "gpt-6.2-sol" });
    const bindAgain = directory.select({ provider: "codex", model: "gpt-6.2-sol" }, "reviewer");
    const clearRole = directory.select({ provider: "codex", model: "gpt-6.2-sol" }, null);
    gates[2]!.resolve({ ok: true, value: undefined });
    await nextSwitch;
    await bindAgain;
    expect(requests[3]).toEqual({ provider: "codex", model: "gpt-6.2-sol", roleSlug: null });
    gates[3]!.resolve({ ok: true, value: undefined });
    await clearRole;
    directory.dispose();
  });
});

describe("ModelDirectoryResolver per-session catalog isolation", () => {
  it("isolates non-blank local session catalogs from global failures and refreshes both on retry", async () => {
    const existingId = SessionId("thread-ag-1");
    const draftId = SessionId("draft-1");
    const globalFailedCatalog: ModelCatalog = {
      default: { provider: "codex", model: "gpt-6.2-sol" },
      groups: [
        {
          id: "codex",
          name: "Codex",
          models: [{ id: "gpt-6.2-sol", name: "GPT-6.2-Sol" }],
        },
      ],
      routableProviders: ["codex"],
      failures: [
        {
          id: "antigravity",
          name: "Antigravity CLI",
          message: "Eligibility check failed",
        },
      ],
      notInstalled: [],
    };
    const sessionRecoveredCatalog: ModelCatalog = {
      ...globalFailedCatalog,
      groups: [
        ...globalFailedCatalog.groups,
        {
          id: "antigravity",
          name: "Antigravity CLI",
          models: [
            { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
            { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
          ],
        },
      ],
      routableProviders: ["codex", "antigravity"],
      failures: [],
    };

    let sessionHasModels = false;
    let globalThrowsNoHarness = false;
    const modelCatalog = vi.fn(
      async (request?: { sessionId?: SessionId; refresh?: true; harnessId?: string }) => {
        if (request && "sessionId" in request && request.sessionId === existingId) {
          return {
            ok: true as const,
            value: sessionHasModels ? sessionRecoveredCatalog : globalFailedCatalog,
          };
        }
        if (globalThrowsNoHarness) {
          return {
            ok: false as const,
            error: { code: "host/no-harness", message: "CH has no ready session Harness." },
          };
        }
        return { ok: true as const, value: globalFailedCatalog };
      },
    );

    const existingProjection = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: { provider: "antigravity", model: "gemini-3.1-pro" },
      next: { provider: "antigravity", model: "gemini-3.1-pro" },
    });
    const draftProjection = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    });
    const disposers: Array<() => void> = [];
    const makeBinding = (blank: boolean, projection: typeof existingProjection) => ({
      session: {
        getSnapshot: () => ({ blank }),
        projections: { faceOf: () => projection },
      },
    });
    const bindings = new Map<SessionId, ReturnType<typeof makeBinding>>([
      [existingId, makeBinding(false, existingProjection)],
      [draftId, makeBinding(true, draftProjection)],
    ]);
    const ctx = new Context();
    Object.assign(ctx, {
      sessions: {
        scope: (id: SessionId) =>
          bindings.has(id)
            ? {
                effect: (fn: () => () => void) => {
                  disposers.push(fn());
                },
              }
            : undefined,
        binding: (id: SessionId) => bindings.get(id),
        subagentAddress: () => undefined,
      },
      remote: {
        $on: () => () => {},
        session: {
          modelCatalog,
          selectModel: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
      },
      effect: () => () => {},
    });

    const resolver = new ModelDirectoryResolver(ctx);
    const existingDir = resolver.directoryFor(existingId);
    const draftDir = resolver.directoryFor(draftId);

    // Initially, existing session also has no models and shows the failure.
    await existingDir.load();
    await draftDir.load();
    expect(existingDir.store.getSnapshot().groups).toEqual([]);
    expect(existingDir.store.getSnapshot().failures.map((f) => f.id)).toEqual(["antigravity"]);

    // After session reconnects, refreshModels(harnessId, sessionId) recovers the existing session even if global fails with host/no-harness.
    sessionHasModels = true;
    globalThrowsNoHarness = true;
    await resolver.refreshModels("antigravity", existingId);

    expect(
      existingDir.store
        .getSnapshot()
        .groups.find((g) => g.id === "antigravity")
        ?.models.map((m) => m.id),
    ).toEqual(["gemini-3.1-pro", "claude-opus-4-6"]);
    expect(existingDir.store.getSnapshot().failures).toEqual([]);
    expect(existingDir.store.getSnapshot().routable).toBe(true);

    // Global harnessCatalog, blank draft, and Role resolution stay isolated from the session fallback.
    expect(
      resolver.harnessCatalog.getSnapshot().value?.groups.some((g) => g.id === "antigravity"),
    ).toBe(false);
    expect(draftDir.store.getSnapshot().groups.some((g) => g.id === "antigravity")).toBe(false);
    await expect(
      resolver.resolveRoleSelection({
        slug: "ag-role",
        name: "AG Role",
        harnessId: "antigravity",
        avatar: "builtin:coder",
      }),
    ).rejects.toThrow();

    for (const dispose of disposers) dispose();
  });

  it("forwards refresh: true and harnessId when refreshing an existing non-blank session catalog", async () => {
    const existingId = SessionId("thread-ag-refresh");
    const initialCatalog: ModelCatalog = {
      default: { provider: "antigravity", model: "gemini-3.1-pro" },
      groups: [
        {
          id: "antigravity",
          name: "Antigravity CLI",
          models: [{ id: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }],
        },
      ],
      routableProviders: ["antigravity"],
      failures: [],
      notInstalled: [],
    };
    const refreshedCatalog: ModelCatalog = {
      ...initialCatalog,
      groups: [
        {
          id: "antigravity",
          name: "Antigravity CLI",
          models: [
            { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
            { id: "gemini-4-neon", name: "Gemini 4 Neon" },
          ],
        },
      ],
    };

    let refreshed = false;
    const modelCatalog = vi.fn(
      async (request?: { sessionId?: SessionId; refresh?: true; harnessId?: string }) => {
        if (request?.refresh === true) refreshed = true;
        return {
          ok: true as const,
          value: refreshed ? refreshedCatalog : initialCatalog,
        };
      },
    );

    const projection = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: { provider: "antigravity", model: "gemini-3.1-pro" },
      next: { provider: "antigravity", model: "gemini-3.1-pro" },
    });
    const disposers: Array<() => void> = [];
    const binding = {
      session: {
        getSnapshot: () => ({ blank: false }),
        projections: { faceOf: () => projection },
      },
    };
    const ctx = new Context();
    Object.assign(ctx, {
      sessions: {
        scope: (id: SessionId) =>
          id === existingId
            ? {
                effect: (fn: () => () => void) => {
                  disposers.push(fn());
                },
              }
            : undefined,
        binding: (id: SessionId) => (id === existingId ? binding : undefined),
        subagentAddress: () => undefined,
      },
      remote: {
        $on: () => () => {},
        session: {
          modelCatalog,
          selectModel: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
      },
      effect: () => () => {},
    });

    const resolver = new ModelDirectoryResolver(ctx);
    const existingDir = resolver.directoryFor(existingId);
    await existingDir.load();
    expect(
      existingDir.store
        .getSnapshot()
        .groups.find((g) => g.id === "antigravity")
        ?.models.map((m) => m.id),
    ).toEqual(["gemini-3.1-pro"]);

    modelCatalog.mockClear();
    await resolver.refreshModels("antigravity", existingId);

    expect(modelCatalog).toHaveBeenCalledWith({
      sessionId: existingId,
      refresh: true,
      harnessId: "antigravity",
    });
    expect(
      existingDir.store
        .getSnapshot()
        .groups.find((g) => g.id === "antigravity")
        ?.models.map((m) => m.id),
    ).toEqual(["gemini-3.1-pro", "gemini-4-neon"]);

    for (const dispose of disposers) dispose();
  });

  it("exits loading immediately when modelSelectionError arrives or when bound harness is in failures", () => {
    const failedCatalog: ModelCatalog = {
      default: { provider: "antigravity-cli", model: "gemini-4-neon" },
      groups: [catalogValue.groups[1]!],
      routableProviders: ["antigravity-cli"],
      failures: [{ id: "codex", name: "Codex", message: "Codex model inspection timed out." }],
      notInstalled: [],
    };
    const catalogStore = createSnapshotStore({
      value: failedCatalog,
      status: "ready" as const,
      error: null,
    });
    const catalog = {
      store: catalogStore,
      load: async () => failedCatalog,
      reasoningFor: () => undefined,
    } as unknown as ModelCatalogDirectory;

    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    });
    const harnessIdentity = createSnapshotStore<{ id: string; name: string } | null>({
      id: "codex",
      name: "Codex",
    });
    const projectedError = createSnapshotStore<{ harnessId?: string; message: string } | null>(
      null,
    );

    const directory = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: undefined }) },
      SessionId("thread-codex-failed"),
      () => true,
      catalog,
      projected,
      () => false,
      undefined,
      { projectedError, harnessIdentity },
    );

    // Bound harness "codex" is missing from ready groups -> exits loading immediately with failures visible.
    expect(directory.store.getSnapshot()).toMatchObject({
      status: "ready",
      current: null,
      boundHarnessId: "codex",
      groups: [],
      failures: [{ id: "codex", name: "Codex", message: "Codex model inspection timed out." }],
    });

    // When owner() also reports a projection error, directory transitions to error with its message.
    projectedError.set({ harnessId: "codex", message: "Official Codex thread inspect failed" });
    expect(directory.store.getSnapshot()).toMatchObject({
      status: "error",
      current: null,
      boundHarnessId: "codex",
      error: "Official Codex thread inspect failed",
    });

    directory.dispose();
  });

  it("exits loading after projectionSettleTimeoutMs if non-blank projection never lands", () => {
    vi.useFakeTimers();
    try {
      const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
        lastUsed: null,
        next: null,
      });
      const harnessIdentity = createSnapshotStore<{ id: string; name: string } | null>({
        id: "codex",
        name: "Codex",
      });
      const directory = new ModelDirectory(
        { selectModel: async () => ({ ok: true, value: undefined }) },
        SessionId("thread-stalled"),
        () => true,
        makeCatalog(),
        projected,
        () => false,
        undefined,
        { harnessIdentity, projectionSettleTimeoutMs: 200 },
      );

      expect(directory.store.getSnapshot().status).toBe("loading");
      vi.advanceTimersByTime(210);
      expect(directory.store.getSnapshot()).toMatchObject({
        status: "ready",
        current: null,
        boundHarnessId: "codex",
      });
      expect(directory.store.getSnapshot().groups.map((g) => g.id)).toEqual(["codex"]);

      directory.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts projectionSettleTimeoutMs when catalog.load() rejects with a retained ready catalog", async () => {
    vi.useFakeTimers();
    try {
      const catalogStore = createSnapshotStore({
        value: catalogValue,
        status: "ready" as const,
        error: null,
      });
      const catalog = {
        store: catalogStore,
        load: async () => {
          throw new Error("Silent revalidate timed out");
        },
        reasoningFor: () => undefined,
      } as unknown as ModelCatalogDirectory;
      const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
        lastUsed: null,
        next: null,
      });
      const harnessIdentity = createSnapshotStore<{ id: string; name: string } | null>({
        id: "codex",
        name: "Codex",
      });
      const directory = new ModelDirectory(
        { selectModel: async () => ({ ok: true, value: undefined }) },
        SessionId("thread-stalled-on-silent-timeout"),
        () => true,
        catalog,
        projected,
        () => false,
        undefined,
        { harnessIdentity, projectionSettleTimeoutMs: 200 },
      );

      expect(directory.store.getSnapshot().status).toBe("loading");
      await expect(directory.load()).rejects.toThrow("Silent revalidate timed out");
      expect(directory.store.getSnapshot().status).toBe("loading");

      vi.advanceTimersByTime(210);
      expect(directory.store.getSnapshot()).toMatchObject({
        status: "ready",
        current: null,
        boundHarnessId: "codex",
      });

      directory.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
