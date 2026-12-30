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
import { useModalLayer } from "@deepseek-ai/dsh-client-ui-primitives";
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
  /** The native sheet is back on its index: clear the active section. */
  onIndex: () => void;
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

let presentationSeq = 0;

export function NativeSettingsHost({
  bridge,
  groups,
  t,
  renderSlot,
  activeId,
  onSelect,
  onIndex,
  onClose,
}: Props) {
  const [presentation] = useState(() => `settings-${Date.now()}-${++presentationSeq}`);
  const [section, setSection] = useState<string | undefined>();
  const stageRef = useRef<HTMLDivElement>(null);
  const forwardedActiveRef = useRef<string | undefined>(undefined);
  const activeIdRef = useRef(activeId);
  useLayoutEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);
  const badgeSignature = useBadgeSignature(groups);

  useEffect(
    () =>
      bridge.onEvent((event) => {
        // Events from a sheet this mount has replaced (still animating away) are not ours.
        if (event.presentation !== undefined && event.presentation !== presentation) return;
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
          // Back on the index: a later request for the same section must push it again.
          forwardedActiveRef.current = undefined;
          onIndex();
        } else {
          setSection(undefined);
          onClose();
        }
      }),
    [bridge, presentation, onSelect, onIndex, onClose],
  );

  useEffect(() => {
    if (!groups.some((group) => group.rows.length > 0)) return;
    const known =
      activeId !== undefined &&
      groups.some((group) => group.rows.some((row) => row.id === activeId));
    // A deep link can name a section whose plugin has not registered yet; forward it once it has.
    const request = known && activeId !== forwardedActiveRef.current ? activeId : undefined;
    if (activeId === undefined || known) forwardedActiveRef.current = activeId;
    const index = buildNativeSettingsIndex(groups, {
      title: t("title"),
      searchPlaceholder: t("nav.searchPlaceholder"),
      searchEmpty: t("nav.searchEmpty"),
      badgeLabel: t("nav.updateAvailable"),
    });
    bridge.present(index, request, presentation);
    // badgeSignature re-sends the index with fresh badge values.
  }, [bridge, presentation, groups, t, activeId, badgeSignature]);

  useEffect(() => () => bridge.dismiss(), [bridge]);

  // Dialog semantics for assistive tech and the shortcut layer stack; history back stays native.
  useModalLayer(stageRef, section !== undefined, onClose, false);

  const renderGeneralItem = useCallback(
    (id: string) => renderSlot("settings.general.item", {}, { only: id }),
    [renderSlot],
  );

  if (section === undefined) return null;
  const label = groups.flatMap((group) => group.rows).find((row) => row.id === section)?.label;
  return createPortal(
    <div
      ref={stageRef}
      className={css.nativeStage}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      tabIndex={-1}
      data-shortcut-modal="settings"
    >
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
