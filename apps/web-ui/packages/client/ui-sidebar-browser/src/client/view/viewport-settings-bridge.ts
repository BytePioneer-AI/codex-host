/** Serialized Host-settings bridge for browser viewport defaults and templates. */
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SettingsPathOpView } from "@deepseek-ai/dsh-api-remotes/client";
import { DEFAULT_BROWSER_VIEWPORT } from "../../browser-settings.ts";
import {
  CUSTOM_VIEWPORT_PREFIX,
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
type ViewportSettingField = "defaultViewport" | "customViewports";

interface ViewportWriteResult {
  readonly ok: boolean;
  readonly touched: readonly ViewportSettingField[];
}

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

function sameViewportState(
  left: BrowserViewportSettingsSnapshot,
  right: BrowserViewportSettingsSnapshot,
): boolean {
  if (left.defaultViewport !== right.defaultViewport) return false;
  if (left.customViewports.length !== right.customViewports.length) return false;
  return left.customViewports.every((template, index) => {
    const other = right.customViewports[index];
    return (
      other !== undefined &&
      template.id === other.id &&
      template.name === other.name &&
      template.width === other.width &&
      template.height === other.height
    );
  });
}

/**
 * Create a viewport settings bridge that serializes writes and recomputes each write from the
 * accepted Host settings state, while publishing accepted + pending operations optimistically.
 */
export function createBrowserViewportSettingsBridge(
  deps: BrowserViewportSettingsBridgeDeps,
): BrowserViewportSettingsBridgeHandle {
  let accepted = normalizeAccepted(deps.readAccepted());
  let observedRaw = accepted;
  let localConfirmed = false;
  const pending: PendingWrite[] = [];
  const store = createSnapshotStore<BrowserViewportSettingsSnapshot>(accepted);
  let tail: Promise<void> = Promise.resolve();

  const applyPending = (base: BrowserViewportSettingsSnapshot): BrowserViewportSettingsSnapshot =>
    pending.reduce((state, entry) => entry.transform(state), base);

  const publish = (): void => {
    store.set(applyPending(accepted));
  };

  const syncBase = (): BrowserViewportSettingsSnapshot => {
    const raw = normalizeAccepted(deps.readAccepted());
    if (!sameViewportState(raw, observedRaw)) {
      observedRaw = raw;
      accepted = raw;
      localConfirmed = false;
    } else if (!localConfirmed) {
      accepted = raw;
    }
    return accepted;
  };

  const refresh = (): void => {
    syncBase();
    publish();
  };

  const run = (
    transform: StateTransform,
    write: (
      nextState: BrowserViewportSettingsSnapshot,
      baseAccepted: BrowserViewportSettingsSnapshot,
    ) => Promise<ViewportWriteResult>,
  ): Promise<boolean> => {
    const entry: PendingWrite = { transform };
    pending.push(entry);
    publish();
    const result = tail.then(async () => {
      const baseAccepted = syncBase();
      const observedBefore = observedRaw;
      const nextState = transform(baseAccepted);
      let outcome: ViewportWriteResult = { ok: false, touched: [] };
      try {
        outcome = await write(nextState, baseAccepted);
      } catch {
        outcome = { ok: false, touched: [] };
      }
      const ok = outcome.ok;
      if (ok) {
        const rawAfter = normalizeAccepted(deps.readAccepted());
        if (
          !sameViewportState(rawAfter, observedRaw) ||
          !sameViewportState(rawAfter, observedBefore)
        ) {
          observedRaw = rawAfter;
          accepted = {
            defaultViewport: outcome.touched.includes("defaultViewport")
              ? nextState.defaultViewport
              : rawAfter.defaultViewport,
            customViewports: outcome.touched.includes("customViewports")
              ? nextState.customViewports
              : rawAfter.customViewports,
          };
          localConfirmed = false;
        } else {
          accepted = nextState;
          localConfirmed = true;
        }
      }
      const index = pending.indexOf(entry);
      if (index !== -1) pending.splice(index, 1);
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
        (nextState, baseAccepted) => {
          if (value.startsWith(CUSTOM_VIEWPORT_PREFIX)) {
            const id = value.slice(CUSTOM_VIEWPORT_PREFIX.length);
            if (!baseAccepted.customViewports.some((template) => template.id === id)) {
              return Promise.resolve({ ok: false, touched: ["defaultViewport"] });
            }
          }
          return deps
            .set("defaultViewport", nextState.defaultViewport)
            .then((ok) => ({ ok, touched: ["defaultViewport"] }));
        },
      ),
    saveCustomViewport: (template: BrowserCustomViewportTemplate) =>
      run(
        (state) => ({
          ...state,
          customViewports: upsertCustomViewportTemplate(state.customViewports, template),
        }),
        (nextState) =>
          deps
            .set("customViewports", nextState.customViewports)
            .then((ok) => ({ ok, touched: ["customViewports"] })),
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
        (nextState, baseAccepted) => {
          const resetDefault = baseAccepted.defaultViewport === customViewportSettingValue(id);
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
          return deps.mutate(ops).then((ok) => ({
            ok,
            touched: resetDefault
              ? (["customViewports", "defaultViewport"] as const)
              : (["customViewports"] as const),
          }));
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
