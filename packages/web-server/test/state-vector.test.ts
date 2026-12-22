import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GROUPS_CHANGED_EVENT } from "@codexhost/shared-contracts/group-chat";
import { STATE_VECTOR_KEYS } from "@codexhost/shared-contracts/constants";
import {
  StateVectorTracker,
  stateVectorKeysForEvent,
  stateVectorKeysForRealtimeEvent,
  stateVectorKeysForRpcMutation,
} from "../src/state-vector.ts";
import { EventHub } from "../src/transport.ts";

describe("state-vector mapping", () => {
  it("maps codexhost/groups/changed events and groups-changed realtime invalidations to groupsRev", () => {
    assert.deepEqual(stateVectorKeysForEvent(GROUPS_CHANGED_EVENT), ["groupsRev"]);
    assert.deepEqual(stateVectorKeysForEvent("codexhost/groups/changed"), ["groupsRev"]);
    assert.deepEqual(stateVectorKeysForEvent("codexhost/groups-changed"), []);
    assert.deepEqual(stateVectorKeysForRealtimeEvent({ type: "groups-changed" }), ["groupsRev"]);
    assert.deepEqual(
      stateVectorKeysForRealtimeEvent({ type: "groups-changed", method: "ignored" }),
      ["groupsRev"],
    );
  });

  it("bumps only groupsRev on StateVectorTracker when EventHub emits GROUPS_CHANGED_EVENT", () => {
    const tracker = new StateVectorTracker();
    const events = new EventHub("/Users/test", tracker);

    events.emit(GROUPS_CHANGED_EVENT, { roomId: "room-1" });

    assert.deepEqual(tracker.snapshot(), {
      catalogRev: 0,
      workspaceRev: 0,
      settingsRev: 0,
      modelsRev: 0,
      extensionsRev: 0,
      groupsRev: 1,
      permissionsRev: 0,
    });
  });

  it("preserves non-group subsystem revision mappings", () => {
    assert.deepEqual(stateVectorKeysForEvent("api-session/added"), ["catalogRev"]);
    assert.deepEqual(stateVectorKeysForEvent("settings/document-updated"), ["settingsRev"]);
    assert.deepEqual(stateVectorKeysForEvent("codexhost/roles-changed"), ["modelsRev"]);
    assert.deepEqual(stateVectorKeysForEvent("plugin-manager/changed"), ["extensionsRev"]);
    assert.deepEqual(stateVectorKeysForEvent("user-questions/request"), ["permissionsRev"]);

    assert.deepEqual(stateVectorKeysForRealtimeEvent({ type: "hello" }), STATE_VECTOR_KEYS);
    assert.deepEqual(stateVectorKeysForRealtimeEvent({ type: "extensions-changed" }), [
      "extensionsRev",
    ]);
    assert.deepEqual(
      stateVectorKeysForRealtimeEvent({ type: "changed", method: "thread/status" }),
      ["catalogRev"],
    );
    assert.deepEqual(
      stateVectorKeysForRealtimeEvent({ type: "changed", method: "workspace/archive" }),
      ["catalogRev", "workspaceRev"],
    );
    assert.deepEqual(stateVectorKeysForRpcMutation("codexhost/groups/postMessage"), ["groupsRev"]);
    assert.deepEqual(stateVectorKeysForRpcMutation("codexhost/groups/get"), []);
    assert.deepEqual(stateVectorKeysForRpcMutation("session/create"), ["catalogRev"]);
  });
});
