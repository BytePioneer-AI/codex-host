import { hostTurnIdSchema, type HarnessPermissionModeId } from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import {
  QWEN_CODE_COMMAND_CATALOG,
  QWEN_CODE_COMPRESS_COMMAND_ID,
  QwenCodeAdapter,
  type QwenCodeSdkTransportLike,
} from "../src/qwen-code-adapter.js";
import type {
  QwenCodeOpenInput,
  QwenCodeOpenResult,
  QwenCodePermissionRequest,
  QwenCodePermissionResponse,
  QwenCodeSdkTransportOptions,
  QwenCodeTransportEvent,
} from "../src/sdk-transport.js";
import {
  QwenCodeSessionCommandCatalog,
  parseQwenCodeInitCommands,
  parseQwenCodeSupportedCommandsResponse,
  type QwenCodeLiveCommandsSnapshot,
} from "../src/slash-commands.js";

const SESSION_MODELS = {
  currentModelId: "qwen-max",
  availableModels: [{ modelId: "qwen-max", name: "Qwen Max", _meta: { contextLimit: 1_000_000 } }],
};

class LiveCommandsFakeTransport implements QwenCodeSdkTransportLike {
  models: unknown = SESSION_MODELS;
  sessionId = "550e8400-e29b-41d4-a716-446655440001";
  liveCommands: QwenCodeLiveCommandsSnapshot | undefined;
  readonly runTurnTexts: string[] = [];
  onCommandsUpdate: ((snapshot: QwenCodeLiveCommandsSnapshot) => void) | undefined;
  runTurnImplementation:
    | ((
        text: string,
        onEvent: (event: QwenCodeTransportEvent) => void,
        onPermission: (request: QwenCodePermissionRequest) => Promise<QwenCodePermissionResponse>,
      ) => Promise<{ status: "succeeded" | "failed" | "cancelled" }>)
    | null = null;

  async inspect(): Promise<{ models: unknown }> {
    return { models: this.models };
  }

  async open(input: QwenCodeOpenInput): Promise<QwenCodeOpenResult> {
    return {
      sessionId: this.sessionId,
      resumed: input.kind === "resume",
      models: this.models,
      ...(this.liveCommands ? { liveCommands: this.liveCommands } : {}),
    };
  }

  runTurn(
    text: string,
    onEvent: (event: QwenCodeTransportEvent) => void,
    onPermission: (request: QwenCodePermissionRequest) => Promise<QwenCodePermissionResponse>,
  ): Promise<{ status: "succeeded" | "failed" | "cancelled" }> {
    this.runTurnTexts.push(text);
    if (this.runTurnImplementation) {
      return this.runTurnImplementation(text, onEvent, onPermission);
    }
    onEvent({ type: "agent.text", text: `ran:${text}` });
    return Promise.resolve({ status: "succeeded" });
  }

  async setModel(): Promise<void> {}
  async setPermissionMode(_permissionModeId: HarnessPermissionModeId): Promise<void> {}
  async cancel(): Promise<void> {}
  async close(): Promise<void> {}
}

function createTestAdapter(...transports: LiveCommandsFakeTransport[]): QwenCodeAdapter {
  let uuidSeq = 0;
  return new QwenCodeAdapter(
    {},
    {
      createTransport: (options: QwenCodeSdkTransportOptions) => {
        const transport = transports.shift();
        if (!transport) throw new Error("Missing LiveCommandsFakeTransport");
        transport.onCommandsUpdate = options.onCommandsUpdate;
        return transport;
      },
      randomUUID: () => `qwen-cmd-item-${++uuidSeq}`,
    },
  );
}

describe("Qwen Code live slash command catalog", () => {
  it("parses, normalizes, and deduplicates system.init slash_commands, supported_commands, and skills", () => {
    const snapshot = parseQwenCodeInitCommands({
      type: "system",
      subtype: "init",
      slash_commands: [
        "/compress",
        "review",
        " /review ",
        { name: "/review", description: "Review pending changes" },
        "design-helper",
        "",
      ],
      supported_commands: ["init", { name: "summary", description: "Summarize session" }, "review"],
      skills: ["/design-helper", { name: "another-skill" }, ""],
    });

    expect(snapshot).not.toBeNull();
    expect(snapshot?.commands).toEqual([
      { name: "compress" },
      { name: "review", description: "Review pending changes" },
      { name: "design-helper" },
      { name: "init" },
      { name: "summary", description: "Summarize session" },
    ]);
    expect([...(snapshot?.skillNames ?? [])]).toEqual(["design-helper", "another-skill"]);
    expect(
      parseQwenCodeInitCommands({ type: "system", subtype: "init", model: "qwen-max" }),
    ).toBeNull();
  });

  it("parses non-empty supported_commands control responses and ignores empty ones", () => {
    expect(parseQwenCodeSupportedCommandsResponse({ commands: [] })).toBeNull();
    expect(parseQwenCodeSupportedCommandsResponse(null)).toBeNull();

    const parsed = parseQwenCodeSupportedCommandsResponse({
      subtype: "supported_commands",
      commands: ["/help", "init", "help"],
    });
    expect(parsed?.commands).toEqual([{ name: "help" }, { name: "init" }]);
  });

  it("filters excluded live commands and native skills while marking source as live", () => {
    const catalog = new QwenCodeSessionCommandCatalog();
    expect(catalog.catalog).toEqual(QWEN_CODE_COMMAND_CATALOG);
    expect(catalog.catalog.source).toBe("static");

    const updated = catalog.update({
      commands: [
        { name: "compress", description: "native compress" },
        { name: "review", description: "Review a PR" },
        { name: "clear" },
        { name: "model" },
        { name: "mcp" },
        { name: "resume" },
        { name: "__internal" },
        { name: "hooks-sync" },
        { name: "repo-skill", description: "Native skill" },
      ],
      skillNames: new Set(["/repo-skill"]),
    });

    expect(updated.source).toBe("live");
    expect(
      updated.commands.map(({ id, invocation, argumentMode }) => [id, invocation, argumentMode]),
    ).toEqual([
      [QWEN_CODE_COMPRESS_COMMAND_ID, "/compress", "text"],
      ["qwen.slash.review", "/review", "text"],
    ]);
    expect(catalog.promptFor("qwen.slash.review", " 42 ")).toBe("/review 42");
    expect(catalog.promptFor("qwen.slash.review", undefined)).toBe("/review");
    expect(catalog.promptFor(QWEN_CODE_COMPRESS_COMMAND_ID, "focus")).toBeNull();
    expect(catalog.promptFor("qwen.slash.clear", undefined)).toBeNull();
    expect(catalog.promptFor("qwen.slash.repo-skill", undefined)).toBeNull();

    // Even when filtering leaves only built-ins, source stays live once init arrived.
    const allFiltered = catalog.update({
      commands: [{ name: "clear" }, { name: "repo-skill" }],
      skillNames: new Set(["repo-skill"]),
    });
    expect(allFiltered.source).toBe("live");
    expect(allFiltered.commands.map(({ id }) => id)).toEqual([QWEN_CODE_COMPRESS_COMMAND_ID]);
  });

  it("declares liveCommandCatalog, keeps default static catalog immutable, and isolates sessions", async () => {
    const transportA = new LiveCommandsFakeTransport();
    transportA.sessionId = "550e8400-e29b-41d4-a716-446655440010";
    const transportB = new LiveCommandsFakeTransport();
    transportB.sessionId = "550e8400-e29b-41d4-a716-446655440020";

    const adapter = createTestAdapter(transportA, transportB);
    expect(adapter.liveCommandCatalog).toBe(true);
    expect(adapter.commandCatalog).toEqual(QWEN_CODE_COMMAND_CATALOG);
    expect(adapter.commandCatalog.source).toBe("static");

    const openedA = await adapter.open({ kind: "create", cwd: "/tmp/ws-a" });
    const openedB = await adapter.open({ kind: "create", cwd: "/tmp/ws-b" });
    if (!openedA.ok || !openedB.ok) throw new Error("Failed to open Qwen Code sessions");
    const sessionA = openedA.value;
    const sessionB = openedB.value;

    // Before system.init arrives, both sessions expose staticCatalog and return static list().
    expect(sessionA.commands?.staticCatalog).toEqual(QWEN_CODE_COMMAND_CATALOG);
    expect(await sessionA.commands?.list()).toEqual({ ok: true, value: QWEN_CODE_COMMAND_CATALOG });
    expect(await sessionB.commands?.list()).toEqual({ ok: true, value: QWEN_CODE_COMMAND_CATALOG });

    // Only session A receives a system.init command update.
    transportA.onCommandsUpdate?.(
      parseQwenCodeInitCommands({
        type: "system",
        subtype: "init",
        slash_commands: ["compress", "review", "clear", "custom-skill"],
        skills: ["custom-skill"],
      })!,
    );

    const listA = await sessionA.commands?.list();
    expect(listA).toMatchObject({
      ok: true,
      value: {
        source: "live",
        commands: [
          { id: QWEN_CODE_COMPRESS_COMMAND_ID, invocation: "/compress" },
          { id: "qwen.slash.review", invocation: "/review", argumentMode: "text" },
        ],
      },
    });

    // Session B and the adapter's static catalog remain untouched.
    expect(await sessionB.commands?.list()).toEqual({ ok: true, value: QWEN_CODE_COMMAND_CATALOG });
    expect(adapter.commandCatalog).toEqual(QWEN_CODE_COMMAND_CATALOG);
    expect(adapter.commandCatalog.source).toBe("static");

    await adapter.close();
  });

  it("preserves built-in /compress semantics and runs live commands as ordinary turns", async () => {
    const transport = new LiveCommandsFakeTransport();
    transport.runTurnImplementation = async (text, onEvent) => {
      if (text.startsWith("/compress")) {
        onEvent({ type: "compaction.boundary", preTokens: 50_000 });
      }
      onEvent({ type: "agent.text", text: `reply:${text}` });
      return { status: "succeeded" };
    };
    const adapter = createTestAdapter(transport);
    const opened = await adapter.open({ kind: "create", cwd: "/tmp" });
    if (!opened.ok) throw new Error("open failed");
    const session = opened.value;

    const outputs: Array<{
      kind: string;
      event?: {
        type: string;
        turnId?: string;
        nativeTurnRef?: unknown;
        snapshot?: { item: { type: string } };
      };
    }> = [];
    const draining = (async () => {
      for await (const output of session.outputs) {
        outputs.push(output as (typeof outputs)[number]);
      }
    })();

    transport.onCommandsUpdate?.(
      parseQwenCodeInitCommands({
        type: "system",
        subtype: "init",
        slash_commands: ["compress", "review", "clear", "hidden-skill"],
        skills: ["hidden-skill"],
      })!,
    );

    // 1. Dynamic live command runs as an ordinary turn with slash text + args.
    const reviewTurnId = hostTurnIdSchema.parse("qwen-live-review");
    const reviewStarted = await session.commands?.execute({
      turnId: reviewTurnId,
      commandId: "qwen.slash.review",
      arguments: { text: "src/index.ts" },
    });
    expect(reviewStarted).toEqual({ ok: true, value: { turnId: reviewTurnId } });
    await vi.waitFor(() =>
      expect(
        outputs.some(
          (o) =>
            o.kind === "event" &&
            o.event?.type === "turn.completed" &&
            o.event?.turnId === reviewTurnId,
        ),
      ).toBe(true),
    );
    const reviewCompleted = outputs.find(
      (o) =>
        o.kind === "event" &&
        o.event?.type === "turn.completed" &&
        o.event?.turnId === reviewTurnId,
    );
    expect(reviewCompleted?.event?.nativeTurnRef).toBeDefined();

    // 2. Built-in /compress keeps manual compaction semantics despite appearing in slash_commands.
    const compressTurnId = hostTurnIdSchema.parse("qwen-live-compress");
    const compressStarted = await session.commands?.execute({
      turnId: compressTurnId,
      commandId: QWEN_CODE_COMPRESS_COMMAND_ID,
      arguments: { text: "keep tests" },
    });
    expect(compressStarted).toEqual({ ok: true, value: { turnId: compressTurnId } });
    await vi.waitFor(() =>
      expect(
        outputs.some(
          (o) =>
            o.kind === "event" &&
            o.event?.type === "turn.completed" &&
            o.event?.turnId === compressTurnId,
        ),
      ).toBe(true),
    );
    const compressCompleted = outputs.find(
      (o) =>
        o.kind === "event" &&
        o.event?.type === "turn.completed" &&
        o.event?.turnId === compressTurnId,
    );
    expect(compressCompleted?.event?.nativeTurnRef).toBeUndefined();
    expect(
      outputs.filter(
        (o) =>
          o.kind === "event" &&
          o.event?.type === "item.completed" &&
          o.event?.snapshot?.item.type === "contextCompaction",
      ),
    ).toHaveLength(1);

    // 3. Excluded commands and hidden skills are rejected.
    expect(
      await session.commands?.execute({
        turnId: hostTurnIdSchema.parse("qwen-excluded"),
        commandId: "qwen.slash.clear",
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await session.commands?.execute({
        turnId: hostTurnIdSchema.parse("qwen-skill"),
        commandId: "qwen.slash.hidden-skill",
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    expect(transport.runTurnTexts).toEqual(["/review src/index.ts", "/compress keep tests"]);

    const snapshot = await session.readSnapshot();
    if (!snapshot.ok) throw new Error("readSnapshot failed");
    expect(snapshot.value.turns).toHaveLength(1);
    expect(snapshot.value.turns[0]?.input).toEqual([
      { type: "text", text: "/review src/index.ts" },
    ]);

    await session.close();
    await draining;
  });
});
