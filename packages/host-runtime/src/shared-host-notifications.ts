import {
  GROUPS_CHANGED_EVENT,
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  HARNESS_INSPECTION_CHANGED_METHOD,
  ROLES_CHANGED_EVENT,
  SCHEDULES_CHANGED_EVENT,
  harnessInspectionChangedParamsSchema,
  type HarnessId,
} from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";
import type { ClientChannelEvents } from "./client-channel-events.js";
import type { CachedMemberHarnessInspector } from "./group-member-config.js";

export interface SharedHostNotificationDeps {
  readonly sharedSectionsChangedMethod: string;
  readonly hasSharedAccountInspections: boolean;
  readonly accountInspections: { invalidate(harnessId?: HarnessId): void };
  readonly memberHarnessInspector?: CachedMemberHarnessInspector | undefined;
  readonly clientEvents: ClientChannelEvents;
  readonly shouldForwardOfficial: (message: JsonObject) => boolean;
  readonly writeJson: (message: JsonObject) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}

/** Dispatch notifications broadcast from the shared Thread Host to a connected Desktop Host. */
export function handleSharedHostNotification(
  message: JsonObject,
  deps: SharedHostNotificationDeps,
): void {
  if (message.method === HARNESS_ACCOUNTS_CHANGED_METHOD) {
    if (deps.hasSharedAccountInspections) return;
    const params = message.params;
    const harnessId =
      params &&
      typeof params === "object" &&
      "harnessId" in params &&
      typeof (params as { harnessId?: unknown }).harnessId === "string"
        ? (params as { harnessId: HarnessId }).harnessId
        : undefined;
    deps.accountInspections.invalidate(harnessId);
    deps.clientEvents.harnessAccountsChanged(harnessId);
    void deps.writeJson(message).catch(deps.diagnose);
    return;
  }
  if (message.method === HARNESS_INSPECTION_CHANGED_METHOD) {
    const parsed = harnessInspectionChangedParamsSchema.safeParse(message.params);
    if (parsed.success && parsed.data.directoryChanged) {
      deps.memberHarnessInspector?.invalidate(parsed.data.harnessId);
      deps.clientEvents.harnessInspectionChanged(parsed.data.harnessId, true);
    }
  }
  if (message.method === deps.sharedSectionsChangedMethod) {
    deps.clientEvents.sectionsChanged();
    return;
  }
  if (message.method === GROUPS_CHANGED_EVENT) {
    const roomId =
      message.params &&
      typeof message.params === "object" &&
      "roomId" in message.params &&
      typeof (message.params as { roomId?: unknown }).roomId === "string"
        ? (message.params as { roomId: string }).roomId
        : undefined;
    deps.clientEvents.groupsChanged(roomId);
    void deps.writeJson(message).catch(deps.diagnose);
    return;
  }
  if (message.method === SCHEDULES_CHANGED_EVENT) {
    const scheduleId =
      message.params &&
      typeof message.params === "object" &&
      "scheduleId" in message.params &&
      typeof (message.params as { scheduleId?: unknown }).scheduleId === "string"
        ? (message.params as { scheduleId: string }).scheduleId
        : undefined;
    deps.clientEvents.schedulesChanged(scheduleId);
    void deps.writeJson(message).catch(deps.diagnose);
    return;
  }
  if (message.method === ROLES_CHANGED_EVENT) {
    deps.clientEvents.rolesChanged();
    void deps.writeJson(message).catch(deps.diagnose);
    return;
  }
  if (!deps.shouldForwardOfficial(message)) return;
  void deps.writeJson(message).catch(deps.diagnose);
}
