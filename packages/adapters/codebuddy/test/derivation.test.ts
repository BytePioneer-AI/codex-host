import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeSessionRefSchema, nativeCheckpointRefSchema } from "@codexhost/shared-contracts";
import { assertCopiedPrefix, deriveCodeBuddySession, retainedRowCount } from "../src/derivation.js";
import {
  codeBuddyCanonicalCwd,
  codeBuddyNativeHistory,
  nativeHistoryRows,
  snapshotFromHistory,
} from "../src/history.js";
import { CodeBuddySession } from "../src/session.js";
import { modelRef } from "../src/configuration.js";
import type { CodeBuddyClientFactory } from "../src/acp-client.js";
import { configOptions, fixture } from "./fixtures.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const ref = nativeSessionRefSchema.parse({
  harnessId: "codebuddy",
  nativeSessionId: "source",
  formatVersion: 1,
});
const checkpoint = nativeCheckpointRefSchema.parse({
  harnessId: "codebuddy",
  nativeSessionId: "source",
  checkpointId: "u1",
  formatVersion: 1,
});
const rows = [
  { id: "u1", type: "message", role: "user", content: "one" },
  {
    id: "a1",
    parentId: "u1",
    type: "message",
    role: "assistant",
    content: "answer",
    status: "completed",
  },
  {
    id: "tool",
    parentId: "a1",
    type: "function_call",
    name: "Read",
    callId: "call",
    arguments: {},
  },
  {
    id: "result",
    parentId: "tool",
    type: "function_call_result",
    callId: "call",
    output: "file",
    status: "completed",
  },
  { id: "u2", parentId: "result", type: "message", role: "user", content: "two" },
  {
    id: "a2",
    parentId: "u2",
    type: "message",
    role: "assistant",
    content: "last",
    status: "completed",
  },
];
const jsonl = (items: unknown[]) => items.map((row) => JSON.stringify(row)).join("\n") + "\n";

async function setup(
  options: {
    advertised?: boolean;
    sourceRows?: Record<string, unknown>[];
    corrupt?: boolean;
    badRewind?: boolean;
    forkFailure?: boolean;
    sourceRace?: boolean;
    copyFailure?: boolean;
    cleanupFailure?: boolean;
    stripCopySessionId?: boolean;
  } = {},
) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "cb-derive-"));
  roots.push(cwd);
  const environment = { CODEBUDDY_CONFIG_DIR: path.join(cwd, "config") };
  const directory = path.join(environment.CODEBUDDY_CONFIG_DIR, "projects", "fixture");
  await mkdir(directory, { recursive: true });
  const file = (id: string) => path.join(directory, `${id}.jsonl`);
  const original: Record<string, unknown>[] = (options.sourceRows ?? rows).map((row) => ({
    ...row,
    sessionId: "source",
    cwd: row.cwd ?? cwd,
  }));
  const contents = jsonl(original);
  await writeFile(file("source"), contents);
  const close = vi.fn(async () => {}),
    prompt = vi.fn(),
    rollback = vi.fn();
  const copy = vi.fn(async (_cwd: string, _source: string, target: string) => {
    if (options.copyFailure) throw Error("copy failed");
    const copiedRows = options.stripCopySessionId
      ? original.map((row) => {
          const clone: Record<string, unknown> = { ...row };
          delete clone.sessionId;
          if (clone.providerData && typeof clone.providerData === "object") {
            const providerData = { ...(clone.providerData as Record<string, unknown>) };
            delete providerData.goalStatus;
            delete providerData.goalSnapshot;
            delete providerData.goalScopeId;
            clone.providerData = providerData;
          }
          return clone;
        })
      : original;
    await writeFile(
      file(target),
      jsonl([...copiedRows, { type: "session-meta", sessionId: target, meta: {} }]),
    );
  });
  const removeCopy = vi.fn(async () => {});
  const factory: CodeBuddyClientFactory = (context) => ({
    removeCopy: async () => {
      removeCopy();
      if (options.cleanupFailure) throw new Error("native cleanup failed");
      if (!context.temporarySessionId) throw new Error("missing owned copy");
      await rm(file(context.temporarySessionId), { force: true });
    },
    initialize: async () => ({}),
    open: async () => {
      context.handlers.update({
        sessionId: "source",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands:
            options.advertised === false ? [] : [{ name: "fork", description: "Fork" }],
        },
      });
      return { configOptions: configOptions() };
    },
    prompt: async (_sessionId, text) => {
      prompt(text);
      if (options.forkFailure) throw Error("fork failed");
      const clones = original.map((row) => {
        const rest: Record<string, unknown> = { ...row };
        delete rest.sessionId;
        return {
          ...rest,
          id: `new-${row.id}`,
          ...(row.parentId ? { parentId: `new-${row.parentId}` } : {}),
        };
      });
      if (options.corrupt && clones[0]) Object.assign(clones[0], { content: "changed" });
      await writeFile(
        file("derived"),
        jsonl([
          ...clones,
          {
            id: "fork-command",
            parentId: `new-${original.at(-1)?.id}`,
            type: "message",
            role: "user",
            content: "/fork",
            sessionId: "derived",
            cwd,
          },
        ]),
      );
      if (options.sourceRace)
        await writeFile(
          file("source"),
          contents + jsonl([{ type: "session-meta", sessionId: "source", meta: {} }]),
        );
      context.handlers.update({
        sessionId: context.temporarySessionId ?? "",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { "codebuddy.ai/sessionReset": true, "codebuddy.ai/newSessionId": "derived" },
        },
      });
      return { stopReason: "end_turn" };
    },
    rollback: async (_sessionId, point) => {
      rollback(point);
      if (!options.badRewind)
        await writeFile(
          file("derived"),
          (await readFile(file("derived"), "utf8")) +
            jsonl([
              {
                type: "resend-fork-notice",
                id: "rewind",
                ...(point ? { parentId: point } : {}),
                providerData: { skipRun: true, resendForkNotice: true },
              },
            ]),
        );
      return { applied: true, actualForkPointId: point };
    },
    configure: async () => ({}),
    cancel: async () => {},
    answer: async () => {},
    close,
  });
  const input = { kind: "fork" as const, cwd, sourceRef: ref, checkpoint };
  const run = (override = {}) =>
    deriveCodeBuddySession({
      input,
      factory,
      environment,
      copy,
      signal: new AbortController().signal,
      ...override,
    });
  return {
    cwd,
    environment,
    file,
    contents,
    copy,
    prompt,
    close,
    rollback,
    removeCopy,
    run,
    input,
    factory,
  };
}

describe("native CodeBuddy derivation", () => {
  it("forks through the complete tool suffix and keeps source bytes and stable native IDs", async () => {
    const fixture = await setup();
    const derived = await fixture.run();
    expect(fixture.prompt).toHaveBeenCalledWith("/fork");
    expect(fixture.rollback).toHaveBeenCalledWith("new-result");
    expect(fixture.close).toHaveBeenCalledOnce();
    expect(fixture.removeCopy).toHaveBeenCalledOnce();
    await expect(
      readFile(fixture.file(fixture.copy.mock.calls[0]?.[2] ?? "missing-copy"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(fixture.file("source"), "utf8")).toBe(fixture.contents);
    const history = await codeBuddyNativeHistory(
      fixture.cwd,
      derived.nativeRef,
      fixture.environment,
    );
    expect(nativeHistoryRows(history.contents).map((row) => row.id)).toEqual([
      "new-u1",
      "new-a1",
      "new-tool",
      "new-result",
    ]);
    expect(
      snapshotFromHistory(history.contents, derived.nativeRef, fixture.cwd).turns[0]?.checkpoint
        ?.checkpointId,
    ).toBe("new-u1");
    expect(
      await codeBuddyNativeHistory(fixture.cwd, derived.nativeRef, fixture.environment),
    ).toEqual(history);
  });

  it.each(['{"prompt":"unfinished', '{"prompt":"discarded"}'])(
    "forks the last Turn past a discarded aborted Agent call: %s",
    async (argumentsText) => {
      const fixture = await setup({
        sourceRows: [
          ...rows,
          {
            id: "discarded-agent",
            parentId: "a2",
            type: "function_call",
            name: "Agent",
            callId: "aborted-agent",
            arguments: argumentsText,
            status: "incomplete",
            providerData: { isPartialAborted: true, discard: true },
          },
        ],
      });
      const derived = await fixture.run({
        input: { ...fixture.input, checkpoint: { ...checkpoint, checkpointId: "u2" } },
      });
      const history = await codeBuddyNativeHistory(
        fixture.cwd,
        derived.nativeRef,
        fixture.environment,
      );
      expect(nativeHistoryRows(history.contents).map((row) => row.id)).toEqual([
        ...rows.map((row) => `new-${row.id}`),
        "new-discarded-agent",
      ]);
      const snapshot = snapshotFromHistory(history.contents, derived.nativeRef, fixture.cwd);
      expect(snapshot.turns[1]).toMatchObject({
        nativeTurnRef: { nativeTurnKey: "new-u2" },
        items: [{ item: { type: "agentMessage", text: "last" } }],
        outcome: { status: "succeeded" },
      });
      expect(snapshot.turns[1]?.items).toHaveLength(1);
      expect(await readFile(fixture.file("source"), "utf8")).toBe(fixture.contents);
    },
  );

  it.each([
    { status: "completed", providerData: { isPartialAborted: true, discard: true } },
    { status: "incomplete", providerData: { isPartialAborted: true } },
    { status: "incomplete", providerData: { discard: true } },
    { status: "incomplete", providerData: {} },
  ])(
    "still rejects a retained unfinished Agent without discarded-abort evidence: %j",
    async (state) => {
      const fixture = await setup({
        sourceRows: [
          ...rows,
          {
            id: "pending-agent",
            parentId: "a2",
            type: "function_call",
            name: "Agent",
            callId: "pending-agent",
            arguments: { prompt: "unfinished delegation" },
            ...state,
          },
        ],
      });
      await expect(
        fixture.run({
          input: { ...fixture.input, checkpoint: { ...checkpoint, checkpointId: "u2" } },
        }),
      ).rejects.toThrow("Retained Agent delegation is incomplete");
      expect(fixture.copy).not.toHaveBeenCalled();
    },
  );

  it("removes the owned copy on a failure after native Fork", async () => {
    const fixture = await setup({ corrupt: true });
    await expect(fixture.run()).rejects.toThrow("exact history prefix");
    expect(fixture.removeCopy).toHaveBeenCalledOnce();
    await expect(
      readFile(fixture.file(fixture.copy.mock.calls[0]?.[2] ?? "missing-copy"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(fixture.file("source"), "utf8")).toBe(fixture.contents);
  });

  it("does not return a successful derivation if native cleanup fails", async () => {
    const fixture = await setup({ cleanupFailure: true });
    await expect(fixture.run()).rejects.toThrow("native cleanup failed");
    expect(fixture.removeCopy).toHaveBeenCalledOnce();
    expect(fixture.close).toHaveBeenCalledOnce();
  });

  it("reports retained temporary data without hiding the original Fork failure", async () => {
    const fixture = await setup({ forkFailure: true, cleanupFailure: true });
    await expect(fixture.run()).rejects.toThrow(
      /fork failed; temporary Session .* could not be removed/u,
    );
    expect(fixture.removeCopy).toHaveBeenCalledOnce();
    expect(fixture.close).toHaveBeenCalledOnce();
  });

  it("uses explicit rollback configuration before inherited configuration", async () => {
    const fixture = await setup();
    const result = await fixture.run({
      input: {
        kind: "rollbackLastTurn",
        cwd: fixture.cwd,
        sourceRef: ref,
        model: modelRef("other"),
        permissionModeId: "plan",
        thinkingOptionId: "high",
      },
      state: {
        effectiveModel: modelRef("native/model"),
        effectivePermissionModeId: "default",
        effectiveThinkingOptionId: "low",
      },
    });
    expect(result).toMatchObject({
      model: modelRef("other"),
      permissionModeId: "plan",
      thinkingOptionId: "high",
    });
    expect(fixture.rollback).toHaveBeenCalledWith("new-result");
  });

  it.each([
    ["advertised", { advertised: false }, "does not advertise"],
    ["corrupted native prefix", { corrupt: true }, "exact history prefix"],
    ["unpersisted rewind", { badRewind: true }, "did not persist"],
    ["native error", { forkFailure: true }, "fork failed"],
    ["source changed", { sourceRace: true }, "Source history changed"],
  ])("fails closed and retires the process for %s", async (_name, options, message) => {
    const fixture = await setup(options);
    await expect(fixture.run()).rejects.toThrow(message);
    expect(fixture.close).toHaveBeenCalledOnce();
    if ("advertised" in options && options.advertised === false)
      expect(fixture.prompt).not.toHaveBeenCalled();
  });

  it("does not start ACP work after a failed copy or an invalid checkpoint", async () => {
    const fixture = await setup({ copyFailure: true });
    await expect(fixture.run()).rejects.toThrow("copy failed");
    expect(fixture.prompt).not.toHaveBeenCalled();
    await expect(
      fixture.run({
        input: { ...fixture.input, checkpoint: { ...checkpoint, checkpointId: "missing" } },
      }),
    ).rejects.toMatchObject({ code: "checkpointNotFound" });
    expect(fixture.copy).toHaveBeenCalledOnce();
  });

  it("closes an administrative client when adapter shutdown aborts derivation", async () => {
    const fixture = await setup();
    const controller = new AbortController();
    controller.abort();
    await expect(fixture.run({ signal: controller.signal })).rejects.toThrow("closed during Fork");
    expect(fixture.close).toHaveBeenCalledOnce();
    expect(fixture.prompt).not.toHaveBeenCalled();
  });

  it("rejects foreign inherited history outside the private verified-copy transaction", async () => {
    const fixture = await setup();
    await fixture.copy(fixture.cwd, "source", "copy");
    const target = { ...ref, nativeSessionId: "copy" };
    await expect(codeBuddyNativeHistory(fixture.cwd, target, fixture.environment)).rejects.toThrow(
      "different Session identity",
    );
    await expect(
      codeBuddyNativeHistory(fixture.cwd, target, fixture.environment, fixture.contents),
    ).resolves.toBeDefined();
    await writeFile(fixture.file("copy"), fixture.contents.replace('"one"', '"tampered"'));
    await expect(
      codeBuddyNativeHistory(fixture.cwd, target, fixture.environment, fixture.contents),
    ).rejects.toThrow("different Session identity");
  });

  it.each(["fork", "rollbackLastTurn"] as const)(
    "accepts %s when native --fork-session strips sessionId and per-session goal metadata",
    async (kind) => {
      const fixture = await setup({
        stripCopySessionId: true,
        sourceRows: rows.map((row, index) =>
          index === 0
            ? {
                ...row,
                providerData: {
                  startsNewUserRequest: true,
                  goalStatus: { id: "goal-1" },
                  goalSnapshot: { step: 1 },
                  goalScopeId: "scope-1",
                },
              }
            : row,
        ),
      });
      const derived = await fixture.run({
        input:
          kind === "fork"
            ? fixture.input
            : { kind: "rollbackLastTurn", cwd: fixture.cwd, sourceRef: ref },
      });
      expect(fixture.rollback).toHaveBeenCalledWith("new-result");
      const history = await codeBuddyNativeHistory(
        fixture.cwd,
        derived.nativeRef,
        fixture.environment,
      );
      expect(nativeHistoryRows(history.contents).map((row) => row.id)).toEqual([
        "new-u1",
        "new-a1",
        "new-tool",
        "new-result",
      ]);
      expect(await readFile(fixture.file("source"), "utf8")).toBe(fixture.contents);
    },
  );

  it.each([
    [
      "mutates content after stripping sessionId",
      (row: Record<string, unknown>) => ({ ...row, content: "tampered" }),
    ],
    [
      "changes logicalParentId",
      (row: Record<string, unknown>) => ({ ...row, logicalParentId: "wrong" }),
    ],
    [
      "injects a foreign sessionId",
      (row: Record<string, unknown>) => ({ ...row, sessionId: "foreign" }),
    ],
    [
      "mutates goalStatus instead of omitting it",
      (row: Record<string, unknown>) => ({
        ...row,
        providerData: { goalStatus: { id: "tampered" } },
      }),
    ],
  ])("still rejects a native --fork-session copy that %s", async (_label, mutate) => {
    const fixture = await setup({
      sourceRows: rows.map((row, index) =>
        index === 0 ? { ...row, providerData: { goalStatus: { id: "goal-1" } } } : row,
      ),
    });
    const copy = vi.fn(async (_cwd: string, _source: string, target: string) => {
      const copied = nativeHistoryRows(fixture.contents).map((row, index) => {
        const clone: Record<string, unknown> = { ...row };
        delete clone.sessionId;
        return index === 0 ? mutate(clone) : clone;
      });
      await writeFile(
        fixture.file(target),
        jsonl([...copied, { type: "session-meta", sessionId: target, meta: {} }]),
      );
    });
    await expect(fixture.run({ copy })).rejects.toThrow(
      /changed the source prefix|different Session identity/u,
    );
    expect(fixture.prompt).not.toHaveBeenCalled();
  });

  it("recognizes sessionId-stripped rows as inherited across a missing historical cwd", async () => {
    const fixture = await setup({
      stripCopySessionId: true,
      sourceRows: rows.map((row) => ({ ...row, cwd: "/nonexistent/historical/cwd" })),
    });
    await fixture.copy(fixture.cwd, "source", "copy");
    const target = { ...ref, nativeSessionId: "copy" };
    await expect(
      codeBuddyNativeHistory(fixture.cwd, target, fixture.environment, fixture.contents),
    ).resolves.toBeDefined();
  });
});

describe("native rewind and configuration restoration", () => {
  it("excludes the next command's caveat and permits removal of the only Turn", () => {
    const caveat = {
      type: "message",
      id: "caveat",
      role: "user",
      content: [
        {
          type: "input_text",
          text: '<system-reminder data-role="command-caveat">notice</system-reminder>',
        },
      ],
      providerData: { skipRun: true },
    };
    const command = {
      type: "message",
      id: "command",
      parentId: "caveat",
      role: "user",
      content: [{ type: "input_text", text: "<command-name>/cost</command-name>" }],
      providerData: { skipRun: true },
    };
    const input = { kind: "rollbackLastTurn" as const, cwd: "/tmp", sourceRef: ref };
    expect(retainedRowCount(input, jsonl([caveat, command]))).toBe(0);
    expect(() => retainedRowCount(input, "")).toThrow("no Turn");
    const root = jsonl([
      ...rows,
      { type: "resend-fork-notice", id: "rewind", providerData: { resendForkNotice: true } },
    ]);
    expect(nativeHistoryRows(root)).toEqual([]);
    expect(
      nativeHistoryRows(
        root + jsonl([{ id: "new", type: "message", role: "user", content: "next" }]),
      ),
    ).toHaveLength(1);
  });

  it("checks parent edges as well as message content", () => {
    expect(() =>
      assertCopiedPrefix(
        rows,
        rows.map((row) => ({ ...row, parentId: undefined })),
      ),
    ).toThrow("exact history prefix");
  });

  it("accepts remapped prompt-context links and omitted goal metadata in /fork while rejecting tampering", () => {
    const source = [
      {
        id: "u1",
        type: "message",
        role: "user",
        content: "one",
        providerData: { goalStatus: { id: "g1" }, goalSnapshot: {}, goalScopeId: "s1" },
      },
      {
        id: "ctx1",
        parentId: "u1",
        type: "message",
        role: "user",
        content: "<system-reminder>ctx</system-reminder>",
        providerData: { isMeta: true, __codebuddyPromptContextFor: "u1" },
      },
      {
        id: "ctx2",
        parentId: "ctx1",
        type: "message",
        role: "user",
        content: "<system-reminder>orphan</system-reminder>",
        providerData: { isMeta: true, __codebuddyPromptContextFor: "outside-id" },
      },
    ];
    const valid = [
      {
        id: "new-u1",
        type: "message",
        role: "user",
        content: "one",
        providerData: {},
      },
      {
        id: "new-ctx1",
        parentId: "new-u1",
        type: "message",
        role: "user",
        content: "<system-reminder>ctx</system-reminder>",
        providerData: { isMeta: true, __codebuddyPromptContextFor: "new-u1" },
      },
      {
        id: "new-ctx2",
        parentId: "new-ctx1",
        type: "message",
        role: "user",
        content: "<system-reminder>orphan</system-reminder>",
        providerData: { isMeta: true },
      },
    ];
    expect(() => assertCopiedPrefix(source, valid)).not.toThrow();
    expect(() =>
      assertCopiedPrefix(source, [
        valid[0]!,
        {
          ...valid[1]!,
          providerData: { isMeta: true, __codebuddyPromptContextFor: "wrong-id" },
        },
        valid[2]!,
      ]),
    ).toThrow("exact history prefix");
    expect(() =>
      assertCopiedPrefix(source, [
        { ...valid[0]!, providerData: { goalStatus: { id: "tampered" } } },
        valid[1]!,
        valid[2]!,
      ]),
    ).toThrow("exact history prefix");
  });

  it("restores saved derived settings on reload and lets caller selections override them", async () => {
    const nativeRef = {
      ...ref,
      locator: {
        codebuddyDerived: 1,
        configuration: { model: "other", mode: "plan", thinking: "high" },
      },
    };
    const f = fixture();
    const session = new CodeBuddySession(
      { kind: "resume", cwd: process.cwd(), nativeRef },
      process.env,
      f.clientFactory,
      async () => "",
    );
    try {
      await session.initialize();
      expect(session.initialState).toMatchObject({
        effectiveModel: modelRef("other"),
        effectivePermissionModeId: "plan",
        effectiveThinkingOptionId: "high",
        nativeRef,
      });
    } finally {
      await session.close();
    }
    const explicit = new CodeBuddySession(
      { kind: "resume", cwd: process.cwd(), nativeRef, model: modelRef("native/model") },
      process.env,
      f.clientFactory,
      async () => "",
    );
    try {
      await explicit.initialize();
      expect(explicit.initialState.effectiveModel).toEqual(modelRef("native/model"));
      expect(explicit.initialState.nativeRef?.locator).toMatchObject({
        configuration: { model: "native/model", mode: "plan", thinking: "high" },
      });
    } finally {
      await explicit.close();
    }
  });

  it.each([
    [
      "non-reasoning default model (supportsReasoning: false)",
      {
        modelId: "default-model",
        supportsReasoning: false,
        effortOptions: [] as Array<{ value: string; name: string }>,
        thoughtCurrent: "enabled",
      },
    ],
    [
      "reasoning model whose effortOptions exclude native default thought_level",
      {
        modelId: "restricted-model",
        supportsReasoning: true,
        effortOptions: [{ value: "high", name: "high" }],
        thoughtCurrent: "enabled",
      },
    ],
  ])(
    "derives and opens a session without failing when native thought_level is unavailable for %s",
    async (_label, scenario) => {
      const derivedOptions = [
        {
          id: "model",
          currentValue: scenario.modelId,
          options: [
            { value: scenario.modelId, name: scenario.modelId },
            { value: "native/model", name: "Native Model" },
          ],
        },
        {
          id: "mode",
          currentValue: "default",
          options: ["default", "plan", "fullAccess"].map((value) => ({ value, name: value })),
        },
        {
          id: "thought_level",
          currentValue: scenario.thoughtCurrent,
          options: ["low", "high", "enabled"].map((value) => ({ value, name: value })),
        },
      ];
      const availableModels = [
        {
          modelId: scenario.modelId,
          name: scenario.modelId,
          _meta: {
            supportsReasoning: scenario.supportsReasoning,
            effortOptions: scenario.effortOptions,
          },
        },
        {
          modelId: "native/model",
          name: "Native Model",
          _meta: {
            supportsReasoning: true,
            effortOptions: [
              { value: "low", name: "low" },
              { value: "high", name: "high" },
            ],
          },
        },
      ];
      const fixture = await setup();
      const configureCalls: Array<[string, string]> = [];
      const factory: CodeBuddyClientFactory = (context) => {
        const inner = fixture.factory(context);
        return {
          ...inner,
          open: async (cwd, sessionId) => {
            const opened = await inner.open(cwd, sessionId);
            return {
              ...opened,
              configOptions: derivedOptions,
              models: { availableModels },
            };
          },
          configure: async (_sessionId, id, value) => {
            configureCalls.push([id, value]);
            return { configOptions: derivedOptions, models: { availableModels } };
          },
        };
      };

      const derived = await fixture.run({ factory });
      expect(derived.thinkingOptionId).toBeUndefined();

      const session = new CodeBuddySession(derived, fixture.environment, factory, async () => "");
      try {
        await session.initialize();
        expect(session.initialState.effectiveModel).toEqual(modelRef(scenario.modelId));
        expect(session.initialState.effectiveThinkingOptionId).toBeUndefined();
        expect(session.initialState.nativeRef?.locator).toMatchObject({
          configuration: { model: scenario.modelId, mode: "default", thinking: "" },
        });
        expect(configureCalls.filter(([id]) => id === "thought_level")).toEqual([]);
      } finally {
        await session.close();
      }
    },
  );

  it("skips unsupported or already-active saved thinking on derived resume, while rejecting explicit unsupported thinking", async () => {
    const models = [
      {
        modelId: "native/model",
        name: "Native Model",
        _meta: {
          supportsReasoning: true,
          effortOptions: [
            { value: "low", name: "low" },
            { value: "high", name: "high" },
          ],
        },
      },
      {
        modelId: "no-thinking",
        name: "No Thinking",
        _meta: {
          supportsReasoning: false,
          effortOptions: [],
        },
      },
    ];
    const makeClientFactory = (initialModel = "native/model", initialThought = "low") => {
      const configureCalls: Array<[string, string]> = [];
      let currentModel = initialModel;
      let currentMode = "default";
      let currentThought = initialThought;
      const currentOptions = () => [
        {
          id: "model",
          currentValue: currentModel,
          options: models.map((m) => ({ value: m.modelId, name: m.name })),
        },
        {
          id: "mode",
          currentValue: currentMode,
          options: ["default", "plan", "fullAccess"].map((value) => ({ value, name: value })),
        },
        {
          id: "thought_level",
          currentValue: currentThought,
          options: ["low", "high"].map((value) => ({ value, name: value })),
        },
      ];
      const clientFactory: CodeBuddyClientFactory = () => ({
        initialize: async () => ({ protocolVersion: 1 }),
        open: async (_cwd, sessionId) => ({
          sessionId: sessionId ?? "derived",
          configOptions: currentOptions(),
          models: { availableModels: models },
        }),
        configure: async (_sessionId, id, value) => {
          configureCalls.push([id, value]);
          if (id === "model") currentModel = value;
          else if (id === "mode") currentMode = value;
          else if (id === "thought_level") currentThought = value;
          return { configOptions: currentOptions(), models: { availableModels: models } };
        },
        prompt: async () => ({ stopReason: "end_turn" }),
        cancel: async () => {},
        answer: async () => {},
        close: async () => {},
      });
      return { clientFactory, configureCalls };
    };

    const derivedRef = {
      ...ref,
      locator: {
        codebuddyDerived: 1,
        configuration: { model: "native/model", mode: "plan", thinking: "high" },
      },
    };

    // 1. Resuming a derived session while switching to a non-reasoning model skips stale saved thinking.
    const switched = makeClientFactory();
    const switchedSession = new CodeBuddySession(
      { kind: "resume", cwd: process.cwd(), nativeRef: derivedRef, model: modelRef("no-thinking") },
      process.env,
      switched.clientFactory,
      async () => "",
    );
    try {
      await switchedSession.initialize();
      expect(switchedSession.initialState).toMatchObject({
        effectiveModel: modelRef("no-thinking"),
        effectivePermissionModeId: "plan",
        availableThinkingOptions: [],
      });
      expect(switchedSession.initialState.effectiveThinkingOptionId).toBeUndefined();
      expect(switchedSession.initialState.nativeRef?.locator).toMatchObject({
        configuration: { model: "no-thinking", mode: "plan", thinking: "" },
      });
      expect(switched.configureCalls).toEqual([
        ["mode", "plan"],
        ["model", "no-thinking"],
      ]);
    } finally {
      await switchedSession.close();
    }

    // 2. Rollback switching to a non-reasoning model inherits source thinking via locator, not explicit input.
    const deriveFixture = await setup();
    const rollbackFactory: CodeBuddyClientFactory = (context) => {
      const inner = deriveFixture.factory(context);
      const modelClient = makeClientFactory("native/model", "high").clientFactory(context);
      return {
        ...inner,
        open: async (cwd, sessionId) => {
          const opened = await inner.open(cwd, sessionId);
          const modelOpened = await modelClient.open(cwd, sessionId);
          return {
            ...opened,
            configOptions: modelOpened.configOptions,
            models: modelOpened.models,
          };
        },
      };
    };
    const rollbackResume = await deriveFixture.run({
      factory: rollbackFactory,
      input: {
        kind: "rollbackLastTurn",
        cwd: deriveFixture.cwd,
        sourceRef: ref,
        model: modelRef("no-thinking"),
      },
      state: {
        effectiveModel: modelRef("native/model"),
        effectivePermissionModeId: "plan",
        effectiveThinkingOptionId: "high",
      },
    });
    expect(rollbackResume.thinkingOptionId).toBeUndefined();
    const rolledBack = makeClientFactory();
    const rolledBackSession = new CodeBuddySession(
      rollbackResume,
      deriveFixture.environment,
      rolledBack.clientFactory,
      async () => "",
    );
    try {
      await rolledBackSession.initialize();
      expect(rolledBackSession.initialState.effectiveModel).toEqual(modelRef("no-thinking"));
      expect(rolledBackSession.initialState.effectivePermissionModeId).toBe("plan");
      expect(rolledBackSession.initialState.effectiveThinkingOptionId).toBeUndefined();
      expect(rolledBack.configureCalls).toEqual([
        ["mode", "plan"],
        ["model", "no-thinking"],
      ]);
    } finally {
      await rolledBackSession.close();
    }

    // 3. When saved thinking already matches native default, skip redundant thought_level configure.
    const alreadyMatching = makeClientFactory("native/model", "high");
    const matchingSession = new CodeBuddySession(
      { kind: "resume", cwd: process.cwd(), nativeRef: derivedRef },
      process.env,
      alreadyMatching.clientFactory,
      async () => "",
    );
    try {
      await matchingSession.initialize();
      expect(matchingSession.initialState.effectiveThinkingOptionId).toBe("high");
      expect(alreadyMatching.configureCalls).toEqual([["mode", "plan"]]);
    } finally {
      await matchingSession.close();
    }

    // 4. Explicit caller thinkingOptionId that is unsupported MUST still fail with invalidRequest.
    const explicitInvalid = makeClientFactory("no-thinking", "low");
    const invalidSession = new CodeBuddySession(
      {
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: derivedRef,
        model: modelRef("no-thinking"),
        thinkingOptionId: "high",
      },
      process.env,
      explicitInvalid.clientFactory,
      async () => "",
    );
    try {
      await expect(invalidSession.initialize()).rejects.toMatchObject({
        code: "invalidRequest",
        message: "Unavailable CodeBuddy thought_level selection",
      });
    } finally {
      await invalidSession.close();
    }
  });

  it.each(["fork", "rollbackLastTurn"] as const)(
    "opens a same-cwd derived session via %s and reads its truncated snapshot after boundCwd is recorded",
    async (kind) => {
      const deriveFixture = await setup();
      const input =
        kind === "fork"
          ? { kind: "fork" as const, cwd: deriveFixture.cwd, sourceRef: ref, checkpoint }
          : { kind: "rollbackLastTurn" as const, cwd: deriveFixture.cwd, sourceRef: ref };
      const derived = await deriveFixture.run({ input });
      const session = new CodeBuddySession(
        derived,
        deriveFixture.environment,
        deriveFixture.factory,
      );
      let persistedRef;
      try {
        await session.initialize();
        persistedRef = session.initialState.nativeRef;
        expect(persistedRef?.locator).toMatchObject({
          codebuddyDerived: 1,
          boundCwd: codeBuddyCanonicalCwd(deriveFixture.cwd),
        });
        const snapshot = await session.readSnapshot();
        expect(snapshot.ok).toBe(true);
        if (!snapshot.ok) throw new Error(snapshot.error.message);
        expect(snapshot.value.turns).toHaveLength(1);
        expect(snapshot.value.turns[0]).toMatchObject({
          nativeTurnRef: { nativeTurnKey: "new-u1" },
          checkpoint: { checkpointId: "new-u1" },
        });
      } finally {
        await session.close();
      }

      if (!persistedRef) throw new Error("Missing persisted derived nativeRef");
      const reopened = new CodeBuddySession(
        { kind: "resume", cwd: deriveFixture.cwd, nativeRef: persistedRef },
        deriveFixture.environment,
        deriveFixture.factory,
      );
      try {
        await reopened.initialize();
        const snapshot = await reopened.readSnapshot();
        expect(snapshot.ok).toBe(true);
        if (!snapshot.ok) throw new Error(snapshot.error.message);
        expect(snapshot.value.turns).toHaveLength(1);
        expect(snapshot.value.turns[0]?.nativeTurnRef.nativeTurnKey).toBe("new-u1");
      } finally {
        await reopened.close();
      }
    },
  );

  it("rejects partial provenance fields or a mismatched boundCwd on same-cwd derived refs", async () => {
    const deriveFixture = await setup();
    const derived = await deriveFixture.run();
    const otherCwd = await mkdtemp(path.join(os.tmpdir(), "cb-other-"));
    roots.push(otherCwd);

    await expect(
      codeBuddyNativeHistory(
        deriveFixture.cwd,
        {
          ...derived.nativeRef,
          locator: {
            codebuddyDerived: 1,
            boundCwd: codeBuddyCanonicalCwd(deriveFixture.cwd),
            targetProjectSlug: "partial-only",
          },
        },
        deriveFixture.environment,
      ),
    ).rejects.toMatchObject({
      code: "protocolError",
      message: "Derived Native Session locator is incomplete",
    });

    await expect(
      codeBuddyNativeHistory(
        deriveFixture.cwd,
        {
          ...derived.nativeRef,
          locator: { codebuddyDerived: 1, boundCwd: "" },
        },
        deriveFixture.environment,
      ),
    ).rejects.toMatchObject({
      code: "protocolError",
      message: "Derived Native Session locator is incomplete",
    });

    await expect(
      codeBuddyNativeHistory(
        deriveFixture.cwd,
        {
          ...derived.nativeRef,
          locator: { codebuddyDerived: 1, boundCwd: codeBuddyCanonicalCwd(otherCwd) },
        },
        deriveFixture.environment,
      ),
    ).rejects.toMatchObject({
      code: "invalidRequest",
      message: "Derived Native Session target binding changed",
    });
  });
});
