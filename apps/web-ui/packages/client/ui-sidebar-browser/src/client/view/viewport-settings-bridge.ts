/** Serialized Host-settings bridge for browser viewport defaults and templates. */
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SettingsPathOpView } from "@deepseek-ai/dsh-api-remotes/client";
import { DEFAULT_BROWSER_VIEWPORT } from "../../browser-settings.ts";
import {
  customViewportSettingValue,
  deleteCustomViewportSettings,
  normalizeCustomViewports,
  upsertCustomViewportTemplate,
  type BrowserCustomViewportTemplate,
} from "../../browser-viewport.ts";
import type {
  BrowserViewportBridge,
  BrowserViewportSettingsSnapshot,
} from "./BrowserViewportBridge.ts";

/** Raw settings value read from the Host-backed config form. */
export interface BrowserViewportAcceptedSource {
  readonly defaultViewport?: string | undefined;
  readonly customViewports?: unknown;
}

/** Minimal Host settings dependencies used by the viewport bridge. */
export interface BrowserViewportSettingsBridgeDeps {
  readonly readAccepted: () => BrowserViewportAcceptedSource | undefined;
  readonly set: (field: string, value: unknown) => Promise<boolean>;
  readonly mutate: (ops: readonly SettingsPathOpView[]) => Promise<boolean>;
  readonly subscribe: (listener: () => void) => () => void;
}

/** Handle exposing the bridge and its settings subscription lifecycle. */
export interface BrowserViewportSettingsBridgeHandle {
  readonly bridge: BrowserViewportBridge;
  dispose(): void;
}

type StateTransform = (state: BrowserViewportSettingsSnapshot) => BrowserViewportSettingsSnapshot;

interface PendingWrite {
  readonly transform: StateTransform;
}

function normalizeAccepted(
  source: BrowserViewportAcceptedSource | undefined,
): BrowserViewportSettingsSnapshot {
  return {
    defaultViewport: source?.defaultViewport ?? DEFAULT_BROWSER_VIEWPORT,
    customViewports: normalizeCustomViewports(source?.customViewports),
  };
}

/**
 * Create a viewport settings bridge that serializes writes and recomputes each write from the
 * accepted Host settings state, while publishing accepted + pending operations optimistically.
 */
export function createBrowserViewportSettingsBridge(
  deps: BrowserViewportSettingsBridgeDeps,
): BrowserViewportSettingsBridgeHandle {
  let accepted = normalizeAccepted(deps.readAccepted());
  const pending: PendingWrite[] = [];
  const store = createSnapshotStore<BrowserViewportSettingsSnapshot>(accepted);
  let tail: Promise<void> = Promise.resolve();
  let refreshQueued = false;

  const applyPending = (base: BrowserViewportSettingsSnapshot): BrowserViewportSettingsSnapshot =>
    pending.reduce((state, entry) => entry.transform(state), base);

  const publish = (): void => {
    store.set(applyPending(accepted));
  };

  const refresh = (): void => {
    if (pending.length > 0) {
      refreshQueued = true;
      publish();
      return;
    }
    accepted = normalizeAccepted(deps.readAccepted());
    publish();
  };

  const run = (
    transform: StateTransform,
    write: (nextState: BrowserViewportSettingsSnapshot) => Promise<boolean>,
  ): Promise<boolean> => {
    const entry: PendingWrite = { transform };
    pending.push(entry);
    publish();
    const result = tail.then(async () => {
      const nextState = transform(accepted);
      let ok = false;
      try {
        ok = await write(nextState);
      } catch {
        ok = false;
      }
      if (ok) accepted = nextState;
      const index = pending.indexOf(entry);
      if (index !== -1) pending.splice(index, 1);
      if (pending.length === 0 && refreshQueued) {
        refreshQueued = false;
        accepted = normalizeAccepted(deps.readAccepted());
      }
      publish();
      return ok;
    });
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const unsubscribe = deps.subscribe(refresh);

  const bridge: BrowserViewportBridge = {
    settings: store,
    setDefaultViewport: (value) =>
      run(
        (state) => ({ ...state, defaultViewport: value }),
        (nextState) => deps.set("defaultViewport", nextState.defaultViewport),
      ),
    saveCustomViewport: (template: BrowserCustomViewportTemplate) =>
      run(
        (state) => ({
          ...state,
          customViewports: upsertCustomViewportTemplate(state.customViewports, template),
        }),
        (nextState) => deps.set("customViewports", nextState.customViewports),
      ),
    deleteCustomViewport: (id) =>
      run(
        (state) => {
          const next = deleteCustomViewportSettings(state, id);
          return {
            defaultViewport: next.defaultViewport,
            customViewports: next.customViewports,
          };
        },
        (nextState) => {
          const resetDefault = accepted.defaultViewport === customViewportSettingValue(id);
          const ops: SettingsPathOpView[] = [
            { op: "set", path: ["customViewports"], value: nextState.customViewports },
            ...(resetDefault
              ? [
                  {
                    op: "set" as const,
                    path: ["defaultViewport"],
                    value: nextState.defaultViewport,
                  },
                ]
              : []),
          ];
          return deps.mutate(ops);
        },
      ),
  };

  return {
    bridge,
    dispose: () => {
      unsubscribe();
    },
  };
}
