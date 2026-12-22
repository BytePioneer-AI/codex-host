/** Connection setup, device access management, and remote peer hosts. */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Check, Copy, ExternalLink, Globe, Info, SlidersHorizontal } from "lucide-react";
import {
  Button,
  DisclosureRow,
  Modal,
  relativeTime,
  SlidingTabs,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { WebAccessState } from "@codexhost/shared-contracts";
import { ApiError } from "./api.ts";
import { AutostartControl, useDirectRestart } from "./BackgroundControls.tsx";
import {
  ConnectDevicesAdapterProvider,
  useConnectDevicesAdapter,
  webConnectDevicesHostAdapter,
  type ConnectDevicesHostAdapter,
} from "./connect-devices-host-adapter.ts";
import { relayPreparing } from "./RelayControl.tsx";
import { RelayMigrationBanner } from "./RelayMigrationBanner.tsx";
import { RelayMigrationModal } from "./RelayMigrationModal.tsx";
import { ConnectionCard } from "./ConnectionCard.tsx";
import { MobileGuideCard } from "./MobileGuideCard.tsx";
import {
  clearRemotePeersCache,
  prefetchRemotePeers,
  RemotePeersPanel,
} from "./RemotePeersPanel.tsx";
import css from "./ConnectDevicesSection.module.css";

import {
  getConnectDevicesTab,
  setConnectDevicesTab,
  subscribeConnectDevicesTab,
  type ConnectDevicesTab,
} from "./connect-devices-tab.ts";

export {
  getConnectDevicesTab,
  setConnectDevicesTab,
  subscribeConnectDevicesTab,
  type ConnectDevicesTab,
};

type Translate = PropsLocale<"codexhostImport">["t"];
type ConfirmKind = "regenerate" | "stop" | "signOut";
type View =
  | { kind: "loading" }
  | { kind: "ready"; data: WebAccessState }
  | { kind: "disabled" }
  | { kind: "failed"; message: string };
const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
function viewOfError(error: unknown): View {
  if (error instanceof ApiError && error.code === "auth/disabled") return { kind: "disabled" };
  return { kind: "failed", message: messageOf(error) };
}

function Confirm({
  title,
  description,
  confirmLabel,
  busy,
  error,
  onClose,
  onConfirm,
  t,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
  t: Translate;
}): ReactNode {
  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={title}
      closeLabel={t("connectDevices.close")}
      description={description}
      className={css.confirm}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("connectDevices.cancel")}
          </Button>
          <Button
            variant="primary"
            className={css.dangerConfirm}
            disabled={busy}
            aria-busy={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {error !== null && (
        <p className={css.error} role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}

/** One explicit action enables the chosen route; selecting it only previews its address. */
function ShareThisComputerPanel({
  t,
  onWebNotRunning,
}: PropsLocale<"codexhostImport"> & {
  readonly onWebNotRunning?: (() => void) | undefined;
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [remote, setRemote] = useState(false);
  const [confirming, setConfirming] = useState<ConfirmKind | null>(null);
  const [v2MigrationOpen, setV2MigrationOpen] = useState(false);
  const [peerMigrationCounts, setPeerMigrationCounts] = useState<{
    online: number;
    offline: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const restored = useCallback((data: WebAccessState) => setView({ kind: "ready", data }), []);
  const restart = useDirectRestart(restored, t("connectDevices.restartTimeout"));
  const working = busy || restart.target !== null;

  useEffect(() => {
    if (!tokenCopied) return;
    const timer = setTimeout(() => setTokenCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [tokenCopied]);

  useEffect(() => {
    const controller = new AbortController();
    void adapter
      .readAuthStatus(controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) setRemote(status.authenticated && !status.local);
      })
      .catch(() => undefined);
    void adapter.accessToken.get().then(
      (data) => {
        if (!controller.signal.aborted) setView({ kind: "ready", data });
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        if (adapter.isWebNotRunningError(cause)) {
          onWebNotRunning?.();
          return;
        }
        setView(viewOfError(cause));
      },
    );
    return () => {
      controller.abort();
    };
  }, [adapter, onWebNotRunning]);
  const relayState = view.kind === "ready" ? view.data.relay?.state : undefined;
  const relaySettling = relayState !== undefined && relayPreparing(relayState);
  const connectedLegacyRelayV1 =
    view.kind === "ready" &&
    view.data.relay?.enabled === true &&
    view.data.relay.state.status === "connected" &&
    view.data.relay.state.protocol !== "v2" &&
    view.data.relay.protocol !== "v2";
  useEffect(() => {
    if (!connectedLegacyRelayV1) {
      setPeerMigrationCounts(null);
      return;
    }
    let cancelled = false;
    void adapter.remotePeers.list().then(
      (result) => {
        if (cancelled) return;
        const enabled = result.peers.filter((peer) => peer.enabled);
        const online = enabled.filter((peer) => peer.state === "connected").length;
        const offline = enabled.length - online;
        setPeerMigrationCounts({ online, offline });
      },
      () => {
        if (!cancelled) setPeerMigrationCounts(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [adapter, connectedLegacyRelayV1]);
  useEffect(() => {
    if (!relaySettling) return;
    // Registration and the first certificate finish in the background; follow them until they settle.
    const timer = setTimeout(() => {
      void adapter.accessToken.get().then(restored, () => undefined);
    }, 2_000);
    return () => clearTimeout(timer);
  }, [adapter, relaySettling, view, restored]);
  const refresh = async (): Promise<WebAccessState> => {
    const data = await adapter.accessToken.get();
    restored(data);
    return data;
  };
  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    restart.fail(undefined);
    try {
      await action();
    } catch (cause) {
      if (adapter.isWebNotRunningError(cause)) {
        setConfirming(null);
        onWebNotRunning?.();
        return;
      }
      setError(t("connectDevices.actionFailed", { message: messageOf(cause) }));
      // A failed compound action can still have removed one forwarding route.
      try {
        await refresh();
      } catch (refreshCause) {
        if (adapter.isWebNotRunningError(refreshCause)) {
          onWebNotRunning?.();
        }
        /* Keep the last known state until the user retries. */
      }
    } finally {
      setBusy(false);
    }
  };
  const enable = (method: "direct" | "https") => {
    void run(async () => {
      if (method === "direct") {
        const { changed, restarting } = await adapter.accessToken.lan(true);
        if (changed && restarting !== false) restart.start(true);
        else await refresh();
      } else {
        const result = await adapter.accessToken.serve(true);
        if (result.error !== undefined) throw new Error(result.error);
        await refresh();
      }
    });
  };
  const stop = async () => {
    let data = await refresh();
    if (data.relay?.enabled) {
      await adapter.accessToken.relay(false);
      data = await refresh();
    }
    const removed = new Set<string>();
    // Several HTTPS ports can forward here. Each API call rechecks ownership and removes one root.
    while (data.tailscale.status === "serving") {
      if (removed.has(data.tailscale.url) || removed.size >= 16)
        throw new Error(t("connectDevices.stopIncomplete"));
      removed.add(data.tailscale.url);
      const result = await adapter.accessToken.serve(false);
      if (result.error !== undefined) throw new Error(result.error);
      data = await refresh();
    }
    if (data.tailscale.status === "error") throw new Error(data.tailscale.message);
    if (data.background?.lan) {
      const { changed, restarting } = await adapter.accessToken.lan(false);
      if (changed && restarting !== false) restart.start(false);
      else await refresh();
    }
    setConfirming(null);
  };

  if (view.kind === "loading")
    return (
      <div role="status" aria-busy="true" className={css.skeletonStack}>
        <span className={css.srOnly}>{t("connectDevices.loading")}</span>
        <div className={css.skeletonCard} aria-hidden="true">
          <div className={css.skeletonGrid}>
            <span className={`${css.skeletonBlock} ${css.skeletonTile}`} />
            <span className={`${css.skeletonBlock} ${css.skeletonTile}`} />
          </div>
          <div className={css.skeletonRow}>
            <span className={`${css.skeletonBlock} ${css.skeletonLine}`} />
            <span className={`${css.skeletonBlock} ${css.skeletonPill}`} />
          </div>
        </div>
        <div className={css.skeletonCard} aria-hidden="true">
          <div className={css.skeletonRow}>
            <span className={`${css.skeletonBlock} ${css.skeletonSubline}`} />
            <span className={`${css.skeletonBlock} ${css.skeletonPill}`} />
          </div>
        </div>
      </div>
    );
  if (view.kind === "disabled")
    return (
      <p className={css.notice} data-connect-notice="disabled">
        {t("connectDevices.disabled")}
      </p>
    );
  if (view.kind === "failed")
    return (
      <p className={css.error} role="alert">
        {t("connectDevices.loadFailed", { message: view.message })}
      </p>
    );

  const { data } = view;
  const { secret, lastUsedAt, networkUrls, tailscale, background } = data;
  const active = networkUrls.length > 0 || background?.lan === true;
  const canStop =
    background?.lan === true || tailscale.status === "serving" || data.relay?.enabled === true;
  const unmanaged = networkUrls.some(
    (entry) =>
      entry.kind === "public" ||
      (background === undefined && ["lan", "tailscale", "virtual"].includes(entry.kind)),
  );
  const used = lastUsedAt === null ? undefined : relativeTime(lastUsedAt, Date.now());
  const shownError = error ?? restart.error;
  const v2MigrationPeerHint =
    peerMigrationCounts === null ||
    (peerMigrationCounts.online === 0 && peerMigrationCounts.offline === 0)
      ? undefined
      : peerMigrationCounts.online > 0 && peerMigrationCounts.offline > 0
        ? t("connectDevices.relay.v2Upgrade.peersSummary", {
            online: peerMigrationCounts.online,
            offline: peerMigrationCounts.offline,
          })
        : peerMigrationCounts.online > 0
          ? t("connectDevices.relay.v2Upgrade.peersOnlineOnly", {
              online: peerMigrationCounts.online,
            })
          : t("connectDevices.relay.v2Upgrade.peersOfflineOnly", {
              offline: peerMigrationCounts.offline,
            });
  const statusActive = active && restart.target === null;
  const statusLabel = t(
    restart.target !== null
      ? "connectDevices.preparing"
      : active
        ? "connectDevices.accessEnabled"
        : "connectDevices.localAccess",
  );
  return (
    <div className={css.shareContent}>
      <RelayMigrationBanner variant="inline" accessState={data} t={t} />
      <ConnectionCard
        data={data}
        busy={working}
        restarting={restart.target !== null}
        statusActive={statusActive}
        statusLabel={statusLabel}
        onEnable={enable}
        onRelay={(enabled, registration) => {
          void run(async () => {
            await adapter.accessToken.relay(enabled, registration);
            await refresh();
          });
        }}
        onRefresh={() => {
          void run(async () => {
            await refresh();
          });
        }}
        onProbeRelayNodes={
          adapter.accessToken.probeRelayNodes !== undefined
            ? async () => {
                await adapter.accessToken.probeRelayNodes?.();
                await refresh();
              }
            : undefined
        }
        onOpenV2Migration={
          adapter.accessToken.migrateToV2 !== undefined
            ? () => {
                setError(null);
                setV2MigrationOpen(true);
              }
            : undefined
        }
        v2MigrationPeerHint={v2MigrationPeerHint}
        t={t}
      />
      {confirming === null && shownError != null && (
        <p role="alert" className={css.error}>
          {shownError}
        </p>
      )}
      <MobileGuideCard t={t} />
      <section className={css.manage} aria-label={t("connectDevices.manageTitle")}>
        <div className={css.manageRow}>
          <div className={css.manageText}>
            <span className={css.manageTitle}>{t("connectDevices.tokenTitle")}</span>
            <span
              className={css.meta}
              title={lastUsedAt === null ? undefined : new Date(lastUsedAt).toLocaleString()}
            >
              {used === undefined
                ? t("connectDevices.neverUsed")
                : t("connectDevices.lastUsed", {
                    time: t(`connectDevices.relative.${used.unit}`, { n: used.n }),
                  })}
            </span>
          </div>
          <div className={css.manageActions}>
            <Button
              variant="outline"
              className={css.iconActionButton}
              disabled={working}
              onClick={() => {
                setError(null);
                void adapter.copyText(secret).then(
                  () => setTokenCopied(true),
                  () => setError(t("connectDevices.copyFailed")),
                );
              }}
            >
              <span
                key={tokenCopied ? "check" : "copy"}
                className={css.copyIconPop}
                aria-hidden="true"
              >
                {tokenCopied ? (
                  <Check size={14} strokeWidth={1.7} />
                ) : (
                  <Copy size={14} strokeWidth={1.7} />
                )}
              </span>
              <span>{t(tokenCopied ? "connectDevices.copied" : "connectDevices.copyToken")}</span>
            </Button>
            <Button
              variant="outline"
              disabled={working}
              onClick={() => {
                setError(null);
                setConfirming("regenerate");
              }}
            >
              {t("connectDevices.regenerate")}
            </Button>
          </div>
        </div>
        {background !== undefined && (
          <AutostartControl state={background} disabled={working} restored={restored} t={t} />
        )}
        {remote && adapter.signOut !== undefined && (
          <div className={css.manageRow}>
            <div className={css.manageText}>
              <span className={css.manageTitle}>{t("connectDevices.signOutRowTitle")}</span>
              <span className={css.meta}>{t("connectDevices.signOutHint")}</span>
            </div>
            <div className={css.manageActions}>
              <Button
                variant="outline"
                disabled={working}
                onClick={() => {
                  setError(null);
                  setConfirming("signOut");
                }}
              >
                {t("connectDevices.signOut")}
              </Button>
            </div>
          </div>
        )}
        {canStop && (
          <div className={css.manageRow}>
            <div className={css.manageText}>
              <span className={css.manageTitle}>{t("connectDevices.stopTitleShort")}</span>
              <span className={css.meta}>{t("connectDevices.stopHint")}</span>
            </div>
            <div className={css.manageActions}>
              <Button
                variant="outline"
                className={css.dangerOutline}
                disabled={working}
                onClick={() => {
                  setError(null);
                  setConfirming("stop");
                }}
              >
                {t("connectDevices.stop")}
              </Button>
            </div>
          </div>
        )}
      </section>
      <section className={css.disclosureCard} data-remote-options>
        <DisclosureRow
          icon={<SlidersHorizontal size={15} strokeWidth={1.7} />}
          title={t("connectDevices.help")}
          open={helpOpen}
          expandable
          expandOnRowClick
          onToggle={() => setHelpOpen((open) => !open)}
          rowClassName={css.disclosureHeader}
          contentClassName={css.disclosureHeaderContent}
          titleClassName={css.disclosureTitle}
        >
          <div className={css.remoteList}>
            <p className={css.notice}>{t("connectDevices.keepAwake")}</p>
            <div className={css.routeText}>
              <span className={css.routeTitle}>Tailscale</span>
              <span className={css.meta}>{t("connectDevices.remote.tailscale")}</span>
              <a
                className={css.link}
                href="https://tailscale.com/download"
                target="_blank"
                rel="noreferrer"
              >
                {t("connectDevices.remote.tailscaleLink")}
              </a>
            </div>
            <div className={css.routeText}>
              <span className={css.routeTitle}>{t("connectDevices.remote.tunnelTitle")}</span>
              <span className={css.meta}>{t("connectDevices.remote.tunnel")}</span>
              <a
                className={css.link}
                href="https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/web-remote-access.md"
                target="_blank"
                rel="noreferrer"
              >
                {t("connectDevices.remote.tunnelLink")}
              </a>
            </div>
          </div>
        </DisclosureRow>
      </section>
      {data.relay !== undefined && (
        <RelayMigrationModal
          open={v2MigrationOpen}
          relay={data.relay}
          remoteSession={remote}
          onClose={() => setV2MigrationOpen(false)}
          onCompleted={async () => {
            clearRemotePeersCache();
            await refresh().catch(() => undefined);
          }}
          t={t}
        />
      )}
      {confirming !== null &&
        (() => {
          const modal =
            confirming === "stop"
              ? {
                  title: t("connectDevices.stopTitle"),
                  description: `${t("connectDevices.stopDescription")}${unmanaged ? ` ${t("connectDevices.stopUnmanaged")}` : ""}`,
                  confirmLabel: t("connectDevices.stopConfirm"),
                  action: stop,
                }
              : confirming === "signOut"
                ? {
                    title: t("connectDevices.signOutTitle"),
                    description: t("connectDevices.signOutDescription"),
                    confirmLabel: t("connectDevices.signOutConfirm"),
                    action: async () => {
                      clearRemotePeersCache();
                      await adapter.signOut?.();
                    },
                  }
                : {
                    title: t("connectDevices.regenerateTitle"),
                    description: t("connectDevices.regenerateDescription"),
                    confirmLabel: t("connectDevices.regenerateConfirm"),
                    action: async () => {
                      await adapter.runTokenRenewal(async () => {
                        restored(await adapter.accessToken.regenerate());
                      });
                      setConfirming(null);
                    },
                  };
          return (
            <Confirm
              t={t}
              title={modal.title}
              description={modal.description}
              confirmLabel={modal.confirmLabel}
              busy={working}
              error={error}
              onClose={() => setConfirming(null)}
              onConfirm={() => {
                void run(modal.action);
              }}
            />
          );
        })()}
    </div>
  );
}

function ConnectDevicesContent({ t }: PropsLocale<"codexhostImport">): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const activeTab = useSyncExternalStore(subscribeConnectDevicesTab, getConnectDevicesTab);
  const tabIdPrefix = useId();
  const sharePanelId = `${tabIdPrefix}-share-panel`;
  const peersPanelId = `${tabIdPrefix}-peers-panel`;
  const topTabOptions = useMemo<readonly SlidingTabOption<ConnectDevicesTab>[]>(
    () => [
      {
        value: "share",
        label: t("connectDevices.tabShare"),
        controls: sharePanelId,
      },
      {
        value: "peers",
        label: t("connectDevices.tabPeers"),
        controls: peersPanelId,
      },
    ],
    [peersPanelId, sharePanelId, t],
  );
  const [webNotRunning, setWebNotRunning] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [startingWeb, setStartingWeb] = useState(false);
  const [openingBrowser, setOpeningBrowser] = useState(false);
  const [serviceError, setServiceError] = useState<string | null>(null);

  const handleWebNotRunning = useCallback(() => {
    setWebNotRunning(true);
  }, []);

  useEffect(() => {
    if (webNotRunning) return;
    prefetchRemotePeers(adapter.remotePeers);
  }, [adapter, webNotRunning, reloadKey]);

  const handleStartWeb = useCallback(async () => {
    if (!adapter.startWebService || startingWeb || openingBrowser) return;
    setStartingWeb(true);
    setServiceError(null);
    try {
      await adapter.startWebService();
      clearRemotePeersCache();
      setWebNotRunning(false);
      setReloadKey((current) => current + 1);
    } catch (cause) {
      setServiceError(t("connectDevices.startWebFailed", { message: messageOf(cause) }));
    } finally {
      setStartingWeb(false);
    }
  }, [adapter, openingBrowser, startingWeb, t]);

  const handleOpenInBrowser = useCallback(async () => {
    if (!adapter.openInBrowser || openingBrowser || startingWeb) return;
    setOpeningBrowser(true);
    setServiceError(null);
    try {
      await adapter.openInBrowser();
      if (webNotRunning) {
        clearRemotePeersCache();
        setWebNotRunning(false);
        setReloadKey((current) => current + 1);
      }
    } catch (cause) {
      setServiceError(t("connectDevices.openInBrowserFailed", { message: messageOf(cause) }));
    } finally {
      setOpeningBrowser(false);
    }
  }, [adapter, openingBrowser, startingWeb, t, webNotRunning]);

  return (
    <div className={css.page} data-connect-devices>
      <header className={css.pageHeader}>
        <div className={css.pageHeaderRow}>
          <h2 className={css.pageTitle}>{t("remoteAccess")}</h2>
          {!webNotRunning && adapter.openInBrowser !== undefined && (
            <Button
              variant="outline"
              size="sm"
              disabled={openingBrowser}
              aria-busy={openingBrowser}
              onClick={() => void handleOpenInBrowser()}
            >
              <span>
                {t(
                  openingBrowser
                    ? "connectDevices.openingInBrowser"
                    : "connectDevices.openInBrowser",
                )}
              </span>
              <ExternalLink size={13} strokeWidth={1.7} />
            </Button>
          )}
        </div>
        <p className={css.description}>{t("connectDevices.pageDescription")}</p>
        {!webNotRunning && serviceError !== null && (
          <p className={css.error} role="alert">
            {serviceError}
          </p>
        )}
      </header>
      {webNotRunning ? (
        <section className={css.webStoppedCard} data-connect-web-not-running="">
          <div className={css.webStoppedIcon} aria-hidden="true">
            <Globe size={20} strokeWidth={1.7} />
          </div>
          <div className={css.webStoppedCopy}>
            <h3 className={css.subTitle}>{t("connectDevices.webNotRunningTitle")}</h3>
            <p className={css.description}>{t("connectDevices.webNotRunningDescription")}</p>
          </div>
          <div className={css.actions}>
            {adapter.startWebService !== undefined && (
              <Button
                variant="primary"
                disabled={startingWeb || openingBrowser}
                aria-busy={startingWeb}
                onClick={() => void handleStartWeb()}
              >
                {t(
                  startingWeb
                    ? "connectDevices.startingWebService"
                    : "connectDevices.startWebService",
                )}
              </Button>
            )}
            {adapter.openInBrowser !== undefined && (
              <Button
                variant="outline"
                disabled={startingWeb || openingBrowser}
                aria-busy={openingBrowser}
                onClick={() => void handleOpenInBrowser()}
              >
                <span>
                  {t(
                    openingBrowser
                      ? "connectDevices.openingInBrowser"
                      : "connectDevices.openInBrowser",
                  )}
                </span>
                <ExternalLink size={13} strokeWidth={1.7} />
              </Button>
            )}
          </div>
          {serviceError !== null && (
            <p className={css.error} role="alert">
              {serviceError}
            </p>
          )}
        </section>
      ) : (
        <>
          <div className={css.tabBar}>
            <SlidingTabs<ConnectDevicesTab>
              aria-label={t("connectDevices.tabsLabel")}
              variant="tray"
              size="md"
              kind="tabs"
              fullWidth
              value={activeTab}
              onChange={setConnectDevicesTab}
              className={css.tabs}
              options={topTabOptions}
            />
          </div>
          {activeTab === "share" ? (
            <div
              key="share"
              id={sharePanelId}
              role="tabpanel"
              aria-label={t("connectDevices.tabShare")}
              className={css.tabPanel}
            >
              <ShareThisComputerPanel key={reloadKey} t={t} onWebNotRunning={handleWebNotRunning} />
            </div>
          ) : (
            <div
              key="peers"
              id={peersPanelId}
              role="tabpanel"
              aria-label={t("connectDevices.tabPeers")}
              className={css.tabPanel}
            >
              {adapter.host === "desktop" && (
                <p className={css.desktopPeersHint} role="note" data-desktop-peers-scope-hint="">
                  <Info
                    size={14}
                    strokeWidth={1.7}
                    className={css.desktopPeersHintIcon}
                    aria-hidden="true"
                  />
                  <span>{t("connectDevices.desktopPeersScopeHint")}</span>
                </p>
              )}
              <RemotePeersPanel
                key={reloadKey}
                t={t}
                onOpenShareTab={() => setConnectDevicesTab("share")}
                onWebNotRunning={handleWebNotRunning}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function ConnectDevicesSection({
  t,
  adapter = webConnectDevicesHostAdapter,
}: PropsLocale<"codexhostImport"> & {
  readonly adapter?: ConnectDevicesHostAdapter | undefined;
}): ReactNode {
  return (
    <ConnectDevicesAdapterProvider adapter={adapter}>
      <ConnectDevicesContent t={t} />
    </ConnectDevicesAdapterProvider>
  );
}
