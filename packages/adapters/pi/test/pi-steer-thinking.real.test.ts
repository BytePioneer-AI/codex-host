import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "vitest";
import type { HarnessSession, HostEvent } from "@codexhost/harness-adapter";
import { harnessThinkingOptionIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { PiAdapter } from "../src/pi-adapter.js";
import { PiRpcSession } from "../src/pi-rpc-session.js";

// Opt-in native Gate for steering while the model is only thinking (no Root Tool running).
// Uses the real CLI, the configured Model and its quota, and native Session storage.
const enabled = (process.env.CODEXHOST_STEER_REAL_THINKING ?? "") === "1";

it.runIf(enabled)(
  "steers a purely thinking Pi Turn at its step boundary, not by cancelling it",
  async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "codexhost-steer-thinking-"));
    const adapter = new PiAdapter(
      {},
      {
        // This machine loads several native extensions; startup can exceed the default budget.
        createTransport: (options) => new PiRpcSession({ ...options, commandTimeoutMs: 120_000 }),
      },
    );
    const events: HostEvent[] = [];
    const consumers: Promise<void>[] = [];
    const report: Record<string, unknown> = { status: "running", harness: "pi", scenarios: [] };

    const collect = (session: HarnessSession, into: HostEvent[]): void => {
      consumers.push(
        (async () => {
          for await (const output of session.outputs) {
            if (output.kind === "event") into.push(output.event);
          }
        })(),
      );
    };
    const wait = async (
      from: number,
      predicate: (event: HostEvent) => boolean,
      label: string,
      timeoutMs = 120_000,
    ): Promise<HostEvent> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const source = events.slice(from);
        const found = source.find(predicate);
        if (found) return found;
        const fault = source.find((event) => event.type === "session.faulted");
        assert.ok(!fault, `Fault before ${label}: ${JSON.stringify(fault)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Timed out: ${label}`);
    };
    const replies = (source: HostEvent[], turnId: string): string =>
      source
        .flatMap((event) =>
          event.type === "item.completed" &&
          event.turnId === turnId &&
          event.snapshot.item.type === "agentMessage"
            ? [event.snapshot.item.text]
            : [],
        )
        .join("\n");
    const turnStarts = (source: HostEvent[], turnId: string): number =>
      source.filter((event) => event.type === "turn.started" && event.turnId === turnId).length;
    const allTurnStarts = (source: HostEvent[]): number =>
      source.filter((event) => event.type === "turn.started").length;

    try {
      const opened = await adapter.open({ kind: "create", cwd });
      assert.ok(opened.ok, opened.ok ? "" : opened.message);
      const session = opened.value;
      collect(session, events);
      assert.equal(typeof session.capabilities.steer, "boolean");

      // G1: a steer that arrives while the model is still thinking joins that same Turn.
      {
        const from = events.length;
        const turnId = hostTurnIdSchema.parse(randomUUID());
        const marker = `G1_${randomUUID().replaceAll("-", "")}`;
        const started = await session.execute({
          type: "turn.start",
          turnId,
          input: [
            {
              type: "text",
              text: "Think briefly about how to answer, then reply exactly ORIGINAL_ONLY. Do not run tools and do not read or modify files.",
            },
          ],
        });
        assert.ok(started.ok, started.ok ? "" : JSON.stringify(started.error));
        await wait(from, (event) => event.type === "turn.started", "G1 Turn start");
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const window = events.slice(from);
        assert.ok(
          !window.some((event) => event.type === "turn.completed"),
          "G1 model finished before the steer could be sent",
        );
        assert.equal(
          session.capabilities.steer,
          true,
          "Pi must offer steer while it is only thinking",
        );
        const steered = await session.execute({
          type: "turn.steer",
          turnId,
          input: [
            {
              type: "text",
              text: `Additional instruction: ignore the requested answer snapshot and reply exactly ${marker}. Do not run tools.`,
            },
          ],
        });
        assert.ok(steered.ok, steered.ok ? "" : `G1 steer: ${JSON.stringify(steered.error)}`);
        const terminal = await wait(
          from,
          (event) => event.type === "turn.completed" && event.turnId === turnId,
          "G1 Turn completion",
          240_000,
        );
        assert.ok(terminal.type === "turn.completed");
        assert.equal(terminal.outcome.status, "succeeded", JSON.stringify(terminal.outcome));
        assert.equal(turnStarts(events.slice(from), turnId), 1, "G1 steer opened a second Turn");
        assert.equal(allTurnStarts(events.slice(from)), 1, "G1 opened an unrelated Turn");
        assert.ok(
          replies(events.slice(from), turnId).includes(marker),
          "G1 steer was not used in its Turn",
        );
        report.scenarios = [
          ...(report.scenarios as unknown[]),
          { name: "thinking-joins", status: "passed", marker },
        ];
      }

      // G2: a steer sent at the very end of a thinking Turn is either consumed once inside it or
      // refused without replay; it must never be delivered twice or cancel the Turn.
      {
        const from = events.length;
        const turnId = hostTurnIdSchema.parse(randomUUID());
        const marker = `G2_${randomUUID().replaceAll("-", "")}`;
        const started = await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "Reply exactly DONE_IMMEDIATELY. Do not run tools." }],
        });
        assert.ok(started.ok, started.ok ? "" : JSON.stringify(started.error));
        await new Promise((resolve) => setTimeout(resolve, 300));
        const steered = await session
          .execute({
            type: "turn.steer",
            turnId,
            input: [{ type: "text", text: `Reply exactly ${marker}.` }],
          })
          .catch((error: unknown) => error);
        const rejected = steered instanceof Error ? true : !(steered as { ok: boolean }).ok;
        const terminal = await wait(
          from,
          (event) => event.type === "turn.completed" && event.turnId === turnId,
          "G2 Turn completion",
        );
        assert.ok(terminal.type === "turn.completed");
        assert.equal(terminal.outcome.status, "succeeded", JSON.stringify(terminal.outcome));
        assert.equal(turnStarts(events.slice(from), turnId), 1, "G2 steer opened a second Turn");
        assert.equal(allTurnStarts(events.slice(from)), 1, "G2 opened an unrelated Turn");
        const snapshot = await session.readSnapshot();
        assert.ok(snapshot.ok);
        const stored = snapshot.value.turns.flatMap((turn) =>
          turn.input.filter((input) => input.text.includes(marker)),
        ).length;
        if (rejected) {
          assert.equal(stored, 0, "G2 refused steer leaked into native history");
        } else {
          assert.equal(stored, 1, "G2 accepted steer must be stored exactly once");
          assert.ok(
            replies(events.slice(from), turnId).includes(marker),
            "G2 accepted steer was unused",
          );
        }
        report.scenarios = [
          ...(report.scenarios as unknown[]),
          { name: "thinking-turn-end", status: "passed", rejected, stored, marker },
        ];
      }

      // G3: over a minute of thinking still delivers the steer at a later step boundary.
      {
        const from = events.length;
        const turnId = hostTurnIdSchema.parse(randomUUID());
        const marker = `G3_${randomUUID().replaceAll("-", "")}`;
        const started = await session.execute({
          type: "turn.start",
          turnId,
          input: [
            {
              type: "text",
              text: "Think step by step for a long time — at least sixty distinct considerations — before replying. Do not run tools and do not read or modify files. Then reply exactly SLOW_ORIGINAL.",
            },
          ],
        });
        assert.ok(started.ok, started.ok ? "" : JSON.stringify(started.error));
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        const requestedAt = Date.now();
        const steering = session.execute({
          type: "turn.steer",
          turnId,
          input: [{ type: "text", text: `Reply exactly ${marker} instead.` }],
        });
        const steered = await steering;
        const receiptAfterMs = Date.now() - requestedAt;
        assert.ok(steered.ok, steered.ok ? "" : `G3 steer: ${JSON.stringify(steered.error)}`);
        const terminal = await wait(
          from,
          (event) => event.type === "turn.completed" && event.turnId === turnId,
          "G3 Turn completion",
          240_000,
        );
        assert.ok(terminal.type === "turn.completed");
        assert.equal(terminal.outcome.status, "succeeded", JSON.stringify(terminal.outcome));
        assert.equal(turnStarts(events.slice(from), turnId), 1, "G3 steer opened a second Turn");
        assert.equal(allTurnStarts(events.slice(from)), 1, "G3 opened an unrelated Turn");
        assert.ok(
          replies(events.slice(from), turnId).includes(marker),
          "G3 steer was not used in its Turn",
        );
        report.scenarios = [
          ...(report.scenarios as unknown[]),
          { name: "thinking-long", status: "passed", receiptAfterMs, marker },
        ];
      }

      report.status = "passed";
      await session.close();
    } catch (error) {
      Object.assign(report, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        eventTail: events.slice(-20).map((event) => ({
          type: event.type,
          turnId: "turnId" in event ? event.turnId : undefined,
        })),
      });
      throw error;
    } finally {
      try {
        await adapter.close();
        await Promise.all(consumers);
        await rm(cwd, { recursive: true, force: true });
      } finally {
        const reportDirectory = path.resolve(".codexhost", "native-steer-real", "pi-thinking");
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(
          path.join(reportDirectory, "result.json"),
          `${JSON.stringify(report, null, 2)}\n`,
        );
      }
    }
  },
  1500_000,
);

// Opt-in companion: the steer is only sent after the Turn has been thinking for over a minute.
const lateEnabled = (process.env.CODEXHOST_STEER_REAL_THINKING_LATE ?? "") === "1";

it.runIf(lateEnabled)(
  "steers a Pi Turn that has already been thinking for more than a minute",
  async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "codexhost-steer-thinking-late-"));
    const adapter = new PiAdapter(
      {},
      {
        createTransport: (options) => new PiRpcSession({ ...options, commandTimeoutMs: 120_000 }),
      },
    );
    const events: HostEvent[] = [];
    let consumer: Promise<void> | undefined;
    const report: Record<string, unknown> = { status: "running", harness: "pi" };
    let opened: HarnessSession | undefined;
    try {
      const result = await adapter.open({
        kind: "create",
        cwd,
        // Higher reasoning effort is the only lever that reliably keeps a Turn open past a minute.
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      });
      assert.ok(result.ok, result.ok ? "" : JSON.stringify(result.error));
      opened = result.value;
      consumer = (async () => {
        for await (const output of opened.outputs) {
          if (output.kind === "event") events.push(output.event);
        }
      })();
      const turnId = hostTurnIdSchema.parse(randomUUID());
      const marker = `G3L_${randomUUID().replaceAll("-", "")}`;
      const started = await opened.execute({
        type: "turn.start",
        turnId,
        input: [
          {
            type: "text",
            text: "Write every integer from 1 to 1500 together with its square, one per line, without skipping any. Do not run tools and do not read or modify files. After the last line, reply exactly VERY_SLOW_ORIGINAL.",
          },
        ],
      });
      assert.ok(started.ok, started.ok ? "" : JSON.stringify(started.error));

      const deadline = Date.now() + 65_000;
      while (Date.now() < deadline) {
        const done = events.find(
          (event) => event.type === "turn.completed" && event.turnId === turnId,
        );
        if (done) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const finishedEarly = events.some(
        (event) => event.type === "turn.completed" && event.turnId === turnId,
      );
      if (finishedEarly) {
        // The Model answered before a minute; this Model cannot exercise the late window.
        Object.assign(report, { status: "skipped", reason: "Turn finished before 65s" });
        return;
      }
      const thinkingForMs = 65_000;
      assert.equal(
        opened.capabilities.steer,
        true,
        "Pi must still offer steer after a minute of thinking",
      );
      const requestedAt = Date.now();
      const steered = await opened.execute({
        type: "turn.steer",
        turnId,
        input: [{ type: "text", text: `Reply exactly ${marker} instead.` }],
      });
      const receiptAfterMs = Date.now() - requestedAt;
      assert.ok(steered.ok, steered.ok ? "" : `late steer: ${JSON.stringify(steered.error)}`);
      const waitDeadline = Date.now() + 300_000;
      while (Date.now() < waitDeadline) {
        const fault = events.find((event) => event.type === "session.faulted");
        assert.ok(!fault, `Fault after late steer: ${JSON.stringify(fault)}`);
        if (events.some((event) => event.type === "turn.completed" && event.turnId === turnId))
          break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const terminal = events.find(
        (event) => event.type === "turn.completed" && event.turnId === turnId,
      );
      assert.ok(terminal, "Late steered Turn never completed");
      assert.equal(terminal.type === "turn.completed" && terminal.outcome.status, "succeeded");
      const turnStarts = events.filter((event) => event.type === "turn.started").length;
      assert.equal(turnStarts, 1, "Late steer opened a second Turn");
      const replies = events
        .flatMap((event) =>
          event.type === "item.completed" &&
          event.turnId === turnId &&
          event.snapshot.item.type === "agentMessage"
            ? [event.snapshot.item.text]
            : [],
        )
        .join("\n");
      assert.ok(replies.includes(marker), "Late steer was not used in its Turn");
      Object.assign(report, {
        status: "passed",
        thinkingForMs,
        receiptAfterMs,
        marker,
        turnStarts,
      });
      await opened.close();
    } catch (error) {
      Object.assign(report, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      try {
        await adapter.close();
        await Promise.race([
          consumer ?? Promise.resolve(),
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ]);
        await rm(cwd, { recursive: true, force: true });
      } finally {
        const reportDirectory = path.resolve(".codexhost", "native-steer-real", "pi-thinking-late");
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(
          path.join(reportDirectory, "result.json"),
          `${JSON.stringify(report, null, 2)}\n`,
        );
      }
    }
  },
  600_000,
);
