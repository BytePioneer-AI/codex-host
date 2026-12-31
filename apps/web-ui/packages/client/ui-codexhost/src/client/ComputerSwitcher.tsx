import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AddIcon, ChevronsUpDownIcon } from "@solar-icons/react/linear";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { CodexhostRelayV2Global } from "@deepseek-ai/dsh-client-store";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Menu,
  OsPlatformIcon,
  TextShimmer,
  Toast,
  Tooltip,
  type MenuEntry,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { remotePeersApi } from "./api.ts";
import { DotGridLoader } from "./DotGridLoader.tsx";
import { detectFallbackHostPlatform } from "./RemoteHostIcon.tsx";
import {
  REMOTE_PEERS_SERVER_CHANGED_EVENT,
  REMOTE_PEERS_UPDATED_EVENT,
} from "./remote-peers-events.ts";
import type {
  RemotePeerListResultWithSsh,
  RemotePeerSummaryWithSsh,
} from "./ssh-peer-contracts.ts";
import css from "./ComputerSwitcher.module.css";

interface MobileHostSwitcherBridge {
  openHostSwitcher?: () => void;
  getCurrentHostName?: () => string;
  registerMounted?: () => void;
}

interface DesktopHostSwitchState {
  readonly isRemote: boolean;
  readonly homeName?: string | null;
  readonly homePlatform?: string | null;
  readonly homeOrigin?: string | null;
  readonly homeNodeId?: string | null;
}

interface DesktopHostSwitcherBridge {
  getState?: () => Promise<DesktopHostSwitchState>;
  navigate?: (
    url: string,
    homeMeta?: {
      readonly homeName?: string;
      readonly homePlatform?: string;
      readonly homeNodeId?: string;
    },
  ) => Promise<void>;
  returnHome?: () => Promise<void>;
}

declare global {
  interface Window {
    __codexhostMobileHostSwitcher?: MobileHostSwitcherBridge;
    __codexhostAndroidHostSwitcher?: MobileHostSwitcherBridge;
    __codexhostDesktopHostSwitcher?: DesktopHostSwitcherBridge;
    __CODEXHOST_RELAY_V2__?: CodexhostRelayV2Global;
  }
}

export const COMPUTER_SWITCHER_PEERS_INITIAL_DELAY_MS = 1_200;
export const HOST_SWITCH_FAILED_EVENT = "codexhost:host-switch-failed";
export const HOST_SWITCH_INDICATOR_DELAY_MS = 150;
export const HOST_SWITCH_SLOW_LABEL_MS = 1500;
export const HOST_SWITCH_TIMEOUT_MS = 15_000;

export interface HostSwitchFailedEventDetail {
  readonly reason?: string;
}

export interface ComputerSwitcherFace {
  connection: Pick<ConnectionHandle, "state">;
  openConnectDevices: () => void;
  navigateToUrl?: (url: string) => void;
}

interface BrowserReturnTarget {
  readonly origin: string;
  readonly name?: string;
  readonly platform?: string;
}

const RETURN_TARGET_STORAGE_KEY = "codexhost.computerSwitcher.returnTarget.v1";

function readBrowserReturnTarget(): BrowserReturnTarget | null {
  try {
    const raw = window.sessionStorage.getItem(RETURN_TARGET_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.origin !== "string" || record.origin.trim() === "") return null;
    const url = new URL(record.origin);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.origin === window.location.origin
    ) {
      return null;
    }
    const name =
      typeof record.name === "string" && record.name.trim() !== ""
        ? record.name.trim().slice(0, 120)
        : undefined;
    const platform =
      typeof record.platform === "string" && record.platform.trim() !== ""
        ? record.platform.trim().slice(0, 64)
        : undefined;
    return {
      origin: url.origin,
      ...(name !== undefined ? { name } : {}),
      ...(platform !== undefined ? { platform } : {}),
    };
  } catch {
    return null;
  }
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function normalizeRelayUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, "").toLowerCase();
}

function formatSwitchErrorDetail(error: unknown): string {
  if (error instanceof Error) return error.message.trim();
  if (typeof error === "string") return error.trim();
  return "";
}

function appendReturnFragment(
  targetUrl: string,
  meta: { readonly origin: string; readonly name?: string; readonly platform?: string },
): string {
  try {
    const parsed = new URL(targetUrl);
    if (!parsed.hash.startsWith("#token=")) return targetUrl;
    if (parsed.origin === meta.origin) return targetUrl;
    const params = new URLSearchParams(parsed.hash.slice(1));
    params.set("return", meta.origin);
    if (meta.name) params.set("returnName", meta.name.slice(0, 120));
    if (meta.platform) params.set("returnPlatform", meta.platform.slice(0, 64));
    parsed.hash = params.toString();
    return parsed.href;
  } catch {
    return targetUrl;
  }
}

function formatPeerSubtitle(
  peer: RemotePeerSummaryWithSsh,
  canUseLocalSshTunnel: boolean,
  t: PropsLocale<"codexhostImport">["t"],
): { readonly subtitle: string; readonly disabled: boolean } {
  if (peer.state === "connecting") {
    return { subtitle: t("computerSwitcher.connecting"), disabled: true };
  }
  if (peer.state === "auth-error") {
    return { subtitle: t("computerSwitcher.authError"), disabled: true };
  }
  if (peer.state !== "connected") {
    return { subtitle: t("computerSwitcher.offline"), disabled: true };
  }
  const sshWithoutExternal = peer.transportKind === "ssh" && (peer.shareOrigins?.length ?? 0) === 0;
  if (sshWithoutExternal && !canUseLocalSshTunnel) {
    return { subtitle: t("computerSwitcher.requiresRemoteAccess"), disabled: true };
  }
  return { subtitle: t("computerSwitcher.online"), disabled: false };
}

function peerMatchesOrigin(peer: RemotePeerSummaryWithSsh, origin: string | null): boolean {
  if (origin === null) return false;
  if (normalizeOrigin(peer.origin) === origin) return true;
  return (peer.shareOrigins ?? []).some((entry) => normalizeOrigin(entry.origin) === origin);
}

interface SwitchAction {
  readonly kind: "current" | "return-home" | "browser-return" | "peer" | "relay-saved";
  readonly name?: string;
  readonly platform?: string | null;
  readonly peer?: RemotePeerSummaryWithSsh;
  readonly origin?: string;
  readonly hostId?: string;
  readonly relayUrl?: string;
}

interface PendingSwitchTarget {
  readonly key: string;
  readonly name: string;
  readonly platform?: string | null;
  readonly phase: "resolving" | "navigating";
}

function stopBrowserNavigation(): void {
  try {
    window.stop();
  } catch {
    // Ignore environments where window.stop is unavailable.
  }
}

export function ComputerSwitcher({
  wide,
  connection,
  openConnectDevices,
  navigateToUrl,
  t,
}: PropsRuntime<"sidebar.footer.action"> & PropsLocale<"codexhostImport"> & ComputerSwitcherFace) {
  const mobileBridge =
    window.__codexhostMobileHostSwitcher ?? window.__codexhostAndroidHostSwitcher;
  const desktopBridge = window.__codexhostDesktopHostSwitcher;
  const relayBridge = window.__CODEXHOST_RELAY_V2__;

  const connected =
    useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot) === "connected";

  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<PendingSwitchTarget | null>(null);
  const [showSlowIndicator, setShowSlowIndicator] = useState(false);
  const [showConnectingHint, setShowConnectingHint] = useState(false);
  const [peerList, setPeerList] = useState<RemotePeerListResultWithSsh | null>(null);
  const [desktopState, setDesktopState] = useState<DesktopHostSwitchState | null>(null);
  const [returnTarget] = useState<BrowserReturnTarget | null>(() => readBrowserReturnTarget());
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  const fetchGenerationRef = useRef(0);
  const attemptIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const pendingTargetRef = useRef<PendingSwitchTarget | null>(null);
  const indicatorTimerRef = useRef<number | null>(null);
  const slowHintTimerRef = useRef<number | null>(null);
  const timeoutTimerRef = useRef<number | null>(null);

  const showError = useCallback((text: string) => {
    setToast((prev) => ({ seq: (prev?.seq ?? 0) + 1, text }));
  }, []);

  const clearTimers = useCallback(() => {
    if (indicatorTimerRef.current !== null) {
      window.clearTimeout(indicatorTimerRef.current);
      indicatorTimerRef.current = null;
    }
    if (slowHintTimerRef.current !== null) {
      window.clearTimeout(slowHintTimerRef.current);
      slowHintTimerRef.current = null;
    }
    if (timeoutTimerRef.current !== null) {
      window.clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
  }, []);

  const resetPendingSwitch = useCallback(
    (options?: { readonly abort?: boolean; readonly stopNavigation?: boolean }) => {
      attemptIdRef.current += 1;
      if (options?.abort !== false) {
        abortControllerRef.current?.abort();
      }
      abortControllerRef.current = null;
      if (options?.stopNavigation) {
        stopBrowserNavigation();
      }
      clearTimers();
      pendingTargetRef.current = null;
      setPendingTarget(null);
      setShowSlowIndicator(false);
      setShowConnectingHint(false);
    },
    [clearTimers],
  );

  const beginSwitch = useCallback(
    (
      target: Omit<PendingSwitchTarget, "phase">,
      initialPhase: PendingSwitchTarget["phase"],
    ): { readonly attemptId: number; readonly signal: AbortSignal } => {
      const previous = pendingTargetRef.current;
      abortControllerRef.current?.abort();
      if (previous?.phase === "navigating") {
        stopBrowserNavigation();
      }
      clearTimers();

      const attemptId = ++attemptIdRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const nextTarget: PendingSwitchTarget = {
        ...target,
        phase: initialPhase,
      };
      pendingTargetRef.current = nextTarget;
      setPendingTarget(nextTarget);
      setShowSlowIndicator(false);
      setShowConnectingHint(false);

      indicatorTimerRef.current = window.setTimeout(() => {
        indicatorTimerRef.current = null;
        if (attemptIdRef.current !== attemptId) return;
        setShowSlowIndicator(true);
      }, HOST_SWITCH_INDICATOR_DELAY_MS);

      slowHintTimerRef.current = window.setTimeout(() => {
        slowHintTimerRef.current = null;
        if (attemptIdRef.current === attemptId) {
          setShowConnectingHint(true);
        }
      }, HOST_SWITCH_SLOW_LABEL_MS);

      timeoutTimerRef.current = window.setTimeout(() => {
        timeoutTimerRef.current = null;
        if (attemptIdRef.current !== attemptId) return;
        const wasNavigating = pendingTargetRef.current?.phase === "navigating";
        resetPendingSwitch({ abort: true, stopNavigation: wasNavigating });
        showError(t("computerSwitcher.switchTimedOut", { name: target.name }));
      }, HOST_SWITCH_TIMEOUT_MS);

      return { attemptId, signal: controller.signal };
    },
    [clearTimers, resetPendingSwitch, showError, t],
  );

  const markNavigating = useCallback((attemptId: number): boolean => {
    if (attemptIdRef.current !== attemptId || pendingTargetRef.current === null) {
      return false;
    }
    const updated: PendingSwitchTarget = {
      ...pendingTargetRef.current,
      phase: "navigating",
    };
    pendingTargetRef.current = updated;
    setPendingTarget(updated);
    return true;
  }, []);

  useEffect(() => {
    if (showSlowIndicator) {
      document.documentElement.setAttribute("data-host-switching", "true");
    } else {
      document.documentElement.removeAttribute("data-host-switching");
    }
    return () => {
      document.documentElement.removeAttribute("data-host-switching");
    };
  }, [showSlowIndicator]);

  useEffect(() => {
    const onHostSwitchFailed = (event: Event): void => {
      if (pendingTargetRef.current === null) return;
      const detail =
        event instanceof CustomEvent && event.detail && typeof event.detail === "object"
          ? (event.detail as HostSwitchFailedEventDetail)
          : undefined;
      const reason = typeof detail?.reason === "string" ? detail.reason.trim() : "";
      resetPendingSwitch({ abort: true, stopNavigation: false });
      showError(
        reason
          ? t("computerSwitcher.switchFailedDetail", { detail: reason })
          : t("computerSwitcher.switchFailed"),
      );
    };

    const onPageHide = (): void => {
      document.documentElement.removeAttribute("data-host-switching");
      if (pendingTargetRef.current !== null) {
        resetPendingSwitch({ abort: false, stopNavigation: false });
      }
    };

    window.addEventListener(HOST_SWITCH_FAILED_EVENT, onHostSwitchFailed);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener(HOST_SWITCH_FAILED_EVENT, onHostSwitchFailed);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [resetPendingSwitch, showError, t]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      clearTimers();
      document.documentElement.removeAttribute("data-host-switching");
    };
  }, [clearTimers]);

  useEffect(() => {
    mobileBridge?.registerMounted?.();
  }, [mobileBridge]);

  useEffect(() => {
    if (desktopBridge?.getState === undefined) return;
    let active = true;
    void desktopBridge
      .getState()
      .then((state) => {
        if (active && state && typeof state === "object") {
          setDesktopState(state);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [desktopBridge]);

  const initialPeersTimerRef = useRef<number | null>(null);

  const cancelInitialPeersTimer = useCallback(() => {
    if (initialPeersTimerRef.current !== null) {
      window.clearTimeout(initialPeersTimerRef.current);
      initialPeersTimerRef.current = null;
    }
  }, []);

  const refreshPeers = useCallback(() => {
    cancelInitialPeersTimer();
    const generation = ++fetchGenerationRef.current;
    void remotePeersApi
      .list()
      .then((result) => {
        if (fetchGenerationRef.current === generation) {
          setPeerList(result);
        }
      })
      .catch(() => undefined);
  }, [cancelInitialPeersTimer]);

  useEffect(() => {
    if (!connected) return;
    initialPeersTimerRef.current = window.setTimeout(() => {
      initialPeersTimerRef.current = null;
      refreshPeers();
    }, COMPUTER_SWITCHER_PEERS_INITIAL_DELAY_MS);
    const onChanged = (): void => refreshPeers();
    window.addEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onChanged);
    window.addEventListener(REMOTE_PEERS_UPDATED_EVENT, onChanged);
    return () => {
      cancelInitialPeersTimer();
      window.removeEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onChanged);
      window.removeEventListener(REMOTE_PEERS_UPDATED_EVENT, onChanged);
    };
  }, [cancelInitialPeersTimer, connected, refreshPeers]);

  const isDesktopRemoteLocked = desktopBridge !== undefined && desktopBridge.navigate === undefined;

  const isRemoteContext = Boolean(
    desktopState?.isRemote ||
    relayBridge !== undefined ||
    (returnTarget !== null && desktopBridge === undefined),
  );

  const currentName =
    peerList?.localHostname?.trim() ||
    mobileBridge?.getCurrentHostName?.()?.trim() ||
    relayBridge?.getCurrentHostName?.()?.trim() ||
    t("computerSwitcher.thisComputer");

  const currentPlatform =
    peerList?.localPlatform ?? (isRemoteContext ? undefined : detectFallbackHostPlatform());

  const canUseLocalSshTunnel = peerList?.localClient === true;

  const pendingKey = pendingTarget?.key ?? null;
  const pendingMenuSubtitle = t(
    showConnectingHint ? "computerSwitcher.connecting" : "computerSwitcher.switching",
  );

  const { items, actionsById } = useMemo(() => {
    const entries: MenuEntry[] = [
      {
        type: "label",
        id: "heading-computers",
        text: t("computerSwitcher.heading"),
      },
    ];
    const actions = new Map<string, SwitchAction>();

    const renderOptionLabel = (
      platform: string | null | undefined,
      name: string,
      subtitle: string,
    ) => (
      <span className={css.optionRow}>
        <span className={css.optionBadge} aria-hidden="true">
          <OsPlatformIcon platform={platform} size={15} />
        </span>
        <span className={css.optionText}>
          <span className={css.optionName}>{name}</span>
          <span className={css.optionMeta}>{subtitle}</span>
        </span>
      </span>
    );

    const renderPendingValue = (itemId: string) =>
      pendingKey === itemId ? (
        <span className={css.optionSpinner} aria-hidden="true">
          <DotGridLoader className={css.optionDotGrid} />
        </span>
      ) : undefined;

    entries.push({
      id: "current",
      role: "menuitemradio",
      label: renderOptionLabel(
        currentPlatform,
        currentName,
        t(isRemoteContext ? "computerSwitcher.current" : "computerSwitcher.thisComputer"),
      ),
    });
    actions.set("current", { kind: "current" });

    const homeOrigin = desktopState?.isRemote
      ? normalizeOrigin(desktopState.homeOrigin)
      : (returnTarget?.origin ?? null);

    if (desktopState?.isRemote && desktopBridge?.returnHome !== undefined) {
      const homeLabel = desktopState.homeName?.trim() || t("computerSwitcher.thisComputer");
      const isPending = pendingKey === "home";
      entries.push({
        id: "home",
        role: "menuitemradio",
        value: renderPendingValue("home"),
        label: renderOptionLabel(
          desktopState.homePlatform,
          homeLabel,
          isPending ? pendingMenuSubtitle : t("computerSwitcher.thisComputer"),
        ),
      });
      actions.set("home", {
        kind: "return-home",
        name: homeLabel,
        platform: desktopState.homePlatform,
      });
    } else if (returnTarget !== null && desktopBridge === undefined) {
      const returnLabel = returnTarget.name || t("computerSwitcher.thisComputer");
      const isPending = pendingKey === "browser-return";
      entries.push({
        id: "browser-return",
        role: "menuitemradio",
        value: renderPendingValue("browser-return"),
        label: renderOptionLabel(
          returnTarget.platform,
          returnLabel,
          isPending ? pendingMenuSubtitle : t("computerSwitcher.thisComputer"),
        ),
      });
      actions.set("browser-return", {
        kind: "browser-return",
        name: returnLabel,
        platform: returnTarget.platform,
        origin: returnTarget.origin,
      });
    }

    const activeRelayHostId =
      relayBridge?.hostId?.trim() || relayBridge?.getState?.()?.hostId?.trim() || "";
    const seenRelayKeys = new Set<string>();
    const enabledPeers = isDesktopRemoteLocked
      ? []
      : (peerList?.peers ?? []).filter((peer) => peer.enabled);

    const homeNodeId =
      desktopState?.isRemote && desktopBridge?.returnHome ? desktopState.homeNodeId : undefined;
    for (const peer of enabledPeers) {
      // A reverse SSH peer can reach home through a different loopback port.
      const isHome =
        homeNodeId && peer.nodeId
          ? peer.nodeId === homeNodeId
          : peerMatchesOrigin(peer, homeOrigin);
      if (isHome) continue;
      if (peer.relayV2) {
        if (activeRelayHostId && peer.relayV2.hostId === activeRelayHostId) continue;
        seenRelayKeys.add(`${peer.relayV2.hostId}@${normalizeRelayUrl(peer.relayV2.relayUrl)}`);
      }
      const { subtitle, disabled } = formatPeerSubtitle(peer, canUseLocalSshTunnel, t);
      const itemId = `peer:${peer.peerId}`;
      const isPending = pendingKey === itemId;
      entries.push({
        id: itemId,
        role: "menuitemradio",
        disabled: isPending ? false : disabled,
        value: renderPendingValue(itemId),
        label: renderOptionLabel(
          peer.platform,
          peer.name,
          isPending ? pendingMenuSubtitle : subtitle,
        ),
      });
      actions.set(itemId, {
        kind: "peer",
        name: peer.name,
        platform: peer.platform,
        peer,
      });
    }

    const savedRelayHosts = relayBridge?.listSavedHosts?.() ?? [];
    for (const saved of savedRelayHosts) {
      if (saved.active) continue;
      if (activeRelayHostId && saved.hostId === activeRelayHostId) continue;
      const key = `${saved.hostId}@${normalizeRelayUrl(saved.relayUrl)}`;
      if (seenRelayKeys.has(key)) continue;
      seenRelayKeys.add(key);
      const itemId = `relay:${saved.hostId}:${saved.relayUrl}`;
      const isPending = pendingKey === itemId;
      entries.push({
        id: itemId,
        role: "menuitemradio",
        value: renderPendingValue(itemId),
        label: renderOptionLabel(
          saved.platform,
          saved.name,
          isPending ? pendingMenuSubtitle : t("computerSwitcher.relaySaved"),
        ),
      });
      actions.set(itemId, {
        kind: "relay-saved",
        name: saved.name,
        platform: saved.platform,
        hostId: saved.hostId,
        relayUrl: saved.relayUrl,
      });
    }

    return { items: entries, actionsById: actions };
  }, [
    canUseLocalSshTunnel,
    currentName,
    currentPlatform,
    desktopBridge,
    desktopState,
    isDesktopRemoteLocked,
    isRemoteContext,
    peerList,
    pendingKey,
    pendingMenuSubtitle,
    relayBridge,
    returnTarget,
    t,
  ]);

  const footerItems = useMemo<readonly MenuEntry[]>(
    () => [
      {
        id: "add-computer",
        label: t("computerSwitcher.addComputer"),
        icon: <UiIcon icon={AddIcon} size={14} />,
      },
    ],
    [t],
  );

  const assignLocation = useCallback(
    (url: string) => {
      if (navigateToUrl !== undefined) {
        navigateToUrl(url);
        return;
      }
      window.location.assign(url);
    },
    [navigateToUrl],
  );

  const handleSelect = useCallback(
    (id: string) => {
      if (id === "add-computer") {
        setMenuOpen(false);
        openConnectDevices();
        return;
      }
      const action = actionsById.get(id);
      if (!action) {
        setMenuOpen(false);
        return;
      }
      if (action.kind === "current") {
        setMenuOpen(false);
        if (pendingTargetRef.current !== null) {
          resetPendingSwitch({
            abort: true,
            stopNavigation: pendingTargetRef.current.phase === "navigating",
          });
        }
        return;
      }
      if (pendingTargetRef.current?.key === id) {
        setMenuOpen(false);
        return;
      }
      if (action.kind === "return-home") {
        setMenuOpen(false);
        const { attemptId } = beginSwitch(
          {
            key: id,
            name: action.name ?? t("computerSwitcher.thisComputer"),
            platform: action.platform,
          },
          "navigating",
        );
        if (desktopBridge?.returnHome === undefined) {
          resetPendingSwitch({ abort: false });
          showError(t("computerSwitcher.switchFailed"));
          return;
        }
        void desktopBridge.returnHome().catch((error: unknown) => {
          if (attemptIdRef.current !== attemptId) return;
          resetPendingSwitch({ abort: false });
          const detail = formatSwitchErrorDetail(error);
          showError(
            detail
              ? t("computerSwitcher.switchFailedDetail", { detail })
              : t("computerSwitcher.switchFailed"),
          );
        });
        return;
      }
      if (action.kind === "browser-return" && action.origin) {
        setMenuOpen(false);
        const { attemptId } = beginSwitch(
          {
            key: id,
            name: action.name ?? t("computerSwitcher.thisComputer"),
            platform: action.platform,
          },
          "navigating",
        );
        try {
          assignLocation(`${action.origin}/`);
        } catch (error: unknown) {
          if (attemptIdRef.current !== attemptId) return;
          resetPendingSwitch({ abort: false });
          const detail = formatSwitchErrorDetail(error);
          showError(
            detail
              ? t("computerSwitcher.switchFailedDetail", { detail })
              : t("computerSwitcher.switchFailed"),
          );
        }
        return;
      }
      if (action.kind === "relay-saved" && action.hostId) {
        setMenuOpen(false);
        const { attemptId } = beginSwitch(
          {
            key: id,
            name: action.name ?? action.hostId,
            platform: action.platform,
          },
          "navigating",
        );
        let ok = false;
        try {
          ok = Boolean(relayBridge?.connectSavedHost?.(action.hostId, action.relayUrl));
        } catch (error: unknown) {
          if (attemptIdRef.current !== attemptId) return;
          resetPendingSwitch({ abort: false });
          const detail = formatSwitchErrorDetail(error);
          showError(
            detail
              ? t("computerSwitcher.switchFailedDetail", { detail })
              : t("computerSwitcher.switchFailed"),
          );
          return;
        }
        if (!ok && attemptIdRef.current === attemptId) {
          resetPendingSwitch({ abort: false });
          showError(t("computerSwitcher.switchFailed"));
        }
        return;
      }
      if (action.kind === "peer" && action.peer) {
        const peer = action.peer;
        setMenuOpen(false);
        if (desktopBridge !== undefined && desktopBridge.navigate === undefined) {
          resetPendingSwitch({ abort: false });
          showError(t("computerSwitcher.switchFailed"));
          return;
        }
        const { attemptId, signal } = beginSwitch(
          {
            key: id,
            name: peer.name,
            platform: peer.platform,
          },
          "resolving",
        );
        void remotePeersApi
          .switchTarget(peer.peerId, { signal })
          .then(async (result) => {
            if (attemptIdRef.current !== attemptId || signal.aborted) return;
            if (!result.ok || !result.url) {
              resetPendingSwitch({ abort: false });
              if (result.reason === "requires-remote-access") {
                showError(t("computerSwitcher.requiresRemoteAccess"));
              } else if (result.reason === "tunnel-unavailable") {
                showError(
                  result.error
                    ? t("computerSwitcher.switchFailedDetail", { detail: result.error })
                    : t("computerSwitcher.tunnelUnavailable"),
                );
              } else if (result.error) {
                showError(t("computerSwitcher.switchFailedDetail", { detail: result.error }));
              } else {
                showError(t("computerSwitcher.switchFailed"));
              }
              return;
            }
            if (!markNavigating(attemptId)) return;
            const activeDesktopBridge = window.__codexhostDesktopHostSwitcher ?? desktopBridge;
            if (activeDesktopBridge !== undefined) {
              if (activeDesktopBridge.navigate === undefined) {
                resetPendingSwitch({ abort: false });
                showError(t("computerSwitcher.switchFailed"));
                return;
              }
              await activeDesktopBridge.navigate(result.url, {
                homeName: currentName,
                ...(peerList?.localNodeId ? { homeNodeId: peerList.localNodeId } : {}),
                ...(currentPlatform ? { homePlatform: currentPlatform } : {}),
              });
              return;
            }
            const nextUrl = appendReturnFragment(result.url, {
              origin: window.location.origin,
              name: currentName,
              ...(currentPlatform ? { platform: currentPlatform } : {}),
            });
            assignLocation(nextUrl);
          })
          .catch((error: unknown) => {
            if (attemptIdRef.current !== attemptId || signal.aborted) return;
            resetPendingSwitch({ abort: false });
            const detail = formatSwitchErrorDetail(error);
            showError(
              detail
                ? t("computerSwitcher.switchFailedDetail", { detail })
                : t("computerSwitcher.switchFailed"),
            );
          });
      }
    },
    [
      actionsById,
      assignLocation,
      beginSwitch,
      currentName,
      currentPlatform,
      desktopBridge,
      markNavigating,
      openConnectDevices,
      peerList?.localNodeId,
      relayBridge,
      resetPendingSwitch,
      showError,
      t,
    ],
  );

  const handleTriggerClick = useCallback(() => {
    if (mobileBridge !== undefined) {
      mobileBridge.openHostSwitcher?.();
      return;
    }
    const next = !menuOpen;
    setMenuOpen(next);
    if (next && connected) refreshPeers();
  }, [connected, menuOpen, mobileBridge, refreshPeers]);

  const isSwitching = pendingTarget !== null;
  const displayName = pendingTarget?.name ?? currentName;
  const displayPlatform = pendingTarget !== null ? pendingTarget.platform : currentPlatform;
  const triggerAriaLabel =
    pendingTarget !== null
      ? t(showConnectingHint ? "computerSwitcher.connectingTo" : "computerSwitcher.switchingTo", {
          name: pendingTarget.name,
        })
      : currentName;

  const triggerButton = (
    <Tooltip disabled={wide || menuOpen} label={triggerAriaLabel}>
      <button
        type="button"
        className={css.trigger}
        data-wide={wide}
        data-switching={isSwitching ? "true" : undefined}
        data-computer-switcher-trigger=""
        aria-label={triggerAriaLabel}
        aria-busy={isSwitching || undefined}
        aria-haspopup={mobileBridge !== undefined ? "dialog" : "menu"}
        aria-expanded={mobileBridge !== undefined ? undefined : menuOpen}
        onClick={handleTriggerClick}
      >
        <span className={css.triggerBadge} aria-hidden="true">
          {!wide && isSwitching ? (
            <DotGridLoader className={css.collapsedDotGrid} />
          ) : (
            <OsPlatformIcon platform={displayPlatform} size={wide ? 14 : 16} />
          )}
        </span>
        {wide ? (
          <>
            <span className={css.triggerLabelGroup}>
              {isSwitching ? (
                <TextShimmer
                  active
                  className={css.triggerShimmer}
                  contentClassName={css.triggerShimmerContent}
                >
                  {displayName}
                </TextShimmer>
              ) : (
                <span className={css.triggerName}>{displayName}</span>
              )}
            </span>
            <span className={css.triggerTrailing} aria-hidden="true">
              {isSwitching ? (
                <DotGridLoader className={css.triggerDotGrid} />
              ) : (
                <UiIcon icon={ChevronsUpDownIcon} size={14} className={css.triggerChevron} />
              )}
            </span>
          </>
        ) : null}
      </button>
    </Tooltip>
  );

  return (
    <div className={css.root} data-wide={wide}>
      {mobileBridge !== undefined ? (
        triggerButton
      ) : (
        <Menu
          open={menuOpen}
          anchor={triggerButton}
          items={items}
          footer={footerItems}
          selectedId="current"
          onSelect={handleSelect}
          onClose={() => setMenuOpen(false)}
          side="top"
          align="start"
          portal
          className={css.menuAnchor}
          listClassName={css.menu}
        />
      )}
      {toast ? <Toast key={toast.seq} text={toast.text} onDone={() => setToast(null)} /> : null}
    </div>
  );
}
