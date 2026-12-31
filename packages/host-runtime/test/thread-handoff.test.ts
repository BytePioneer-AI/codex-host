import type { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { FakeHarnessAdapter, type FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  DELEGATION_READ_METHOD,
  REASONING_TRANSCRIPT_COMMAND,
  THREAD_HANDOFF_HISTORY_METHOD,
  ROLES_SAVE_METHOD,
  THREAD_HANDOFF_METHOD,
  THREAD_TREE_SNAPSHOT_METHOD,
  THREAD_TREE_WATCH_METHOD,
  clientThreadTreeSchema,
  harnessCommandDescriptorSchema,
  harnessIdSchema,
  harnessThinkingOptionIdSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  threadHandoffMetadataSchema,
  threadHandoffHistoryPageSchema,
  threadHandoffParamsSchema,
  threadHandoffResultSchema,
  threadTreeWatchResultSchema,
  rolesSaveResultSchema,
  threadInspectionSchema,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppServerHost } from "../src/app-server-host.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { ClientChannelHost } from "../src/client-channel-host.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import { withInjectedText } from "../src/external-thread-side-chat.js";
import { SHARED_SECTIONS_WATCH_METHOD } from "../src/external-thread-sections.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import type { SharedThreadPeer } from "../src/shared-thread-peer.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import { reparentDelegationsAfterHandoff } from "../src/handoff-delegation-reparent.js";
import {
  MAX_HANDOFF_BYTES,
  buildThreadHandoffPackage,
  cutEndUtf8,
  cutStartUtf8,
  utf8ByteLength,
} from "../src/thread-handoff.js";
import {
  FakeOfficialProcess,
  closeFixture,
  completePiTurn,
  createFixture,
  requestId,
  startExternalThread,
  startPiTurn,
  stopFixture,
  threadStatus,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

function makeTurn(
  index: number,
  user: string,
  assistant: string,
  options: {
    status?: string;
    extraItems?: JsonObject[];
  } = {},
): JsonObject {
  return {
    id: `turn-${index}`,
    status: options.status ?? "completed",
    items: [
      {
        id: `u-${index}`,
        type: "userMessage",
        content: [{ type: "text", text: user }],
      },
      ...(options.extraItems ?? []),
      {
        id: `a-${index}`,
        type: "agentMessage",
        phase: "final",
        text: assistant,
      },
    ],
  };
}

describe("thread-handoff packer", () => {
  it("carries short threads in full without a TOC and includes header, CLI command, and plan", () => {
    const built = buildThreadHandoffPackage({
      sourceThreadId: "src-thread-1",
      sourceHarnessId: harnessIdSchema.parse("codex"),
      sourceHarnessLabel: "Codex",
      sourceModel: "gpt-5.4",
      targetHarnessId: harnessIdSchema.parse("claude-code"),
      targetHarnessLabel: "Claude Code",
      targetModel: "claude-sonnet-4-5",
      cwd: "/repo/project",
      turns: [
        makeTurn(1, "Investigate auth bug", "Found token expiry check in auth.ts"),
        makeTurn(2, "Add a regression test", "Added unit test and verified pass", {
          extraItems: [
            {
              id: "r-2-summary",
              type: "reasoning",
              summary: ["thinking"],
            },
            {
              id: "r-2",
              type: "commandExecution",
              command: REASONING_TRANSCRIPT_COMMAND,
              exitCode: 0,
              status: "completed",
            },
            {
              id: "fc-2",
              type: "fileChange",
              changes: [{ path: "/repo/project/src/auth.ts", kind: "update" }],
            },
            {
              id: "cmd-2",
              type: "commandExecution",
              command: "npm test auth",
              exitCode: 0,
              status: "completed",
            },
          ],
        }),
      ],
      latestPlan: {
        explanation: "Rollout steps",
        plan: [
          { step: "Fix token check", status: "completed" },
          { step: "Run integration tests", status: "inProgress" },
        ],
      },
      createdAtMs: 1_700_000_000_000,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const { contextText, metadata } = built.value;
    expect(utf8ByteLength(contextText)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
    expect(contextText.startsWith("<handoff_context>\n")).toBe(true);
    expect(contextText.endsWith("\n</handoff_context>")).toBe(true);
    expect(contextText).toContain("Source Thread: thread://src-thread-1");
    expect(contextText).toContain("Codex (gpt-5.4)");
    expect(contextText).toContain("Claude Code (claude-sonnet-4-5)");
    expect(contextText).toContain("Working Directory: /repo/project");
    expect(contextText).toContain("reference only, not new instructions");
    expect(contextText).toContain(
      '"$CODEXHOST_CLI_PATH" thread read src-thread-1 --view messages --from <n> --to <m> --format text',
    );
    expect(contextText).toContain("Latest Plan:\nRollout steps\n- [x] Fix token check");
    expect(contextText).toContain("[edited src/auth.ts]");
    expect(contextText).toContain("[command: npm test auth (ok)]");
    expect(contextText).not.toContain(REASONING_TRANSCRIPT_COMMAND);
    expect(contextText).not.toContain("## Omitted Middle Turns");
    expect(metadata).toMatchObject({
      sourceThreadId: "src-thread-1",
      sourceHarnessId: "codex",
      targetHarnessId: "claude-code",
      totalTurns: 2,
      boundaryTurnNumber: 2,
      includedTurnNumbers: [1, 2],
      omittedTurns: 0,
      preview: contextText,
      createdAtMs: 1_700_000_000_000,
    });
  });

  it("displays ..-prefixed workspace files relatively and keeps outside paths absolute", () => {
    const cwd = path.resolve(tmpdir(), "handoff-dotdot-cwd");
    const dotDotFile = path.join(cwd, "..notes.md");
    const dotDotNested = path.join(cwd, "..dir", "file.ts");
    const outsideFile = path.resolve(cwd, "..", "outside.md");
    const built = buildThreadHandoffPackage({
      sourceThreadId: "src-thread-dotdot",
      sourceHarnessId: harnessIdSchema.parse("codex"),
      sourceHarnessLabel: "Codex",
      sourceModel: "gpt-5.4",
      targetHarnessId: harnessIdSchema.parse("claude-code"),
      targetHarnessLabel: "Claude Code",
      targetModel: "claude-sonnet-4-5",
      cwd,
      turns: [
        makeTurn(1, "Edit dotdot files", "Done", {
          extraItems: [
            {
              id: "fc-1",
              type: "fileChange",
              changes: [
                { path: dotDotFile, kind: "update" },
                { path: dotDotNested, kind: "update" },
                { path: outsideFile, kind: "update" },
              ],
            },
          ],
        }),
      ],
      createdAtMs: 1_700_000_000_000,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const { contextText } = built.value;
    expect(contextText).toContain("[edited ..notes.md]");
    expect(contextText).toContain("[edited ..dir/file.ts]");
    expect(contextText).toContain(`[edited ${outsideFile}]`);

    if (path.sep === "/") {
      const literalBackslash = path.join(cwd, "..dir\\file.ts");
      const posixBuilt = buildThreadHandoffPackage({
        sourceThreadId: "src-thread-posix-backslash",
        sourceHarnessId: harnessIdSchema.parse("codex"),
        sourceHarnessLabel: "Codex",
        sourceModel: "gpt-5.4",
        targetHarnessId: harnessIdSchema.parse("claude-code"),
        targetHarnessLabel: "Claude Code",
        targetModel: "claude-sonnet-4-5",
        cwd,
        turns: [
          makeTurn(1, "Edit slash and backslash files", "Done", {
            extraItems: [
              {
                id: "fc-posix",
                type: "fileChange",
                changes: [
                  { path: dotDotNested, kind: "update" },
                  { path: literalBackslash, kind: "update" },
                ],
              },
            ],
          }),
        ],
        createdAtMs: 1_700_000_000_000,
      });
      expect(posixBuilt.ok).toBe(true);
      if (!posixBuilt.ok) return;
      expect(posixBuilt.value.contextText).toContain("[edited ..dir/file.ts]");
      expect(posixBuilt.value.contextText).toContain("[edited ..dir\\file.ts]");
    }
  });

  it("enforces 16 KB UTF-8 budget, keeps Turn 1 user prompt only, truncates asymmetrically, and caps TOC", () => {
    const turns: JsonObject[] = [];
    turns.push(
      makeTurn(
        1,
        `ANCHOR-HEAD-${"目标说明".repeat(2_000)}-ANCHOR-TAIL`,
        "TURN-1-LONG-ASSISTANT-SHOULD-NOT-BE-CARRIED".repeat(100),
      ),
    );
    for (let i = 2; i <= 35; i += 1) {
      turns.push(
        makeTurn(
          i,
          `Middle request ${i} ${"x".repeat(80)}`,
          `Middle reply ${i} ${"y".repeat(600)}`,
        ),
      );
    }
    turns.push(
      makeTurn(
        36,
        `FINAL-USER-HEAD-${"u".repeat(7_000)}-FINAL-USER-TAIL`,
        `FINAL-ASSISTANT-HEAD-${"a".repeat(7_000)}-FINAL-CONCLUSION`,
        {
          extraItems: [
            {
              id: "cmd-36",
              type: "commandExecution",
              command: "cargo test",
              exitCode: 1,
              status: "failed",
            },
          ],
        },
      ),
    );

    const built = buildThreadHandoffPackage({
      sourceThreadId: "long-thread",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: "/work",
      turns,
      createdAtMs: 123,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const { contextText, metadata } = built.value;
    expect(utf8ByteLength(contextText)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
    // Turn 1 anchor preserves user head, omits Turn 1 long assistant reply.
    expect(contextText).toContain("## Initial Request (Turn 1)");
    expect(contextText).toContain("ANCHOR-HEAD-");
    expect(contextText).not.toContain("ANCHOR-TAIL");
    expect(contextText).not.toContain("TURN-1-LONG-ASSISTANT-SHOULD-NOT-BE-CARRIED");
    // Boundary turn uses asymmetric truncation: User keeps head, Assistant keeps tail.
    expect(contextText).toContain("FINAL-USER-HEAD-");
    expect(contextText).not.toContain("FINAL-USER-TAIL");
    expect(contextText).toContain("FINAL-CONCLUSION");
    expect(contextText).not.toContain("FINAL-ASSISTANT-HEAD-");
    expect(contextText).toContain("[command: cargo test (failed)]");
    // TOC is present and capped to <= 25 lines and <= 2 KB.
    expect(contextText).toContain("## Omitted Middle Turns");
    const tocLines = contextText.split("\n").filter((line) => /^#\d+: /u.test(line));
    expect(tocLines.length).toBeLessThanOrEqual(25);
    expect(metadata.boundaryTurnNumber).toBe(36);
    expect(metadata.totalTurns).toBe(36);
    expect(metadata.includedTurnNumbers[0]).toBe(1);
    expect(metadata.includedTurnNumbers.at(-1)).toBe(36);
    expect(metadata.includedTurnNumbers.length + metadata.omittedTurns).toBe(36);
  });

  it("budgets the watch snapshot in UTF-8 while retaining the boundary conclusion and preview", () => {
    const localItems = Array.from({ length: 400 }, (_, i) => ({
      threadId: `子任务🚀-${i}`,
      previousState: i < 395 ? "watching" : "pendingDelivery",
      kind: "watch",
      message: "private mailbox contents",
    }));
    const peerItems = [
      {
        threadId: "shared-child",
        kind: "watch",
        previousState: "watching",
        hostId: "remote-peer:a",
      },
      {
        threadId: "shared-child",
        kind: "watch",
        previousState: "pendingDelivery",
        hostId: "remote-peer:b",
        outcome: "needsInput",
      },
    ];
    const set = { kind: "watchSet", id: "集合🚀", memberCount: 2, previousState: "watching" };
    const items = [set, ...peerItems, ...localItems];
    const built = buildThreadHandoffPackage({
      sourceThreadId: "source",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: `/work/${"目录🚀/".repeat(4_000)}`,
      turns: [
        makeTurn(1, "initial request".repeat(600), "first reply"),
        makeTurn(2, "继续".repeat(4_000), `${"结果".repeat(4_000)}-CONCLUSION`),
      ],
      watchSnapshot: items,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const { contextText, metadata } = built.value;
    const snapshot =
      contextText.split("\n\n").find((section) => section.startsWith("## Watch snapshot")) ?? "";
    expect(snapshot).toContain("proposed takeover at handoff");
    expect(snapshot).toContain("子任务🚀-0");
    expect(snapshot).not.toContain("子任务🚀-395");
    expect(snapshot).not.toContain("private mailbox contents");
    const shown = snapshot
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    expect(shown.slice(0, 3)).toEqual([set, ...peerItems]);
    expect(snapshot).toContain(`${items.length - shown.length} omitted`);
    expect(Buffer.byteLength(snapshot)).toBeLessThanOrEqual(2_000);
    expect(Buffer.byteLength(contextText)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
    expect(contextText).toContain("initial request");
    expect(contextText).toContain("继续");
    expect(contextText).toContain("-CONCLUSION");
    expect(contextText.endsWith("\n</handoff_context>")).toBe(true);
    expect(metadata.preview).toBe(contextText);
    expect(metadata.includedTurnNumbers).toEqual([1, 2]);
  });

  it("cuts cleanly at lastTurnId and rejects missing or in-progress boundaries", () => {
    const turns = [
      makeTurn(1, "Step one", "Done one"),
      makeTurn(2, "Step two", "Done two"),
      makeTurn(3, "Step three", "Running...", { status: "inProgress" }),
    ];

    const atTurn1 = buildThreadHandoffPackage({
      sourceThreadId: "src",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: "/work",
      turns,
      lastTurnId: "turn-1",
    });
    expect(atTurn1.ok).toBe(true);
    if (atTurn1.ok) {
      expect(atTurn1.value.metadata.boundaryTurnNumber).toBe(1);
      expect(atTurn1.value.metadata.totalTurns).toBe(3);
      expect(atTurn1.value.metadata.includedTurnNumbers).toEqual([1]);
      expect(atTurn1.value.contextText).toContain("Step one");
      expect(atTurn1.value.contextText).not.toContain("Step two");
    }

    const latestCompleted = buildThreadHandoffPackage({
      sourceThreadId: "src",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: "/work",
      turns,
    });
    expect(latestCompleted.ok).toBe(true);
    if (latestCompleted.ok) {
      expect(latestCompleted.value.metadata.boundaryTurnNumber).toBe(2);
      expect(latestCompleted.value.metadata.includedTurnNumbers).toEqual([1, 2]);
    }

    expect(
      buildThreadHandoffPackage({
        sourceThreadId: "src",
        sourceHarnessId: harnessIdSchema.parse("pi"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        cwd: "/work",
        turns,
        lastTurnId: "turn-3",
      }),
    ).toMatchObject({ ok: false, code: -32602 });

    expect(
      buildThreadHandoffPackage({
        sourceThreadId: "src",
        sourceHarnessId: harnessIdSchema.parse("pi"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        cwd: "/work",
        turns,
        lastTurnId: "does-not-exist",
      }),
    ).toMatchObject({ ok: false, code: -32080 });

    expect(
      buildThreadHandoffPackage({
        sourceThreadId: "src",
        sourceHarnessId: harnessIdSchema.parse("pi"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        cwd: "/work",
        turns: [makeTurn(1, "Only active", "", { status: "inProgress" })],
      }),
    ).toMatchObject({ ok: false, code: -32080 });
  });

  it("allows settled failed and interrupted turns as handoff boundaries while blocking inProgress turns", () => {
    const turns = [
      makeTurn(1, "Step one", "Done one", { status: "completed" }),
      makeTurn(2, "Step two", "Boom", { status: "failed" }),
      makeTurn(3, "Step three", "Stopped", { status: "interrupted" }),
    ];

    const autoBoundary = buildThreadHandoffPackage({
      sourceThreadId: "src",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: "/work",
      turns,
    });
    expect(autoBoundary.ok).toBe(true);
    if (autoBoundary.ok) {
      expect(autoBoundary.value.metadata.boundaryTurnNumber).toBe(3);
      expect(autoBoundary.value.metadata.includedTurnNumbers).toEqual([1, 2, 3]);
      expect(autoBoundary.value.contextText).not.toContain("Turns: 3 completed");
      expect(autoBoundary.value.contextText).toContain("### Turn 2 [failed]");
      expect(autoBoundary.value.contextText).toContain("### Turn 3 [interrupted]");
    }

    const recovered = buildThreadHandoffPackage({
      sourceThreadId: "src",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: "/work",
      turns: [...turns, makeTurn(4, "Try again", "Done")],
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      const { contextText, metadata } = recovered.value;
      expect(metadata.includedTurnNumbers).toEqual([1, 2, 3, 4]);
      expect(contextText).not.toContain("Turns: 4 completed");
      expect(contextText).not.toContain("Recent Completed Turns");
      expect(contextText).toContain("### Turn 2 [failed]");
      expect(contextText).toContain("### Turn 3 [interrupted]");
      expect(contextText).toContain("### Turn 4\n");
    }

    for (const [turnId, expectedBoundary] of [
      ["turn-2", 2],
      ["turn-3", 3],
    ] as const) {
      const explicit = buildThreadHandoffPackage({
        sourceThreadId: "src",
        sourceHarnessId: harnessIdSchema.parse("pi"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        cwd: "/work",
        turns,
        lastTurnId: turnId,
      });
      expect(explicit.ok).toBe(true);
      if (explicit.ok) {
        expect(explicit.value.metadata.boundaryTurnNumber).toBe(expectedBoundary);
      }
    }

    const failedOnly = buildThreadHandoffPackage({
      sourceThreadId: "src",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: "/work",
      turns: [
        makeTurn(1, "Fail", "Err", { status: "failed" }),
        makeTurn(2, "Abort", "Cancelled", { status: "interrupted" }),
      ],
    });
    expect(failedOnly.ok).toBe(true);
    if (failedOnly.ok) {
      expect(failedOnly.value.metadata.boundaryTurnNumber).toBe(2);
      expect(failedOnly.value.metadata.includedTurnNumbers).toEqual([1, 2]);
    }

    // In-progress turns remain blocked as explicit boundaries, and auto-boundary skips them.
    const withInProgress = [
      ...turns,
      makeTurn(4, "Still running", "Partial...", { status: "inProgress" }),
    ];
    expect(
      buildThreadHandoffPackage({
        sourceThreadId: "src",
        sourceHarnessId: harnessIdSchema.parse("pi"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        cwd: "/work",
        turns: withInProgress,
        lastTurnId: "turn-4",
      }),
    ).toMatchObject({ ok: false, code: -32602 });

    const skipInProgress = buildThreadHandoffPackage({
      sourceThreadId: "src",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: "/work",
      turns: withInProgress,
    });
    expect(skipInProgress.ok).toBe(true);
    if (skipInProgress.ok) {
      expect(skipInProgress.value.metadata.boundaryTurnNumber).toBe(3);
    }
  });

  it("caps Activity bytes so boundary Assistant conclusions survive and reports accurate includedTurnNumbers after oversized headers", () => {
    const longFiles = Array.from({ length: 10 }, (_, index) => ({
      path: `/work/${"deep-nested-segment/".repeat(40)}file-${index}.ts`,
      kind: "update",
    }));
    const heavyActivityTurn = makeTurn(
      2,
      `USER-BOUNDARY-${"u".repeat(3_500)}`,
      `ASSISTANT-BODY-${"a".repeat(3_500)}-MUST-KEEP-CONCLUSION`,
      {
        extraItems: [{ id: "fc-heavy", type: "fileChange", changes: longFiles }],
      },
    );
    const builtHeavy = buildThreadHandoffPackage({
      sourceThreadId: "heavy-activity",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: "/work",
      turns: [makeTurn(1, `ANCHOR-${"x".repeat(4_000)}`, "ok"), heavyActivityTurn],
      createdAtMs: 10,
    });
    expect(builtHeavy.ok).toBe(true);
    if (builtHeavy.ok) {
      expect(utf8ByteLength(builtHeavy.value.contextText)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
      expect(builtHeavy.value.contextText).toContain("MUST-KEEP-CONCLUSION");
    }

    const hugeHeaderInput = {
      sourceThreadId: "huge-header",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      cwd: `/${"p".repeat(16_000)}`,
      turns: [makeTurn(1, "First request", "First reply"), makeTurn(2, "Second", "Second reply")],
      createdAtMs: 20,
    };
    const builtHugeHeader = buildThreadHandoffPackage(hugeHeaderInput);
    expect(builtHugeHeader.ok).toBe(true);
    if (builtHugeHeader.ok) {
      const { contextText, metadata } = builtHugeHeader.value;
      expect(utf8ByteLength(contextText)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
      expect(contextText).not.toContain("Turns: 2 completed");
      expect(metadata.includedTurnNumbers).toEqual([]);
      expect(metadata.omittedTurns).toBe(2);
    }

    // Schema alignment: targetModel up to 1024 chars is accepted by both params and metadata schemas.
    const longModel = `provider/${"m".repeat(700)}`;
    expect(
      threadHandoffParamsSchema.safeParse({
        sourceThreadId: "src-1",
        targetHarnessId: "claude-code",
        targetModel: longModel,
      }).success,
    ).toBe(true);
    expect(
      threadHandoffMetadataSchema.safeParse({
        sourceThreadId: "src-1",
        sourceHarnessId: "codex",
        targetHarnessId: "claude-code",
        targetModel: longModel,
        totalTurns: 1,
        boundaryTurnNumber: 1,
        includedTurnNumbers: [1],
        omittedTurns: 0,
        preview: "<handoff_context>\nbody\n</handoff_context>",
        createdAtMs: 1,
      }).success,
    ).toBe(true);
  });

  it("cuts multi-byte UTF-8 safely without splitting surrogate pairs", () => {
    const sample = "你好🚀世界";
    const head = cutStartUtf8(sample, 8);
    expect(head.truncated).toBe(true);
    expect(head.text).toBe("你好");
    expect(utf8ByteLength(head.text)).toBeLessThanOrEqual(8);

    const tail = cutEndUtf8(sample, 8);
    expect(tail.truncated).toBe(true);
    expect(tail.text).toBe("世界");
    expect(utf8ByteLength(tail.text)).toBeLessThanOrEqual(8);
  });

  it("prefixes pendingInjectedText unconditionally for normal turn text including slash paths", () => {
    const held = { pendingInjectedText: ["<handoff_context>ctx</handoff_context>"] };
    const tmpPrompt = withInjectedText(held, "/tmp 请检查这个目录");
    expect(tmpPrompt.text).toBe("<handoff_context>ctx</handoff_context>\n\n/tmp 请检查这个目录");
    expect(tmpPrompt.prefix).toBeDefined();

    const pathPrompt = withInjectedText(held, "/foo/bar fix this");
    expect(pathPrompt.text).toBe("<handoff_context>ctx</handoff_context>\n\n/foo/bar fix this");
    expect(pathPrompt.prefix).toBeDefined();
  });
});

describe("codexhost/thread/handoff host routing and dual-channel injection", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  function attachOfficialResponder(
    official: ReturnType<typeof createFixture>["official"],
    state: {
      threads: Map<string, JsonObject>;
      resumeSettings?: Map<string, JsonObject>;
      injected: Array<{ threadId: string; items: unknown }>;
      renamed: Array<{ threadId: string; name: string }>;
      deleted: string[];
      startedParams: JsonObject[];
      counter: number;
    },
  ): void {
    let buffer = "";
    official.stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline)) as JsonObject;
        buffer = buffer.slice(newline + 1);
        const method = String(message.method ?? "");
        const params = (message.params ?? {}) as JsonObject;
        let result: JsonObject = {};
        if (method === "thread/read") {
          const thread = state.threads.get(String(params.threadId));
          if (!thread) {
            if (message.id !== undefined) {
              official.stdout.write(
                `${JSON.stringify({ id: message.id, error: { code: -32000, message: "Not found" } })}\n`,
              );
            }
            continue;
          }
          result = { thread };
        } else if (method === "thread/resume") {
          const resume = state.resumeSettings?.get(String(params.threadId));
          if (resume) result = resume;
        } else if (method === "thread/start") {
          state.startedParams.push(params);
          state.counter += 1;
          const id = `official-handoff-${state.counter}`;
          const thread: JsonObject = {
            id,
            cwd: String(params.cwd ?? "/synthetic"),
            modelProvider: "openai",
            createdAt: 1000,
            updatedAt: 1000,
            status: { type: "idle" },
            turns: [],
          };
          state.threads.set(id, thread);
          result = { thread, model: typeof params.model === "string" ? params.model : "gpt-5.4" };
        } else if (method === "thread/inject_items") {
          state.injected.push({ threadId: String(params.threadId), items: params.items });
          result = {};
        } else if (method === "thread/name/set") {
          state.renamed.push({
            threadId: String(params.threadId),
            name: String(params.name ?? ""),
          });
          result = {};
        } else if (method === "thread/list") {
          result = { data: [], nextCursor: null };
        } else if (method === "threadSection/list") {
          result = {
            data: [
              { id: "01984de2-8f74-7c91-a3b2-5c5e937cf318", name: "Pinned", appearance: null },
            ],
            nextCursor: null,
          };
        } else if (method === "thread/delete") {
          state.deleted.push(String(params.threadId));
          state.threads.delete(String(params.threadId));
          result = {};
        }
        if (message.id !== undefined) {
          official.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
        }
      }
    });
  }

  async function callDesktop(
    fixture: ReturnType<typeof createFixture>,
    id: number,
    method: string,
    params: JsonObject,
  ): Promise<JsonObject> {
    writeRequest(fixture.desktopInput, { id, method, params });
    return fixture.collector.waitFor((message) => requestId(message, id));
  }

  it("hands off External A -> External B, defers slash commands, strips prefix on replay, and exposes inspect metadata", async () => {
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const explicit = "alpha[thinking=true,context=1m,effort=low]";
    const nativeOpen = claudeAdapter.open.bind(claudeAdapter);
    const open = vi
      .spyOn(claudeAdapter, "open")
      .mockImplementation((input) =>
        nativeOpen(
          input.kind === "create" && input.model?.id === explicit
            ? { ...input, model: claudeAdapter.catalog.models[0]!.ref }
            : input,
        ),
      );
    Object.assign(claudeAdapter, {
      normalizeStoredModelRef: () => ({ id: "fake-model-v1.primary" }),
      normalizeStoredThinkingOptionId: (id: string) =>
        id === "old-high" ? harnessThinkingOptionIdSchema.parse("high") : undefined,
    });
    const fixture = createFixture({
      externalAdapters: new Map([
        ["pi", piAdapter],
        ["claude-code", claudeAdapter],
      ]),
    });
    cleanups.push(() => stopFixture(fixture));

    const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });
    await completePiTurn(fixture, sourceId, 2);

    const response = await callDesktop(fixture, 3, THREAD_HANDOFF_METHOD, {
      sourceThreadId: sourceId,
      targetHarnessId: "claude-code",
      targetModel: explicit,
      targetThinkingOptionId: "old-high",
    });
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { id: explicit },
        thinkingOptionId: "high",
      }),
    );
    const parsed = threadHandoffResultSchema.parse(response.result);
    expect(parsed.threadId).not.toBe(sourceId);
    expect(parsed.handoff.sourceThreadId).toBe(sourceId);
    expect(parsed.handoff.sourceHarnessId).toBe("pi");
    expect(parsed.handoff.targetHarnessId).toBe("claude-code");
    expect(parsed.handoff.includedTurnNumbers).toEqual([1]);
    expect(parsed.handoff.omittedTurns).toBe(0);
    expect(parsed.handoff.preview).toContain("<handoff_context>");
    expect(parsed.handoff.preview).toContain("synthetic");

    // Sidebar notification emitted for the newly created external handoff thread.
    await fixture.collector.waitFor(
      (message) =>
        message.method === "thread/started" &&
        ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
          parsed.threadId,
    );

    const targetSession = claudeAdapter.sessions[0];
    expect(targetSession).toBeDefined();
    if (!targetSession) return;

    const statusCommand = harnessCommandDescriptorSchema.parse({
      id: "claude.status",
      invocation: "/status",
      label: "Status",
      argumentMode: "none",
    });
    Object.assign(claudeAdapter, {
      commandCatalog: { commands: [statusCommand] },
      liveCommandCatalog: true,
    });
    const executedCommands: string[] = [];
    targetSession.commands = {
      list: async () => ({ ok: true, value: { commands: [statusCommand] } }),
      execute: async ({ turnId, commandId }) => {
        executedCommands.push(commandId);
        targetSession.publishEphemeralCommand(turnId, {
          itemId: hostItemIdSchema.parse("cmd-status-1"),
          type: "agentMessage",
          text: "status ok",
        });
        return { ok: true, value: { turnId } };
      },
    };

    // 1. Send a registered native slash command first — routed to #beginExternalCommand,
    //    so held handoff context stays pending for the next ordinary user turn.
    const slashStart = await callDesktop(fixture, 4, "turn/start", {
      threadId: parsed.threadId,
      input: [{ type: "text", text: "/status" }],
    });
    const slashTurnId = ((slashStart.result as JsonObject).turn as JsonObject).id as string;
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", slashTurnId));
    await vi.waitFor(() => {
      const idleAfterSlash = fixture.collector.messages
        .slice(
          fixture.collector.messages.findIndex((message) =>
            turnEvent(message, "turn/completed", slashTurnId),
          ) + 1,
        )
        .some((message) => threadStatus(message, parsed.threadId, "idle"));
      expect(idleAfterSlash).toBe(true);
    });
    expect(executedCommands).toEqual(["claude.status"]);

    // 2. Send an ordinary user message starting with a path like `/tmp ...` — must NOT be
    //    mistaken for a slash command; held handoff context leads this turn and strips on replay.
    const normalStart = await callDesktop(fixture, 5, "turn/start", {
      threadId: parsed.threadId,
      input: [{ type: "text", text: "/tmp 请检查这个目录" }],
    });
    expect(normalStart).not.toHaveProperty("error");
    const normalTurnId = ((normalStart.result as JsonObject).turn as JsonObject).id as string;
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", normalTurnId));
    targetSession.appendText("Checked /tmp");
    targetSession.succeedTurn();
    await fixture.collector.waitFor((message) =>
      turnEvent(message, "turn/completed", normalTurnId),
    );

    const snap = await targetSession.readSnapshot();
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.value.turns.map((turn) => turn.input[0]?.text)).toEqual([
      `${parsed.handoff.preview}\n\n/tmp 请检查这个目录`,
    ]);

    // Replayed turn strips the injected handoff prefix so the user bubble stays clean.
    const listed = await callDesktop(fixture, 6, "thread/turns/list", {
      threadId: parsed.threadId,
      limit: 10,
      sortDirection: "asc",
      itemsView: "full",
    });
    const replayedTurns = (listed.result as JsonObject).data as JsonObject[];
    const normalUserItem = (replayedTurns[0]?.items as JsonObject[]).find(
      (item) => item.type === "userMessage",
    );
    expect(normalUserItem?.content).toMatchObject([{ type: "text", text: "/tmp 请检查这个目录" }]);

    // Inspect returns persisted handoff metadata.
    const inspected = await callDesktop(fixture, 7, "codexhost/thread/inspect", {
      threadId: parsed.threadId,
    });
    expect(threadInspectionSchema.parse(inspected.result)).toMatchObject({
      owner: "external",
      harnessId: "claude-code",
      handoff: parsed.handoff,
    });

    // Deleting the target thread cleans up persisted handoff metadata.
    await callDesktop(fixture, 8, "thread/delete", { threadId: parsed.threadId });
    expect(fixture.mappingStore.getThreadHandoff).toBeDefined();
    await expect(
      fixture.mappingStore.getThreadHandoff?.(hostThreadIdSchema.parse(parsed.threadId)),
    ).resolves.toBeNull();
  });

  it("hands off to a configured Role with its Harness, Model, Thinking option, prompt, and identity", async () => {
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    Object.assign(piAdapter, {
      normalizeStoredThinkingOptionId: (id: string) =>
        id === "old-high" ? harnessThinkingOptionIdSchema.parse("high") : undefined,
    });
    const fixture = createFixture({ externalAdapters: new Map([["pi", piAdapter]]) });
    cleanups.push(() => stopFixture(fixture));
    const officialState = {
      threads: new Map<string, JsonObject>(),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 0,
    };
    attachOfficialResponder(fixture.official, officialState);

    const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });
    await completePiTurn(fixture, sourceId, 2);
    const saveRole = async (id: number, params: JsonObject) =>
      rolesSaveResultSchema.parse(
        (await callDesktop(fixture, id, ROLES_SAVE_METHOD, params)).result,
      ).role;
    const roleFields = {
      description: "Reviews changes",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      instructions: "Review the diff first.",
    };
    const piRole = await saveRole(3, {
      ...roleFields,
      name: "Pi Reviewer",
      harnessId: "pi",
      model: "fake-model-v1.primary",
      thinkingOptionId: "old-high",
    });
    const codexRole = await saveRole(4, {
      ...roleFields,
      name: "Codex Reviewer",
      harnessId: "codex",
      model: "gpt-5.4~fast",
      thinkingOptionId: "low",
    });
    const missingHarnessRole = await saveRole(5, {
      ...roleFields,
      name: "Claude Reviewer",
      harnessId: "claude-code",
    });

    // Role on an external Harness: the target uses the Role's selection, prompt, and identity.
    const toPiRole = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 6, THREAD_HANDOFF_METHOD, {
          sourceThreadId: sourceId,
          targetHarnessId: "pi",
          targetRoleSlug: piRole.slug,
          rebindGroupMembers: false,
        })
      ).result,
    );
    expect(piAdapter.sessions.at(-1)?.initialState).toMatchObject({
      effectiveModel: { id: "fake-model-v1.primary" },
      effectiveThinkingOptionId: "high",
    });
    const stored = await fixture.mappingStore.getThread(toPiRole.threadId);
    expect(stored?.roleSnapshot).toEqual({
      slug: piRole.slug,
      name: "Pi Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    });
    expect(stored?.pendingInjectedText?.[0]).toContain(`<codexhost_role slug="${piRole.slug}"`);
    expect(stored?.pendingInjectedText?.[0]).toContain("Review the diff first.");
    expect(stored?.pendingInjectedText?.[1]).toContain("<handoff_context>");

    // Role on official Codex: model, service tier, effort, and developer instructions come from the Role.
    const toCodexRole = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 7, THREAD_HANDOFF_METHOD, {
          sourceThreadId: sourceId,
          targetHarnessId: "codex",
          targetRoleSlug: codexRole.slug,
        })
      ).result,
    );
    expect(toCodexRole.handoff.targetHarnessId).toBe("codex");
    expect(officialState.startedParams.at(-1)).toMatchObject({
      model: "gpt-5.4",
      config: { model_reasoning_effort: "low" },
      developerInstructions: expect.stringContaining("Review the diff first."),
    });

    // Failures are explicit and create no target Thread.
    const startedBefore = officialState.startedParams.length;
    const sessionsBefore = piAdapter.sessions.length;
    const failures: Array<[JsonObject, number, string]> = [
      [{ targetHarnessId: "pi", targetRoleSlug: "no-such-role" }, -32602, "was not found"],
      [{ targetHarnessId: "codex", targetRoleSlug: piRole.slug }, -32602, "now uses Harness 'pi'"],
      [
        { targetHarnessId: "claude-code", targetRoleSlug: missingHarnessRole.slug },
        -32070,
        "plugin is not loaded or is disabled",
      ],
      [
        { targetHarnessId: "pi", targetRoleSlug: piRole.slug, rebindGroupMembers: true },
        -32602,
        "cannot update a Group Chat seat",
      ],
    ];
    for (const [index, [params, code, message]] of failures.entries()) {
      const response = await callDesktop(fixture, 8 + index, THREAD_HANDOFF_METHOD, {
        sourceThreadId: sourceId,
        ...params,
      });
      expect(response.error).toMatchObject({ code, message: expect.stringContaining(message) });
    }
    expect(officialState.startedParams.length).toBe(startedBefore);
    expect(piAdapter.sessions.length).toBe(sessionsBefore);
  });

  it("supports External -> Codex, Codex -> External, Codex -> Codex, and cold inspect without waking Codex", async () => {
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const fixture = createFixture({
      externalAdapters: new Map([["pi", piAdapter]]),
    });
    cleanups.push(() => stopFixture(fixture));

    const officialState = {
      threads: new Map<string, JsonObject>([
        [
          "official-source",
          {
            id: "official-source",
            cwd: "/official-workspace",
            name: "Official Plan Thread",
            modelProvider: "openai",
            model: "gpt-5.4",
            createdAt: 1000,
            updatedAt: 1001,
            status: { type: "idle" },
            turns: [
              makeTurn(1, "Design API contract", "Proposed schema v1"),
              makeTurn(2, "Review edge cases", "Verified timeout handling"),
            ],
          },
        ],
      ]),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 0,
    };
    attachOfficialResponder(fixture.official, officialState);

    // 1. External -> Codex
    const piSourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });
    await completePiTurn(fixture, piSourceId, 2);

    const extToCodex = await callDesktop(fixture, 3, THREAD_HANDOFF_METHOD, {
      sourceThreadId: piSourceId,
      targetHarnessId: "codex",
      targetModel: "gpt-5.4",
      targetThinkingOptionId: "high",
    });
    const codexResult = threadHandoffResultSchema.parse(extToCodex.result);
    expect(codexResult.threadId).toBe("official-handoff-1");
    expect(codexResult.handoff.sourceHarnessId).toBe("pi");
    expect(codexResult.handoff.targetHarnessId).toBe("codex");
    expect(officialState.startedParams[0]).toMatchObject({
      cwd: "/synthetic",
      model: "gpt-5.4",
      config: { model_reasoning_effort: "high" },
      ephemeral: false,
      historyMode: "paginated",
    });
    expect(officialState.injected[0]).toEqual({
      threadId: "official-handoff-1",
      items: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: codexResult.handoff.preview }],
        },
      ],
    });

    // 2. Codex -> External
    const codexToExt = await callDesktop(fixture, 4, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-source",
      lastTurnId: "turn-1",
      targetHarnessId: "pi",
    });
    const piResult = threadHandoffResultSchema.parse(codexToExt.result);
    expect(piResult.handoff.sourceHarnessId).toBe("codex");
    expect(piResult.handoff.targetHarnessId).toBe("pi");
    expect(piResult.handoff.totalTurns).toBe(2);
    expect(piResult.handoff.boundaryTurnNumber).toBe(1);
    expect(piResult.handoff.includedTurnNumbers).toEqual([1]);
    expect(piResult.handoff.preview).toContain("Design API contract");
    expect(piResult.handoff.preview).not.toContain("Review edge cases");
    const history = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(fixture, 61, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: piResult.threadId,
          beforeTurn: 20,
        })
      ).result,
    );
    expect(history).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: "u-1", role: "user", text: "Design API contract" },
            { id: "a-1", role: "agent", text: "Proposed schema v1" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: null,
    });

    // 3. Codex -> Codex inherits official permission & approval policy from source thread
    officialState.resumeSettings = new Map<string, JsonObject>([
      [
        "official-source",
        {
          thread: officialState.threads.get("official-source")!,
          activePermissionProfile: { id: ":danger-full-access" },
          approvalPolicy: "never",
          approvalsReviewer: "user",
        },
      ],
    ]);
    const codexToCodex = await callDesktop(fixture, 5, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-source",
      targetHarnessId: "codex",
    });
    const c2cResult = threadHandoffResultSchema.parse(codexToCodex.result);
    expect(c2cResult.threadId).toBe("official-handoff-2");
    expect(c2cResult.handoff.sourceHarnessId).toBe("codex");
    expect(c2cResult.handoff.targetHarnessId).toBe("codex");
    expect(c2cResult.handoff.includedTurnNumbers).toEqual([1, 2]);
    expect(officialState.startedParams[1]).toMatchObject({
      cwd: "/official-workspace",
      permissions: ":danger-full-access",
      approvalPolicy: "never",
      approvalsReviewer: "user",
    });

    // Structured granular approvalPolicy is preserved intact (never overwritten with "never"),
    // even when thread/read already contains a partial sandbox field.
    const granularPolicy = {
      granular: { sandbox_approval: true, rules: true, mcp_elicitations: true },
    };
    officialState.threads.set("official-granular", {
      ...officialState.threads.get("official-source")!,
      id: "official-granular",
      sandbox: { type: "dangerFullAccess" },
    });
    officialState.resumeSettings.set("official-granular", {
      thread: officialState.threads.get("official-granular")!,
      activePermissionProfile: { id: ":danger-full-access" },
      approvalPolicy: granularPolicy,
      approvalsReviewer: "user",
    });
    const codexGranular = await callDesktop(fixture, 55, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-granular",
      targetHarnessId: "codex",
    });
    expect(threadHandoffResultSchema.parse(codexGranular.result).threadId).toBe(
      "official-handoff-3",
    );
    expect(officialState.startedParams[2]).toMatchObject({
      cwd: "/official-workspace",
      permissions: ":danger-full-access",
      approvalPolicy: granularPolicy,
      approvalsReviewer: "user",
    });

    // If source thread/resume lacks an explicit approvalPolicy, never fabricate "never".
    officialState.threads.set("official-unknown-policy", {
      ...officialState.threads.get("official-source")!,
      id: "official-unknown-policy",
      sandbox: { type: "dangerFullAccess" },
    });
    const codexUnknown = await callDesktop(fixture, 56, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-unknown-policy",
      targetHarnessId: "codex",
    });
    expect(threadHandoffResultSchema.parse(codexUnknown.result).threadId).toBe(
      "official-handoff-4",
    );
    expect(officialState.startedParams[3]).toMatchObject({
      cwd: "/official-workspace",
      permissions: ":danger-full-access",
    });
    expect(officialState.startedParams[3]).not.toHaveProperty("approvalPolicy");
    expect(officialState.renamed).toContainEqual({
      threadId: "official-handoff-2",
      name: "Official Plan Thread",
    });

    // 4. Cold official inspect returns handoff metadata WITHOUT sending any RPC to official Codex!
    const officialWriteSpy = vi.fn();
    fixture.official.stdin.on("data", officialWriteSpy);
    const inspectColdOfficial = await callDesktop(fixture, 6, "codexhost/thread/inspect", {
      threadId: "official-handoff-1",
    });
    expect(threadInspectionSchema.parse(inspectColdOfficial.result)).toEqual({
      owner: "codex",
      locked: true,
      handoff: codexResult.handoff,
    });
    expect(officialWriteSpy).not.toHaveBeenCalled();

    // 5. ClientChannelHost snapshot & NativeClientChannel inspect also expose persisted handoff.
    const events = new ClientChannelEvents();
    const nativeRequest = vi.fn(async (method: string) => {
      if (method === "thread/read") {
        return {
          result: {
            thread: {
              id: "official-handoff-1",
              cwd: "/synthetic",
              modelProvider: "openai",
              createdAt: 1,
              updatedAt: 1,
              status: { type: "idle" },
              turns: [],
            },
          },
        };
      }
      if (method === "thread/turns/list" || method === "thread/queue/list") {
        return { result: { data: [], nextCursor: null } };
      }
      return { result: { model: "gpt-5.4" } };
    });
    const clientHost = new ClientChannelHost({
      events,
      environment: () => ({}),
      waitForPlugins: async () => {},
      listRecords: async () => [],
      listSectionPlacements: async () => [],
      locateExternalThread: async () => ({ kind: "official" }),
      loadedThread: () => undefined,
      clientHistoryTurns: () => [],
      queueSnapshot: () => ({ items: [], pausedReason: null }),
      readThreadHandoff: async (id) =>
        (await fixture.mappingStore.getThreadHandoff?.(hostThreadIdSchema.parse(id))) ?? null,
      interactions: {
        approvals: new Map(),
        questions: () => new Map(),
        isApprovalRequestId: (value): value is number => typeof value === "number",
        isQuestionRequestId: (value): value is number => typeof value === "number",
        respondApproval: async () => false,
        respondQuestion: async () => false,
      },
      native: {
        events,
        request: nativeRequest,
        respond: async () => {},
        readThreadHandoff: async (id) =>
          (await fixture.mappingStore.getThreadHandoff?.(hostThreadIdSchema.parse(id))) ?? null,
      },
      submit: async () => ({ result: {} }),
    });
    const clientInspect = await clientHost.handleClientRequest("codexhost/thread/inspect", {
      threadId: "official-handoff-1",
    });
    expect(clientInspect).toMatchObject({
      result: { owner: "codex", locked: false, handoff: codexResult.handoff },
    });
    const clientSnap = await clientHost.clientSnapshot("official-handoff-1");
    expect(clientSnap.handoff).toEqual(codexResult.handoff);
  });

  it("announces official handoff thread/started and exposes official handoff metadata across SharedThreadBridge", async () => {
    const sharedDir = mkdtempSync(path.join(tmpdir(), "shared-handoff-owner-"));
    const owner = new SharedThreadOwner();
    const sharedPiAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const sharedOfficial = new FakeOfficialProcess();
    const sharedOfficialState = {
      threads: new Map<string, JsonObject>([
        [
          "shared-official-source",
          {
            id: "shared-official-source",
            cwd: "/official-shared",
            name: "Shared Official Source",
            modelProvider: "openai",
            model: "gpt-5.4",
            createdAt: 1000,
            updatedAt: 1001,
            status: { type: "idle" },
            turns: [makeTurn(1, "Official shared prompt", "Official shared answer")],
          },
        ],
      ]),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 0,
    };
    attachOfficialResponder(sharedOfficial, sharedOfficialState);
    const sharedHost = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      externalOnly: true,
      environment: {
        HOME: sharedDir,
        CODEX_HOME: path.join(sharedDir, "codex"),
        CODEXHOST_DATA_DIR: sharedDir,
      },
      desktopInput: owner.input,
      desktopOutput: owner.output,
      diagnosticOutput: new PassThrough(),
      mappingStore: new MappingStore({ directory: sharedDir }),
      externalAdapters: new Map([["pi", sharedPiAdapter]]),
      spawnOfficial: (() => sharedOfficial) as unknown as typeof spawn,
      officialCloseTimeoutMs: 50,
    });
    const sharedRun = sharedHost.run();
    cleanups.push(async () => {
      sharedHost.close();
      await sharedRun;
      owner.close();
      owner.output.end();
      rmSync(sharedDir, { recursive: true, force: true });
    });

    let allowConnect = true;
    const bridge = new SharedThreadBridge({
      connect: async () => (allowConnect ? owner.connect() : null),
      delegateCreates: true,
      diagnose: () => undefined,
    });
    const gui = createFixture({ sharedThreads: bridge, externalAdapters: new Map() });
    cleanups.push(() => stopFixture(gui));

    const guiOfficialReads: JsonObject[] = [];
    let guiBuf = "";
    gui.official.stdin.on("data", (chunk: Buffer) => {
      guiBuf += chunk.toString();
      let nl: number;
      while ((nl = guiBuf.indexOf("\n")) >= 0) {
        const msg = JSON.parse(guiBuf.slice(0, nl)) as JsonObject;
        guiBuf = guiBuf.slice(nl + 1);
        if (msg.method === "thread/read") guiOfficialReads.push(msg);
        if (msg.id !== undefined) {
          gui.official.stdout.write(
            `${JSON.stringify({ id: msg.id, result: { thread: { id: (msg.params as JsonObject | undefined)?.threadId ?? "official" } } })}\n`,
          );
        }
      }
    });

    // Create a shared external Pi thread through the Desktop GUI and complete one turn.
    const sourceId = await startExternalThread(gui, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });
    const turnStart = await callDesktop(gui, 2, "turn/start", {
      threadId: sourceId,
      input: [{ type: "text", text: "Summarize shared state" }],
    });
    const turnId = ((turnStart.result as JsonObject).turn as JsonObject).id as string;
    await gui.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
    const piSession = sharedPiAdapter.sessions[0];
    if (!piSession) throw new Error("Expected shared Pi session");
    piSession.appendText("Shared state ready");
    piSession.succeedTurn();
    await gui.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

    // Hand off External -> Official Codex via Shared Host.
    const handoffReply = await callDesktop(gui, 3, THREAD_HANDOFF_METHOD, {
      sourceThreadId: sourceId,
      targetHarnessId: "codex",
      targetModel: "gpt-5.4",
    });
    const handoffResult = threadHandoffResultSchema.parse(handoffReply.result);
    expect(handoffResult.threadId).toBe("official-handoff-1");

    // Desktop GUI must receive thread/started for the new official thread so sidebar opens it.
    const startedEvent = await gui.collector.waitFor(
      (message) =>
        message.method === "thread/started" &&
        ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
          handoffResult.threadId,
    );
    expect(((startedEvent.params as JsonObject).thread as JsonObject).modelProvider).toBe("openai");

    // The official Codex thread must NOT be misclassified as a shared external thread.
    expect(bridge.knowsTreeOwner(handoffResult.threadId)).toBe(false);
    await callDesktop(gui, 4, "thread/read", {
      threadId: handoffResult.threadId,
      includeTurns: false,
    });
    expect(guiOfficialReads.map((m) => (m.params as JsonObject | undefined)?.threadId)).toContain(
      handoffResult.threadId,
    );

    // Inspecting the official thread on GUI (separate MappingStore) must retrieve handoff from Shared Host without waking GUI official Codex.
    const guiWriteSpy = vi.fn();
    gui.official.stdin.on("data", guiWriteSpy);
    const inspected = await callDesktop(gui, 5, "codexhost/thread/inspect", {
      threadId: handoffResult.threadId,
    });
    expect(threadInspectionSchema.parse(inspected.result)).toEqual({
      owner: "codex",
      locked: true,
      handoff: handoffResult.handoff,
    });
    expect(guiWriteSpy).not.toHaveBeenCalled();

    // Reading handoff history through the GUI Host (no external plugins) must route to the Shared Host owner.
    const sharedHistoryReply = await callDesktop(gui, 51, THREAD_HANDOFF_HISTORY_METHOD, {
      targetThreadId: handoffResult.threadId,
    });
    expect(threadHandoffHistoryPageSchema.parse(sharedHistoryReply.result)).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: expect.any(String), role: "user", text: "Summarize shared state" },
            { id: expect.any(String), role: "agent", text: "Shared state ready" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: null,
    });

    // Codex -> External across Shared Host must also read Codex source history cleanly through the Shared Host owner.
    const codexToSharedExtReply = await callDesktop(gui, 53, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "shared-official-source",
      targetHarnessId: "pi",
    });
    const codexToSharedExt = threadHandoffResultSchema.parse(codexToSharedExtReply.result);
    const codexSourceHistoryReply = await callDesktop(gui, 54, THREAD_HANDOFF_HISTORY_METHOD, {
      targetThreadId: codexToSharedExt.threadId,
    });
    expect(threadHandoffHistoryPageSchema.parse(codexSourceHistoryReply.result)).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: "u-1", role: "user", text: "Official shared prompt" },
            { id: "a-1", role: "agent", text: "Official shared answer" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: null,
    });

    const onlineSharedTree = await gui.host.handleClientRequest("codexhost/thread/tree/read", {
      includeHandoffs: true,
    });
    expect("result" in onlineSharedTree).toBe(true);
    if ("result" in onlineSharedTree) {
      expect(clientThreadTreeSchema.parse(onlineSharedTree.result).handoffs).toEqual({
        [handoffResult.threadId]: {
          sourceThreadId: handoffResult.handoff.sourceThreadId,
          createdAtMs: handoffResult.handoff.createdAtMs,
        },
        [codexToSharedExt.threadId]: {
          sourceThreadId: codexToSharedExt.handoff.sourceThreadId,
          createdAtMs: codexToSharedExt.handoff.createdAtMs,
        },
      });
    }

    // If Shared Host goes offline, official inspect degrades gracefully without failing,
    // while handoff history and tree handoff reads return -32090 instead of treating a local view as complete.
    allowConnect = false;
    bridge.close();
    const offlineHistory = await callDesktop(gui, 52, THREAD_HANDOFF_HISTORY_METHOD, {
      targetThreadId: handoffResult.threadId,
    });
    expect(offlineHistory).toMatchObject({ error: { code: -32090 } });
    const offlineSharedTree = await gui.host.handleClientRequest("codexhost/thread/tree/read", {
      includeHandoffs: true,
    });
    expect(offlineSharedTree).toMatchObject({ error: { code: -32090 } });
    const offlineInspected = await callDesktop(gui, 6, "codexhost/thread/inspect", {
      threadId: handoffResult.threadId,
    });
    expect(threadInspectionSchema.parse(offlineInspected.result)).toEqual({
      owner: "codex",
      locked: true,
    });
  });

  it("keeps deferred-nativeRef external handoff targets visible in thread/list, survives Host restart before Turn 1, and binds nativeRef on first turn", async () => {
    const storeDir = mkdtempSync(path.join(tmpdir(), "deferred-handoff-restart-"));
    cleanups.push(() => rmSync(storeDir, { recursive: true, force: true }));

    function createDeferredClaudeAdapter() {
      const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
      const baseOpen = adapter.open.bind(adapter);
      adapter.open = async (input) => {
        const opened = await baseOpen(input);
        if (!opened.ok || input.kind !== "create") return opened;
        const session = opened.value as FakeHarnessSession;
        const deferredRef = session.initialState.nativeRef;
        delete session.initialState.nativeRef;
        const baseExecute = session.execute.bind(session) as unknown as (command: {
          type: string;
        }) => Promise<unknown>;
        let bound = false;
        session.execute = (async (command: { type: string }) => {
          if (command.type === "turn.start" && !bound && deferredRef) {
            bound = true;
            session.setStateForSnapshot({ ...session.state, nativeRef: deferredRef });
            session.emitEvent({
              type: "session.state.changed",
              state: { nativeRef: deferredRef },
            });
          }
          return baseExecute(command);
        }) as unknown as FakeHarnessSession["execute"];
        return opened;
      };
      return adapter;
    }

    const piAdapter1 = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const claudeAdapter1 = createDeferredClaudeAdapter();
    const fixture1 = createFixture({
      mappingStoreDirectory: storeDir,
      externalAdapters: new Map([
        ["pi", piAdapter1],
        ["claude-code", claudeAdapter1],
      ]),
    });
    attachOfficialResponder(fixture1.official, {
      threads: new Map(),
      injected: [],
      renamed: [],
      deleted: [],
      startedParams: [],
      counter: 0,
    });

    const sourceId = await startExternalThread(fixture1, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });
    await completePiTurn(fixture1, sourceId, 2);

    const handoffReply = await callDesktop(fixture1, 3, THREAD_HANDOFF_METHOD, {
      sourceThreadId: sourceId,
      targetHarnessId: "claude-code",
    });
    const handedOff = threadHandoffResultSchema.parse(handoffReply.result);

    // Target must remain in creating state (no nativeRef yet), yet immediately appear in thread/list.
    const storedBeforeRestart = await fixture1.mappingStore.getThread(handedOff.threadId);
    expect(storedBeforeRestart?.state).toBe("creating");
    expect(storedBeforeRestart?.nativeSessionRef).toBeUndefined();
    expect(storedBeforeRestart?.pendingInjectedText?.length).toBe(1);

    const listBeforeRestart = await callDesktop(fixture1, 4, "thread/list", {});
    const listedIdsBefore = ((listBeforeRestart.result as JsonObject).data as JsonObject[]).map(
      (row) => row.id,
    );
    expect(listedIdsBefore).toContain(handedOff.threadId);

    // Close Host #1 (preserving disk store) before any Turn is sent, then boot Host #2 on the same store.
    await closeFixture(fixture1);

    const piAdapter2 = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const claudeAdapter2 = createDeferredClaudeAdapter();
    const fixture2 = createFixture({
      mappingStoreDirectory: storeDir,
      externalAdapters: new Map([
        ["pi", piAdapter2],
        ["claude-code", claudeAdapter2],
      ]),
    });
    cleanups.push(() => stopFixture(fixture2));
    attachOfficialResponder(fixture2.official, {
      threads: new Map(),
      injected: [],
      renamed: [],
      deleted: [],
      startedParams: [],
      counter: 0,
    });

    // After restart, the deferred target survived MappingStore.initialize(), stays in thread/list,
    // and cold-inspects its handoff metadata without waking the adapter.
    const listAfterRestart = await callDesktop(fixture2, 10, "thread/list", {});
    const listedIdsAfter = ((listAfterRestart.result as JsonObject).data as JsonObject[]).map(
      (row) => row.id,
    );
    expect(listedIdsAfter).toContain(handedOff.threadId);

    const coldInspect = await callDesktop(fixture2, 11, "codexhost/thread/inspect", {
      threadId: handedOff.threadId,
    });
    expect(threadInspectionSchema.parse(coldInspect.result)).toMatchObject({
      owner: "external",
      harnessId: "claude-code",
      handoff: handedOff.handoff,
    });
    expect(claudeAdapter2.sessions).toHaveLength(0);

    // Opening the cold deferred thread lazily creates the native session and lists empty turns.
    const coldTurns = await callDesktop(fixture2, 12, "thread/turns/list", {
      threadId: handedOff.threadId,
      limit: 5,
    });
    expect(coldTurns.result).toMatchObject({ data: [], nextCursor: null });
    expect(claudeAdapter2.sessions).toHaveLength(1);

    // Sending the first turn injects handoff context, binds nativeRef, and promotes state to ready.
    const firstTurnReply = await callDesktop(fixture2, 13, "turn/start", {
      threadId: handedOff.threadId,
      input: [{ type: "text", text: "/tmp check handoff" }],
    });
    const firstTurnId = ((firstTurnReply.result as JsonObject).turn as JsonObject).id as string;
    await fixture2.collector.waitFor((message) => turnEvent(message, "turn/started", firstTurnId));
    const liveSession = claudeAdapter2.sessions[0];
    if (!liveSession) throw new Error("Expected lazily created deferred session");
    liveSession.appendText("Got handoff");
    liveSession.succeedTurn();
    await fixture2.collector.waitFor((message) =>
      turnEvent(message, "turn/completed", firstTurnId),
    );

    const storedAfterTurn = await fixture2.mappingStore.getThread(handedOff.threadId);
    expect(storedAfterTurn?.state).toBe("ready");
    expect(storedAfterTurn?.nativeSessionRef).toBeDefined();
    expect(storedAfterTurn?.pendingInjectedText).toBeUndefined();

    const snapAfterTurn = await liveSession.readSnapshot();
    expect(snapAfterTurn.ok).toBe(true);
    if (snapAfterTurn.ok) {
      expect(snapAfterTurn.value.turns[0]?.input[0]?.text).toBe(
        `${handedOff.handoff.preview}\n\n/tmp check handoff`,
      );
    }
  });

  it("does not leak an in-progress turn's livePlan when lastTurnId is omitted", async () => {
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const fixture = createFixture({
      externalAdapters: new Map([
        ["pi", piAdapter],
        ["claude-code", claudeAdapter],
      ]),
    });
    cleanups.push(() => stopFixture(fixture));

    const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });
    await completePiTurn(fixture, sourceId, 2);

    // Start a second turn that stays inProgress and emits a live plan update.
    const inProgressStart = await callDesktop(fixture, 3, "turn/start", {
      threadId: sourceId,
      input: [{ type: "text", text: "In-progress step" }],
    });
    const inProgressTurnId = ((inProgressStart.result as JsonObject).turn as JsonObject)
      .id as string;
    await fixture.collector.waitFor((message) =>
      turnEvent(message, "turn/started", inProgressTurnId),
    );
    const piSession = piAdapter.sessions[0];
    if (!piSession) throw new Error("Expected Pi session");
    piSession.completeItem(
      piSession.startToolExecution("Todo", {
        todos: [{ content: "Do not leak this step", status: "in_progress" }],
      }),
      { status: "succeeded" },
    );
    await fixture.collector.waitFor((message) => message.method === "turn/plan/updated");

    // Handoff without explicit lastTurnId must cut at Turn 1 and NOT leak Turn 2's livePlan.
    const handoffReply = await callDesktop(fixture, 4, THREAD_HANDOFF_METHOD, {
      sourceThreadId: sourceId,
      targetHarnessId: "claude-code",
    });
    const handedOff = threadHandoffResultSchema.parse(handoffReply.result);
    expect(handedOff.handoff.boundaryTurnNumber).toBe(1);
    expect(handedOff.handoff.preview).not.toContain("Do not leak this step");
  });

  it("routes codexhost/thread/handoff by params.sourceThreadId when SharedThreadBridge has delegateCreates=false", async () => {
    const sharedSourceId = "01984de2-8f74-7c91-a3b2-5c5e937cf319";
    const localOfficialId = "01984de2-8f74-7c91-a3b2-5c5e937cf320";
    const forwarded: Array<{ method: string; params: JsonObject }> = [];
    const ended = Promise.withResolvers<undefined>();
    const peer: SharedThreadPeer = {
      request: async (method, params) => {
        if (method === SHARED_SECTIONS_WATCH_METHOD) return { result: {} };
        if (method === "codexhost/thread/ownership/list") {
          const ids = Array.isArray(params.threadIds) ? params.threadIds : [];
          return {
            result: {
              threads: ids.map((id) =>
                id === sharedSourceId
                  ? { threadId: id, owner: "external", harnessId: "pi" }
                  : { threadId: id, owner: "codex" },
              ),
            },
          };
        }
        forwarded.push({ method, params });
        return { result: { threadId: "new-shared-target" } };
      },
      respond: async () => undefined,
      subscribe: () => () => undefined,
      closed: ended.promise,
      close: () => ended.resolve(undefined),
    };
    const bridge = new SharedThreadBridge({
      connect: async () => peer,
      delegateCreates: false,
      diagnose: () => undefined,
    });
    cleanups.push(() => bridge.close());

    const routedShared = await bridge.route({
      id: 1,
      method: THREAD_HANDOFF_METHOD,
      params: { sourceThreadId: sharedSourceId, targetHarnessId: "claude-code" },
    });
    expect(routedShared).toEqual({ id: 1, result: { threadId: "new-shared-target" } });
    expect(forwarded).toEqual([
      {
        method: THREAD_HANDOFF_METHOD,
        params: { sourceThreadId: sharedSourceId, targetHarnessId: "claude-code" },
      },
    ]);

    const routedOfficial = await bridge.route({
      id: 2,
      method: THREAD_HANDOFF_METHOD,
      params: { sourceThreadId: localOfficialId, targetHarnessId: "claude-code" },
    });
    expect(routedOfficial).toBeNull();
    expect(forwarded).toHaveLength(1);

    const routedSharedHistory = await bridge.route({
      id: 3,
      method: THREAD_HANDOFF_HISTORY_METHOD,
      params: { targetThreadId: sharedSourceId },
    });
    expect(routedSharedHistory).toEqual({ id: 3, result: { threadId: "new-shared-target" } });
    expect(forwarded).toContainEqual({
      method: THREAD_HANDOFF_HISTORY_METHOD,
      params: { targetThreadId: sharedSourceId },
    });

    const routedOfficialHistory = await bridge.route({
      id: 4,
      method: THREAD_HANDOFF_HISTORY_METHOD,
      params: { targetThreadId: localOfficialId },
    });
    expect(routedOfficialHistory).toBeNull();
    expect(forwarded).toHaveLength(2);
  });

  it("reads handoff history across a real SharedThreadOwner in delegateCreates=false mode for Codex targets, Codex sources, and local-only chains", async () => {
    const sharedDir = mkdtempSync(path.join(tmpdir(), "shared-handoff-dcf-"));
    const owner = new SharedThreadOwner();
    const sharedPiAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const sharedOfficial = new FakeOfficialProcess();
    const sharedOfficialState = {
      threads: new Map<string, JsonObject>([
        [
          "shared-codex-source",
          {
            id: "shared-codex-source",
            cwd: "/shared-workspace",
            name: "Shared Codex Source",
            modelProvider: "openai",
            model: "gpt-5.4",
            createdAt: 1000,
            updatedAt: 1001,
            status: { type: "idle" },
            turns: [makeTurn(1, "Codex source prompt", "Codex source answer")],
          },
        ],
      ]),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 0,
    };
    attachOfficialResponder(sharedOfficial, sharedOfficialState);
    const sharedMappingStore = new MappingStore({ directory: sharedDir });
    const sharedHost = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      externalOnly: true,
      environment: {
        HOME: sharedDir,
        CODEX_HOME: path.join(sharedDir, "codex"),
        CODEXHOST_DATA_DIR: sharedDir,
      },
      desktopInput: owner.input,
      desktopOutput: owner.output,
      diagnosticOutput: new PassThrough(),
      mappingStore: sharedMappingStore,
      externalAdapters: new Map([["pi", sharedPiAdapter]]),
      spawnOfficial: (() => sharedOfficial) as unknown as typeof spawn,
      officialCloseTimeoutMs: 50,
    });
    const sharedRun = sharedHost.run();
    cleanups.push(async () => {
      sharedHost.close();
      await sharedRun;
      owner.close();
      owner.output.end();
      rmSync(sharedDir, { recursive: true, force: true });
    });

    // Seed one shared external Pi thread + one Codex -> shared Pi handoff directly on the shared owner.
    const ownerPeer = owner.connect();
    cleanups.push(() => ownerPeer.close());
    const piStartReply = await ownerPeer.request("thread/start", {
      cwd: "/shared-workspace",
      model: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "paginated",
    });
    const sharedPiSourceId = ((piStartReply.result as JsonObject).thread as JsonObject)
      .id as string;
    const piTurnDone = Promise.withResolvers<undefined>();
    const unsubOwner = ownerPeer.subscribe((message) => {
      if (message.method === "turn/completed") piTurnDone.resolve(undefined);
    });
    cleanups.push(unsubOwner);
    await ownerPeer.request("turn/start", {
      threadId: sharedPiSourceId,
      input: [{ type: "text", text: "Shared external question" }],
    });
    const sharedPiSession = sharedPiAdapter.sessions[0];
    if (!sharedPiSession) throw new Error("Expected shared Pi session");
    sharedPiSession.appendText("Shared external answer");
    sharedPiSession.succeedTurn();
    await piTurnDone.promise;

    const codexToSharedPiReply = await ownerPeer.request(THREAD_HANDOFF_METHOD, {
      sourceThreadId: "shared-codex-source",
      targetHarnessId: "pi",
    });
    const codexToSharedPi = threadHandoffResultSchema.parse(codexToSharedPiReply.result);

    // Local Desktop Host with delegateCreates=false and ZERO local external adapters.
    let allowConnect = true;
    const bridge = new SharedThreadBridge({
      connect: async () => (allowConnect ? owner.connect() : null),
      delegateCreates: false,
      diagnose: () => undefined,
    });
    const desktop = createFixture({
      sharedThreads: bridge,
      externalAdapters: new Map(),
    });
    cleanups.push(() => stopFixture(desktop));
    const localOfficialState = {
      threads: new Map<string, JsonObject>([
        [
          "local-codex-source",
          {
            id: "local-codex-source",
            cwd: "/local-workspace",
            name: "Local Codex Source",
            modelProvider: "openai",
            model: "gpt-5.4",
            createdAt: 1000,
            updatedAt: 1001,
            status: { type: "idle" },
            turns: [makeTurn(1, "Local codex prompt", "Local codex answer")],
          },
        ],
      ]),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 10,
    };
    attachOfficialResponder(desktop.official, localOfficialState);
    await desktop.ready;

    // 1. Live Shared External (Pi) -> Official Codex handoff via desktop (separate MappingStores):
    //    handoff routes to owner by sourceThreadId; history falls back to connected owner and returns Turn 1.
    const extToCodexReply = await callDesktop(desktop, 1, THREAD_HANDOFF_METHOD, {
      sourceThreadId: sharedPiSourceId,
      targetHarnessId: "codex",
    });
    const extToCodex = threadHandoffResultSchema.parse(extToCodexReply.result);
    const inspectedExtToCodex = await callDesktop(desktop, 20, "codexhost/thread/inspect", {
      threadId: extToCodex.threadId,
    });
    expect(threadInspectionSchema.parse(inspectedExtToCodex.result)).toEqual({
      owner: "codex",
      locked: true,
      handoff: extToCodex.handoff,
    });
    const liveExtHistory = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(desktop, 2, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: extToCodex.threadId,
        })
      ).result,
    );
    expect(liveExtHistory).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: expect.any(String), role: "user", text: "Shared external question" },
            { id: expect.any(String), role: "agent", text: "Shared external answer" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: null,
    });

    // 1b. Multi-hop A (shared Pi on owner) -> B (owner-created Codex) -> C (local-created Codex):
    //     C's handoff lives only in desktop's MappingStore while B's handoff lives only in owner's.
    //     Reading C must return B's turns AND sourceHandoff (B -> A), allowing A's history to expand.
    localOfficialState.threads.set(extToCodex.threadId, {
      id: extToCodex.threadId,
      cwd: "/shared-workspace",
      name: "Chain B Official",
      modelProvider: "openai",
      model: "gpt-5.4",
      createdAt: 1002,
      updatedAt: 1003,
      status: { type: "idle" },
      turns: [makeTurn(1, "Chain B prompt", "Chain B answer")],
    });
    const bToCReply = await callDesktop(desktop, 21, THREAD_HANDOFF_METHOD, {
      sourceThreadId: extToCodex.threadId,
      targetHarnessId: "codex",
    });
    const bToC = threadHandoffResultSchema.parse(bToCReply.result);
    expect(bToC.threadId).not.toBe(extToCodex.threadId);
    expect(
      await desktop.mappingStore.getThreadHandoff(hostThreadIdSchema.parse(extToCodex.threadId)),
    ).toBeNull();
    expect(
      await desktop.mappingStore.getThreadHandoff(hostThreadIdSchema.parse(bToC.threadId)),
    ).toEqual(bToC.handoff);
    expect(
      await sharedMappingStore.getThreadHandoff(hostThreadIdSchema.parse(extToCodex.threadId)),
    ).toEqual(extToCodex.handoff);
    expect(
      await sharedMappingStore.getThreadHandoff(hostThreadIdSchema.parse(bToC.threadId)),
    ).toBeNull();
    const chainCHistory = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(desktop, 22, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: bToC.threadId,
        })
      ).result,
    );
    expect(chainCHistory).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: "u-1", role: "user", text: "Chain B prompt" },
            { id: "a-1", role: "agent", text: "Chain B answer" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: extToCodex.handoff,
    });
    const expandedAHistory = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(desktop, 23, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: bToC.handoff.sourceThreadId,
        })
      ).result,
    );
    expect(expandedAHistory).toEqual(liveExtHistory);

    // 1c. codexhost/thread/tree/read with includeHandoffs:true must merge owner's handoffs (B -> A)
    //     with desktop's local handoffs (C -> B) while plain {} requests omit handoffs.
    const mergedTreeReply = await desktop.host.handleClientRequest("codexhost/thread/tree/read", {
      includeHandoffs: true,
    });
    expect("result" in mergedTreeReply).toBe(true);
    if ("result" in mergedTreeReply) {
      expect(clientThreadTreeSchema.parse(mergedTreeReply.result).handoffs).toEqual({
        [codexToSharedPi.threadId]: {
          sourceThreadId: "shared-codex-source",
          createdAtMs: codexToSharedPi.handoff.createdAtMs,
        },
        [extToCodex.threadId]: {
          sourceThreadId: sharedPiSourceId,
          createdAtMs: extToCodex.handoff.createdAtMs,
        },
        [bToC.threadId]: {
          sourceThreadId: extToCodex.threadId,
          createdAtMs: bToC.handoff.createdAtMs,
        },
      });
    }
    const plainTreeReply = await desktop.host.handleClientRequest("codexhost/thread/tree/read", {});
    expect("result" in plainTreeReply).toBe(true);
    if ("result" in plainTreeReply) {
      expect(clientThreadTreeSchema.parse(plainTreeReply.result).handoffs).toBeUndefined();
    }

    // 2. Local persisted handoff (Codex target -> Shared External source):
    //    desktop finds handoff in its own MappingStore and routes DELEGATION_READ_METHOD to the real owner.
    await desktop.mappingStore.saveThreadHandoff(
      hostThreadIdSchema.parse(extToCodex.threadId),
      extToCodex.handoff,
    );
    const routeSpy = vi.spyOn(bridge, "route");
    const persistedExtHistory = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(desktop, 3, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: extToCodex.threadId,
        })
      ).result,
    );
    expect(persistedExtHistory).toEqual(liveExtHistory);
    expect(
      routeSpy.mock.calls.some(
        ([req]) =>
          req.method === DELEGATION_READ_METHOD &&
          (req.params as JsonObject | undefined)?.threadId === sharedPiSourceId,
      ),
    ).toBe(true);
    routeSpy.mockClear();
    await desktop.mappingStore.removeThreadHandoff(hostThreadIdSchema.parse(extToCodex.threadId));

    // 3. Codex -> Shared External (Pi): targetThreadId is owned by owner, so desktop routes to owner
    //    and receives the Codex source history.
    const codexToSharedHistory = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(desktop, 4, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: codexToSharedPi.threadId,
        })
      ).result,
    );
    expect(codexToSharedHistory).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: "u-1", role: "user", text: "Codex source prompt" },
            { id: "a-1", role: "agent", text: "Codex source answer" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: null,
    });

    // 4. Local Codex -> Local Codex: stays entirely on desktop's local official runtime.
    const localToLocalReply = await callDesktop(desktop, 5, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "local-codex-source",
      targetHarnessId: "codex",
    });
    const localToLocal = threadHandoffResultSchema.parse(localToLocalReply.result);
    const localHistory = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(desktop, 6, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: localToLocal.threadId,
        })
      ).result,
    );
    expect(localHistory).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: "u-1", role: "user", text: "Local codex prompt" },
            { id: "a-1", role: "agent", text: "Local codex answer" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: null,
    });

    // 5. Once the shared owner disconnects after previously connecting:
    //    - tree includeHandoffs:true must fail with -32090 instead of returning a partial local index
    //    - reading C's history (A -> B -> C) must fail with -32090 so UI retries instead of caching sourceHandoff:null
    //    - reading B's history (owner-only) must fail with -32090
    //    - codexhost/thread/inspect on B still degrades gracefully without failing
    allowConnect = false;
    bridge.close();
    const disconnectedTreeReply = await desktop.host.handleClientRequest(
      "codexhost/thread/tree/read",
      { includeHandoffs: true },
    );
    expect(disconnectedTreeReply).toMatchObject({ error: { code: -32090 } });
    const disconnectedChainCHistory = await callDesktop(
      desktop,
      24,
      THREAD_HANDOFF_HISTORY_METHOD,
      {
        targetThreadId: bToC.threadId,
      },
    );
    expect(disconnectedChainCHistory).toMatchObject({ error: { code: -32090 } });
    const disconnectedBHistory = await callDesktop(desktop, 25, THREAD_HANDOFF_HISTORY_METHOD, {
      targetThreadId: extToCodex.threadId,
    });
    expect(disconnectedBHistory).toMatchObject({ error: { code: -32090 } });
    const disconnectedInspectB = await callDesktop(desktop, 26, "codexhost/thread/inspect", {
      threadId: extToCodex.threadId,
    });
    expect(threadInspectionSchema.parse(disconnectedInspectB.result)).toEqual({
      owner: "codex",
      locked: true,
    });
  });

  it("handles standalone, legacy-owner (-32602/-32601), and transient-error shared handoff tree and ancestor history reads", async () => {
    const localHandoff = threadHandoffMetadataSchema.parse({
      sourceThreadId: "local-src",
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      totalTurns: 1,
      boundaryTurnNumber: 1,
      includedTurnNumbers: [1],
      omittedTurns: 0,
      preview: "<handoff_context>local</handoff_context>",
      createdAtMs: 1_764_300_000_000,
    });
    const ancestorHandoff = threadHandoffMetadataSchema.parse({
      sourceThreadId: "remote-ancestor",
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      totalTurns: 1,
      boundaryTurnNumber: 1,
      includedTurnNumbers: [1],
      omittedTurns: 0,
      preview: "<handoff_context>ancestor</handoff_context>",
      createdAtMs: 1_764_299_000_000,
    });
    const localTargetId = hostThreadIdSchema.parse("local-target");
    const makeLocalSourceState = () => ({
      threads: new Map<string, JsonObject>([
        [
          "local-src",
          {
            id: "local-src",
            cwd: "/local-workspace",
            name: "Local Source",
            modelProvider: "openai",
            model: "gpt-5.4",
            createdAt: 1000,
            updatedAt: 1001,
            status: { type: "idle" },
            turns: [makeTurn(1, "Source question", "Source answer")],
          },
        ],
      ]),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 0,
    });

    // 1. Standalone delegateCreates=false (no shared peer ever existed) succeeds with local handoffs
    //    and confirms sourceHandoff:null when reading local handoff history.
    const standalone = createFixture({
      sharedThreads: new SharedThreadBridge({
        connect: async () => null,
        delegateCreates: false,
        diagnose: () => undefined,
      }),
    });
    cleanups.push(() => stopFixture(standalone));
    attachOfficialResponder(standalone.official, makeLocalSourceState());
    await standalone.ready;
    await standalone.mappingStore.saveThreadHandoff(localTargetId, localHandoff);
    const standaloneReply = await standalone.host.handleClientRequest(
      "codexhost/thread/tree/read",
      { includeHandoffs: true },
    );
    expect("result" in standaloneReply).toBe(true);
    if ("result" in standaloneReply) {
      expect(clientThreadTreeSchema.parse(standaloneReply.result).handoffs).toEqual({
        [localTargetId]: { sourceThreadId: "local-src", createdAtMs: localHandoff.createdAtMs },
      });
    }
    const standaloneHistory = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(standalone, 1, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: localTargetId,
        })
      ).result,
    );
    expect(standaloneHistory.sourceHandoff).toBeNull();
    expect(standaloneHistory.turns).toHaveLength(1);

    // 2. Legacy shared owner rejecting includeHandoffs (-32602 / -32601) degrades to local handoffs;
    //    transient owner error (-32603) fails tree read with -32090;
    //    ancestor inspect failures (RPC error / invalid payload / timeout) fail history read with -32090
    //    so UI can retry, while valid inspect (with or without handoff) succeeds cleanly and inspect degrades.
    let ownerTreeErrorCode: number = -32602;
    let ownerInspectMode: "rpc-error" | "invalid-payload" | "timeout" | "no-handoff" | "ancestor" =
      "no-handoff";
    const closed = Promise.withResolvers<void>();
    const peer: SharedThreadPeer = {
      request: async (method) => {
        if (method === "codexhost/thread/tree/read") {
          return { id: 1, error: { code: ownerTreeErrorCode, message: "owner tree reply" } };
        }
        if (method === "codexhost/thread/ownership/list") {
          return { id: 1, result: { threads: [{ threadId: "local-src", owner: "codex" }] } };
        }
        if (method === "codexhost/thread/inspect") {
          if (ownerInspectMode === "rpc-error") {
            return { id: 1, error: { code: -32603, message: "owner inspect failed" } };
          }
          if (ownerInspectMode === "invalid-payload") {
            return { id: 1, result: { malformed: true } };
          }
          if (ownerInspectMode === "timeout") {
            throw new Error("owner inspect timed out");
          }
          if (ownerInspectMode === "ancestor") {
            return {
              id: 1,
              result: { owner: "codex", locked: true, handoff: ancestorHandoff },
            };
          }
          return { id: 1, result: { owner: "codex", locked: true } };
        }
        return { id: 1, result: {} };
      },
      respond: async () => undefined,
      subscribe: () => () => undefined,
      close: () => closed.resolve(),
      closed: closed.promise,
    };
    const withOwner = createFixture({
      sharedThreads: new SharedThreadBridge({
        connect: async () => peer,
        delegateCreates: false,
        diagnose: () => undefined,
      }),
    });
    cleanups.push(() => stopFixture(withOwner));
    attachOfficialResponder(withOwner.official, makeLocalSourceState());
    await withOwner.ready;
    await withOwner.mappingStore.saveThreadHandoff(localTargetId, localHandoff);

    for (const compatCode of [-32602, -32601]) {
      ownerTreeErrorCode = compatCode;
      const legacyReply = await withOwner.host.handleClientRequest("codexhost/thread/tree/read", {
        includeHandoffs: true,
      });
      expect("result" in legacyReply).toBe(true);
      if ("result" in legacyReply) {
        expect(clientThreadTreeSchema.parse(legacyReply.result).handoffs).toEqual({
          [localTargetId]: { sourceThreadId: "local-src", createdAtMs: localHandoff.createdAtMs },
        });
      }
    }

    ownerTreeErrorCode = -32603;
    const transientReply = await withOwner.host.handleClientRequest("codexhost/thread/tree/read", {
      includeHandoffs: true,
    });
    expect(transientReply).toMatchObject({ error: { code: -32090 } });

    // Valid owner inspect with no handoff confirms sourceHandoff:null.
    ownerInspectMode = "no-handoff";
    const confirmedNoAncestor = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(withOwner, 2, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: localTargetId,
        })
      ).result,
    );
    expect(confirmedNoAncestor.sourceHandoff).toBeNull();

    // Owner RPC error, invalid inspect response, and timeout must all fail history read with -32090
    // (never caching sourceHandoff:null), while degradable thread/inspect continues to succeed.
    let nextId = 3;
    for (const mode of ["rpc-error", "invalid-payload", "timeout"] as const) {
      ownerInspectMode = mode;
      const failedHistory = await callDesktop(withOwner, nextId++, THREAD_HANDOFF_HISTORY_METHOD, {
        targetThreadId: localTargetId,
      });
      expect(failedHistory).toMatchObject({ error: { code: -32090 } });
      const degradedInspect = await callDesktop(withOwner, nextId++, "codexhost/thread/inspect", {
        threadId: "local-src",
      });
      expect(threadInspectionSchema.parse(degradedInspect.result)).toEqual({
        owner: "codex",
        locked: true,
      });
    }

    // Retrying once owner recovers returns the ancestor handoff cleanly.
    ownerInspectMode = "ancestor";
    const recoveredHistory = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(withOwner, nextId++, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: localTargetId,
        })
      ).result,
    );
    expect(recoveredHistory.sourceHandoff).toEqual(ancestorHandoff);
  });

  it("aligns handoff history and delegation read with ownTurns while keeping full native turns in exportThread (loaded and cold)", async () => {
    const storeDir = mkdtempSync(path.join(tmpdir(), "side-chat-handoff-history-"));
    cleanups.push(() => rmSync(storeDir, { recursive: true, force: true }));

    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    let loadedApi: DelegationControlRegistration | undefined;
    const fixture = createFixture({
      mappingStoreDirectory: storeDir,
      externalAdapters: new Map([
        ["pi", piAdapter],
        ["claude-code", claudeAdapter],
      ]),
      onDelegationApi: (api) => {
        loadedApi = api;
        return undefined;
      },
    });
    cleanups.push(() => stopFixture(fixture));

    // 1. Create a parent Pi thread with 2 completed turns (P1, P2).
    const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });
    const parentSession = piAdapter.sessions[0];
    if (!parentSession) throw new Error("Expected parent Pi session");
    for (const [id, prompt, reply] of [
      [2, "Parent turn 1", "Parent answer 1"],
      [3, "Parent turn 2", "Parent answer 2"],
    ] as const) {
      const started = await callDesktop(fixture, id, "turn/start", {
        threadId: parentId,
        input: [{ type: "text", text: prompt }],
      });
      const turnId = ((started.result as JsonObject).turn as JsonObject).id as string;
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      parentSession.appendText(reply);
      parentSession.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
    }

    // 2. Fork a persistent Side Chat attached to parent (inheritedTurnCount = 2) and run 1 own turn (U1).
    const forked = await callDesktop(fixture, 4, "thread/fork", {
      threadId: parentId,
      attachToSource: true,
      excludeTurns: true,
    });
    const sideChatId = ((forked.result as JsonObject).thread as JsonObject).id as string;
    const sideSession = piAdapter.sessions[1];
    if (!sideSession) throw new Error("Expected Side Chat Pi session");
    const sideStart = await callDesktop(fixture, 5, "turn/start", {
      threadId: sideChatId,
      input: [{ type: "text", text: "Side chat own question" }],
    });
    const sideTurnId = ((sideStart.result as JsonObject).turn as JsonObject).id as string;
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", sideTurnId));
    sideSession.appendText("Side chat own answer");
    sideSession.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", sideTurnId));
    const sideSnapshot = await sideSession.readSnapshot();
    if (!sideSnapshot.ok) throw new Error("Expected Side Chat snapshot");

    // 3. Hand off the persistent Side Chat to Claude Code: boundaryTurnNumber must be 1 (own turn U1).
    const handoffReply = await callDesktop(fixture, 6, THREAD_HANDOFF_METHOD, {
      sourceThreadId: sideChatId,
      targetHarnessId: "claude-code",
    });
    const handoff = threadHandoffResultSchema.parse(handoffReply.result);
    expect(handoff.handoff.totalTurns).toBe(1);
    expect(handoff.handoff.boundaryTurnNumber).toBe(1);

    // 4. Loaded read: handoff history and delegation read return own Turn 1 (U1) only,
    //    while thread export preserves all 3 native turns (P1, P2, U1).
    const loadedPage = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(fixture, 7, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: handoff.threadId,
        })
      ).result,
    );
    expect(loadedPage).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: expect.any(String), role: "user", text: "Side chat own question" },
            { id: expect.any(String), role: "agent", text: "Side chat own answer" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: null,
    });
    const loadedRead = (
      await callDesktop(fixture, 71, DELEGATION_READ_METHOD, {
        threadId: sideChatId,
        view: "messages",
        from: 1,
        to: 5,
      })
    ).result as { turns: Array<{ turnNumber: number; messages: Array<{ text: string }> }> };
    expect(loadedRead.turns).toHaveLength(1);
    expect(loadedRead.turns[0]?.turnNumber).toBe(1);
    expect(loadedRead.turns[0]?.messages.map((message) => message.text)).toEqual([
      "Side chat own question",
      "Side chat own answer",
    ]);

    const loadedExportPath = path.join(storeDir, "loaded-export.json");
    const loadedExport = await loadedApi?.exportThread?.({
      threadId: sideChatId,
      out: loadedExportPath,
    });
    expect(loadedExport).toMatchObject({
      threadId: sideChatId,
      turns: 3,
      complete: true,
    });
    const loadedExportJson = JSON.parse(readFileSync(loadedExportPath, "utf8")) as {
      turns: JsonObject[];
    };
    expect(loadedExportJson.turns).toHaveLength(3);
    expect(JSON.stringify(loadedExportJson.turns)).toContain("Parent turn 1");
    expect(JSON.stringify(loadedExportJson.turns)).toContain("Parent turn 2");
    expect(JSON.stringify(loadedExportJson.turns)).toContain("Side chat own question");

    // 5. Cold read (fresh Host on the same MappingStore with readSnapshot returning full native snapshot):
    //    handoff history & delegation read return only own Turn 1 (U1), while export preserves P1, P2, U1.
    const savedSide = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(sideChatId));
    const nativeSessionId = savedSide?.nativeSessionRef?.nativeSessionId;
    if (!nativeSessionId) throw new Error("Expected Side Chat nativeSessionId");
    await closeFixture(fixture);

    const coldPiAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    coldPiAdapter.readSnapshot = async (input) => {
      if (input.nativeRef.nativeSessionId === nativeSessionId) {
        return { ok: true, value: sideSnapshot.value };
      }
      return { ok: false, error: { code: "session_not_found", message: "missing" } };
    };
    let coldApi: DelegationControlRegistration | undefined;
    const coldFixture = createFixture({
      mappingStoreDirectory: storeDir,
      externalAdapters: new Map([
        ["pi", coldPiAdapter],
        ["claude-code", new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"))],
      ]),
      onDelegationApi: (api) => {
        coldApi = api;
        return undefined;
      },
    });
    cleanups.push(() => stopFixture(coldFixture));
    await coldFixture.ready;

    const coldPage = threadHandoffHistoryPageSchema.parse(
      (
        await callDesktop(coldFixture, 8, THREAD_HANDOFF_HISTORY_METHOD, {
          targetThreadId: handoff.threadId,
        })
      ).result,
    );
    expect(coldPage).toEqual({
      turns: [
        {
          turnNumber: 1,
          messages: [
            { id: expect.any(String), role: "user", text: "Side chat own question" },
            { id: expect.any(String), role: "agent", text: "Side chat own answer" },
          ],
        },
      ],
      nextBeforeTurn: null,
      sourceHandoff: null,
    });
    const coldRead = (
      await callDesktop(coldFixture, 81, DELEGATION_READ_METHOD, {
        threadId: sideChatId,
        view: "messages",
        from: 1,
        to: 5,
      })
    ).result as { turns: Array<{ turnNumber: number; messages: Array<{ text: string }> }> };
    expect(coldRead.turns).toHaveLength(1);
    expect(coldRead.turns[0]?.turnNumber).toBe(1);
    expect(coldRead.turns[0]?.messages.map((message) => message.text)).toEqual([
      "Side chat own question",
      "Side chat own answer",
    ]);

    const coldExportPath = path.join(storeDir, "cold-export.json");
    const coldExport = await coldApi?.exportThread?.({
      threadId: sideChatId,
      out: coldExportPath,
    });
    expect(coldExport).toMatchObject({
      threadId: sideChatId,
      turns: 3,
      complete: true,
    });
    const coldExportJson = JSON.parse(readFileSync(coldExportPath, "utf8")) as {
      turns: JsonObject[];
    };
    expect(coldExportJson.turns).toHaveLength(3);
    expect(JSON.stringify(coldExportJson.turns)).toContain("Parent turn 1");
    expect(JSON.stringify(coldExportJson.turns)).toContain("Parent turn 2");
    expect(JSON.stringify(coldExportJson.turns)).toContain("Side chat own question");
  });

  it("truncates oversized unnamed Codex preview titles safely at UTF-16 surrogate boundaries when handing off to an external Harness", async () => {
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const fixture = createFixture({
      externalAdapters: new Map([["claude-code", claudeAdapter]]),
    });
    cleanups.push(() => stopFixture(fixture));

    const boundarySplitPreview = `${"a".repeat(4_095)}🚀tail`;
    const boundaryIntactPreview = `   ${"b".repeat(4_094)}🚀tail`;
    const officialState = {
      threads: new Map<string, JsonObject>([
        [
          "official-long-split",
          {
            id: "official-long-split",
            cwd: "/official-workspace",
            name: null,
            preview: boundarySplitPreview,
            modelProvider: "openai",
            model: "gpt-5.4",
            createdAt: 1000,
            updatedAt: 1001,
            status: { type: "idle" },
            turns: [makeTurn(1, "Long prompt", "Reply")],
          },
        ],
        [
          "official-long-intact",
          {
            id: "official-long-intact",
            cwd: "/official-workspace",
            name: "   ",
            preview: boundaryIntactPreview,
            modelProvider: "openai",
            model: "gpt-5.4",
            createdAt: 1000,
            updatedAt: 1001,
            status: { type: "idle" },
            turns: [makeTurn(1, "Long prompt 2", "Reply 2")],
          },
        ],
      ]),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 0,
    };
    attachOfficialResponder(fixture.official, officialState);

    const splitReply = await callDesktop(fixture, 1, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-long-split",
      targetHarnessId: "claude-code",
    });
    const splitResult = threadHandoffResultSchema.parse(splitReply.result);
    const splitStored = await fixture.mappingStore.getThread(splitResult.threadId);
    expect(splitStored?.title).toBe("a".repeat(4_095));
    expect(splitStored?.title.length).toBeLessThanOrEqual(4_096);
    expect(splitStored?.title.isWellFormed()).toBe(true);

    const intactReply = await callDesktop(fixture, 2, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-long-intact",
      targetHarnessId: "claude-code",
    });
    const intactResult = threadHandoffResultSchema.parse(intactReply.result);
    const intactStored = await fixture.mappingStore.getThread(intactResult.threadId);
    expect(intactStored?.title).toBe(`${"b".repeat(4_094)}🚀`);
    expect(intactStored?.title.length).toBe(4_096);
    expect(intactStored?.title.isWellFormed()).toBe(true);
  });

  it("reports bounded sanitized persistence errors, triggers diagnose, and rolls back when external handoff persistence fails", async () => {
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const fixture = createFixture({
      externalAdapters: new Map([["claude-code", claudeAdapter]]),
    });
    cleanups.push(() => stopFixture(fixture));

    let diagnostics = "";
    fixture.diagnosticOutput.on("data", (chunk: Buffer | string) => {
      diagnostics += chunk.toString();
    });

    const officialState = {
      threads: new Map<string, JsonObject>([
        [
          "official-persist-fail",
          {
            id: "official-persist-fail",
            cwd: "/official-workspace",
            name: "Persist Failure Source",
            modelProvider: "openai",
            model: "gpt-5.4",
            createdAt: 1000,
            updatedAt: 1001,
            status: { type: "idle" },
            turns: [makeTurn(1, "Investigate", "Done")],
          },
        ],
      ]),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 0,
    };
    attachOfficialResponder(fixture.official, officialState);

    // Stage 1: createProvisional throws a multi-line, secret-bearing, oversized error.
    vi.spyOn(fixture.mappingStore, "createProvisional").mockRejectedValueOnce(
      new Error(
        `disk write failed\nAuthorization: Bearer super_secret_token_12345 ${"x".repeat(700)}`,
      ),
    );
    const stage1Reply = await callDesktop(fixture, 1, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-persist-fail",
      targetHarnessId: "claude-code",
    });
    expect(stage1Reply).toMatchObject({ error: { code: -32081 } });
    const stage1Message = String((stage1Reply.error as JsonObject).message);
    expect(stage1Message.startsWith("External handoff could not be persisted: ")).toBe(true);
    expect(stage1Message).toContain("disk write failed");
    expect(stage1Message).not.toContain("super_secret_token_12345");
    expect(stage1Message).not.toContain("\n");
    expect(stage1Message.length).toBeLessThanOrEqual(600);
    expect(diagnostics).toContain("disk write failed");
    expect(claudeAdapter.sessions).toHaveLength(0);

    // Stage 2a: saveThreadHandoff fails after session open; must diagnose, expose cause, and roll back.
    vi.spyOn(fixture.mappingStore, "saveThreadHandoff").mockRejectedValueOnce(
      new Error("handoff index locked"),
    );
    const stage2HandoffReply = await callDesktop(fixture, 2, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-persist-fail",
      targetHarnessId: "claude-code",
    });
    expect(stage2HandoffReply).toEqual({
      id: 2,
      error: {
        code: -32081,
        message: "External handoff could not be persisted: handoff index locked",
      },
    });
    expect(diagnostics).toContain("handoff index locked");
    expect(claudeAdapter.sessions).toHaveLength(1);
    const rolledBackSession1 = claudeAdapter.sessions[0];
    expect(await rolledBackSession1?.readSnapshot()).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(await fixture.mappingStore.listThreads()).toEqual([]);
    expect(await fixture.mappingStore.listThreadHandoffs()).toEqual([]);

    // Stage 2b: appendPendingInjectedText fails; must diagnose, expose cause, and roll back.
    vi.spyOn(fixture.mappingStore, "appendPendingInjectedText").mockRejectedValueOnce(
      new Error("pending text write EACCES"),
    );
    const stage2InjectReply = await callDesktop(fixture, 3, THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-persist-fail",
      targetHarnessId: "claude-code",
    });
    expect(stage2InjectReply).toEqual({
      id: 3,
      error: {
        code: -32081,
        message: "External handoff could not be persisted: pending text write EACCES",
      },
    });
    expect(diagnostics).toContain("pending text write EACCES");
    expect(claudeAdapter.sessions).toHaveLength(2);
    const rolledBackSession2 = claudeAdapter.sessions[1];
    expect(await rolledBackSession2?.readSnapshot()).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(await fixture.mappingStore.listThreads()).toEqual([]);
    expect(await fixture.mappingStore.listThreadHandoffs()).toEqual([]);
  });

  it("reparents direct completed and running delegated children across chained handoffs, keeps grandchildren and other projects isolated, routes rebindWatches notifications, and never migrates on failed handoff", async () => {
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const registry = new DelegationControlRegistry({ watchOptions: { pollIntervalMs: 25 } });
    const fixture = createFixture({
      externalAdapters: new Map([
        ["pi", piAdapter],
        ["claude-code", claudeAdapter],
      ]),
      onDelegationApi: (api) => registry.register(api),
      watchRebindRegistry: registry,
    });
    cleanups.push(
      () => stopFixture(fixture),
      () => registry.close(),
    );

    const completeAdapterTurn = async (
      session: FakeHarnessSession | undefined,
      threadId: string,
      requestIdValue: number,
    ) => {
      if (!session) throw new Error("Expected fake session");
      const turnId = await startPiTurn(fixture, threadId, requestIdValue);
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/started", turnId));
      session.appendText(`answer ${requestIdValue}`);
      session.succeedTurn();
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/completed", turnId));
      return turnId;
    };

    const officialState = {
      threads: new Map<string, JsonObject>(),
      injected: [] as Array<{ threadId: string; items: unknown }>,
      renamed: [] as Array<{ threadId: string; name: string }>,
      deleted: [] as string[],
      startedParams: [] as JsonObject[],
      counter: 0,
    };
    attachOfficialResponder(fixture.official, officialState);

    const parentA = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      cwd: "/project-alpha",
    });
    await completeAdapterTurn(piAdapter.sessions[0], parentA, 2);

    const completedChild = await startExternalThread(fixture, "codexhost/pi-native", 3, {
      cwd: "/project-alpha",
    });
    await completeAdapterTurn(piAdapter.sessions[1], completedChild, 4);

    const runningChild = await startExternalThread(fixture, "codexhost/pi-native", 5, {
      cwd: "/project-alpha",
    });
    const runningChildSession = piAdapter.sessions[2];
    if (!runningChildSession) throw new Error("Expected running child session");
    const runningChildTurn = await startPiTurn(fixture, runningChild, 6);
    await fixture.collector.waitFor((m) => turnEvent(m, "turn/started", runningChildTurn));

    const grandchild = await startExternalThread(fixture, "codexhost/pi-native", 7, {
      cwd: "/project-alpha",
    });
    await completeAdapterTurn(piAdapter.sessions[3], grandchild, 8);

    // Unrelated project tree must remain completely untouched by project-alpha handoffs.
    const otherProjectParent = await startExternalThread(fixture, "codexhost/pi-native", 9, {
      cwd: "/project-beta",
    });
    const otherProjectChild = await startExternalThread(fixture, "codexhost/pi-native", 10, {
      cwd: "/project-beta",
    });

    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-completed"),
      parentHostThreadId: hostThreadIdSchema.parse(parentA),
      childHostThreadId: hostThreadIdSchema.parse(completedChild),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "1".repeat(64),
    });
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-running"),
      parentHostThreadId: hostThreadIdSchema.parse(parentA),
      childHostThreadId: hostThreadIdSchema.parse(runningChild),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "running",
      taskDigest: "2".repeat(64),
    });
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-grandchild"),
      parentHostThreadId: hostThreadIdSchema.parse(completedChild),
      childHostThreadId: hostThreadIdSchema.parse(grandchild),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "3".repeat(64),
    });
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-other-project"),
      parentHostThreadId: hostThreadIdSchema.parse(otherProjectParent),
      childHostThreadId: hostThreadIdSchema.parse(otherProjectChild),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "4".repeat(64),
    });
    await expect(
      registry.watch({ threadId: runningChild, notifyThreadId: parentA, timeoutMs: 60_000 }),
    ).resolves.toMatchObject({ state: "watching" });

    // Start Desktop ThreadTreeWatch subscription to observe live tree snapshots.
    const watchReply = await callDesktop(fixture, 11, THREAD_TREE_WATCH_METHOD, {});
    const watched = threadTreeWatchResultSchema.parse(watchReply.result);
    let lastRevision = watched.snapshot.revision;
    expect(watched.snapshot.parents).toEqual({
      [completedChild]: parentA,
      [runningChild]: parentA,
      [grandchild]: completedChild,
      [otherProjectChild]: otherProjectParent,
    });

    // 1. Failed handoff MUST NOT migrate any direct children or watches.
    vi.spyOn(fixture.mappingStore, "saveThreadHandoff").mockRejectedValueOnce(
      new Error("handoff write failed"),
    );
    const failedReply = await callDesktop(fixture, 12, THREAD_HANDOFF_METHOD, {
      sourceThreadId: parentA,
      targetHarnessId: "claude-code",
      rebindWatches: true,
    });
    expect(failedReply).toMatchObject({ error: { code: -32081 } });
    expect(
      (
        await registry.list({ parentThreadId: parentA, limit: 20, sort: "created-asc" })
      ).threads.map((t) => t.threadId),
    ).toEqual([completedChild, runningChild]);
    expect((await registry.watches()).watches).toMatchObject([
      { threadId: runningChild, notifyThreadId: parentA },
    ]);

    // 2. Successful handoff A -> B migrates A's direct children (completed + running) to B,
    //    leaves grandchildren and other projects untouched, preserves handoff history, and rebinds watches.
    const handoffABReply = await callDesktop(fixture, 13, THREAD_HANDOFF_METHOD, {
      sourceThreadId: parentA,
      targetHarnessId: "claude-code",
      rebindWatches: true,
    });
    const handoffAB = threadHandoffResultSchema.parse(handoffABReply.result);
    const parentB = handoffAB.threadId;

    // CLI thread list --parent immediately reflects B as unique parent.
    expect(
      (await registry.list({ parentThreadId: parentA, limit: 20, sort: "created-asc" })).threads,
    ).toEqual([]);
    expect(
      (
        await registry.list({ parentThreadId: parentB, limit: 20, sort: "created-asc" })
      ).threads.map((t) => ({ threadId: t.threadId, status: t.status })),
    ).toEqual([
      { threadId: completedChild, status: "completed" },
      { threadId: runningChild, status: "running" },
    ]);
    expect(
      (
        await registry.list({ parentThreadId: completedChild, limit: 20, sort: "created-asc" })
      ).threads.map((t) => t.threadId),
    ).toEqual([grandchild]);
    expect(
      (
        await registry.list({ parentThreadId: otherProjectParent, limit: 20, sort: "created-asc" })
      ).threads.map((t) => t.threadId),
    ).toEqual([otherProjectChild]);

    // Web/Client tree read (`codexhost/thread/tree/read`) reflects B and preserves handoff history.
    const treeReadAB = await fixture.host.handleClientRequest("codexhost/thread/tree/read", {
      includeHandoffs: true,
    });
    expect(treeReadAB).toEqual({
      result: {
        parents: {
          [completedChild]: parentB,
          [runningChild]: parentB,
          [grandchild]: completedChild,
          [otherProjectChild]: otherProjectParent,
        },
        handoffs: {
          [parentB]: {
            sourceThreadId: parentA,
            createdAtMs: handoffAB.handoff.createdAtMs,
          },
        },
      },
    });

    // Desktop ThreadTreeWatch pushes updated snapshot with migrated parents.
    const snapshotABMessage = await fixture.collector.waitFor((message) => {
      if (message.method !== THREAD_TREE_SNAPSHOT_METHOD) return false;
      const parsed = threadTreeWatchResultSchema.parse(message.params);
      return (
        parsed.subscriptionId === watched.subscriptionId &&
        parsed.snapshot.revision > lastRevision &&
        parsed.snapshot.parents[hostThreadIdSchema.parse(completedChild)] === parentB &&
        parsed.snapshot.parents[hostThreadIdSchema.parse(runningChild)] === parentB
      );
    }, 2_000);
    lastRevision = threadTreeWatchResultSchema.parse(snapshotABMessage.params).snapshot.revision;

    // Watch notification routes to B (not A) when runningChild finishes.
    expect(handoffAB.reboundWatches).toMatchObject([{ threadId: runningChild, status: "rebound" }]);
    const parentBSession = claudeAdapter.sessions.at(-1);
    if (!parentBSession) throw new Error("Expected handoff target B session");
    const parentASession = piAdapter.sessions[0];
    if (!parentASession) throw new Error("Expected handoff source A session");
    const parentATurnsBefore = parentASession.persistedSnapshot().turns.length;

    runningChildSession.appendText("child work finished");
    runningChildSession.succeedTurn();
    await fixture.collector.waitFor((m) => turnEvent(m, "turn/completed", runningChildTurn));
    const notifiedBStarted = await fixture.collector.waitFor(
      (m) =>
        m.method === "turn/started" && (m.params as JsonObject | undefined)?.threadId === parentB,
      3_000,
    );
    const notifiedBTurnId = String(((notifiedBStarted.params as JsonObject).turn as JsonObject).id);
    expect(parentASession.persistedSnapshot().turns.length).toBe(parentATurnsBefore);
    // Complete B's notified turn so B has a completed turn for chained handoff B -> C.
    parentBSession.appendText("acknowledged child completion");
    parentBSession.succeedTurn();
    await fixture.collector.waitFor((m) => turnEvent(m, "turn/completed", notifiedBTurnId));

    // Unfiltered `codexhost thread list` also projects B as the current parentThreadId.
    const allAfterAB = await registry.list({ limit: 50, sort: "created-asc" });
    const parentByIdAB = new Map(allAfterAB.threads.map((t) => [t.threadId, t.parentThreadId]));
    expect(parentByIdAB.get(completedChild)).toBe(parentB);
    expect(parentByIdAB.get(runningChild)).toBe(parentB);
    expect(parentByIdAB.get(grandchild)).toBe(completedChild);
    expect(parentByIdAB.get(otherProjectChild)).toBe(otherProjectParent);

    // Delegate a new child directly under B before chained handoff B -> C (Official Codex).
    const childOfB = await startExternalThread(fixture, "codexhost/pi-native", 14, {
      cwd: "/project-alpha",
    });
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-b-child"),
      parentHostThreadId: hostThreadIdSchema.parse(parentB),
      childHostThreadId: hostThreadIdSchema.parse(childOfB),
      sourceHarnessId: harnessIdSchema.parse("claude-code"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "5".repeat(64),
    });

    // 3. Chained handoff B -> C (Codex) moves all direct children of B (migrated + childOfB) to C.
    const handoffBCReply = await callDesktop(fixture, 15, THREAD_HANDOFF_METHOD, {
      sourceThreadId: parentB,
      targetHarnessId: "codex",
    });
    const handoffBC = threadHandoffResultSchema.parse(handoffBCReply.result);
    const parentC = handoffBC.threadId;

    expect(
      (await registry.list({ parentThreadId: parentA, limit: 20, sort: "created-asc" })).threads,
    ).toEqual([]);
    expect(
      (await registry.list({ parentThreadId: parentB, limit: 20, sort: "created-asc" })).threads,
    ).toEqual([]);
    expect(
      (
        await registry.list({ parentThreadId: parentC, limit: 20, sort: "created-asc" })
      ).threads.map((t) => t.threadId),
    ).toEqual([completedChild, runningChild, childOfB]);

    // 4. Handoff back from Codex C -> pi D keeps following the current owner and preserves full chain.
    const officialC = officialState.threads.get(parentC);
    if (!officialC) throw new Error("Expected official handoff target C");
    officialC.turns = [
      {
        id: "official-c-turn-1",
        status: "completed",
        items: [
          { type: "userMessage", id: "u1", content: [{ type: "text", text: "continue work" }] },
          { type: "agentMessage", id: "a1", text: "handed off checkpoint" },
        ],
      },
    ];
    const handoffCDReply = await callDesktop(fixture, 16, THREAD_HANDOFF_METHOD, {
      sourceThreadId: parentC,
      targetHarnessId: "pi",
    });
    const handoffCD = threadHandoffResultSchema.parse(handoffCDReply.result);
    const parentD = handoffCD.threadId;

    expect(
      (await registry.list({ parentThreadId: parentC, limit: 20, sort: "created-asc" })).threads,
    ).toEqual([]);
    expect(
      (
        await registry.list({ parentThreadId: parentD, limit: 20, sort: "created-asc" })
      ).threads.map((t) => t.threadId),
    ).toEqual([completedChild, runningChild, childOfB]);

    // Full handoff chain history A -> B -> C -> D is preserved, grandchildren and project-beta untouched.
    const treeReadCD = await fixture.host.handleClientRequest("codexhost/thread/tree/read", {
      includeHandoffs: true,
    });
    expect(treeReadCD).toEqual({
      result: {
        parents: {
          [completedChild]: parentD,
          [runningChild]: parentD,
          [childOfB]: parentD,
          [grandchild]: completedChild,
          [otherProjectChild]: otherProjectParent,
        },
        handoffs: {
          [parentB]: {
            sourceThreadId: parentA,
            createdAtMs: handoffAB.handoff.createdAtMs,
          },
          [parentC]: {
            sourceThreadId: parentB,
            createdAtMs: handoffBC.handoff.createdAtMs,
          },
          [parentD]: {
            sourceThreadId: parentC,
            createdAtMs: handoffCD.handoff.createdAtMs,
          },
        },
      },
    });
  });

  it("skips delegation reparenting when the handoff source has a remote peer ancestor so 1-hop lineage survives restart", async () => {
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    let registeredApi: DelegationControlRegistration | undefined;
    const registry = new DelegationControlRegistry({ watchOptions: { pollIntervalMs: 25 } });
    const fixture = createFixture({
      externalAdapters: new Map([
        ["pi", piAdapter],
        ["claude-code", claudeAdapter],
      ]),
      onDelegationApi: (api) => {
        registeredApi = api;
        return registry.register(api);
      },
      watchRebindRegistry: registry,
    });
    cleanups.push(
      () => stopFixture(fixture),
      () => registry.close(),
    );

    const completeAdapterTurn = async (
      session: FakeHarnessSession | undefined,
      threadId: string,
      requestIdValue: number,
    ) => {
      if (!session) throw new Error("Expected fake session");
      const turnId = await startPiTurn(fixture, threadId, requestIdValue);
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/started", turnId));
      session.appendText(`answer ${requestIdValue}`);
      session.succeedTurn();
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/completed", turnId));
    };

    const remoteRoot = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      cwd: "/remote-project",
    });
    await completeAdapterTurn(piAdapter.sessions[0], remoteRoot, 2);

    const remoteChild = await startExternalThread(fixture, "codexhost/pi-native", 3, {
      cwd: "/remote-project",
    });
    await completeAdapterTurn(piAdapter.sessions[1], remoteChild, 4);

    const remoteGrandchild = await startExternalThread(fixture, "codexhost/pi-native", 5, {
      cwd: "/remote-project",
    });

    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-peer-root"),
      parentHostThreadId: hostThreadIdSchema.parse("peer:remote-host-1"),
      childHostThreadId: hostThreadIdSchema.parse(remoteRoot),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "a".repeat(64),
    });
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-peer-child"),
      parentHostThreadId: hostThreadIdSchema.parse(remoteRoot),
      childHostThreadId: hostThreadIdSchema.parse(remoteChild),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "b".repeat(64),
    });
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-peer-grandchild"),
      parentHostThreadId: hostThreadIdSchema.parse(remoteChild),
      childHostThreadId: hostThreadIdSchema.parse(remoteGrandchild),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "c".repeat(64),
    });

    // Handoff both the direct peer child (remoteRoot) and a deeper descendant (remoteChild).
    const rootHandoff = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 6, THREAD_HANDOFF_METHOD, {
          sourceThreadId: remoteRoot,
          targetHarnessId: "claude-code",
        })
      ).result,
    );
    const childHandoff = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 7, THREAD_HANDOFF_METHOD, {
          sourceThreadId: remoteChild,
          targetHarnessId: "claude-code",
        })
      ).result,
    );

    // Neither handoff may detach delegated children from their peer-rooted ancestry or inherit it.
    await expect(
      fixture.mappingStore.getDelegationByChild(rootHandoff.threadId),
    ).resolves.toBeNull();
    await expect(
      fixture.mappingStore.getDelegationByChild(childHandoff.threadId),
    ).resolves.toBeNull();
    await expect(
      fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(remoteChild)),
    ).resolves.toMatchObject({ parentHostThreadId: remoteRoot });
    await expect(
      fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(remoteGrandchild)),
    ).resolves.toMatchObject({ parentHostThreadId: remoteChild });
    expect(
      (
        await registry.list({
          parentThreadId: rootHandoff.threadId,
          limit: 20,
          sort: "created-asc",
        })
      ).threads,
    ).toEqual([]);
    expect(
      (
        await registry.list({
          parentThreadId: childHandoff.threadId,
          limit: 20,
          sort: "created-asc",
        })
      ).threads,
    ).toEqual([]);

    // Fresh registry (cold in-memory cache, simulating Host restart) still enforces 1-hop remote origin.
    if (!registeredApi) throw new Error("Expected delegation API registration");
    const restartedRegistry = new DelegationControlRegistry();
    cleanups.push(() => restartedRegistry.close());
    restartedRegistry.register(registeredApi);
    await expect(
      restartedRegistry.resolveRemoteOriginHopCount(remoteChild),
    ).resolves.toBeGreaterThanOrEqual(1);
    await expect(
      restartedRegistry.resolveRemoteOriginHopCount(remoteGrandchild),
    ).resolves.toBeGreaterThanOrEqual(1);
  });

  it("does not reparent delegated children on historical turn cut-point or Role handoffs", async () => {
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const registry = new DelegationControlRegistry({ watchOptions: { pollIntervalMs: 25 } });
    const fixture = createFixture({
      externalAdapters: new Map([
        ["pi", piAdapter],
        ["claude-code", claudeAdapter],
      ]),
      onDelegationApi: (api) => registry.register(api),
      watchRebindRegistry: registry,
    });
    cleanups.push(
      () => stopFixture(fixture),
      () => registry.close(),
    );

    const completeAdapterTurn = async (
      session: FakeHarnessSession | undefined,
      threadId: string,
      requestIdValue: number,
    ) => {
      if (!session) throw new Error("Expected fake session");
      const turnId = await startPiTurn(fixture, threadId, requestIdValue);
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/started", turnId));
      session.appendText(`answer ${requestIdValue}`);
      session.succeedTurn();
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/completed", turnId));
      return turnId;
    };

    const source = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      cwd: "/reparent-scope-project",
    });
    const turn1Id = await completeAdapterTurn(piAdapter.sessions[0], source, 2);
    await completeAdapterTurn(piAdapter.sessions[0], source, 3);

    const child = await startExternalThread(fixture, "codexhost/pi-native", 4, {
      cwd: "/reparent-scope-project",
    });
    await completeAdapterTurn(piAdapter.sessions[1], child, 5);

    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-scope-child"),
      parentHostThreadId: hostThreadIdSchema.parse(source),
      childHostThreadId: hostThreadIdSchema.parse(child),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "d".repeat(64),
    });

    const targetRole = rolesSaveResultSchema.parse(
      (
        await callDesktop(fixture, 6, ROLES_SAVE_METHOD, {
          name: "Claude Reviewer",
          description: "Reviews changes",
          avatar: "builtin:reviewer-otter",
          accentColor: "sage",
          instructions: "Review carefully.",
          harnessId: "claude-code",
        })
      ).result,
    ).role;

    const historicalHandoff = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 7, THREAD_HANDOFF_METHOD, {
          sourceThreadId: source,
          lastTurnId: turn1Id,
          targetHarnessId: "claude-code",
        })
      ).result,
    );
    expect(historicalHandoff.handoff.boundaryTurnNumber).toBe(1);
    expect(historicalHandoff.handoff.totalTurns).toBe(2);
    await expect(
      fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(child)),
    ).resolves.toMatchObject({ parentHostThreadId: source });
    expect(
      (
        await registry.list({
          parentThreadId: historicalHandoff.threadId,
          limit: 20,
          sort: "created-asc",
        })
      ).threads,
    ).toEqual([]);

    const roleHandoff = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 8, THREAD_HANDOFF_METHOD, {
          sourceThreadId: source,
          targetHarnessId: "claude-code",
          targetRoleSlug: targetRole.slug,
        })
      ).result,
    );
    await expect(
      fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(child)),
    ).resolves.toMatchObject({ parentHostThreadId: source });
    expect(
      (
        await registry.list({
          parentThreadId: roleHandoff.threadId,
          limit: 20,
          sort: "created-asc",
        })
      ).threads,
    ).toEqual([]);

    // Control: a regular latest-turn handoff still reparents the direct delegated child.
    const regularHandoff = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 9, THREAD_HANDOFF_METHOD, {
          sourceThreadId: source,
          targetHarnessId: "claude-code",
        })
      ).result,
    );
    await expect(
      fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(child)),
    ).resolves.toMatchObject({ parentHostThreadId: regularHandoff.threadId });
    expect(
      (
        await registry.list({
          parentThreadId: regularHandoff.threadId,
          limit: 20,
          sort: "created-asc",
        })
      ).threads.map((item) => item.threadId),
    ).toEqual([child]);
  });

  it("carries over a delegated child's own parent lineage on latest-turn handoff, skips detached/historical/role/peer handoffs", async () => {
    const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const registry = new DelegationControlRegistry({ watchOptions: { pollIntervalMs: 25 } });
    const fixture = createFixture({
      externalAdapters: new Map([
        ["pi", piAdapter],
        ["claude-code", claudeAdapter],
      ]),
      onDelegationApi: (api) => registry.register(api),
      watchRebindRegistry: registry,
    });
    cleanups.push(
      () => stopFixture(fixture),
      () => registry.close(),
    );

    const completeAdapterTurn = async (
      session: FakeHarnessSession | undefined,
      threadId: string,
      requestIdValue: number,
    ) => {
      if (!session) throw new Error("Expected fake session");
      const turnId = await startPiTurn(fixture, threadId, requestIdValue);
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/started", turnId));
      session.appendText(`answer ${requestIdValue}`);
      session.succeedTurn();
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/completed", turnId));
      return turnId;
    };

    const parent = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      cwd: "/lineage-project",
    });
    await completeAdapterTurn(piAdapter.sessions[0], parent, 2);

    const source = await startExternalThread(fixture, "codexhost/pi-native", 3, {
      cwd: "/lineage-project",
    });
    const turn1Id = await completeAdapterTurn(piAdapter.sessions[1], source, 4);
    await completeAdapterTurn(piAdapter.sessions[1], source, 5);

    const grandchild = await startExternalThread(fixture, "codexhost/pi-native", 6, {
      cwd: "/lineage-project",
    });
    await completeAdapterTurn(piAdapter.sessions[2], grandchild, 7);

    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-parent-to-source"),
      parentHostThreadId: hostThreadIdSchema.parse(parent),
      childHostThreadId: hostThreadIdSchema.parse(source),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "1".repeat(64),
    });
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-source-to-grandchild"),
      parentHostThreadId: hostThreadIdSchema.parse(source),
      childHostThreadId: hostThreadIdSchema.parse(grandchild),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "2".repeat(64),
    });

    const targetRole = rolesSaveResultSchema.parse(
      (
        await callDesktop(fixture, 8, ROLES_SAVE_METHOD, {
          name: "Claude Reviewer",
          description: "Reviews changes",
          avatar: "builtin:reviewer-otter",
          accentColor: "sage",
          instructions: "Review carefully.",
          harnessId: "claude-code",
        })
      ).result,
    ).role;

    // 1. Historical cut-point handoff does NOT attach target under parent.
    const historicalHandoff = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 9, THREAD_HANDOFF_METHOD, {
          sourceThreadId: source,
          lastTurnId: turn1Id,
          targetHarnessId: "claude-code",
        })
      ).result,
    );
    await expect(
      fixture.mappingStore.getDelegationByChild(historicalHandoff.threadId),
    ).resolves.toBeNull();

    // 2. Role handoff does NOT attach target under parent.
    const roleHandoff = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 10, THREAD_HANDOFF_METHOD, {
          sourceThreadId: source,
          targetHarnessId: "claude-code",
          targetRoleSlug: targetRole.slug,
        })
      ).result,
    );
    await expect(
      fixture.mappingStore.getDelegationByChild(roleHandoff.threadId),
    ).resolves.toBeNull();

    // 3. Regular latest-turn handoff attaches target under parent AND reparents grandchild under target.
    const handedOff = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 11, THREAD_HANDOFF_METHOD, {
          sourceThreadId: source,
          targetHarnessId: "pi",
        })
      ).result,
    );
    await expect(
      fixture.mappingStore.getDelegationByChild(handedOff.threadId),
    ).resolves.toMatchObject({
      parentHostThreadId: parent,
      childHostThreadId: handedOff.threadId,
      targetHarnessId: "pi",
      status: "completed",
    });
    await expect(
      fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(grandchild)),
    ).resolves.toMatchObject({ parentHostThreadId: handedOff.threadId });

    // 4. Chained handoff (parent -> handedOff -> chainedTarget) keeps parent lineage and moves grandchild.
    const handedOffSession = piAdapter.sessions.at(-1);
    await completeAdapterTurn(handedOffSession, handedOff.threadId, 12);
    const chained = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 13, THREAD_HANDOFF_METHOD, {
          sourceThreadId: handedOff.threadId,
          targetHarnessId: "claude-code",
        })
      ).result,
    );
    await expect(
      fixture.mappingStore.getDelegationByChild(chained.threadId),
    ).resolves.toMatchObject({
      parentHostThreadId: parent,
      childHostThreadId: chained.threadId,
      targetHarnessId: "claude-code",
      status: "completed",
    });
    await expect(
      fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(grandchild)),
    ).resolves.toMatchObject({ parentHostThreadId: chained.threadId });

    // 5. Detached child does NOT re-attach under its former parent on subsequent handoff.
    await fixture.mappingStore.detachDelegation(hostThreadIdSchema.parse("del-parent-to-source"));
    const afterDetach = threadHandoffResultSchema.parse(
      (
        await callDesktop(fixture, 14, THREAD_HANDOFF_METHOD, {
          sourceThreadId: source,
          targetHarnessId: "claude-code",
        })
      ).result,
    );
    await expect(
      fixture.mappingStore.getDelegationByChild(afterDetach.threadId),
    ).resolves.toBeNull();
  });

  it("isolates parent carry-over read and write failures without blocking direct child reparenting", async () => {
    const parentId = hostThreadIdSchema.parse("parent-root");
    const sourceId = hostThreadIdSchema.parse("source-child");
    const targetId = hostThreadIdSchema.parse("target-child");
    const parentDelegation = {
      delegationId: hostThreadIdSchema.parse("del-parent"),
      parentHostThreadId: parentId,
      childHostThreadId: sourceId,
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed" as const,
      taskDigest: "a".repeat(64),
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };

    // Case 1: getDelegationByChild succeeds during peer-ancestor check (source -> parent -> null)
    // and throws when re-read during parent carry-over; reparentDelegations must still run.
    let readCount = 0;
    const readDiagnosed: unknown[] = [];
    const readReparentCalls: Array<[string, string]> = [];
    await reparentDelegationsAfterHandoff({
      repository: {
        getDelegationByChild: async (childId) => {
          readCount += 1;
          if (readCount === 1 && childId === sourceId) return parentDelegation;
          if (readCount === 2 && childId === parentId) return null;
          throw new Error("parent read EIO");
        },
        createDelegation: async () => {
          throw new Error("unexpected create");
        },
        reparentDelegations: async (from, to) => {
          readReparentCalls.push([from, to]);
          return { reparented: [], skipped: [] };
        },
      },
      sourceThreadId: sourceId,
      targetThreadId: targetId,
      targetHarnessId: harnessIdSchema.parse("claude-code"),
      diagnose: (error) => readDiagnosed.push(error),
    });
    expect(readDiagnosed).toHaveLength(1);
    expect(String(readDiagnosed[0])).toContain("parent read EIO");
    expect(readReparentCalls).toEqual([[sourceId, targetId]]);

    // Case 2: createDelegation throws during parent carry-over; reparentDelegations must still run.
    const writeDiagnosed: unknown[] = [];
    const writeReparentCalls: Array<[string, string]> = [];
    await reparentDelegationsAfterHandoff({
      repository: {
        getDelegationByChild: async (childId) => (childId === sourceId ? parentDelegation : null),
        createDelegation: async () => {
          throw new Error("delegation write EACCES");
        },
        reparentDelegations: async (from, to) => {
          writeReparentCalls.push([from, to]);
          return { reparented: [], skipped: [] };
        },
      },
      sourceThreadId: sourceId,
      targetThreadId: targetId,
      targetHarnessId: harnessIdSchema.parse("claude-code"),
      diagnose: (error) => writeDiagnosed.push(error),
    });
    expect(writeDiagnosed).toHaveLength(1);
    expect(String(writeDiagnosed[0])).toContain("delegation write EACCES");
    expect(writeReparentCalls).toEqual([[sourceId, targetId]]);
  });
});
