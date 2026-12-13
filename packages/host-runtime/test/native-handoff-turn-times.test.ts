import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { nativeHandoffTurnTimes } from "../src/native-handoff-turn-times.js";

it("recovers missing Turn times only from the matching local rollout and Turn IDs", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "handoff-history-"));
  try {
    const root = path.join(home, "sessions");
    await mkdir(root);
    const file = path.join(root, "rollout.jsonl");
    const lines = [
      { type: "session_meta", payload: { id: "original" } },
      {
        type: "event_msg",
        timestamp: "2026-09-01T00:00:02.063Z",
        payload: { type: "task_complete", turn_id: "done" },
      },
      {
        type: "event_msg",
        timestamp: "2026-09-01T00:00:05.004Z",
        payload: { type: "turn_aborted", turn_id: "partial" },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    await writeFile(file, lines);
    const turns = [
      { id: "done", completedAt: null },
      { id: "partial", completedAt: null },
    ];
    const recovered = await nativeHandoffTurnTimes(home, "original", file, turns);
    expect(recovered.map((t) => t.completedAtMs)).toEqual([
      Date.parse("2026-09-01T00:00:02.063Z"),
      Date.parse("2026-09-01T00:00:05.004Z"),
    ]);
    expect(await nativeHandoffTurnTimes(home, "other", file, turns)).toEqual(turns);
    const outside = path.join(home, "outside.jsonl");
    await writeFile(outside, lines);
    expect(await nativeHandoffTurnTimes(home, "original", outside, turns)).toEqual(turns);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
