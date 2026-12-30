/**
 * Opt-in bridge handing the phone settings index to the iOS shell's native sheet when
 * `window.__codexhostMobileSettings` (v1, platform "ios") is injected. The Web shell keeps the
 * section ledger and renders the section pages; the native sheet shows the grouped index with
 * search and borrows the web view for the page of the section the user opens.
 */
import { resolveSlotKeywords, type SlotBadge } from "@deepseek-ai/dsh-client-ui-slots";
import type { SettingsNavGroupBucket } from "./settings-search.ts";

export interface NativeSettingsIndexRow {
  readonly id: string;
  readonly label: string;
  readonly icon?: string;
  readonly badge: boolean;
  readonly keywords: readonly string[];
}

export interface NativeSettingsIndexGroup {
  readonly key: string;
  readonly label?: string;
  readonly rows: readonly NativeSettingsIndexRow[];
}

export interface NativeSettingsIndex {
  readonly title: string;
  readonly searchPlaceholder: string;
  readonly searchEmpty: string;
  /** Accessibility value for a badged row. */
  readonly badgeLabel: string;
  readonly groups: readonly NativeSettingsIndexGroup[];
}

/**
 * Native → Web events: `select` means the native page for `id` is on screen and now hosts this
 * web view; `back` means it left the screen; `dismissed` means the sheet closed. `presentation`
 * names the sheet the event came from.
 */
export type NativeSettingsEvent = (
  | { readonly type: "select"; readonly id: string }
  | { readonly type: "back" }
  | { readonly type: "dismissed" }
) & { readonly presentation?: string };

export interface NativeSettingsBridge {
  readonly version: 1;
  readonly platform: "ios";
  /**
   * Open the sheet, or refresh the open one of the same `presentation` (one id per open);
   * `sectionId` pushes that section's page.
   */
  present(index: NativeSettingsIndex, sectionId: string | undefined, presentation: string): void;
  dismiss(): void;
  onEvent(listener: (event: NativeSettingsEvent) => void): () => void;
}

type NativeSettingsWindow = Window & {
  __codexhostMobileSettings?: Partial<NativeSettingsBridge>;
};

/** Resolve the injected bridge, or undefined outside a compatible iOS shell. */
export function getNativeSettingsBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): NativeSettingsBridge | undefined {
  const candidate = (targetWindow as NativeSettingsWindow | undefined)?.__codexhostMobileSettings;
  if (
    candidate?.version !== 1 ||
    candidate.platform !== "ios" ||
    typeof candidate.present !== "function" ||
    typeof candidate.dismiss !== "function" ||
    typeof candidate.onEvent !== "function"
  ) {
    return undefined;
  }
  return candidate as NativeSettingsBridge;
}

/** Current value of a slot badge (static flag or observable). */
export function readSlotBadge(badge: SlotBadge | undefined): boolean {
  if (typeof badge === "boolean") return badge;
  return typeof badge === "object" && badge !== null ? Boolean(badge.getSnapshot()) : false;
}

/** Project the grouped nav ledger into the JSON the native sheet renders. */
export function buildNativeSettingsIndex(
  groups: readonly SettingsNavGroupBucket[],
  copy: { title: string; searchPlaceholder: string; searchEmpty: string; badgeLabel: string },
): NativeSettingsIndex {
  return {
    ...copy,
    groups: groups.map((group) => ({
      key: group.key,
      ...(group.label === undefined ? {} : { label: group.label }),
      rows: group.rows.map((row) => ({
        id: row.id,
        label: row.label,
        ...(row.icon === undefined ? {} : { icon: row.icon }),
        badge: readSlotBadge(row.badge),
        keywords: [...(resolveSlotKeywords(row.keywords) ?? [])],
      })),
    })),
  };
}
