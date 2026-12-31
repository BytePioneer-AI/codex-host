/** Common browser chrome; a presentation adapter attaches the page inside its content container. */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import {
  GlobalIcon,
  KeyIcon,
  MaximizeIcon,
  MinimizeIcon,
  SelectionIcon,
} from "@solar-icons/react/linear";
import { isAnnotatableBrowserUrl } from "@codexhost/shared-contracts/browser-annotation";
import {
  Button,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconLinkOutlineRegular,
  IconRefreshOutlineRegular,
  IconSparkleRegular,
  StateDot,
  Tooltip,
  IconRightUpOutlineRegular,
  SHIELD_OUTLINE_PATH,
  ICON_REGULAR_STROKE,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import type {
  InjectFace,
  PropsLocale,
  PropsRuntime,
  PropsStore,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type {
  ChromeExtensionSetupResult,
  ChromeExtensionStatusSnapshot,
} from "@codexhost/shared-contracts/chrome-extension-browser";
import type { BrowserInjected } from "../browser/BrowserController.ts";
import {
  decodeBrowserViewportSetting,
  encodeBrowserViewportSelection,
  resolveBrowserViewportSelection,
  type BrowserResolvedViewport,
} from "../../browser-viewport.ts";
import type {
  BrowserViewportBridge,
  BrowserViewportSettingsSnapshot,
} from "./BrowserViewportBridge.ts";
import { BrowserViewportPicker } from "./BrowserViewportPicker.tsx";
import { emptyBrowserFrame, type BrowserHostUnavailableState } from "../browser/BrowserFrame.ts";
import { currentBrowserTarget } from "../browser/BrowserPersistence.ts";
import type { BrowserStore } from "../browser/store.ts";
import {
  buildCollabTabKey,
  isCollabTabKey,
  isPopupTabKey,
  type SidebarBrowserCollabStore,
} from "../collab/collab-store.ts";
import { getSidebarCookieImportBridge, type SidebarBrowserCookieOffer } from "../tauri/bridge.ts";
import { BrowserAgentOverlay, BrowserDegradedControlBar } from "./BrowserAgentOverlay.tsx";
import { BrowserSelectOverlay } from "./BrowserSelectOverlay.tsx";
import {
  AddressBarSignInChip,
  BrowserEmptySignInOffer,
  useCookieImportAvailability,
} from "./BrowserSignInChrome.tsx";
import { CookieImportModal } from "./CookieImportModal.tsx";
import { extractSiteFromUrl } from "./cookie-import-helpers.ts";
import css from "./Browser.module.css";

const EMPTY_FRAME = emptyBrowserFrame();
const EMPTY_VIEWPORT_SETTINGS: BrowserViewportSettingsSnapshot = {
  defaultViewport: "adaptive",
  customViewports: [],
};

function formatUnavailableNotice(
  t: TranslateNS<"sidebarBrowser">,
  unavailable: BrowserHostUnavailableState,
): string {
  const host = unavailable.hostName;
  switch (unavailable.reason) {
    case "peer-unsupported":
      return host === undefined
        ? t("remoteHost.unsupportedUnknown")
        : t("remoteHost.unsupported", { host });
    case "peer-offline":
      return host === undefined
        ? t("remoteHost.offlineUnknown")
        : t("remoteHost.offline", { host });
    case "peer-disabled":
      return host === undefined
        ? t("remoteHost.disabledUnknown")
        : t("remoteHost.disabled", { host });
    case "peer-disconnected":
      return host === undefined
        ? t("remoteHost.disconnectedUnknown")
        : t("remoteHost.disconnected", { host });
    case "peer-auth-failed":
      return host === undefined
        ? t("remoteHost.authFailedUnknown")
        : t("remoteHost.authFailed", { host });
    case "peer-busy":
      return host === undefined ? t("remoteHost.busyUnknown") : t("remoteHost.busy", { host });
    case "unsupported-host":
      return t("remoteHost.unsupportedHost");
    case "peer-connect-failed":
      if (unavailable.autoRetrying === false) {
        return host === undefined
          ? t("remoteHost.connectFailedManualUnknown")
          : t("remoteHost.connectFailedManual", { host });
      }
      return host === undefined
        ? t("remoteHost.connectFailedUnknown")
        : t("remoteHost.connectFailed", { host });
  }
}

function SandboxPolicyIcon({ sandboxed }: { readonly sandboxed: boolean }): ReactNode {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d={SHIELD_OUTLINE_PATH}
        stroke="currentColor"
        strokeWidth={ICON_REGULAR_STROKE}
        strokeLinejoin="round"
      />
      {sandboxed ? (
        <path
          d="M12.1654 5.7552L8.9447 9.41475C8.73044 9.65816 8.53628 9.8804 8.35774 10.0423C8.1713 10.2114 7.94235 10.3717 7.64016 10.4254C7.48207 10.4535 7.32 10.4552 7.16151 10.4294C6.85843 10.3801 6.62728 10.2223 6.43836 10.0559C6.25752 9.89653 6.06037 9.67732 5.84264 9.43705L4.72925 8.20897L5.63557 7.38707L6.74897 8.61594C6.98603 8.87755 7.12974 9.03533 7.24673 9.13839C7.31033 9.19443 7.34485 9.21476 7.35823 9.22122C7.38068 9.22484 7.40352 9.22515 7.42593 9.22122C7.40522 9.22502 7.42893 9.23294 7.53583 9.136C7.65132 9.03126 7.79316 8.87139 8.02643 8.60638L11.2479 4.94763L12.1654 5.7552Z"
          fill="currentColor"
        />
      ) : (
        <path
          d="M10.6074 4.40278L8.00975 6.99973L10.6074 9.59739L9.59736 10.6074L6.9997 8.00978L4.40274 10.6074L3.3927 9.59739L5.98966 6.99973L3.3927 4.40278L4.40274 3.39273L6.9997 5.98969L9.59736 3.39273L10.6074 4.40278Z"
          fill="currentColor"
          transform="translate(1.2 0.8)"
        />
      )}
    </svg>
  );
}

/** Bridge controls passed from the sidebar-browser plugin to the toolbar button. */
export interface BrowserChromeExtensionBridge {
  readonly status: ObservableSnapshot<ChromeExtensionStatusSnapshot | null>;
  readonly runGuidedSetup: () => Promise<ChromeExtensionSetupResult | undefined>;
  readonly draftUseInSession: (sessionId: BrowserBodyProps["sessionId"], url?: string) => boolean;
}

/** Browser body props assembled by the tab seat. */
export type BrowserBodyProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsStore<BrowserStore> &
  PropsLocale<"sidebarBrowser"> &
  InjectFace<
    BrowserInjected & {
      readonly collabStore?: SidebarBrowserCollabStore;
      readonly toggleFullscreen?: (element?: Element | null) => void;
      readonly chromeExtension?: BrowserChromeExtensionBridge;
      readonly viewportBridge?: BrowserViewportBridge;
    }
  >;

/** Render provider-neutral navigation state and optional controls. */
export function BrowserBody(props: BrowserBodyProps): ReactNode {
  const {
    mount,
    setAddressDraft,
    submitAddress,
    restore,
    goBack,
    goForward,
    reload,
    setSandbox,
    switchToStream,
    setAnnotate,
    takeover,
    handback,
    dismiss,
    selectOption,
    dismissSelectPopup,
    collabStore,
    toggleFullscreen,
    chromeExtension,
    viewportBridge,
    setViewport: applyViewport,
    useBrowserState,
    useStore,
    useTabInfo,
    sessionId,
    t,
  } = props;
  const { sidebar, panel, tab } = useTabInfo();
  useEffect(
    () =>
      tab.actions.bindCommands({
        refresh: () => {
          reload(tab.id);
        },
      }),
    [tab.actions, tab.id, reload],
  );
  const saved = useStore((state) => state.byTab[tab.id]);
  const initial = useRef(saved);
  const navParams = tab.navigation.params as
    | {
        readonly url?: string;
        readonly tabKey?: string;
        readonly collabTab?: boolean;
        readonly attachOnly?: boolean;
        readonly createdByAgent?: boolean;
      }
    | undefined;
  const attachOnlyParam = useRef(
    navParams?.attachOnly === true ||
      (navParams?.attachOnly !== false &&
        (saved?.attachOnly === true || isPopupTabKey(navParams?.tabKey ?? saved?.remoteTabKey))) ||
      (saved?.collabTab === true && navParams?.url === undefined),
  );
  const initialUrl = useRef(attachOnlyParam.current ? undefined : navParams?.url);
  const initialDisplayUrl = useRef(
    attachOnlyParam.current ? (navParams?.url ?? currentBrowserTarget(saved)?.url) : undefined,
  );
  const remoteTabKey = useRef(navParams?.tabKey ?? saved?.remoteTabKey);
  const isCollabParam = useRef(
    navParams?.collabTab !== undefined
      ? navParams.collabTab
      : saved?.collabTab === true || isCollabTabKey(navParams?.tabKey ?? saved?.remoteTabKey),
  );
  const createdByAgentParam = useRef(navParams?.createdByAgent ?? saved?.createdByAgent);
  const viewportId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const [mountEpoch, setMountEpoch] = useState(0);
  const [cookieImportOpen, setCookieImportOpen] = useState(false);
  const [cookieModalOffer, setCookieModalOffer] = useState<SidebarBrowserCookieOffer | null>(null);
  const [cookieModalView, setCookieModalView] = useState<"wizard" | "imported">("wizard");
  const [cookieRefreshVersion, setCookieRefreshVersion] = useState(0);
  const [chromeStatus, setChromeStatus] = useState<ChromeExtensionStatusSnapshot | null>(
    () => chromeExtension?.status.getSnapshot() ?? null,
  );
  const [chromeActionBusy, setChromeActionBusy] = useState(false);
  const [chromeNotified, setChromeNotified] = useState(false);
  const [viewportSettings, setViewportSettings] = useState<BrowserViewportSettingsSnapshot>(
    () => viewportBridge?.settings.getSnapshot() ?? EMPTY_VIEWPORT_SETTINGS,
  );
  useEffect(() => {
    if (chromeExtension === undefined) return;
    setChromeStatus(chromeExtension.status.getSnapshot());
    return chromeExtension.status.subscribe(() => {
      setChromeStatus(chromeExtension.status.getSnapshot());
    });
  }, [chromeExtension]);
  useEffect(() => {
    if (viewportBridge === undefined) return;
    setViewportSettings(viewportBridge.settings.getSnapshot());
    return viewportBridge.settings.subscribe(() => {
      setViewportSettings(viewportBridge.settings.getSnapshot());
    });
  }, [viewportBridge]);
  const savedViewportValue = useStore((state) => state.viewportByTab?.[tab.id]);
  const viewportOverrideSeqRef = useRef(0);
  const viewportConfirmedRef = useRef({ seq: 0, value: savedViewportValue });
  const viewportPendingRef = useRef<Array<{ seq: number; optimistic: string | undefined }>>([]);
  const viewportAppliedRef = useRef(savedViewportValue);
  const viewportMountedRef = useRef(true);
  const viewportUnmountRef = useRef<() => void>(() => {});
  viewportUnmountRef.current = () => {
    if (!viewportMountedRef.current) return;
    viewportMountedRef.current = false;
    viewportPendingRef.current = [];
    const confirmed = viewportConfirmedRef.current.value;
    if (viewportAppliedRef.current !== confirmed) {
      viewportAppliedRef.current = confirmed;
      props.actions.setViewport(tab.id, confirmed);
    }
  };
  useEffect(() => {
    viewportMountedRef.current = true;
    return () => {
      viewportUnmountRef.current();
    };
  }, []);
  const effectiveViewportValue = savedViewportValue ?? viewportSettings.defaultViewport;
  const viewportSelection = useMemo(
    () => decodeBrowserViewportSetting(effectiveViewportValue, viewportSettings.customViewports),
    [effectiveViewportValue, viewportSettings.customViewports],
  );
  const resolvedViewport = useMemo<BrowserResolvedViewport>(
    () => resolveBrowserViewportSelection(viewportSelection),
    [viewportSelection],
  );
  const viewportKey =
    resolvedViewport.kind === "adaptive"
      ? "adaptive"
      : `${String(resolvedViewport.width)}x${String(resolvedViewport.height)}`;
  const resolvedViewportRef = useRef(resolvedViewport);
  resolvedViewportRef.current = resolvedViewport;
  useEffect(() => {
    applyViewport?.(tab.id, resolvedViewportRef.current);
  }, [applyViewport, tab.id, viewportKey]);
  const currentViewportOverride = (): string | undefined => {
    let best = viewportConfirmedRef.current;
    for (const pending of viewportPendingRef.current) {
      if (pending.seq > best.seq) best = { seq: pending.seq, value: pending.optimistic };
    }
    return best.value;
  };
  const applyViewportOverride = (): void => {
    if (!viewportMountedRef.current) return;
    const value = currentViewportOverride();
    if (viewportAppliedRef.current === value) return;
    viewportAppliedRef.current = value;
    props.actions.setViewport(tab.id, value);
  };
  const chromeConnected = (chromeStatus?.instances.length ?? 0) > 0;
  const cookieImportBridge = getSidebarCookieImportBridge();
  const cookieImportAvailability = useCookieImportAvailability(
    cookieImportBridge,
    cookieRefreshVersion,
  );
  const state = useBrowserState(tab.id);
  const frame = state?.frame ?? EMPTY_FRAME;
  const restoreTarget =
    state === undefined
      ? attachOnlyParam.current
        ? undefined
        : currentBrowserTarget(initial.current)
      : state.restoreTarget;
  const target = frame.target ?? restoreTarget;
  const draft =
    state?.addressDraft ?? target?.url ?? initialDisplayUrl.current ?? initialUrl.current ?? "";

  useEffect(() => {
    if (collabStore === undefined) return;
    const effectiveKey = remoteTabKey.current ?? `${String(sessionId)}:${tab.id}`;
    return collabStore.bindTab(tab.id, String(sessionId), effectiveKey);
  }, [collabStore, sessionId, tab.id]);

  useLayoutEffect(() => {
    const hide = mount({
      tabId: tab.id,
      signal: tab.signal,
      viewportId,
      initial: initial.current,
      initialUrl: initialUrl.current,
      ...(remoteTabKey.current === undefined ? {} : { remoteTabKey: remoteTabKey.current }),
      ...(isCollabParam.current
        ? { collabTab: true }
        : navParams?.collabTab === false
          ? { collabTab: false }
          : {}),
      ...(createdByAgentParam.current === undefined
        ? {}
        : { createdByAgent: createdByAgentParam.current }),
      ...(attachOnlyParam.current ? { attachOnly: true } : {}),
      ...(initialDisplayUrl.current === undefined
        ? {}
        : { initialDisplayUrl: initialDisplayUrl.current }),
      viewport: resolvedViewportRef.current,
      openTab: (request) => {
        tab.actions.openTab("browser", {
          params: {
            ...(request.url === undefined ? {} : { url: request.url }),
            ...(request.tabKey === undefined ? {} : { tabKey: request.tabKey }),
            ...(request.collabTab === undefined ? {} : { collabTab: request.collabTab }),
            ...(request.attachOnly === undefined ? {} : { attachOnly: request.attachOnly }),
            ...(request.createdByAgent === undefined
              ? {}
              : { createdByAgent: request.createdByAgent }),
          },
          revealIfOpened: false,
        });
      },
      closeTab: () => {
        tab.actions.close();
      },
    });
    setMountEpoch((value) => value + 1);
    return hide;
  }, [mount, tab.id, tab.signal, tab.actions, viewportId, props.actions]);

  const unknown = frame.address === "unknown";
  const externalUrl = unknown ? undefined : (frame.externalUrl ?? target?.url);
  const sandboxed = frame.sandboxEnabled;
  const failure = state?.addressFailure;
  const error = frame.error;
  const isStreamCarrier = frame.carrierKind === undefined || frame.carrierKind === "stream";
  const scalePercent =
    isStreamCarrier && frame.streamScale !== undefined && frame.streamScale < 0.96
      ? Math.max(10, Math.round(frame.streamScale * 100))
      : undefined;
  const canOpenInCollabStream =
    frame.collabTab !== true && !isCollabParam.current && externalUrl !== undefined;
  const hostLockedViewport = frame.collabTab === true || isCollabParam.current;
  const hostViewport =
    frame.streamMetrics === undefined
      ? undefined
      : { width: frame.streamMetrics.sourceWidth, height: frame.streamMetrics.sourceHeight };
  const isFullscreen = sidebar.fullscreen;
  const canToggleFullscreen = toggleFullscreen !== undefined && panel.host !== "float";
  const fullscreenLabel = t(isFullscreen ? "fullscreen.exit" : "fullscreen.enter");
  const unavailable = frame.unavailable;
  const unavailableText =
    unavailable === undefined ? undefined : formatUnavailableNotice(t, unavailable);
  const showCenteredUnavailable =
    restoreTarget === undefined &&
    unavailableText !== undefined &&
    (target === undefined || frame.address !== "observed");
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    submitAddress(tab.id, draft);
  };
  const isAgentDriving = frame.agentControl?.mode === "agent_driving";
  const visibleSelectPopup = isAgentDriving ? undefined : frame.selectPopup;
  const annotating = frame.annotating === true;
  const annotateSupported = frame.annotateSupported === true;
  const canAnnotateUrl = target !== undefined && isAnnotatableBrowserUrl(target.url);
  const annotateDisabled =
    !annotateSupported || isAgentDriving || frame.loading || error !== undefined || !canAnnotateUrl;
  const annotateTooltip = !annotateSupported
    ? t("annotate.disabledUnsupported")
    : isAgentDriving
      ? t("annotate.disabledAgentDriving")
      : frame.loading
        ? t("annotate.disabledLoading")
        : error !== undefined || !canAnnotateUrl
          ? t("annotate.disabledNoPage")
          : annotating
            ? t("annotate.stop")
            : t("annotate.start");
  const handleKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape" && annotating) {
      event.preventDefault();
      event.stopPropagation();
      setAnnotate(tab.id, false);
      return;
    }
    if (event.key === "Escape" && visibleSelectPopup !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      dismissSelectPopup(tab.id, visibleSelectPopup.id);
      return;
    }
    if (event.key === "Escape" && isAgentDriving) {
      event.preventDefault();
      event.stopPropagation();
      takeover(tab.id, "manual_button");
    }
  };
  const handleOpenCollabStream = (): void => {
    if (externalUrl === undefined) return;
    const nextKey = buildCollabTabKey(
      String(sessionId),
      `${tab.id}-${String(Date.now().toString(36))}`,
    );
    tab.actions.openTab("browser", {
      params: { url: externalUrl, tabKey: nextKey, collabTab: true, createdByAgent: false },
      revealIfOpened: false,
    });
  };
  const handleOpenBatchImport = (initialView: "wizard" | "imported" = "wizard"): void => {
    setCookieModalOffer(null);
    setCookieModalView(initialView);
    setCookieImportOpen(true);
  };
  const handleOpenSingleOffer = (offer: SidebarBrowserCookieOffer): void => {
    setCookieModalOffer(offer);
    setCookieModalView("wizard");
    setCookieImportOpen(true);
  };
  const handleCookieChanged = (): void => {
    setCookieRefreshVersion((value) => value + 1);
  };
  const handleChromeToolbarAction = (): void => {
    if (chromeExtension === undefined || chromeActionBusy) return;
    if (chromeConnected) {
      const inserted = chromeExtension.draftUseInSession(sessionId, externalUrl);
      if (inserted) {
        setChromeNotified(true);
        window.setTimeout(() => setChromeNotified(false), 2000);
      }
      return;
    }
    setChromeActionBusy(true);
    void (async () => {
      try {
        await chromeExtension.runGuidedSetup();
      } finally {
        setChromeActionBusy(false);
      }
    })();
  };
  const chromeTooltip = !chromeConnected
    ? t("chromeBridge.connectTooltip")
    : chromeNotified
      ? t("chromeBridge.sentToAgent")
      : t("chromeBridge.useLocalTooltip");

  return (
    <div className={css.root} onKeyDownCapture={handleKeyDownCapture}>
      <form className={css.toolbar} onSubmit={submit}>
        <button
          type="button"
          className={css.tool}
          aria-label={t("back")}
          title={t("back")}
          disabled={!frame.canGoBack}
          onClick={() => {
            goBack(tab.id);
          }}
        >
          <IconChevronLeftOutlineRegular />
        </button>
        <button
          type="button"
          className={css.tool}
          aria-label={t("forward")}
          title={t("forward")}
          disabled={!frame.canGoForward}
          onClick={() => {
            goForward(tab.id);
          }}
        >
          <IconChevronRightOutlineRegular />
        </button>
        <Tooltip
          label={t("reload")}
          shortcutKeys={tab.refreshShortcut?.keys}
          side="bottom"
          delayMs={500}
        >
          <button
            type="button"
            className={css.tool}
            aria-label={t("reload")}
            aria-keyshortcuts={tab.refreshShortcut?.aria}
            disabled={(target === undefined && unavailable === undefined) || mountEpoch === 0}
            onClick={() => {
              reload(tab.id);
            }}
          >
            <IconRefreshOutlineRegular />
          </button>
        </Tooltip>
        {viewportBridge !== undefined && (
          <BrowserViewportPicker
            t={t}
            value={effectiveViewportValue}
            defaultViewport={viewportSettings.defaultViewport}
            customViewports={viewportSettings.customViewports}
            hostLocked={hostLockedViewport}
            hostViewport={hostViewport}
            onSelect={(value) => {
              const seq = (viewportOverrideSeqRef.current += 1);
              viewportConfirmedRef.current = { seq, value };
              applyViewportOverride();
            }}
            onSetDefault={async (value) => {
              const seq = (viewportOverrideSeqRef.current += 1);
              const optimistic = currentViewportOverride();
              viewportPendingRef.current.push({ seq, optimistic });
              applyViewportOverride();
              const accepted = await viewportBridge.setDefaultViewport(value);
              viewportPendingRef.current = viewportPendingRef.current.filter(
                (pending) => pending.seq !== seq,
              );
              if (accepted && seq > viewportConfirmedRef.current.seq) {
                viewportConfirmedRef.current = { seq, value: undefined };
              }
              applyViewportOverride();
              return accepted;
            }}
            onSaveTemplate={async (template) => {
              const seq = (viewportOverrideSeqRef.current += 1);
              const requested = encodeBrowserViewportSelection({
                kind: "custom",
                id: template.id,
                name: template.name,
                width: template.width,
                height: template.height,
              });
              viewportPendingRef.current.push({ seq, optimistic: requested });
              applyViewportOverride();
              const accepted = await viewportBridge.saveCustomViewport(template);
              viewportPendingRef.current = viewportPendingRef.current.filter(
                (pending) => pending.seq !== seq,
              );
              if (accepted && seq > viewportConfirmedRef.current.seq) {
                viewportConfirmedRef.current = { seq, value: requested };
              }
              applyViewportOverride();
              return accepted;
            }}
            onDeleteTemplate={async (id) => await viewportBridge.deleteCustomViewport(id)}
          />
        )}
        <div className={css.addressBox}>
          <input
            className={[css.address, unknown ? css.addressUnknown : ""].join(" ")}
            value={draft}
            aria-label={t("address.placeholder")}
            placeholder={t("address.placeholder")}
            spellCheck={false}
            onChange={(event) => {
              setAddressDraft(tab.id, event.currentTarget.value);
            }}
          />
          {unknown && <span className={css.addressChanged}>{t("address.changed")}</span>}
          {scalePercent !== undefined && !unknown && (
            <Tooltip
              label={t("collab.scaleTooltip", { percent: String(scalePercent) })}
              side="bottom"
            >
              <span
                className={css.addressScaleBadge}
                aria-label={t("collab.scaleTooltip", { percent: String(scalePercent) })}
              >
                {`${String(scalePercent)}%`}
              </span>
            </Tooltip>
          )}
          <AddressBarSignInChip
            bridge={cookieImportBridge}
            url={externalUrl}
            unknown={unknown}
            refreshVersion={cookieRefreshVersion}
            onOpenOffer={handleOpenSingleOffer}
            t={t}
          />
          <button
            type="submit"
            className={[css.tool, css.addressGo].join(" ")}
            aria-label={t("go")}
            title={t("go")}
          >
            <IconLinkOutlineRegular />
          </button>
        </div>
        <Tooltip label={annotateTooltip} side="bottom" delayMs={350}>
          <span className={css.toolTriggerWrap}>
            <button
              type="button"
              className={[css.tool, annotating ? css.toolActive : ""].join(" ")}
              aria-label={annotateTooltip}
              aria-pressed={annotating}
              data-browser-annotate-toggle=""
              disabled={annotateDisabled}
              onClick={() => {
                setAnnotate(tab.id, !annotating);
              }}
            >
              <UiIcon icon={SelectionIcon} size={14} strokeWidth={1.65} aria-hidden="true" />
            </button>
          </span>
        </Tooltip>
        <button
          type="button"
          className={css.tool}
          aria-label={t("external")}
          title={t("external")}
          disabled={externalUrl === undefined}
          onClick={
            externalUrl === undefined
              ? undefined
              : () => {
                  window.open(externalUrl, "_blank", "noopener,noreferrer");
                }
          }
        >
          <IconRightUpOutlineRegular size={14} />
        </button>
        {chromeExtension !== undefined && (
          <Tooltip label={chromeTooltip} side="bottom" delayMs={350}>
            <button
              type="button"
              className={[css.tool, chromeConnected ? css.toolActive : ""].join(" ")}
              aria-label={chromeTooltip}
              aria-pressed={chromeConnected}
              disabled={chromeActionBusy}
              onClick={handleChromeToolbarAction}
            >
              <UiIcon icon={GlobalIcon} size={14} strokeWidth={1.65} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
        {canOpenInCollabStream && (
          <Tooltip label={t("collab.openCollabStream")} side="bottom" delayMs={500}>
            <button
              type="button"
              className={css.tool}
              aria-label={t("collab.openCollabStream")}
              onClick={handleOpenCollabStream}
            >
              <IconSparkleRegular size={14} />
            </button>
          </Tooltip>
        )}
        {cookieImportAvailability.visible && (
          <Tooltip
            label={t(
              cookieImportAvailability.hasUsableSource
                ? "cookieImport.action"
                : "cookieImport.title.imported",
            )}
            side="bottom"
            delayMs={500}
          >
            <button
              type="button"
              className={css.tool}
              aria-label={t(
                cookieImportAvailability.hasUsableSource
                  ? "cookieImport.action"
                  : "cookieImport.title.imported",
              )}
              onClick={() => {
                handleOpenBatchImport(
                  cookieImportAvailability.hasUsableSource ? "wizard" : "imported",
                );
              }}
            >
              <UiIcon icon={KeyIcon} size={14} strokeWidth={1.7} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
        {sandboxed !== undefined && (
          <button
            type="button"
            className={[css.tool, sandboxed ? "" : css.sandboxOff].join(" ")}
            aria-label={t(sandboxed ? "sandbox.disable" : "sandbox.enable")}
            title={t(sandboxed ? "sandbox.disable" : "sandbox.enable")}
            aria-pressed={!sandboxed}
            onClick={() => {
              setSandbox(tab.id, !sandboxed);
            }}
          >
            <SandboxPolicyIcon sandboxed={sandboxed} />
          </button>
        )}
        {canToggleFullscreen && (
          <Tooltip label={fullscreenLabel} side="bottom" delayMs={500}>
            <button
              type="button"
              className={css.tool}
              aria-label={fullscreenLabel}
              aria-pressed={isFullscreen}
              data-browser-fullscreen={isFullscreen ? "true" : "false"}
              onClick={(event) => {
                toggleFullscreen(event.currentTarget);
              }}
            >
              <UiIcon
                icon={isFullscreen ? MinimizeIcon : MaximizeIcon}
                size={14}
                strokeWidth={1.7}
                aria-hidden="true"
              />
            </button>
          </Tooltip>
        )}
      </form>
      {annotating && (
        <div className={css.annotateBar} role="status" data-browser-annotate-bar="">
          <span className={css.annotateBarText}>
            <UiIcon
              icon={SelectionIcon}
              size={13}
              strokeWidth={1.65}
              className={css.annotateBarIcon}
              aria-hidden="true"
            />
            <span className={css.annotateBarLabel}>{t("annotate.hint")}</span>
          </span>
          <button
            type="button"
            className={css.annotateDone}
            onClick={() => {
              setAnnotate(tab.id, false);
            }}
          >
            {t("annotate.done")}
          </button>
        </div>
      )}
      {!isStreamCarrier && (
        <BrowserDegradedControlBar
          control={frame.agentControl}
          onTakeover={() => {
            takeover(tab.id, "manual_button");
          }}
          onHandback={() => {
            handback(tab.id);
          }}
          onDismiss={() => {
            dismiss(tab.id);
          }}
          t={t}
        />
      )}
      {sandboxed === false && (
        <div className={css.sandboxWarning} role="status">
          {t("sandbox.warning")}
        </div>
      )}
      {frame.portForward !== undefined && (
        <div className={css.forwardNotice} role="status">
          <span className={css.forwardText}>
            {frame.portForward.scope === "local"
              ? t("forward.local", {
                  remotePort: String(frame.portForward.remotePort),
                })
              : frame.portForward.hostName !== undefined
                ? frame.portForward.remapped
                  ? t("forward.remoteRemapped", {
                      host: frame.portForward.hostName,
                      remotePort: String(frame.portForward.remotePort),
                      localPort: String(frame.portForward.localPort),
                    })
                  : t("forward.remoteActive", {
                      host: frame.portForward.hostName,
                      localPort: String(frame.portForward.localPort),
                    })
                : frame.portForward.remapped
                  ? t("forward.remapped", {
                      remotePort: String(frame.portForward.remotePort),
                      localPort: String(frame.portForward.localPort),
                    })
                  : t("forward.active", {
                      localPort: String(frame.portForward.localPort),
                    })}
          </span>
          {frame.portForward.canSwitchToStream !== false && (
            <button
              type="button"
              className={css.forwardSwitch}
              onClick={() => {
                switchToStream(tab.id);
              }}
            >
              {t("forward.switchToStream")}
            </button>
          )}
        </div>
      )}
      {frame.portForward === undefined && frame.remoteHost !== undefined && (
        <div className={css.remoteHostNotice} role="status">
          <StateDot
            state={unavailable === undefined ? "done" : unavailable.retriable ? "warning" : "error"}
            size={8}
            className={css.remoteHostDot}
          />
          <span className={css.remoteHostText}>
            {t(unavailable === undefined ? "remoteHost.running" : "remoteHost.target", {
              host: frame.remoteHost.hostName,
            })}
          </span>
        </div>
      )}
      {unavailableText !== undefined && !showCenteredUnavailable && (
        <div className={css.unavailableBanner} role="alert">
          <span className={css.unavailableText}>{unavailableText}</span>
          <button
            type="button"
            className={css.unavailableRetry}
            disabled={mountEpoch === 0}
            onClick={() => {
              reload(tab.id);
            }}
          >
            {t("remoteHost.retry")}
          </button>
        </div>
      )}
      {error !== undefined && unavailable === undefined && (
        <div className={css.failure} role="status">
          {error.disconnected === true
            ? t("load.disconnected")
            : error.description === undefined
              ? t("load.failed")
              : error.code === undefined
                ? t("load.failed.reason", { description: error.description })
                : t("load.failed.detail", {
                    code: String(error.code),
                    description: error.description,
                  })}
        </div>
      )}
      {failure !== undefined && (
        <div className={css.failure} role="alert">
          {t(`error.${failure}`)}
        </div>
      )}
      <div ref={contentRef} className={css.content} aria-busy={frame.loading}>
        <div id={viewportId} className={css.viewport} aria-label={t("type.label")} />
        {isStreamCarrier && (
          <BrowserAgentOverlay
            control={frame.agentControl}
            streamMetrics={frame.streamMetrics}
            onTakeover={() => {
              takeover(tab.id, "manual_button");
            }}
            onHandback={() => {
              handback(tab.id);
            }}
            onDismiss={() => {
              dismiss(tab.id);
            }}
            t={t}
          />
        )}
        {isStreamCarrier && visibleSelectPopup !== undefined && (
          <BrowserSelectOverlay
            popup={visibleSelectPopup}
            streamMetrics={frame.streamMetrics}
            containerRef={contentRef}
            onSelect={(popupId, optionIndex) => {
              selectOption(tab.id, popupId, optionIndex);
            }}
            onDismiss={(popupId) => {
              dismissSelectPopup(tab.id, popupId);
            }}
            t={t}
          />
        )}
        {restoreTarget !== undefined && (
          <section className={css.restore} aria-label={t("restore.previous")}>
            <p className={css.restoreLabel}>{t("restore.previous")}</p>
            <p className={css.restoreTitle}>{restoreTarget.title}</p>
            <p className={css.restoreUrl}>{restoreTarget.url}</p>
            <Button
              variant="primary"
              size="sm"
              disabled={mountEpoch === 0}
              onClick={() => {
                restore(tab.id);
              }}
            >
              {t("restore.action")}
            </Button>
          </section>
        )}
        {showCenteredUnavailable && (
          <section className={css.unavailableState} role="alert">
            <p className={css.unavailableStateText}>{unavailableText}</p>
            <Button
              variant="outline"
              size="sm"
              disabled={mountEpoch === 0}
              onClick={() => {
                reload(tab.id);
              }}
            >
              {t("remoteHost.retry")}
            </Button>
          </section>
        )}
        {restoreTarget === undefined &&
          error === undefined &&
          unavailable === undefined &&
          (attachOnlyParam.current
            ? frame.loading &&
              target === undefined &&
              frame.agentControl?.mode !== "agent_driving" &&
              frame.agentControl?.mode !== "awaiting_user" &&
              frame.agentControl?.mode !== "user_control"
            : target === undefined || frame.loading) && (
            <div className={css.placeholder}>
              <div className={css.start}>
                {target === undefined && !attachOnlyParam.current ? (
                  <>
                    <UiIcon
                      icon={GlobalIcon}
                      size={28}
                      strokeWidth={1.5}
                      className={css.startHeroIcon}
                      aria-hidden="true"
                    />
                    <div className={css.startHeroText}>
                      <h3 className={css.startTitle}>{t("start.title")}</h3>
                      <p className={css.startHint}>{t("start.hint")}</p>
                    </div>
                  </>
                ) : (
                  <p className={css.startText}>{t("loading")}</p>
                )}
                {target === undefined &&
                  !attachOnlyParam.current &&
                  cookieImportBridge !== undefined && (
                    <BrowserEmptySignInOffer
                      bridge={cookieImportBridge}
                      refreshVersion={cookieRefreshVersion}
                      onOpenModal={handleOpenBatchImport}
                      t={t}
                    />
                  )}
              </div>
            </div>
          )}
      </div>
      {unknown && <p className={css.limit}>{t("address.unknown")}</p>}
      {cookieImportBridge !== undefined && (
        <CookieImportModal
          open={cookieImportOpen}
          onClose={() => {
            setCookieImportOpen(false);
          }}
          bridge={cookieImportBridge}
          currentUrl={externalUrl}
          initialOffer={cookieModalOffer}
          initialView={cookieModalView}
          onImported={(importedSites) => {
            if (extractSiteFromUrl(externalUrl, importedSites) !== undefined) {
              reload(tab.id);
            }
          }}
          onChanged={handleCookieChanged}
          t={t}
        />
      )}
    </div>
  );
}
