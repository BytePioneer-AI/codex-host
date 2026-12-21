import assert from "node:assert/strict";
import { it } from "node:test";
import {
  WEB_FOLLOW_PROJECTION_KEYS,
  WEB_THREAD_PROGRESS_PROJECTION,
  type NativeThreadProgress,
} from "@codexhost/shared-contracts";
import { ChThreadView, type ChThread } from "../src/ch-thread-view.ts";

function row(): ChThread {
  return {
    id: "native-progress",
    cwd: "/demo",
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 2,
    status: { type: "active" },
    turns: [{ id: "turn", status: "inProgress", items: [] }],
  };
}

it("publishes and clears the native progress projection", () => {
  assert.equal(WEB_FOLLOW_PROJECTION_KEYS.has(WEB_THREAD_PROGRESS_PROJECTION), true);
  const base = row();
  const view = new ChThreadView(structuredClone(base), "codex", () => {});
  const progress: NativeThreadProgress = {
    turnId: "turn",
    stage: "toolStarted",
    atMs: 1_000,
  };
  view.update({ ...structuredClone(base), codexhostProgress: progress });
  assert.deepEqual(view.log.projections[WEB_THREAD_PROGRESS_PROJECTION], progress);

  const sleep: NativeThreadProgress = {
    turnId: "turn",
    stage: "sleeping",
    atMs: 2_000,
    sleep: {
      itemId: "sleep-1",
      startedAtMs: 2_000,
      durationMs: 60_000,
      expectedWakeAtMs: 62_000,
    },
  };
  view.update({ ...structuredClone(base), codexhostProgress: sleep });
  assert.deepEqual(view.log.projections[WEB_THREAD_PROGRESS_PROJECTION], sleep);

  view.update({ ...structuredClone(base), codexhostProgress: undefined });
  assert.equal(view.log.projections[WEB_THREAD_PROGRESS_PROJECTION], null);
});
