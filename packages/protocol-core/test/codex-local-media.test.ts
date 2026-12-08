import type {
  HostAgentMessageItem,
  HostToolExecutionItem,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import {
  hostItemIdSchema,
  hostTurnIdSchema,
  nativeTurnRefSchema,
  type JsonObject,
} from "@codexhost/shared-contracts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CodexTurnProjector, projectHistoricalTurn } from "../src/index.js";

const turnId = hostTurnIdSchema.parse("code-media");
const spans = [
  "``![example](a.png)``",
  "``![example](a.png) `not a closer` ![another](a.png)``",
  "``![example](a.png) ```not a closer``` ![another](a.png)``",
  "`first\n![example](a.png)\nlast`",
  "``first\n![example](a.png)\n`not a closer`\nlast``",
];

describe("agent media code spans", () => {
  let cwd: string;
  let outside: string;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "codex-code-media-"));
    await writeFile(path.join(cwd, "a.png"), "synthetic image");
    outside = `![outside](<${path.join(cwd, "a.png").replaceAll("\\", "/").replaceAll("%", "%2525")}>)`;
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it.each(spans)("preserves %j through character-sized live updates", (span) => {
    const raw = `${span}\nafter ![outside](<a.png>)`;
    const expected = `${span}\nafter ${outside}`;
    const item: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: hostItemIdSchema.parse("answer"),
      text: "",
    };
    const live = new CodexTurnProjector({ threadId: "external", turnId, cwd, startedAtMs: 1 });
    live.project({ type: "turn.started", turnId });
    const wire: JsonObject[] = live.project({ type: "item.started", turnId, item }).messages;
    for (const text of raw) {
      wire.push(
        ...live.project({
          type: "item.updated",
          turnId,
          itemId: item.itemId,
          update: { type: "text.append", text },
        }).messages,
      );
      const published = wire
        .filter(({ method }) => method === "item/agentMessage/delta")
        .map(({ params }) => (params as JsonObject).delta)
        .join("");
      expect(expected.startsWith(published)).toBe(true);
      expect(live.snapshotTurn().items).toMatchObject(
        published ? [{ type: "agentMessage", text: published }] : [],
      );
    }
    wire.push(
      ...live.project({
        type: "item.completed",
        turnId,
        snapshot: { item: { ...item, text: raw }, outcome: { status: "succeeded" } },
      }).messages,
    );
    expect(
      wire
        .filter(({ method }) => method === "item/agentMessage/delta")
        .map(({ params }) => (params as JsonObject).delta)
        .join(""),
    ).toBe(expected);
    expect(wire.filter(({ method }) => method === "item/completed")).toMatchObject([
      { params: { item: { type: "agentMessage", text: expected } } },
    ]);
    expect(live.snapshotTurn().items).toMatchObject([{ type: "agentMessage", text: expected }]);
    expect(
      live.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } })
        .completedTurn,
    ).toMatchObject({ items: [{ text: expected, phase: "final_answer" }] });
  });

  it("releases an unmatched backtick at a blank line during character-sized updates", () => {
    const prefix = "before `unclosed\n \t\n";
    const raw = `${prefix}![outside](<a.png>)\n\nlast \`unclosed`;
    const expected = `${prefix}${outside}\n\nlast \`unclosed`;
    const item: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: hostItemIdSchema.parse("answer"),
      text: "",
    };
    const live = new CodexTurnProjector({ threadId: "external", turnId, cwd, startedAtMs: 1 });
    live.project({ type: "turn.started", turnId });
    live.project({ type: "item.started", turnId, item });
    let native = "";
    let published = "";
    for (const text of raw) {
      native += text;
      const { messages } = live.project({
        type: "item.updated",
        turnId,
        itemId: item.itemId,
        update: { type: "text.append", text },
      });
      published += messages
        .filter(({ method }) => method === "item/agentMessage/delta")
        .map(({ params }) => (params as JsonObject).delta)
        .join("");
      expect(expected.startsWith(published)).toBe(true);
      if (native === prefix) expect(published).toBe(prefix);
    }
    const completed = live.project({
      type: "item.completed",
      turnId,
      snapshot: { item: { ...item, text: raw }, outcome: { status: "succeeded" } },
    });
    published += completed.messages
      .filter(({ method }) => method === "item/agentMessage/delta")
      .map(({ params }) => (params as JsonObject).delta)
      .join("");
    expect(published).toBe(expected);
    expect(completed.messages.filter(({ method }) => method === "item/completed")).toMatchObject([
      { params: { item: { type: "agentMessage", text: expected } } },
    ]);
  });

  it("releases a held media span before later work keeps its original order", () => {
    // Antigravity delays a non-empty Agent Message at a tool boundary until its DB
    // confirms whether the text is the final answer. Whole-text holds (a lone code
    // span) keep it off the wire, so the following Tool and reply would start first
    // and the delayed message would land last, where the Turn infers `final_answer`.
    const held: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: hostItemIdSchema.parse("held"),
      text: "",
    };
    const tool: HostToolExecutionItem = {
      type: "toolExecution",
      itemId: hostItemIdSchema.parse("tool"),
      toolName: "run_command",
      arguments: { command: "ls" },
    };
    const answer: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: hostItemIdSchema.parse("answer"),
      text: "",
    };
    const live = new CodexTurnProjector({ threadId: "external", turnId, cwd, startedAtMs: 1 });
    const wire: JsonObject[] = [];
    const project = (event: Parameters<CodexTurnProjector["project"]>[0]) => {
      wire.push(...live.project(event).messages);
    };
    project({ type: "turn.started", turnId });
    project({ type: "item.started", turnId, item: held });
    project({
      type: "item.updated",
      turnId,
      itemId: held.itemId,
      update: { type: "text.append", text: "`a.png`" },
    });
    // The span is still held, so nothing of the delayed message reached the wire.
    expect(
      wire.filter(({ method }) => method !== "turn/started" && method !== "item/started"),
    ).toEqual([]);
    project({ type: "item.started", turnId, item: tool });
    project({
      type: "item.completed",
      turnId,
      snapshot: { item: tool, outcome: { status: "succeeded" } },
    });
    project({ type: "item.started", turnId, item: answer });
    project({
      type: "item.updated",
      turnId,
      itemId: answer.itemId,
      update: { type: "text.append", text: "Done." },
    });
    // The delayed message completes without a native phase, as transition text does.
    project({
      type: "item.completed",
      turnId,
      snapshot: { item: { ...held, text: "`a.png`" }, outcome: { status: "succeeded" } },
    });
    project({
      type: "item.completed",
      turnId,
      snapshot: { item: { ...answer, text: "Done." }, outcome: { status: "succeeded" } },
    });
    const completed = live.project({
      type: "turn.completed",
      turnId,
      outcome: { status: "succeeded" },
    });
    // Only text Items are replayed in the Turn body, in wire order.
    expect(completed.completedTurn).toMatchObject({
      items: [
        { id: "held", type: "agentMessage", text: "`a.png`", phase: null },
        { id: "answer", type: "agentMessage", text: "Done.", phase: "final_answer" },
      ],
    });
    expect(wire.filter(({ method }) => method === "item/started")).toMatchObject([
      { params: { item: { id: "held", type: "agentMessage" } } },
      { params: { item: { id: "tool" } } },
      { params: { item: { id: "answer", type: "agentMessage" } } },
    ]);
    expect(
      wire
        .filter(({ method }) => method === "item/agentMessage/delta")
        .map(({ params }) => (params as JsonObject).delta)
        .join("\n"),
    ).toBe("`a.png`\nDone.");
  });

  it("lets a delayed message still be confirmed as the final answer", () => {
    const held: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: hostItemIdSchema.parse("held"),
      text: "",
    };
    const second: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: hostItemIdSchema.parse("second"),
      text: "",
    };
    const live = new CodexTurnProjector({ threadId: "external", turnId, cwd, startedAtMs: 1 });
    const wire: JsonObject[] = [];
    const project = (event: Parameters<CodexTurnProjector["project"]>[0]) => {
      wire.push(...live.project(event).messages);
    };
    project({ type: "turn.started", turnId });
    project({ type: "item.started", turnId, item: held });
    project({
      type: "item.updated",
      turnId,
      itemId: held.itemId,
      update: { type: "text.append", text: "`a.png`" },
    });
    project({ type: "item.started", turnId, item: second });
    project({
      type: "item.updated",
      turnId,
      itemId: second.itemId,
      update: { type: "text.append", text: "Second." },
    });
    // Native boundaries confirm both as final answers once the DB settles.
    project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { ...held, text: "`a.png`", phase: "final_answer" },
        outcome: { status: "succeeded" },
      },
    });
    project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { ...second, text: "Second.", phase: "final_answer" },
        outcome: { status: "succeeded" },
      },
    });
    const completed = live.project({
      type: "turn.completed",
      turnId,
      outcome: { status: "succeeded" },
    });
    expect(completed.completedTurn).toMatchObject({
      items: [
        { id: "held", type: "agentMessage", text: "`a.png`", phase: "final_answer" },
        { id: "second", type: "agentMessage", text: "Second.", phase: "final_answer" },
      ],
    });
    expect(wire.filter(({ method }) => method === "item/started")).toMatchObject([
      { params: { item: { id: "held", type: "agentMessage" } } },
      { params: { item: { id: "second", type: "agentMessage" } } },
    ]);
  });

  it("does not pair isolated backticks across paragraphs during historical projection", () => {
    const snapshot: HostTurnSnapshot = {
      nativeTurnRef: nativeTurnRefSchema.parse({
        formatVersion: 1,
        harnessId: "pi",
        nativeSessionId: "session",
        nativeTurnKey: "turn",
      }),
      input: [],
      items: [
        {
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse("answer"),
            text: "before `unclosed\n\n![outside](<a.png>)\n\nlast `unclosed",
          },
          outcome: { status: "succeeded" },
        },
      ],
      outcome: { status: "succeeded" },
    };
    expect(projectHistoricalTurn({ turnId, cwd, snapshot }).items).toMatchObject([
      { type: "agentMessage", text: `before \`unclosed\n\n${outside}\n\nlast \`unclosed` },
    ]);
  });

  it.each(spans)("preserves %j through historical projection", (span) => {
    const snapshot: HostTurnSnapshot = {
      nativeTurnRef: nativeTurnRefSchema.parse({
        formatVersion: 1,
        harnessId: "pi",
        nativeSessionId: "session",
        nativeTurnKey: "turn",
      }),
      input: [],
      items: [
        {
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse("answer"),
            text: `${span}\nafter ![outside](<a.png>)`,
          },
          outcome: { status: "succeeded" },
        },
      ],
      outcome: { status: "succeeded" },
    };
    expect(projectHistoricalTurn({ turnId, cwd, snapshot }).items).toMatchObject([
      { type: "agentMessage", text: `${span}\nafter ${outside}`, phase: "final_answer" },
    ]);
  });
});
