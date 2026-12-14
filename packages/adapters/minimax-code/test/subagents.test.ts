import { expect, test } from "vitest";
import { MiniMaxSubagents } from "../src/subagents.js";

const parent = `mvs_${"1".repeat(32)}`;
const child = `mvs_${"2".repeat(32)}`;

function snapshot(members: Array<Record<string, unknown>>) {
  return {
    sessionId: parent,
    snapshot: { schemaVersion: 1, rootSessionId: parent, members },
  };
}

test("falls back to the observation timestamp for an observe-only child", () => {
  const subagents = new MiniMaxSubagents(() => {});
  subagents.observe(
    parent,
    snapshot([
      {
        sessionId: child,
        parentSessionId: parent,
        status: "running",
        updatedAtMs: 100,
        createdAtMs: 123_456,
      },
    ]),
  );
  expect(subagents.childCreatedAtMs(child)).toBe(123_456);
});

test("prefers the spawned child observation when both maps know the child", () => {
  const subagents = new MiniMaxSubagents(() => {});
  subagents.observe(
    parent,
    snapshot([
      {
        sessionId: child,
        parentSessionId: parent,
        status: "running",
        updatedAtMs: 100,
        createdAtMs: 111,
      },
    ]),
  );
  // A later task result replaces the observation entry; the child record keeps
  // its own observation timestamp while the observation map entry is gone.
  subagents.taskResult("00000000-1111-4222-8333-444444444444", parent, {
    name: "task",
    status: "completed",
    rawInput: { description: "child" },
    rawOutput: { details: { sub_session_id: child, status: "completed" } },
  });
  expect(subagents.childCreatedAtMs(child)).toBe(111);
});
