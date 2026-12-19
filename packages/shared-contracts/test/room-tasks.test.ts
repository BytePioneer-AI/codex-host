import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { roomTasksParamsSchema, roomTasksResultSchema } from "../src/room-tasks.js";
const roomId = randomUUID(),
  taskId = randomUUID(),
  ownerId = randomUUID();
const draft = {
  ownerId,
  deliverable: "Update docs",
  check: "Links resolve",
  paths: ["docs/"],
  dependsOn: [],
};
const create = { roomId, action: "create", revision: 0, sourceSeq: 1, draft };
it("ties a draft to an existing local room and one specific member", () => {
  expect(roomTasksParamsSchema.parse(create)).toEqual(create);
  for (const override of [
    { roomId: "remote:12345678" },
    { sourceSeq: 0 },
    { revision: -1 },
    { memberId: ownerId },
    { draft: { ...draft, ownerId: ["user"] } },
    { draft: { ...draft, ownerId: "Claude" } },
    { draft: { ...draft, dependsOn: [taskId, taskId] } },
    { draft: { ...draft, check: "  " } },
  ]) {
    expect(roomTasksParamsSchema.safeParse({ ...create, ...override }).success).toBe(false);
  }
});
it("rejects absolute, aliased and escaping path claims", () => {
  for (const path of [
    "/private",
    "D:/work",
    "./src",
    "docs/../src",
    "src//x",
    "a\\b",
    "src/x.",
    "a\u0000b",
  ]) {
    expect(
      roomTasksParamsSchema.safeParse({ ...create, draft: { ...draft, paths: [path] } }).success,
    ).toBe(false);
  }
});
it("keeps evidence, assignment and dispatch separate", () => {
  const identity = { roomId, taskId, revision: 1 };
  const start = { ...identity, action: "start", requestId: randomUUID() };
  expect(roomTasksParamsSchema.parse(start)).toEqual(start);
  for (const payload of [
    { ...start, threadId: "other" },
    { ...start, hostId: "peer" },
    { ...start, requestId: undefined },
    { ...identity, action: "accept", evidence: " " },
  ])
    expect(roomTasksParamsSchema.safeParse(payload).success).toBe(false);
  expect(
    roomTasksResultSchema.safeParse({
      roomId,
      revision: 0,
      tasks: [],
      readOnly: false,
      history: ["private"],
    }).success,
  ).toBe(false);
});
