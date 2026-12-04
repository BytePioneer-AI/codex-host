import { Context } from "@deepseek-ai/cordis";
import type { ISessions, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { expect, it } from "vitest";
import { UiSession } from "../src/client/index.ts";

it("clears the running indicator on disconnect without treating it as completion", () => {
  const id = SessionId("web-remote:fixture");
  const state = (running: boolean, agentAvailable: boolean): SessionListState => ({
    ids: [id],
    phase: "ready",
    projectionsBySession: {},
    byId: {
      [id]: {
        id,
        running,
        agentAvailable,
        displayTitle: "Fixture Peer",
        retainedBy: {},
        blank: false,
        updatedAt: 1,
      },
    },
  });
  const list = createSnapshotStore(state(true, true));
  const ctx = new Context();
  ctx.provide("remote", { $on: () => () => {} } as Context["remote"]);
  const ui = new UiSession(ctx, { list } as ISessions);
  const status = () => ui.sessionStatus.getSnapshot().get(id);
  expect(status()).toMatchObject({ running: true, completionUnread: false });
  list.set(state(false, false));
  expect(status()).toMatchObject({ running: false, completionUnread: false });
  list.set(state(true, true));
  list.set(state(false, true));
  expect(status()).toMatchObject({ running: false, completionUnread: true });
});
