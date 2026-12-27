import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import {
  harnessPermissionModeIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { DevinAdapter } from "../src/adapter.js";
import { devinModelRef, devinThinkingOptionId } from "../src/models.js";

vi.mock("../src/command.js", () => ({
  devinInvocation: () => ({
    command: process.execPath,
    arguments: [fileURLToPath(new URL("./fixtures/history-acp.mjs", import.meta.url))],
    windowsVerbatimArguments: false,
  }),
}));
vi.mock("../src/credentials.js", () => ({
  devinApiKey: () => {
    throw new Error("Credential access is forbidden in synthetic history tests");
  },
}));
const sourceRef = nativeSessionRefSchema.parse({
  harnessId: "devin",
  nativeSessionId: "source",
  formatVersion: 1,
});
const checkpoint = (id: string) =>
  nativeCheckpointRefSchema.parse({
    harnessId: "devin",
    nativeSessionId: "source",
    checkpointId: id,
    formatVersion: 1,
  });
let root: string;
let adapter: DevinAdapter;
let log: string;
let environment: NodeJS.ProcessEnv;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "devin-synthetic-history-"));
  log = path.join(root, "requests.jsonl");
  environment = { DEVIN_TEST_LOG: log, DEVIN_HISTORY_SCENARIO: "normal", DEVIN_SOURCE_CWD: root };
  adapter = new DevinAdapter({ environment, timeoutMs: 2_000 });
});
afterEach(async () => {
  await adapter.close();
  await rm(root, { recursive: true, force: true });
});
async function requests() {
  return (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe("synthetic Devin native history wire", () => {
  it.each(["step-u2", "step-u3"])(
    "uses the native extension for %s and can continue the child",
    async (id) => {
      const opened = await adapter.open({
        kind: "fork",
        sourceRef,
        checkpoint: checkpoint(id),
        cwd: root,
      });
      if (!opened.ok) throw new Error(opened.error.message);
      const child = opened.value;
      expect(child.initialState.nativeRef?.nativeSessionId).toBe(
        id === "step-u2" ? "fork-2" : "fork-3",
      );
      expect(child.capabilities.history).toEqual({
        fork: true,
        forkAcrossCwd: false,
        rollbackLastTurn: true,
      });
      const snapshot = await child.readSnapshot();
      expect(
        snapshot.ok && snapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey),
      ).toEqual(id === "step-u2" ? ["u1", "u2"] : ["u1", "u2", "u3"]);
      const before = await requests();
      expect(before.find((request) => request.method.endsWith("forkFromStep"))?.params).toEqual({
        sessionId: "source",
        stepId: id,
      });
      expect(
        before.some((request) =>
          /prompt|execute|resume|preview|session\/fork/.test(request.method),
        ),
      ).toBe(false);
      const outputs: HarnessOutput[] = [];
      const done = (async () => {
        for await (const output of child.outputs) outputs.push(output);
      })();
      try {
        await child.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("next"),
          input: [{ type: "text", text: "synthetic continuation" }],
        });
        await vi.waitFor(() =>
          expect(outputs).toContainEqual(
            expect.objectContaining({
              event: expect.objectContaining({
                type: "turn.completed",
                nativeTurnRef: expect.objectContaining({
                  nativeSessionId: child.initialState.nativeRef?.nativeSessionId,
                  nativeTurnKey: "next",
                }),
                outcome: {
                  status: "succeeded",
                  checkpoint: expect.objectContaining({
                    nativeSessionId: child.initialState.nativeRef?.nativeSessionId,
                    checkpointId: "step-next",
                  }),
                },
              }),
            }),
          ),
        );
      } finally {
        await child.close();
        await done;
      }
    },
  );
  it.each(["checkpoint-error", "checkpoint-schema", "checkpoint-exit", "checkpoint-timeout"])(
    "distinguishes optional discovery failure from transport failure: %s",
    async (scenario) => {
      environment.DEVIN_HISTORY_SCENARIO = scenario;
      const opened = await adapter.open({ kind: "resume", nativeRef: sourceRef, cwd: root });
      if (!opened.ok) throw new Error(opened.error.message);
      const session = opened.value;
      const outputs: HarnessOutput[] = [];
      const done = (async () => {
        for await (const output of session.outputs) outputs.push(output);
      })();
      const start = (id: string) =>
        session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse(id),
          input: [{ type: "text", text: "synthetic" }],
        });
      const completed = () =>
        outputs.filter(
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        );
      try {
        expect(await start("settled")).toMatchObject({ ok: true });
        await vi.waitFor(() => expect(completed()).toHaveLength(1), { timeout: 4_000 });
        expect(completed()[0]).toMatchObject({ event: { outcome: { status: "succeeded" } } });
        expect(completed()[0]).not.toHaveProperty("event.outcome.checkpoint");
        const fatal = scenario === "checkpoint-exit" || scenario === "checkpoint-timeout";
        if (fatal) {
          await done;
          expect(outputs).toContainEqual(
            expect.objectContaining({
              event: expect.objectContaining({ type: "session.faulted" }),
            }),
          );
          expect(await start("after-failure")).toMatchObject({
            ok: false,
            error: { code: "invalidState" },
          });
        } else {
          expect(
            outputs.some(
              (output) => output.kind === "event" && output.event.type === "session.faulted",
            ),
          ).toBe(false);
          expect(await start("after-failure")).toMatchObject({ ok: true });
          await vi.waitFor(() => expect(completed()).toHaveLength(2));
          expect(completed()[1]).toMatchObject({ event: { outcome: { status: "succeeded" } } });
          expect(completed()[1]).not.toHaveProperty("event.outcome.checkpoint");
        }
      } finally {
        await session.close();
        await done;
      }
    },
  );
  it("still prompts when the optional pre-Turn step listing times out", async () => {
    environment.DEVIN_HISTORY_SCENARIO = "pre-prompt-timeout";
    const opened = await adapter.open({ kind: "resume", nativeRef: sourceRef, cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const outputs: HarnessOutput[] = [];
    const done = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    try {
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("next"),
        input: [{ type: "text", text: "synthetic" }],
      });
      await vi.waitFor(
        () =>
          expect(outputs).toContainEqual(
            expect.objectContaining({
              event: expect.objectContaining({
                type: "turn.completed",
                outcome: expect.objectContaining({ status: "succeeded" }),
                nativeTurnRef: expect.objectContaining({ nativeTurnKey: "next" }),
              }),
            }),
          ),
        { timeout: 4_000 },
      );
      expect(
        outputs.some(
          (output) => output.kind === "event" && output.event.type === "session.faulted",
        ),
      ).toBe(false);
    } finally {
      await session.close();
      await done;
    }
  });
  it("cancels before the prompt is sent without closing the native session", async () => {
    environment.DEVIN_HISTORY_SCENARIO = "pre-prompt-timeout";
    const opened = await adapter.open({ kind: "resume", nativeRef: sourceRef, cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const outputs: HarnessOutput[] = [];
    const done = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const completed = () =>
      outputs.flatMap((output) =>
        output.kind === "event" && output.event.type === "turn.completed" ? [output.event] : [],
      );
    try {
      const first = hostTurnIdSchema.parse("cancelled-early");
      await session.execute({
        type: "turn.start",
        turnId: first,
        input: [{ type: "text", text: "synthetic" }],
      });
      expect(await session.execute({ type: "turn.cancel", turnId: first })).toMatchObject({
        ok: true,
      });
      await vi.waitFor(() => expect(completed()).toHaveLength(1));
      expect(completed()[0]).toMatchObject({ outcome: { status: "cancelled" } });
      expect(completed()[0]).not.toHaveProperty("nativeTurnRef");
      expect(
        await session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("next"),
          input: [{ type: "text", text: "synthetic" }],
        }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(completed()).toHaveLength(2), { timeout: 8_000 });
      expect(completed()[1]).toMatchObject({ outcome: { status: "succeeded" } });
      expect((await requests()).some((request) => request.method === "session/cancel")).toBe(false);
    } finally {
      await session.close();
      await done;
    }
  }, 10_000);
  it("bounds hung optional listSteps to one in-flight request with a short timeout budget", async () => {
    environment.DEVIN_HISTORY_SCENARIO = "pre-prompt-hang";
    const slowAdapter = new DevinAdapter({ environment, timeoutMs: 10_000 });
    const opened = await slowAdapter.open({ kind: "resume", nativeRef: sourceRef, cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const outputs: HarnessOutput[] = [];
    const done = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const completed = () =>
      outputs.flatMap((output) =>
        output.kind === "event" && output.event.type === "turn.completed" ? [output.event] : [],
      );
    try {
      const startedAt = Date.now();
      for (const id of ["hang-1", "hang-2", "hang-3"]) {
        expect(
          await session.execute({
            type: "turn.start",
            turnId: hostTurnIdSchema.parse(id),
            input: [{ type: "text", text: "synthetic" }],
          }),
        ).toMatchObject({ ok: true });
        await vi.waitFor(
          () => expect(completed().some((event) => event.turnId === id)).toBe(true),
          {
            timeout: 5_000,
          },
        );
      }
      expect(Date.now() - startedAt).toBeLessThan(6_000);
      expect(
        outputs.some(
          (output) => output.kind === "event" && output.event.type === "session.faulted",
        ),
      ).toBe(false);
      const trace = await requests();
      expect(trace.filter((request) => request.method === "session/prompt")).toHaveLength(3);
      expect(
        trace.filter((request) => request.method === "_cognition.ai/revert/listSteps"),
      ).toHaveLength(1);
    } finally {
      await slowAdapter.close();
      await done;
    }
  }, 10_000);
  it("does not adopt a late listSteps response as the next Turn baseline", async () => {
    environment.DEVIN_HISTORY_SCENARIO = "late-pre-prompt-response";
    const fastAdapter = new DevinAdapter({ environment, timeoutMs: 300 });
    const opened = await fastAdapter.open({ kind: "resume", nativeRef: sourceRef, cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const outputs: HarnessOutput[] = [];
    const done = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const completed = () =>
      outputs.flatMap((output) =>
        output.kind === "event" && output.event.type === "turn.completed" ? [output.event] : [],
      );
    try {
      for (const [index, id] of ["turn-1", "turn-2", "turn-3"].entries()) {
        expect(
          await session.execute({
            type: "turn.start",
            turnId: hostTurnIdSchema.parse(id),
            input: [{ type: "text", text: "synthetic" }],
          }),
        ).toMatchObject({ ok: true });
        await vi.waitFor(() => expect(completed()).toHaveLength(index + 1), { timeout: 4_000 });
      }
      expect(completed()[0]).toMatchObject({
        outcome: { status: "succeeded" },
        nativeTurnRef: { nativeTurnKey: "t1" },
      });
      expect(completed()[1]).toMatchObject({
        outcome: { status: "failed", error: { code: "protocolError" } },
      });
      expect(completed()[1]).not.toHaveProperty("nativeTurnRef");
      expect(completed()[2]).toMatchObject({
        outcome: { status: "succeeded", checkpoint: { checkpointId: "step-t3" } },
        nativeTurnRef: { nativeTurnKey: "t3" },
      });
      expect(
        outputs.some(
          (output) => output.kind === "event" && output.event.type === "session.faulted",
        ),
      ).toBe(false);
      const trace = await requests();
      const firstPrompt = trace.findIndex((request) => request.method === "session/prompt");
      const secondPrompt = trace.findIndex(
        (request, index) => index > firstPrompt && request.method === "session/prompt",
      );
      expect(
        trace
          .slice(firstPrompt + 1, secondPrompt)
          .filter((request) => request.method === "_cognition.ai/revert/listSteps"),
      ).toHaveLength(1);
    } finally {
      await fastAdapter.close();
      await done;
    }
  }, 10_000);
  it("keeps the session healthy and skips session/cancel when missing-ID post-prompt listSteps hangs", async () => {
    environment.DEVIN_HISTORY_SCENARIO = "compacted-post-prompt-timeout";
    const slowAdapter = new DevinAdapter({ environment, timeoutMs: 10_000 });
    const opened = await slowAdapter.open({ kind: "resume", nativeRef: sourceRef, cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const outputs: HarnessOutput[] = [];
    const done = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const completed = () =>
      outputs.flatMap((output) =>
        output.kind === "event" && output.event.type === "turn.completed" ? [output.event] : [],
      );
    try {
      const first = hostTurnIdSchema.parse("compacted-hang");
      const startedAt = Date.now();
      expect(
        await session.execute({
          type: "turn.start",
          turnId: first,
          input: [{ type: "text", text: "synthetic" }],
        }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(
        async () =>
          expect(
            (await requests()).filter(
              (request) => request.method === "_cognition.ai/revert/listSteps",
            ),
          ).toHaveLength(2),
        { timeout: 4_000 },
      );
      expect(await session.execute({ type: "turn.cancel", turnId: first })).toMatchObject({
        ok: true,
      });
      await vi.waitFor(() => expect(completed()).toHaveLength(1), { timeout: 5_000 });
      expect(Date.now() - startedAt).toBeLessThan(6_000);
      expect(completed()[0]).toMatchObject({
        outcome: { status: "failed", error: { code: "protocolError" } },
      });
      expect(completed()[0]).not.toHaveProperty("nativeTurnRef");
      expect(
        outputs.some(
          (output) => output.kind === "event" && output.event.type === "session.faulted",
        ),
      ).toBe(false);
      expect(
        await session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("after-timeout"),
          input: [{ type: "text", text: "synthetic" }],
        }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(completed()).toHaveLength(2), { timeout: 4_000 });
      expect(completed()[1]).toMatchObject({
        outcome: { status: "succeeded", checkpoint: { checkpointId: "step-after-timeout" } },
        nativeTurnRef: { nativeTurnKey: "after-timeout" },
      });
      const trace = await requests();
      expect(trace.some((request) => request.method === "session/cancel")).toBe(false);
      const firstPrompt = trace.findIndex((request) => request.method === "session/prompt");
      const secondPrompt = trace.findIndex(
        (request, index) => index > firstPrompt && request.method === "session/prompt",
      );
      expect(
        trace
          .slice(firstPrompt + 1, secondPrompt)
          .filter((request) => request.method === "_cognition.ai/revert/listSteps"),
      ).toHaveLength(1);
    } finally {
      await slowAdapter.close();
      await done;
    }
  }, 10_000);
  it.each(["normal", "single"])(
    "rolls back %s history with confirmed configuration",
    async (scenario) => {
      environment.DEVIN_HISTORY_SCENARIO = scenario;
      const opened = await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef,
        cwd: root,
        model: devinModelRef("b"),
        thinkingOptionId: devinThinkingOptionId("high"),
        permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
      });
      if (!opened.ok) throw new Error(opened.error.message);
      const snapshot = await opened.value.readSnapshot();
      expect(snapshot.ok && snapshot.value.turns.length).toBe(scenario === "single" ? 0 : 2);
      expect(opened.value.initialState).toMatchObject({
        effectiveModel: devinModelRef("b"),
        effectiveThinkingOptionId: devinThinkingOptionId("high"),
        effectivePermissionModeId: "plan",
      });
      const trace = await requests();
      expect(trace.some((request) => /prompt|execute/.test(request.method))).toBe(false);
      expect(
        trace
          .filter((request) => request.method === "session/set_config_option")
          .every((request) => request.params.sessionId !== "source"),
      ).toBe(true);
      if (scenario === "single")
        expect(trace.some((request) => request.method === "session/new")).toBe(true);
    },
  );
  it.each(["fork-error", "wrong-id", "source-id", "wrong-prefix", "wrong-cwd", "old", "empty"])(
    "rejects %s without a guessed success",
    async (scenario) => {
      environment.DEVIN_HISTORY_SCENARIO = scenario;
      const result = await adapter.open(
        scenario === "empty"
          ? { kind: "rollbackLastTurn", sourceRef, cwd: root }
          : { kind: "fork", sourceRef, checkpoint: checkpoint("step-u2"), cwd: root },
      );
      expect(result).toMatchObject({ ok: false });
      const trace = await requests();
      expect(trace.some((request) => /prompt|execute|preview/.test(request.method))).toBe(false);
      if (scenario === "old") {
        expect(result).toMatchObject({ ok: false, error: { code: "unsupported" } });
        expect(trace.some((request) => request.method.includes("revert/"))).toBe(false);
        expect(trace.some((request) => request.method === "session/load")).toBe(false);
      }
      if (scenario === "wrong-id" || scenario === "wrong-prefix")
        expect(!result.ok && result.error.message).toContain("may remain on disk");
      if (scenario === "wrong-id")
        expect(!result.ok && result.error.message).toContain("different native Session ID");
      if (scenario === "wrong-cwd")
        expect(trace.some((request) => request.method === "session/load")).toBe(false);
      const pids = new Set<number>(trace.map((request) => request.pid));
      await vi.waitFor(() => {
        for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
      });
    },
  );
  it("rejects foreign checkpoint before session/list or session/load on cold fork", async () => {
    environment.DEVIN_HISTORY_SCENARIO = "normal";
    const result = await adapter.open({
      kind: "fork",
      sourceRef,
      checkpoint: { ...checkpoint("step-u2"), nativeSessionId: "other-session" },
      cwd: root,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "checkpointNotFound" } });
    const trace = await requests();
    expect(trace.some((request) => request.method === "session/list")).toBe(false);
    expect(trace.some((request) => request.method === "session/load")).toBe(false);
  });
});
