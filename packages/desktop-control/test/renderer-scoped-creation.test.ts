import { describe, expect, it, vi } from "vitest";
import { isolateRendererPrewarmConsumption } from "../src/renderer-prewarm-consumption.js";
import {
  createScopedDraftModelWriter,
  findScopedDraftModelBinding,
  seedScopedDraftRoleSettings,
} from "../src/renderer-scoped-draft-model.js";

const mode = (model: string) => ({ collaborationMode: { settings: { model } } });
const warmed = (id: string, model: string, projectId?: string) => ({
  response: { thread: { id, ...(projectId === undefined ? {} : { projectId }) }, model },
});
function fixture() {
  const consume = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const deleted = vi.fn();
  const discarded = vi.fn();
  const pool = {
    hasPrewarmedThread: vi.fn(() => true),
    consumePrewarmedThread: consume,
    deletePrewarmedThread: deleted,
  };
  const creation = {
    params: { prewarmedThreadManager: pool },
    async createConversation(_input: unknown, ready: Promise<void> = Promise.resolve()) {
      await ready;
      if (!this.params.prewarmedThreadManager.hasPrewarmedThread()) return null;
      return this.params.prewarmedThreadManager.consumePrewarmedThread("/same-cwd");
    },
  };
  const restore = isolateRendererPrewarmConsumption(
    { threadCreation: creation, startConversation: vi.fn() },
    discarded,
  );
  return { creation, pool, consume, discarded, deleted, restore };
}

describe("native prewarm consumption isolation", () => {
  it("keeps native pool ownership and allows matching external prewarms", async () => {
    const f = fixture();
    f.consume.mockResolvedValue(warmed("pi-draft", "codexhost/pi-native"));
    await expect(f.creation.createConversation(mode("codexhost/pi-native"))).resolves.toEqual(
      warmed("pi-draft", "codexhost/pi-native"),
    );
    expect(f.pool.hasPrewarmedThread).toHaveBeenCalledOnce();
    expect(f.pool.hasPrewarmedThread.mock.contexts[0]).toBe(f.pool);
    expect(f.consume.mock.contexts[0]).toBe(f.pool);
    expect(f.discarded).not.toHaveBeenCalled();
    expect(f.deleted).not.toHaveBeenCalled();
  });
  it("reuses an external prewarm only for the selected project at the same cwd", async () => {
    const f = fixture();
    const model = "codexhost/pi-native";
    const projectB = {
      ...mode(model),
      projectAssignment: { projectKind: "local", projectId: "b" },
    };
    const matching = warmed("matching", model, "b");
    f.consume
      .mockResolvedValueOnce(warmed("other-project", model, "a"))
      .mockResolvedValueOnce(warmed("no-project", model))
      .mockResolvedValueOnce(matching)
      .mockResolvedValueOnce(warmed("previous-project", model, "b"));

    await expect(f.creation.createConversation(projectB)).resolves.toBeNull();
    await expect(f.creation.createConversation(projectB)).resolves.toBeNull();
    await expect(f.creation.createConversation(projectB)).resolves.toEqual(matching);
    await expect(f.creation.createConversation(mode(model))).resolves.toBeNull();
    expect(f.discarded.mock.calls.flat()).toEqual([
      "other-project",
      "no-project",
      "previous-project",
    ]);
  });
  it("does not let the official entry consume an external draft at the same cwd", async () => {
    const f = fixture();
    f.consume.mockResolvedValue(warmed("pi-draft", "codexhost/pi-native"));
    await expect(f.creation.createConversation(mode("gpt-5"))).resolves.toBeNull();
    expect(f.discarded).toHaveBeenCalledExactlyOnceWith("pi-draft");
    expect(f.deleted).not.toHaveBeenCalled();
  });
  it("keeps concurrent invocation ownership across asynchronous native preparation", async () => {
    const f = fixture();
    const first = Promise.withResolvers<undefined>();
    const official = f.creation.createConversation(mode("gpt-5"), first.promise);
    f.consume.mockResolvedValueOnce(warmed("pi", "codexhost/pi-native"));
    await expect(f.creation.createConversation(mode("codexhost/pi-native"))).resolves.toEqual(
      warmed("pi", "codexhost/pi-native"),
    );
    f.consume.mockResolvedValueOnce(warmed("other-pi", "codexhost/pi-native"));
    first.resolve(undefined);
    await expect(official).resolves.toBeNull();
    expect(f.discarded).toHaveBeenCalledExactlyOnceWith("other-pi");
  });
  it("rejects wrong external configuration and official prewarm for an external creation", async () => {
    const f = fixture();
    f.consume
      .mockResolvedValueOnce(warmed("native", "gpt-5"))
      .mockResolvedValueOnce(warmed("pi", "codexhost/pi-native"));
    await expect(
      f.creation.createConversation(mode("codexhost/claude-code-native")),
    ).resolves.toBeNull();
    await expect(
      f.creation.createConversation(mode("codexhost/claude-code-native")),
    ).resolves.toBeNull();
    expect(f.deleted).toHaveBeenCalledWith("native");
    expect(f.discarded).toHaveBeenCalledWith("pi");
  });
  it("preserves official consumption and restores only its own hook", async () => {
    const f = fixture();
    f.consume.mockResolvedValue(warmed("official", "gpt-5"));
    await expect(f.creation.createConversation(mode("gpt-5"))).resolves.toEqual(
      warmed("official", "gpt-5"),
    );
    f.restore?.dispose();
    expect(f.creation.params.prewarmedThreadManager.consumePrewarmedThread).toBe(f.consume);
    expect(isolateRendererPrewarmConsumption({}, vi.fn())).toBeNull();
  });
  it.each(["throw", "reject"])(
    "rejects an incompatible prewarm even when its cleanup fails by %s",
    async (failure) => {
      const f = fixture();
      f.consume.mockResolvedValue(warmed("official", "gpt-5"));
      f.deleted.mockImplementation(() => {
        if (failure === "throw") throw new Error("Cleanup unavailable");
        return Promise.reject(new Error("Cleanup unavailable"));
      });
      await expect(f.creation.createConversation(mode("codexhost/pi-native"))).resolves.toBeNull();
      expect(f.deleted).toHaveBeenCalledExactlyOnceWith("official");
    },
  );
});

it("binds the reviewed draft setter tuple to its exact client identity", () => {
  const update = vi.fn();
  const draft = { modelSettings: null, isManuallyChanged: false };
  const row = Array<unknown>(14).fill(null);
  Object.assign(row, {
    6: "client-new-thread:a",
    7: "client-new-thread:a",
    9: update,
    10: draft,
    11: true,
    12: update,
    13: { draftSettings: draft, isNewThreadDraft: true, updateDraftSettings: update },
  });
  const context = { usesAccountPreferences: true };
  const setModel = vi.fn();
  const modelRow = Array<unknown>(24).fill(null);
  Object.assign(modelRow, {
    7: null,
    10: true,
    12: context,
    13: update,
    14: setModel,
    20: setModel,
    21: context,
    23: { ...context, setModelAndReasoningEffort: setModel },
  });
  const data = [row, modelRow];
  const element = {
    parentElement: null,
    __reactFiber$test: { updateQueue: { memoCache: { data } } },
  };
  expect(findScopedDraftModelBinding(element, "client-new-thread:a")).toEqual({
    update,
    usesAccountPreferences: true,
  });
  data.push([...row], [...modelRow]);
  expect(findScopedDraftModelBinding(element, "client-new-thread:a")?.update).toBe(update);
  data.pop();
  data.pop();
  const otherUpdate = vi.fn();
  const otherDraftRow = Object.assign([...row], {
    9: otherUpdate,
    12: otherUpdate,
    13: { draftSettings: draft, isNewThreadDraft: true, updateDraftSettings: otherUpdate },
  });
  data.push(otherDraftRow, Object.assign([...modelRow], { 13: otherUpdate }));
  expect(findScopedDraftModelBinding(element, "client-new-thread:a")).toBeNull();
  data.pop();
  data.pop();
  const root = { parentElement: null, querySelector: () => element, __reactFiber$root: {} };
  expect(findScopedDraftModelBinding(root, "client-new-thread:a")).toMatchObject({
    usesAccountPreferences: true,
  });
  modelRow[13] = vi.fn();
  expect(findScopedDraftModelBinding(element, "client-new-thread:a")).toBeNull();
  modelRow[13] = update;
  const conflicting = { usesAccountPreferences: false };
  data.push(
    Object.assign([...modelRow], {
      12: conflicting,
      21: conflicting,
      23: { ...conflicting, setModelAndReasoningEffort: setModel },
    }),
  );
  expect(findScopedDraftModelBinding(element, "client-new-thread:a")).toBeNull();
  data.pop();
  expect(findScopedDraftModelBinding(element, "client-new-thread:b")).toBeNull();
  row[12] = vi.fn();
  expect(findScopedDraftModelBinding(element, "client-new-thread:a")).toBeNull();
});
it("binds the Desktop 26.1106 model tuple without changing another draft or native defaults", () => {
  const original = { modelSettings: { model: "native" }, isManuallyChanged: false };
  let draft: Record<string, unknown> = original;
  const update = vi.fn((apply: (value: typeof draft) => typeof draft) => {
    draft = apply(draft);
  });
  const identity = Array<unknown>(14).fill(null);
  Object.assign(identity, {
    6: "client-new-thread:mac",
    7: "client-new-thread:mac",
    9: update,
    10: original,
    11: true,
    12: update,
    13: { draftSettings: original, isNewThreadDraft: true, updateDraftSettings: update },
  });
  const context = { usesAccountPreferences: false };
  const setModel = vi.fn();
  const model = Array<unknown>(25).fill(null);
  Object.assign(model, {
    11: true,
    13: context,
    14: update,
    15: setModel,
    21: setModel,
    22: context,
    24: { ...context, setModelAndReasoningEffort: setModel },
  });
  const element = {
    parentElement: null,
    __reactFiber$test: {
      updateQueue: { memoCache: { data: [identity, model] } },
      return: null,
    },
  };
  const binding = findScopedDraftModelBinding(element, "client-new-thread:mac");
  expect(binding).toMatchObject({ update, usesAccountPreferences: false });
  if (!binding) throw new Error("Missing current Desktop draft binding");
  const writer = createScopedDraftModelWriter();
  writer.apply("client-new-thread:mac", binding, "codexhost/claude-code-native");
  expect(draft.modelSettings).toMatchObject({ model: "codexhost/claude-code-native" });
  expect(draft.modelSettingsPersistAsDefault).toBe(false);
  expect(setModel).not.toHaveBeenCalled();
  writer.apply("client-new-thread:mac", binding, null);
  expect(draft.modelSettings).toBe(original.modelSettings);
  expect(findScopedDraftModelBinding(element, "client-new-thread:other")).toBeNull();
  model[14] = vi.fn();
  expect(findScopedDraftModelBinding(element, "client-new-thread:mac")).toBeNull();
  model[14] = update;
  model[21] = vi.fn();
  expect(findScopedDraftModelBinding(element, "client-new-thread:mac")).toBeNull();
});

it.each(["52-slot", "26.1103 (53-slot)", "55-slot", "reshuffled"] as const)(
  "binds the unique submit owner with a %s layout",
  (layout) => {
    const current = layout === "55-slot" || layout === "reshuffled";
    const draftId = "client-new-thread:current";
    const store = { get() {}, set() {} };
    const original = { modelSettings: { model: "native", reasoningEffort: "high" } };
    let draft = original as Record<string, unknown>;
    const update = (apply: (value: typeof draft) => typeof draft) => {
      draft = apply(draft);
    };
    const otherUpdate = () => {
      throw new Error("not the creation writer");
    };
    const modelCallback = () => {
      throw new Error("not a draft-only setter");
    };
    const settings = { model: "native", reasoning_effort: "high" };
    const activeMode = { mode: "default", settings };
    const tuple = (length: number, slots: Record<number, unknown>) => {
      const row = Object.assign(
        Array<unknown>(length).fill(Symbol.for("react.memo_cache_sentinel")),
        slots,
      );
      return layout === "reshuffled" ? [null, ...row.toReversed(), "unrelated"] : row;
    };
    const projected = { ...original.modelSettings, profile: null, isLoading: false };
    const identity = (setter: typeof update, storeView = store, draftSettings = original) =>
      tuple(14, {
        6: draftId,
        7: draftId,
        8: storeView,
        9: setter,
        10: draftSettings,
        11: true,
        12: setter,
        13: { draftSettings, isNewThreadDraft: true, updateDraftSettings: setter },
      });
    const model = (setter: typeof update, usesAccountPreferences = false) => {
      const context = { usesAccountPreferences, modelSettings: original.modelSettings };
      const result = {
        ...context,
        modelSettings: projected,
        setModelAndReasoningEffort: modelCallback,
      };
      return current
        ? tuple(37, {
            16: null,
            21: true,
            24: setter,
            25: usesAccountPreferences,
            27: modelCallback,
            32: projected,
            33: modelCallback,
            34: context,
            36: result,
          })
        : tuple(24, {
            7: null,
            10: true,
            12: context,
            13: setter,
            14: modelCallback,
            20: modelCallback,
            21: context,
            23: result,
          });
    };
    const creation = (mode = activeMode) =>
      current
        ? tuple(55, {
            42: "native",
            43: "high",
            44: settings,
            46: settings,
            47: mode,
            52: mode,
            54: { activeMode: mode },
          })
        : layout === "26.1103 (53-slot)"
          ? tuple(53, {
              40: "native",
              41: "high",
              42: settings,
              45: mode,
              50: mode,
              52: { activeMode: mode },
            })
          : tuple(52, {
              39: "native",
              40: "high",
              41: settings,
              44: mode,
              49: mode,
              51: { activeMode: mode },
            });
    const unrelated = { ...activeMode };
    const onPendingThreadCreated = current ? vi.fn() : undefined;
    const submitters = { handleSubmitLocal: vi.fn(), handleNewWorktreeConversation: vi.fn() };
    const submit = current
      ? tuple(263, { 82: activeMode, 85: draftId, 100: onPendingThreadCreated, 115: submitters })
      : tuple(264, { 80: activeMode, 83: draftId, 98: onPendingThreadCreated, 113: submitters });
    const owningCreation = creation();
    const sameFiberBypass = () => {
      throw new Error("not the submit writer");
    };
    const data = [
      owningCreation,
      ...(layout === "reshuffled" ? [["unrelated memo row"]] : []),
      model(update),
      identity(update),
      creation(unrelated),
      model(sameFiberBypass),
      identity(sameFiberBypass, { ...store }),
      model(update),
      identity(update, { ...store }),
    ];
    if (layout === "reshuffled") data.push(submit);
    else data.unshift(submit);
    const creationOwner = {
      memoizedProps: {
        onLocalSubmitStart: undefined,
        submitDisabled: false,
        onPendingThreadCreated,
      },
      updateQueue: { memoCache: { data } },
    };
    const bypassStore = current ? { ...store } : store;
    const bypass = [creation(), model(otherUpdate), identity(otherUpdate, bypassStore)];
    const element = {
      parentElement: null,
      __reactFiber$fixture: {
        updateQueue: { memoCache: { data: bypass } },
        return: creationOwner,
      },
    };
    const binding = findScopedDraftModelBinding(element, draftId);
    expect(binding?.update).toBe(update);
    expect(binding?.creationModes?.[0]).toBe(activeMode);
    if (!binding) throw new Error("Missing verified creation writer");
    const writer = createScopedDraftModelWriter();
    writer.apply(draftId, binding, "codexhost/pi-native");
    expect(draft.modelSettings).toMatchObject({ model: "codexhost/pi-native" });
    expect(draft.modelSettingsPersistAsDefault).toBe(false);
    writer.apply(draftId, binding, null);
    expect(draft.modelSettings).toBe(original.modelSettings);
    const size = data.length;
    data.push(creation(), model(otherUpdate), identity(otherUpdate, { ...store }));
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
    data.splice(size);

    bypass[2] = identity(otherUpdate, bypassStore, { ...original });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
    bypass[2] = identity(otherUpdate, bypassStore);
    bypass[1] = model(otherUpdate, true);
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
    bypass[1] = model(otherUpdate);

    const ownerIndex = data.indexOf(owningCreation);
    data[ownerIndex] = creation(unrelated);
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
    data[ownerIndex] = owningCreation;

    submit.push(unrelated);
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
    submit.pop();
    Object.freeze(activeMode);
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
  },
);

it.each([
  ["26.1204", false],
  ["26.1204", true],
  ["26.1209", false],
  ["26.1209", true],
] as const)(
  "binds the Desktop %s inlined model hook and rejects unverified or conflicting writers (usesAccountPreferences=%s)",
  (version, usesAccountPreferences) => {
    const draftId = "client-new-thread:261204";
    const store = { get() {}, set() {} };
    const original = { modelSettings: { model: "native", reasoningEffort: "high" } };
    let draft = original as Record<string, unknown>;
    const update = (apply: (value: typeof draft) => typeof draft) => {
      draft = apply(draft);
    };
    const otherUpdate = () => {
      throw new Error("not the creation writer");
    };
    const projected = { ...original.modelSettings, profile: null, isLoading: false };
    const settings = { model: "native", reasoning_effort: "high" };
    const activeMode = { mode: "default", settings };
    const tuple = (length: number, slots: Record<number, unknown>) =>
      Object.assign(Array<unknown>(length).fill(Symbol.for("react.memo_cache_sentinel")), slots);

    const identity = (setter: typeof update, draftSettings = original) =>
      tuple(14, {
        6: draftId,
        7: draftId,
        8: store,
        9: setter,
        10: draftSettings,
        11: true,
        12: setter,
        13: { draftSettings, isNewThreadDraft: true, updateDraftSettings: setter },
      });

    const inlinedModel = (
      setter: typeof update,
      options: {
        defaultMode?: unknown;
        callbackMode?: unknown;
        extraDefaultBool?: boolean;
        extraCallbackBool?: boolean;
        storeInCallback?: unknown;
        storeInResult?: unknown;
        setterOutsideDeps?: boolean;
      } = {},
    ) => {
      const defaultMode = "defaultMode" in options ? options.defaultMode : usesAccountPreferences;
      const callbackMode =
        "callbackMode" in options ? options.callbackMode : usesAccountPreferences;
      const storeInResult = "storeInResult" in options ? options.storeInResult : store;
      const unmapModel = vi.fn();
      const showError = vi.fn();
      const nextTurnRaw = vi.fn();
      const nextTurn = vi.fn();
      const setDefaultModel = vi.fn();
      const setModel = vi.fn();
      const result = {
        modelSettings: projected,
        setDefaultModelAndReasoningEffort: setDefaultModel,
        setModelAndReasoningEffortForNextTurn: vi.fn(),
        setModelAndReasoningEffort: setModel,
      };
      const row = tuple(125, {
        50: options.setterOutsideDeps ? setter : null,
        64: projected,
        90: true,
        91: true,
        92: false,
        95: store,
        96: showError,
        97: options.extraDefaultBool ? true : null,
        98: defaultMode,
        99: null,
        100: setDefaultModel,
        101: unmapModel,
        102: null,
        105: true,
        108: options.storeInCallback ?? store,
        109: setDefaultModel,
        110: ["default", "local", "/repo"],
        111: options.extraCallbackBool ? false : undefined,
        112: options.setterOutsideDeps ? vi.fn() : setter,
        113: callbackMode,
        114: nextTurn,
        115: nextTurnRaw,
        116: setModel,
        117: unmapModel,
        118: null,
        119: projected,
        120: storeInResult,
        121: setDefaultModel,
        122: setModel,
        123: nextTurn,
        124: result,
      });
      if (version === "26.1209") {
        // Saving the catalog default also captures the store and default setter.
        const save = vi.fn();
        row.splice(101, 0, null, null, store, setDefaultModel, save, null, null, true, save, {});
      }
      return row;
    };

    const creation = (mode = activeMode) =>
      tuple(57, {
        41: "native",
        42: "high",
        43: settings,
        46: mode,
        53: mode,
        56: { activeMode: mode },
      });
    const submitters = { handleSubmitLocal: vi.fn(), handleNewWorktreeConversation: vi.fn() };
    const submit = tuple(263, { 82: activeMode, 85: draftId, 115: submitters });

    const modelRow = inlinedModel(update);
    const data = [submit, creation(), modelRow, identity(update)];
    const element = {
      parentElement: null,
      __reactFiber$261204: { updateQueue: { memoCache: { data } } },
    };

    const binding = findScopedDraftModelBinding(element, draftId);
    expect(binding).toEqual({
      update,
      usesAccountPreferences,
      modelSettings: projected,
      creationModes: [activeMode],
    });
    if (!binding) throw new Error(`Missing Desktop ${version} draft binding`);

    const writer = createScopedDraftModelWriter();
    writer.apply(draftId, binding, "codexhost/claude-code-native");
    expect(draft.modelSettings).toMatchObject({
      model: "codexhost/claude-code-native",
      usesAccountPreferences,
    });
    expect(draft.modelSettingsPersistAsDefault).toBe(false);
    writer.apply(draftId, binding, null);
    expect(draft.modelSettings).toBe(original.modelSettings);

    // Wrong draft ID is rejected.
    expect(findScopedDraftModelBinding(element, "client-new-thread:other")).toBeNull();

    // Setter outside setModelAndReasoningEffort's captured dependency block is rejected.
    data[2] = inlinedModel(update, { setterOutsideDeps: true });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();

    // Conflicting usesAccountPreferences between default and draft callbacks is rejected.
    data[2] = inlinedModel(update, { callbackMode: !usesAccountPreferences });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();

    // Missing usesAccountPreferences in either callback block is rejected.
    data[2] = inlinedModel(update, { defaultMode: undefined });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
    data[2] = inlinedModel(update, { callbackMode: undefined });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();

    // Ambiguous extra boolean in either callback block is rejected.
    data[2] = inlinedModel(update, { extraDefaultBool: true });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
    data[2] = inlinedModel(update, { extraCallbackBool: true });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();

    // An unrelated save callback cannot supply the draft setter's store.
    data[2] = inlinedModel(update, { storeInCallback: { get() {}, set() {} } });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();

    // Unverified store reference is rejected.
    data[2] = inlinedModel(update, { storeInResult: { get() {}, set() {} } });
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();

    // Restore valid row and verify a second writer with a conflicting mode is rejected.
    data[2] = modelRow;
    data.push(
      inlinedModel(otherUpdate, {
        defaultMode: !usesAccountPreferences,
        callbackMode: !usesAccountPreferences,
      }),
      identity(otherUpdate),
    );
    expect(findScopedDraftModelBinding(element, draftId)).toBeNull();
  },
);

it("keeps drafts independent and restores native settings without default persistence", () => {
  const writer = createScopedDraftModelWriter();
  const original = {
    modelSettings: { model: "gpt-5", profile: "work", reasoningEffort: "high" },
    isManuallyChanged: false,
  };
  let a: Record<string, unknown> = original;
  let b: Record<string, unknown> = original;
  const setA = (f: (value: typeof a) => typeof a) => {
    a = f(a);
  };
  const setB = (f: (value: typeof b) => typeof b) => {
    b = f(b);
  };
  writer.apply("a", { update: setA, usesAccountPreferences: false }, "codexhost/pi-native");
  expect(a.modelSettingsPersistAsDefault).toBe(false);
  expect(b).toBe(original);
  writer.apply("b", { update: setB, usesAccountPreferences: true }, "codexhost/claude-code-native");
  writer.apply("a", { update: setA, usesAccountPreferences: false }, null);
  expect(a.modelSettings).toBe(original.modelSettings);
  expect((b.modelSettings as { model: string }).model).toBe("codexhost/claude-code-native");
  writer.dispose();
  expect(b.modelSettings).toBe(original.modelSettings);
});

it("seeds Standard and the Role settings in the native draft while retaining later explicit changes", () => {
  let draft: Record<string, unknown> = {
    modelSettings: { model: "original", reasoningEffort: "high" },
    serviceTier: { value: "priority" },
  };
  const restore = seedScopedDraftRoleSettings(
    {
      usesAccountPreferences: false,
      update: (change) => {
        draft = change(draft);
      },
    },
    { id: "role-model" },
    "medium",
  );
  expect(draft).toMatchObject({
    modelSettings: { model: "role-model", reasoningEffort: "medium" },
    modelSettingsPersistAsDefault: false,
    serviceTier: { value: "default" },
  });
  const manualSettings = { model: "user-selected", reasoningEffort: "low" };
  draft = { ...draft, modelSettings: manualSettings };
  restore?.restore();
  expect(draft).toMatchObject({
    modelSettings: manualSettings,
    serviceTier: { value: "priority" },
  });
});

it.each([
  { model: undefined, effort: "medium", expectedModel: "account-model", expectedEffort: "medium" },
  { model: { id: "role-a" }, effort: undefined, expectedModel: "role-a", expectedEffort: null },
])(
  "replaces Role defaults using the account settings before React commits",
  ({ model, effort, expectedModel, expectedEffort }) => {
    let draft: Record<string, unknown> = {
      modelSettings: null,
      serviceTier: { value: "priority" },
    };
    const update = (apply: (draft: Record<string, unknown>) => Record<string, unknown>) => {
      draft = apply(draft);
    };
    const roleA = seedScopedDraftRoleSettings(
      {
        update,
        usesAccountPreferences: false,
        modelSettings: { model: "account-model", reasoningEffort: "low" },
      },
      { id: "role-a" },
      "high",
    );
    const roleB = seedScopedDraftRoleSettings(
      {
        update,
        usesAccountPreferences: false,
        modelSettings: { model: "role-a", reasoningEffort: "high" },
      },
      model,
      effort,
      roleA,
    );
    expect(draft.modelSettings).toMatchObject({
      model: expectedModel,
      reasoningEffort: expectedEffort,
    });
    roleB?.restore();
    expect(draft).toMatchObject({ modelSettings: null, serviceTier: { value: "priority" } });
  },
);

it("keeps the native model when restoring an external carrier before a Thinking-only Role", () => {
  const draftId = "client-new-thread:role";
  const writer = createScopedDraftModelWriter();
  let draft: Record<string, unknown> = { modelSettings: null };
  const binding = {
    usesAccountPreferences: false,
    modelSettings: { model: "account-model", reasoningEffort: "low" },
    update: (apply: (draft: Record<string, unknown>) => Record<string, unknown>) => {
      draft = apply(draft);
    },
  };
  writer.apply(draftId, binding, "codexhost/pi-native");
  const staleBinding = {
    ...binding,
    modelSettings: { model: "codexhost/pi-native", reasoningEffort: "low" },
  };
  const restoredDefaults = writer.apply(draftId, staleBinding, null);
  expect(draft.modelSettings).toBeNull();
  seedScopedDraftRoleSettings(
    { ...staleBinding, modelSettings: restoredDefaults ?? staleBinding.modelSettings },
    undefined,
    "high",
  );
  expect(draft.modelSettings).toMatchObject({ model: "account-model", reasoningEffort: "high" });
});

it.each(["restore", "dispose"])(
  "restores native settings when %s precedes queued draft updaters",
  (operation) => {
    const writer = createScopedDraftModelWriter();
    const original = { modelSettings: { model: "native-model" }, isManuallyChanged: false };
    let draft: Record<string, unknown> = original;
    const queued: ((current: typeof draft) => typeof draft)[] = [];
    const binding = {
      usesAccountPreferences: false,
      update: (updater: (current: typeof draft) => typeof draft) => {
        queued.push(updater);
      },
    };
    writer.apply("draft", binding, "codexhost/pi-native");
    writer.apply("draft", binding, "codexhost/claude-code-native");
    if (operation === "restore") writer.apply("draft", binding, null);
    else writer.dispose();
    for (const updater of queued) draft = updater(draft);
    expect(draft).toEqual(original);
    expect(writer.has("draft")).toBe(false);
    expect(writer.model("draft")).toBeNull();
  },
);

it("keeps the original native settings across queued external selections", () => {
  const writer = createScopedDraftModelWriter();
  const original = { modelSettings: { model: "native-model" }, isManuallyChanged: false };
  let draft: Record<string, unknown> = original;
  const queued: ((current: typeof draft) => typeof draft)[] = [];
  const binding = {
    usesAccountPreferences: false,
    update: (updater: (current: typeof draft) => typeof draft) => {
      queued.push(updater);
    },
  };
  writer.apply("draft", binding, "codexhost/pi-native");
  writer.apply("draft", binding, "codexhost/claude-code-native");
  for (const updater of queued.splice(0)) draft = updater(draft);
  expect(draft.modelSettings).toMatchObject({ model: "codexhost/claude-code-native" });
  writer.apply("draft", binding, null);
  for (const updater of queued) draft = updater(draft);
  expect(draft).toEqual(original);
  expect(writer.has("draft")).toBe(false);
});

it.each([false, true])(
  "updates the native settings mode even when the transport Model is unchanged (%s)",
  (usesAccountPreferences) => {
    const writer = createScopedDraftModelWriter();
    const original = { modelSettings: null, isManuallyChanged: false };
    let draft: Record<string, unknown> = original;
    const update = (f: (current: typeof draft) => typeof draft) => {
      draft = f(draft);
    };
    writer.apply(
      "draft",
      { update, usesAccountPreferences: !usesAccountPreferences },
      "codexhost/pi-native",
    );
    writer.apply("draft", { update, usesAccountPreferences }, "codexhost/pi-native");
    expect(draft.modelSettings).toMatchObject({
      model: "codexhost/pi-native",
      usesAccountPreferences,
    });
    writer.dispose();
    expect(draft.modelSettings).toBeNull();
  },
);
