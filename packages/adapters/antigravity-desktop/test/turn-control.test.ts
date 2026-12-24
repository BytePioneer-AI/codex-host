import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { dispatchBoundary } from "../src/native-import.js";
import { sidecarId } from "../src/paths.js";
import { DesktopAdapter } from "../src/plugin.js";
import { serve } from "../src/sidecar.js";
import { interrupt, handleStop } from "../src/stop.js";
import {
  a,
  call,
  conversationId as id,
  createTurn,
  doneA,
  doneB,
  field,
  final,
  input,
  prompt,
  receipt,
  success,
  trajectory,
} from "./turn-fixture.js";

const running = "CASCADE_RUN_STATUS_RUNNING",
  idle = "CASCADE_RUN_STATUS_IDLE";
const root = {
  trajectoryId: trajectory,
  trajectoryMetadata: { rootConversationId: id },
  lastUserInputStepIndex: 1,
  stepCount: 6,
};

it("refuses to send against an old log when SQLite or the idle summary has advanced", async () => {
  const { save, home, bind, retry, db, index } = await createTurn();
  await bind(false);
  await save(call, doneA, doneB, final);
  expect(await retry()).toMatchObject(success);
  const boundary = () => dispatchBoundary(home, id, false);
  expect(await boundary()).toMatchObject({ afterStep: 5 });
  index.exec("UPDATE conversation_summaries SET step_count=8,last_user_input_step_index=6");
  await expect(boundary()).rejects.toMatchObject({ code: "sessionBusy" });
  index.exec("UPDATE conversation_summaries SET step_count=6,last_user_input_step_index=1");
  db.prepare("INSERT INTO steps VALUES(6,14,3,X'1804',?)").run(field(19, field(2, "manual")));
  db.exec(
    "INSERT INTO steps VALUES(7,15,3,NULL,NULL);INSERT INTO executor_metadata VALUES(2,X'08041807')",
  );
  await expect(boundary()).rejects.toMatchObject({ code: "sessionBusy" });
  index.exec("UPDATE conversation_summaries SET step_count=8,last_user_input_step_index=6");
  await save(
    call,
    doneA,
    doneB,
    final,
    { ...input, step_index: 6, content: "manual" },
    { ...final, step_index: 7, content: "manual answer" },
  );
  expect(await boundary()).toMatchObject({ afterStep: 7 });
});

it.each(["summary", "live", "trajectory", "race", "matched"])(
  "checks the active input immediately before an invocation stop (%s)",
  async (kind) => {
    const { home, save, bind, db, index } = await createTurn();
    await bind(false);
    await save(call, doneA, doneB, { ...final, status: "RUNNING", content: "" });
    db.exec(
      "UPDATE executor_metadata SET data=X'1805' WHERE idx=1;UPDATE steps SET status=2 WHERE idx=5",
    );
    index.exec(
      "UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING',not_fully_idle=1",
    );
    if (kind === "summary")
      index.exec("UPDATE conversation_summaries SET last_user_input_step_index=6,step_count=7");
    const row = {
      ...root,
      status: running,
      waitingSteps: [],
      ...(kind === "live" ? { lastUserInputStepIndex: 6, stepCount: 7 } : {}),
      ...(kind === "trajectory" ? { trajectoryId: randomUUID() } : {}),
    };
    const sent: unknown[] = [];
    const ok = await interrupt(
      home,
      receipt,
      async (method, body) => {
        if (method === "GetAllCascadeTrajectories") {
          if (kind === "race") db.exec("INSERT INTO steps VALUES(6,14,3,NULL,NULL)");
          return { trajectorySummaries: { [id]: row } };
        }
        sent.push([method, body]);
        return {};
      },
      () => false,
    );
    expect(sent).toEqual(
      kind === "matched" ? [["CancelCascadeInvocation", { cascadeId: id }]] : [],
    );
    expect(ok).toBe(kind === "matched");
  },
);

it("reopens a verified question after a background stop, allowing a fresh targeted interrupt", async () => {
  const { home, db, index, file, save, taskNotice } = await createTurn();
  const cfg = join(home, ".gemini", "config"),
    projectId = randomUUID();
  await mkdir(join(cfg, "projects"), { recursive: true });
  await writeFile(
    join(cfg, "config.json"),
    JSON.stringify({ sidecars: { [sidecarId]: { enabled: true, projectId } } }),
  );
  await writeFile(
    join(cfg, "hooks.json"),
    JSON.stringify({ [sidecarId]: { Stop: [{ type: "command", command: "node stop.mjs" }] } }),
  );
  await writeFile(
    join(cfg, "projects", projectId + ".json"),
    JSON.stringify({ id: projectId, sidecar: { sidecarId } }),
  );
  const sent: unknown[] = [];
  const row = { ...root, status: idle, waitingSteps: [] as unknown[] };
  let token = "";
  const close = await serve(
    home,
    home,
    async (args) => {
      if (args[0] !== "new-conversation") throw Error("Unexpected agentapi operation");
      token = args.at(-1)!;
      return { newConversation: { conversationId: id } };
    },
    [],
    async (method, body) => {
      if (method === "GetCascadeModelConfigData")
        return {
          clientModelConfigs: [
            { label: "Lite", modelId: "test-lite", modelOrAlias: { model: "TEST_LITE" } },
          ],
        };
      if (method === "GetAllCascadeTrajectories") return { trajectorySummaries: { [id]: row } };
      if (method === "CancelCascadeSteps" || method === "CancelCascadeInvocation") {
        sent.push([method, body]);
        return {};
      }
      throw Error("Unexpected Hub method " + method);
    },
  );
  const adapter = new DesktopAdapter({
    environment: { USERPROFILE: home },
    platform: "win32",
    managedRemoteHost: false,
  });
  try {
    const opened = await adapter.open({ kind: "create", cwd: home });
    if (!opened.ok) throw Error(opened.error.message);
    const session = opened.value;
    const outputs: HarnessOutput[] = [];
    const drain = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const turnId = hostTurnIdSchema.parse(randomUUID());
    const start = await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "test" }],
    });
    expect(start).toMatchObject({ ok: true });
    expect(token).toContain("[codexhost:");
    db.prepare("UPDATE steps SET step_payload=? WHERE idx=1").run(field(19, field(2, token)));
    db.exec("DELETE FROM executor_metadata WHERE idx=0;UPDATE steps SET status=2 WHERE idx=3");
    index.exec("UPDATE conversation_summaries SET not_fully_idle=1");
    const log = async (...tail: object[]) => {
      await save(call, a, doneB, final, ...tail);
      await writeFile(
        file,
        (await readFile(file, "utf8")).replace(JSON.stringify(prompt), JSON.stringify(token)),
      );
    };
    await log();
    const event = (type: string) =>
      outputs.find((o) => o.kind === "event" && o.event.type === type);
    await expect.poll(() => event("item.completed"), { timeout: 4000 }).toBeDefined();
    const stop = () => session.execute({ type: "turn.cancel", turnId });
    expect(await stop()).toMatchObject({ ok: true });
    const action = ["CancelCascadeSteps", { cascadeId: id, stepIndices: [3] }];
    expect(sent).toEqual([action]);
    const notice = taskNotice(6, true);
    db.exec(
      "UPDATE steps SET status=3 WHERE idx=3; INSERT INTO steps VALUES(7,15,3,NULL,NULL),(8,132,2,NULL,NULL);INSERT INTO executor_metadata VALUES(2,X'1808')",
    );
    index.exec(
      "UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING',not_fully_idle=1,step_count=9",
    );
    const waiting = {
      stepIndex: 8,
      step: {
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_WAITING",
        metadata: {
          toolCall: { name: "ask_question" },
          sourceTrajectoryStepInfo: { cascadeId: id, trajectoryId: trajectory, stepIndex: 8 },
        },
        requestedInteraction: { askQuestion: { questions: [{ question: "continue?" }] } },
      },
    };
    Object.assign(row, { status: running, stepCount: 9, waitingSteps: [waiting] });
    await log(
      notice,
      { ...final, step_index: 7, content: "", tool_calls: [{ name: "ask_question" }] },
      { ...doneB, step_index: 8, status: "WAITING", content: "ask_question" },
    );
    const cards = () => outputs.filter((o) => o.kind === "interaction");
    await expect.poll(() => cards().length, { timeout: 4800 }).toBe(1);
    expect(sent).toEqual([action]);
    row.waitingSteps = [];
    expect(await stop()).toMatchObject({ ok: false });
    expect(sent).toEqual([action]);
    row.waitingSteps = [waiting];
    expect(await stop()).toMatchObject({ ok: true });
    expect(sent).toEqual([action, ["CancelCascadeInvocation", { cascadeId: id }]]);
    // A lagging Hub may still report the cancelled form on the next poll.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(cards()).toHaveLength(1);
    expect(await stop()).toMatchObject({ ok: true });
    expect(sent).toEqual([action, ["CancelCascadeInvocation", { cascadeId: id }]]);
    row.status = idle;
    row.waitingSteps = [];
    db.exec(
      "UPDATE executor_metadata SET data=X'08021808' WHERE idx=2;UPDATE steps SET status=6 WHERE idx=8",
    );
    index.exec(
      "UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0",
    );
    await handleStop(home, {
      hookEventName: "Stop",
      conversationId: id,
      rootConversationId: id,
      transcriptPath: file,
      terminationReason: "USER_CANCELED",
      fullyIdle: true,
      lastUserInput: token,
    });
    await expect
      .poll(() => event("turn.completed"), { timeout: 4000 })
      .toMatchObject({ event: { outcome: { status: "cancelled" } } });
    await adapter.close();
    await drain;
  } finally {
    await adapter.close();
    await close();
  }
}, 20000);
