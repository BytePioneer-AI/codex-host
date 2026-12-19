import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronsUpDown, Plus } from "lucide-react";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { CodexhostRelayV2Global } from "@deepseek-ai/dsh-client-store";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Menu,
  OsPlatformIcon,
  Toast,
  Tooltip,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { remotePeersApi } from "./api.ts";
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

interface AndroidHostSwitcherBridge {
  openHostSwitcher?: () => void;
  getCurrentHostName?: () => string;
  registerMounted?: () => void;
}

interface DesktopHostSwitchState {
  readonly isRemote: boolean;
  readonly homeName?: string | null;
  readonly homePlatform?: string | null;
  readonly homeOrigin?: string | null;
}

interface DesktopHostSwitcherBridge {
  getState?: () => Promise<DesktopHostSwitchState>;
  navigate?: (
    url: string,
    homeMeta?: { readonly homeName?: string; readonly homePlatform?: string },
  ) => Promise<void>;
  returnHome?: () => Promise<void>;
}

declare global {
  interface Window {
    __codexhostAndroidHostSwitcher?: AndroidHostSwitcherBridge;
    __codexhostDesktopHostSwitcher?: DesktopHostSwitcherBridge;
    __CODEXHOST_RELAY_V2__?: CodexhostRelayV2Global;
  }
}

export interface ComputerSwitcherFace {
  connection: Pick<ConnectionHandle, "state">;
  sessionsList: HostObservable<SessionListState>;
  openConnectDevices: () => void;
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

function countSessionsByHost(snapshot: SessionListState): {
  localCount: number;
  byHostId: Map<string, number>;
} {
  let localCount = 0;
  const byHostId = new Map<string, number>();
  for (const row of Object.values(snapshot.byId)) {
    if (row.blank) continue;
    const hostId = row.projectionValues?.threadReference?.hostId ?? "local";
    if (hostId === "local") {
      localCount += 1;
    } else {
      byHostId.set(hostId, (byHostId.get(hostId) ?? 0) + 1);
    }
  }
  return { localCount, byHostId };
}

function formatCurrentSubtitle(
  count: number,
  isRemote: boolean,
  t: PropsLocale<"codexhostImport">["t"],
): string {
  if (isRemote) {
    if (count === 1) return t("computerSwitcher.currentWithSessionsOne");
    return t("computerSwitcher.currentWithSessions", { count: String(count) });
  }
  if (count === 1) return t("computerSwitcher.localWithSessionsOne");
  return t("computerSwitcher.localWithSessions", { count: String(count) });
}

function formatPeerSubtitle(
  peer: RemotePeerSummaryWithSsh,
  sessionCount: number,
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
  if (sessionCount === 1) {
    return { subtitle: t("computerSwitcher.onlineWithSessionsOne"), disabled: false };
  }
  if (sessionCount > 1) {
    return {
      subtitle: t("computerSwitcher.onlineWithSessions", { count: String(sessionCount) }),
      disabled: false,
    };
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
  readonly peer?: RemotePeerSummaryWithSsh;
  readonly origin?: string;
  readonly hostId?: string;
  readonly relayUrl?: string;
}

export function ComputerSwitcher({
  wide,
  connection,
  sessionsList,
  openConnectDevices,
  t,
}: PropsRuntime<"sidebar.footer.action"> & PropsLocale<"codexhostImport"> & ComputerSwitcherFace) {
  const androidBridge = window.__codexhostAndroidHostSwitcher;
  const desktopBridge = window.__codexhostDesktopHostSwitcher;
  const relayBridge = window.__CODEXHOST_RELAY_V2__;

  const connected =
    useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot) === "connected";
  const sessionsSnap = useSyncExternalStore(sessionsList.subscribe, sessionsList.getSnapshot);

  const [menuOpen, setMenuOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [peerList, setPeerList] = useState<RemotePeerListResultWithSsh | null>(null);
  const [desktopState, setDesktopState] = useState<DesktopHostSwitchState | null>(null);
  const [returnTarget] = useState<BrowserReturnTarget | null>(() => readBrowserReturnTarget());
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  const fetchGenerationRef = useRef(0);

  const showError = useCallback((text: string) => {
    setToast((prev) => ({ seq: (prev?.seq ?? 0) + 1, text }));
  }, []);

  useEffect(() => {
    androidBridge?.registerMounted?.();
  }, [androidBridge]);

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

  const refreshPeers = useCallback(() => {
    const generation = ++fetchGenerationRef.current;
    void remotePeersApi
      .list()
      .then((result) => {
        if (fetchGenerationRef.current === generation) {
          setPeerList(result);
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!connected) return;
    refreshPeers();
    const onChanged = (): void => refreshPeers();
    window.addEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onChanged);
    window.addEventListener(REMOTE_PEERS_UPDATED_EVENT, onChanged);
    return () => {
      window.removeEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onChanged);
      window.removeEventListener(REMOTE_PEERS_UPDATED_EVENT, onChanged);
    };
  }, [connected, refreshPeers]);

  const { localCount, byHostId } = useMemo(() => countSessionsByHost(sessionsSnap), [sessionsSnap]);

  const isRemoteContext = Boolean(
    desktopState?.isRemote ||
    relayBridge !== undefined ||
    (returnTarget !== null && desktopBridge === undefined),
  );

  const currentName =
    peerList?.localHostname?.trim() ||
    androidBridge?.getCurrentHostName?.()?.trim() ||
    relayBridge?.getCurrentHostName?.()?.trim() ||
    t("computerSwitcher.thisComputer");

  const currentPlatform =
    peerList?.localPlatform ?? (isRemoteContext ? undefined : detectFallbackHostPlatform());

  const canUseLocalSshTunnel = peerList?.localClient === true;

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

    entries.push({
      id: "current",
      role: "menuitemradio",
      label: renderOptionLabel(
        currentPlatform,
        currentName,
        formatCurrentSubtitle(localCount, isRemoteContext, t),
      ),
    });
    actions.set("current", { kind: "current" });

    const homeOrigin = desktopState?.isRemote
      ? normalizeOrigin(desktopState.homeOrigin)
      : (returnTarget?.origin ?? null);

    if (desktopState?.isRemote && desktopBridge?.returnHome !== undefined) {
      const homeLabel = desktopState.homeName?.trim() || t("computerSwitcher.thisComputer");
      entries.push({
        id: "home",
        role: "menuitemradio",
        disabled: switching,
        label: renderOptionLabel(
          desktopState.homePlatform,
          homeLabel,
          t("computerSwitcher.thisComputer"),
        ),
      });
      actions.set("home", { kind: "return-home" });
    } else if (returnTarget !== null && desktopBridge === undefined) {
      const returnLabel = returnTarget.name || t("computerSwitcher.thisComputer");
      entries.push({
        id: "browser-return",
        role: "menuitemradio",
        disabled: switching,
        label: renderOptionLabel(
          returnTarget.platform,
          returnLabel,
          t("computerSwitcher.thisComputer"),
        ),
      });
      actions.set("browser-return", { kind: "browser-return", origin: returnTarget.origin });
    }

    const activeRelayHostId =
      relayBridge?.hostId?.trim() || relayBridge?.getState?.()?.hostId?.trim() || "";
    const seenRelayKeys = new Set<string>();
    const enabledPeers = (peerList?.peers ?? []).filter((peer) => peer.enabled);

    for (const peer of enabledPeers) {
      if (homeOrigin !== null && peerMatchesOrigin(peer, homeOrigin)) continue;
      if (peer.relayV2) {
        if (activeRelayHostId && peer.relayV2.hostId === activeRelayHostId) continue;
        seenRelayKeys.add(`${peer.relayV2.hostId}@${normalizeRelayUrl(peer.relayV2.relayUrl)}`);
      }
      const { subtitle, disabled } = formatPeerSubtitle(
        peer,
        byHostId.get(peer.hostId) ?? 0,
        canUseLocalSshTunnel,
        t,
      );
      const itemId = `peer:${peer.peerId}`;
      entries.push({
        id: itemId,
        role: "menuitemradio",
        disabled: disabled || switching,
        label: renderOptionLabel(peer.platform, peer.name, subtitle),
      });
      actions.set(itemId, { kind: "peer", peer });
    }

    const savedRelayHosts = relayBridge?.listSavedHosts?.() ?? [];
    for (const saved of savedRelayHosts) {
      if (saved.active) continue;
      if (activeRelayHostId && saved.hostId === activeRelayHostId) continue;
      const key = `${saved.hostId}@${normalizeRelayUrl(saved.relayUrl)}`;
      if (seenRelayKeys.has(key)) continue;
      seenRelayKeys.add(key);
      const itemId = `relay:${saved.hostId}:${saved.relayUrl}`;
      entries.push({
        id: itemId,
        role: "menuitemradio",
        disabled: switching,
        label: renderOptionLabel(saved.platform, saved.name, t("computerSwitcher.relaySaved")),
      });
      actions.set(itemId, {
        kind: "relay-saved",
        hostId: saved.hostId,
        relayUrl: saved.relayUrl,
      });
    }

    return { items: entries, actionsById: actions };
  }, [
    byHostId,
    canUseLocalSshTunnel,
    currentName,
    currentPlatform,
    desktopBridge,
    desktopState,
    isRemoteContext,
    localCount,
    peerList,
    relayBridge,
    returnTarget,
    switching,
    t,
  ]);

  const footerItems = useMemo<readonly MenuEntry[]>(
    () => [
      {
        id: "add-computer",
        label: t("computerSwitcher.addComputer"),
        icon: <Plus size={14} strokeWidth={1.7} />,
      },
    ],
    [t],
  );

  const handleSelect = useCallback(
    (id: string) => {
      if (id === "add-computer") {
        setMenuOpen(false);
        openConnectDevices();
        return;
      }
      const action = actionsById.get(id);
      if (!action || action.kind === "current") {
        setMenuOpen(false);
        return;
      }
      if (action.kind === "return-home") {
        setMenuOpen(false);
        setSwitching(true);
        void desktopBridge
          ?.returnHome?.()
          .catch(() => {
            showError(t("computerSwitcher.switchFailed"));
          })
          .finally(() => setSwitching(false));
        return;
      }
      if (action.kind === "browser-return" && action.origin) {
        setMenuOpen(false);
        window.location.assign(`${action.origin}/`);
        return;
      }
      if (action.kind === "relay-saved" && action.hostId) {
        setMenuOpen(false);
        const ok = relayBridge?.connectSavedHost?.(action.hostId, action.relayUrl);
        if (!ok) {
          showError(t("computerSwitcher.switchFailed"));
        }
        return;
      }
      if (action.kind === "peer" && action.peer) {
        const peer = action.peer;
        setMenuOpen(false);
        setSwitching(true);
        void remotePeersApi
          .switchTarget(peer.peerId)
          .then(async (result) => {
            if (!result.ok || !result.url) {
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
            if (desktopBridge?.navigate !== undefined) {
              await desktopBridge.navigate(result.url, {
                homeName: currentName,
                ...(currentPlatform ? { homePlatform: currentPlatform } : {}),
              });
              return;
            }
            const nextUrl = appendReturnFragment(result.url, {
              origin: window.location.origin,
              name: currentName,
              ...(currentPlatform ? { platform: currentPlatform } : {}),
            });
            window.location.assign(nextUrl);
          })
          .catch((error: unknown) => {
            const detail = error instanceof Error ? error.message : "";
            showError(
              detail
                ? t("computerSwitcher.switchFailedDetail", { detail })
                : t("computerSwitcher.switchFailed"),
            );
          })
          .finally(() => setSwitching(false));
      }
    },
    [
      actionsById,
      currentName,
      currentPlatform,
      desktopBridge,
      openConnectDevices,
      relayBridge,
      showError,
      t,
    ],
  );

  const handleTriggerClick = useCallback(() => {
    if (androidBridge !== undefined) {
      androidBridge.openHostSwitcher?.();
      return;
    }
    setMenuOpen((prev) => {
      const next = !prev;
      if (next && connected) refreshPeers();
      return next;
    });
  }, [androidBridge, connected, refreshPeers]);

  const triggerButton = (
    <Tooltip disabled={wide || menuOpen} label={currentName}>
      <button
        type="button"
        className={css.trigger}
        data-wide={wide}
        data-computer-switcher-trigger=""
        aria-label={currentName}
        aria-haspopup={androidBridge !== undefined ? "dialog" : "menu"}
        aria-expanded={androidBridge !== undefined ? undefined : menuOpen}
        disabled={switching}
        onClick={handleTriggerClick}
      >
        <span className={css.triggerBadge} aria-hidden="true">
          <OsPlatformIcon platform={currentPlatform} size={wide ? 14 : 16} />
        </span>
        {wide ? (
          <>
            <span className={css.triggerName}>{currentName}</span>
            <ChevronsUpDown
              size={14}
              strokeWidth={1.7}
              className={css.triggerChevron}
              aria-hidden="true"
            />
          </>
        ) : null}
      </button>
    </Tooltip>
  );

  return (
    <div className={css.root} data-wide={wide}>
      {androidBridge !== undefined ? (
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
