/**
 * Monotonic subsystem revision tracker for `/api/remote.mux` `$events` `ready` frames.
 * Clients compare consecutive snapshots across reconnects to skip redundant HTTP reloads
 * for subsystems that did not change while disconnected or backgrounded.
 */

import {
  EMPTY_STATE_VECTOR,
  STATE_VECTOR_KEYS,
  type StateVector,
  type StateVectorKey,
} from "@codexhost/shared-contracts/constants";
import { GROUPS_CHANGED_EVENT } from "@codexhost/shared-contracts/group-chat";
import { SCHEDULES_CHANGED_EVENT } from "@codexhost/shared-contracts/schedules";

export type StateVectorListener = (snapshot: StateVector, key: StateVectorKey) => void;

/** Mutable revision table producing immutable {@link StateVector} snapshots on change. */
export class StateVectorTracker {
  private readonly revisions: Record<StateVectorKey, number> = { ...EMPTY_STATE_VECTOR };
  private cached: StateVector = Object.freeze({ ...EMPTY_STATE_VECTOR });
  private readonly listeners = new Set<StateVectorListener>();

  /** Increment one subsystem revision monotonically and notify listeners. */
  bump(key: StateVectorKey): number {
    const next = this.revisions[key] + 1;
    this.revisions[key] = next;
    this.cached = Object.freeze({ ...this.revisions });
    for (const listener of [...this.listeners]) {
      try {
        listener(this.cached, key);
      } catch (error) {
        console.error("[state-vector] listener threw:", error);
      }
    }
    return next;
  }

  /** Increment multiple subsystem revisions in order and return the resulting snapshot. */
  bumpMany(keys: readonly StateVectorKey[]): StateVector {
    for (const key of keys) this.bump(key);
    return this.cached;
  }

  /** Increment every subsystem revision (used on Host epoch reset / full resync). */
  bumpAll(): StateVector {
    return this.bumpMany(STATE_VECTOR_KEYS);
  }

  /** Return the current immutable snapshot without allocating when unchanged. */
  snapshot(): StateVector {
    return this.cached;
  }

  /** Subscribe to revision increments. */
  subscribe(listener: StateVectorListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

const CATALOG_EVENTS: ReadonlySet<string> = new Set([
  "api-session/added",
  "api-session/removed",
  "api-session/status",
  "api-session/activity",
  "codexhost/session-bound",
  "codexhost/remote-peers-changed",
  SCHEDULES_CHANGED_EVENT,
]);

const SETTINGS_EVENTS: ReadonlySet<string> = new Set([
  "settings/document-updated",
  "codexhost/preferences-changed",
  "codexhost/display-settings-changed",
]);

const MODELS_EVENTS: ReadonlySet<string> = new Set([
  "codexhost/harness-inspection-changed",
  "llm/adapters-updated",
  "credentials/record-updated",
  "credentials/reference-updated",
  "codexhost/harness-accounts-changed",
  "codexhost/roles-changed",
  "codexhost/skills/changed",
  "commands/change",
]);

const EXTENSIONS_EVENTS: ReadonlySet<string> = new Set(["plugin-manager/changed"]);

const GROUPS_EVENTS: ReadonlySet<string> = new Set([GROUPS_CHANGED_EVENT]);

const PERMISSIONS_EVENTS: ReadonlySet<string> = new Set([
  "codexhost/remote-peer-ssh-auth-prompt",
  "user-questions/request",
]);

/** Map an `EventHub` event name to the subsystem revision key(s) it invalidates. */
export function stateVectorKeysForEvent(event: string): readonly StateVectorKey[] {
  if (CATALOG_EVENTS.has(event)) return ["catalogRev"];
  if (SETTINGS_EVENTS.has(event)) return ["settingsRev"];
  if (MODELS_EVENTS.has(event)) return ["modelsRev"];
  if (EXTENSIONS_EVENTS.has(event)) return ["extensionsRev"];
  if (GROUPS_EVENTS.has(event)) return ["groupsRev"];
  if (PERMISSIONS_EVENTS.has(event)) return ["permissionsRev"];
  return [];
}

const READ_ONLY_RPC_SUFFIXES =
  /(?:^|\/)(?:list|get|read|describe|inspect|search|status|page|projections|toolOutput|attachment|models|catalog|check|browse|preview|files|history|diff|log|tree|summary|health|info)$/u;

/** Map a successful RPC method name to the subsystem revision key(s) it may have mutated. */
export function stateVectorKeysForRpcMutation(method: string): readonly StateVectorKey[] {
  if (method.length === 0 || READ_ONLY_RPC_SUFFIXES.test(method)) return [];
  if (method.startsWith("workspace/")) return ["workspaceRev"];
  if (
    method.startsWith("settings/") ||
    method.startsWith("codexhost/preferences") ||
    method.startsWith("codexhost/display-settings")
  ) {
    return ["settingsRev"];
  }
  if (method.startsWith("codexhost/roles/") || method.startsWith("credentials/")) {
    return ["modelsRev"];
  }
  if (
    method.startsWith("ui-extensions/") ||
    method.startsWith("plugin-manager/") ||
    method.startsWith("codexhost/extensions/")
  ) {
    return ["extensionsRev"];
  }
  if (method.startsWith("codexhost/groups/")) return ["groupsRev"];
  if (method.startsWith("codexhost/schedules/")) return ["catalogRev"];
  if (method === "$events/result") return ["permissionsRev"];
  if (
    method === "session/create" ||
    method === "session/fork" ||
    method === "session/rename" ||
    method === "session/delete" ||
    method === "session/archive" ||
    method === "session/unarchive" ||
    method.startsWith("session/import")
  ) {
    return ["catalogRev"];
  }
  return [];
}

const REALTIME_WORKSPACE_PATTERN = /project|workspace|pin|section|tree|archiv/u;
const REALTIME_PERMISSION_PATTERN = /approval|permission|questions|serverRequest/u;
const REALTIME_ROLE_PATTERN = /role/u;

/** Map a Host realtime invalidation event to the subsystem revision key(s) it invalidates. */
export function stateVectorKeysForRealtimeEvent(event: {
  readonly type: string;
  readonly method?: unknown;
}): readonly StateVectorKey[] {
  if (event.type === "hello") return STATE_VECTOR_KEYS;
  if (event.type === "extensions-changed") return ["extensionsRev"];
  if (event.type === "groups-changed") return ["groupsRev"];
  if (event.type === "schedules-changed") return ["catalogRev"];
  if (
    event.type === "harness-inspection-changed" ||
    event.type === "harness-accounts-changed" ||
    event.type === "skills-changed" ||
    event.type === "roles-changed"
  ) {
    return ["modelsRev"];
  }
  if (event.type === "changed") {
    const keys: StateVectorKey[] = ["catalogRev"];
    const method = typeof event.method === "string" ? event.method : "";
    if (REALTIME_WORKSPACE_PATTERN.test(method)) keys.push("workspaceRev");
    if (REALTIME_PERMISSION_PATTERN.test(method)) keys.push("permissionsRev");
    if (REALTIME_ROLE_PATTERN.test(method)) keys.push("modelsRev");
    return keys;
  }
  return [];
}
