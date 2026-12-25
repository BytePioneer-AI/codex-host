import {
  ACCOUNT_RPC,
  ROLES_CHANGED_EVENT,
  SYNC_RPC,
  syncRunNowParamsSchema,
  syncSetConfigParamsSchema,
} from "@codexhost/shared-contracts";
import { AccountClient } from "./account-client.ts";
import type { Settings } from "./settings.ts";
import type { DataDir } from "./store.ts";
import { CloudSyncEngine } from "./sync-engine.ts";
import type { EventHub, RpcRegistry } from "./transport.ts";

export interface WebAccountServices {
  readonly accountClient: AccountClient;
  readonly syncEngine: CloudSyncEngine;
}

export function createWebAccountServices(options: {
  data: DataDir;
  displayDirectory: string;
  events: EventHub;
  settings: Settings;
}): WebAccountServices {
  let syncEngineRef: CloudSyncEngine | undefined;
  const accountClient = new AccountClient({
    data: options.data,
    events: options.events,
    onAccountDeleted: () => {
      syncEngineRef?.resetLocalSyncState();
    },
  });
  const syncEngine = new CloudSyncEngine({
    data: options.data,
    codexhostHome: options.displayDirectory,
    accountClient,
    events: options.events,
    onRolesChanged: () => {
      options.events.emit(ROLES_CHANGED_EVENT);
    },
    onPreferencesApplied: (updatedNamespaces, displayOrderChanged) => {
      if (updatedNamespaces.length > 0) {
        options.settings.reloadFromDisk(updatedNamespaces);
      }
      if (displayOrderChanged) {
        options.events.emit("codexhost/display-settings-changed");
      }
    },
  });
  syncEngineRef = syncEngine;
  return { accountClient, syncEngine };
}

export function registerAccountAndSyncRpc(rpc: RpcRegistry, services: WebAccountServices): void {
  const { accountClient, syncEngine } = services;
  rpc.register(ACCOUNT_RPC.status, () => accountClient.status());
  rpc.register(ACCOUNT_RPC.loginStart, () => accountClient.loginStart());
  rpc.register(ACCOUNT_RPC.loginCancel, () => accountClient.loginCancel());
  rpc.register(ACCOUNT_RPC.logout, () => accountClient.logout());
  rpc.register(ACCOUNT_RPC.delete, () => accountClient.deleteAccount());
  rpc.register(SYNC_RPC.status, () => syncEngine.status());
  rpc.register(SYNC_RPC.setConfig, (args) =>
    syncEngine.setConfig(syncSetConfigParamsSchema.parse(args ?? {})),
  );
  rpc.register(SYNC_RPC.runNow, (args, context) =>
    syncEngine.runNow(context.signal, syncRunNowParamsSchema.parse(args ?? {})),
  );
}
