import { randomUUID } from "node:crypto";
import { it, expect, vi } from "vitest";
import { ROOM_TASKS_METHOD } from "@codexhost/shared-contracts";
import {
  ClientChannelHost,
  type ClientChannelHostDependencies,
} from "../src/client-channel-host.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";
const roomId = randomUUID();
const query = { roomId, action: "list" };
const board = { roomId, revision: 0, tasks: [], readOnly: false };
const submit = vi.fn();
function channel(roomTasks?: ClientChannelHostDependencies["roomTasks"]) {
  return new ClientChannelHost({
    environment: () => process.env,
    events: new ClientChannelEvents(),
    submit,
    waitForPlugins: vi.fn(),
    roomTasks,
  } as unknown as ClientChannelHostDependencies);
}
it("keeps task requests on this Host and rejects unsupported or stale clients", async () => {
  const run = vi.fn(async () => board);
  expect(await channel().handleClientRequest(ROOM_TASKS_METHOD, query)).toMatchObject({
    error: { code: -32601 },
  });
  expect(
    await channel(run).handleClientRequest(ROOM_TASKS_METHOD, { ...query, threadId: "other" }),
  ).toMatchObject({ error: { code: -32602 } });
  expect(run).not.toHaveBeenCalled();
  expect(await channel(run).handleClientRequest(ROOM_TASKS_METHOD, query)).toEqual({
    result: board,
  });
  expect(run).toHaveBeenCalledExactlyOnceWith(query);
  expect(submit).not.toHaveBeenCalled();
});
it("never returns other rooms, unrecognized fields or internal storage errors", async () => {
  for (const run of [
    async () => ({ ...board, roomId: randomUUID() }),
    async () => ({ ...board, private: "other" }),
    async () => {
      throw Error("private");
    },
  ]) {
    const reply = await channel(run).handleClientRequest(ROOM_TASKS_METHOD, query);
    expect(reply).toMatchObject({ error: { code: -32000 } });
    expect(JSON.stringify(reply)).not.toContain("private");
  }
});
