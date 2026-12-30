/**
 * Settings presentation inside the iOS shell: the native sheet owns the index, search and
 * navigation; this component feeds it the section ledger and, while a native section page
 * hosts the web view, paints that one section full-bleed under the native navigation bar.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import type { SettingsRootComponentProps } from "./shell-contract.ts";
import type { SettingsNavGroupBucket } from "./settings-search.ts";
import { GeneralItemRenderProvider } from "./general-item-context.ts";
import {
  buildNativeSettingsIndex,
  readSlotBadge,
  type NativeSettingsBridge,
} from "./native-settings.ts";
import css from "./SettingsRoot.module.css";

type Props = {
  bridge: NativeSettingsBridge;
  groups: readonly SettingsNavGroupBucket[];
  t: SettingsRootComponentProps["t"];
  renderSlot: SettingsRootComponentProps["renderSlot"];
  /** Section requested by the Web side (deep link or command); forwarded once per change. */
  activeId: string | undefined;
  onSelect: (id: string) => void;
  onClose: () => void;
};

/** Re-render when any observable row badge changes, so the sheet's dots stay current. */
function useBadgeSignature(groups: readonly SettingsNavGroupBucket[]): string {
  const badges = useMemo(
    () => groups.flatMap((group) => group.rows.map((row) => row.badge)),
    [groups],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribers = badges.flatMap((badge) =>
        typeof badge === "object" && badge !== null ? [badge.subscribe(listener)] : [],
      );
      return () => {
        for (const unsubscribe of unsubscribers) unsubscribe();
      };
    },
    [badges],
  );
  const getSnapshot = useCallback(
    () => badges.map((badge) => (readSlotBadge(badge) ? "1" : "0")).join(""),
    [badges],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function NativeSettingsHost({
  bridge,
  groups,
  t,
  renderSlot,
  activeId,
  onSelect,
  onClose,
}: Props) {
  const [section, setSection] = useState<string | undefined>();
  const forwardedActiveRef = useRef<string | undefined>(undefined);
  const activeIdRef = useRef(activeId);
  useLayoutEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);
  const badgeSignature = useBadgeSignature(groups);

  useEffect(
    () =>
      bridge.onEvent((event) => {
        if (event.type === "select") {
          setSection(event.id);
          // The page for a section the Web side requested is already the active one; selecting
          // again would drop its deep-link scroll target.
          if (event.id !== activeIdRef.current) {
            forwardedActiveRef.current = event.id;
            onSelect(event.id);
          }
        } else if (event.type === "back") {
          setSection(undefined);
        } else {
          setSection(undefined);
          onClose();
        }
      }),
    [bridge, onSelect, onClose],
  );

  useEffect(() => {
    const index = buildNativeSettingsIndex(groups, {
      title: t("title"),
      searchPlaceholder: t("nav.searchPlaceholder"),
      searchEmpty: t("nav.searchEmpty"),
    });
    const request = activeId !== forwardedActiveRef.current ? activeId : undefined;
    forwardedActiveRef.current = activeId;
    bridge.present(index, request);
    // badgeSignature re-sends the index with fresh badge values.
  }, [bridge, groups, t, activeId, badgeSignature]);

  useEffect(() => () => bridge.dismiss(), [bridge]);

  const renderGeneralItem = useCallback(
    (id: string) => renderSlot("settings.general.item", {}, { only: id }),
    [renderSlot],
  );

  if (section === undefined) return null;
  const label = groups.flatMap((group) => group.rows).find((row) => row.id === section)?.label;
  return createPortal(
    <div className={css.nativeStage} role="region" aria-label={label}>
      <div className={css.nativeStageActions}>{renderSlot("settings.action", {})}</div>
      <GeneralItemRenderProvider value={renderGeneralItem}>
        <div key={section}>
          {renderSlot("settings.section", { close: onClose }, { only: section })}
        </div>
      </GeneralItemRenderProvider>
    </div>,
    document.body,
  );
}
