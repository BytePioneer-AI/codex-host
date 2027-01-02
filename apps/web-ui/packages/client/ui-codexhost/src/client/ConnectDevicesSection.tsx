/** Connection setup, device access management, and remote peer hosts. */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AltArrowDownIcon,
  CheckIcon,
  CopyIcon,
  GlobalIcon,
  InfoCircleIcon,
  LinkSquareIcon,
} from "@solar-icons/react/linear";
import {
  Button,
  Modal,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  Skeleton,
  Switch,
  SlidingTabs,
  relativeTime,
  settingsControlStyles,
  type SlidingTabOption,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { WebAccessState, WebProjectLink } from "@codexhost/shared-contracts";
import { ApiError } from "./api.ts";
import { AutostartControl, useDirectRestart } from "./BackgroundControls.tsx";
import {
  ConnectDevicesAdapterProvider,
  useConnectDevicesAdapter,
  webConnectDevicesHostAdapter,
  type ConnectDevicesHostAdapter,
} from "./connect-devices-host-adapter.ts";
import { KeepAwakeControl } from "./KeepAwakeControl.tsx";
import { isSelfHostedRelayOutdated, relayPreparing } from "./RelayControl.tsx";
import { setSelfHostedRelayUpdateAvailable } from "./update-badge-store.ts";
import { RelayMigrationBanner } from "./RelayMigrationBanner.tsx";
import { RelayMigrationModal } from "./RelayMigrationModal.tsx";
import { subscribeRelayStateChanged } from "./relay-migration-events.ts";
import {
  clearCachedWebAccessState,
  getCachedWebAccessState,
  setCachedWebAccessState,
} from "./connect-devices-cache.ts";
import { ConnectionCard } from "./ConnectionCard.tsx";
import { ProjectLinkRouteRow } from "./ProjectLinkRouteRow.tsx";
import { ProjectLinkRow } from "./ProjectLinkRow.tsx";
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
type ConfirmKind = "regenerate" | "stop" | "signOut" | WebProjectLink;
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
          <Button variant="ghost" disabled={busy} onClick={onClose}>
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
  remote,
  onWebNotRunning,
}: PropsLocale<"codexhostImport"> & {
  readonly remote: boolean;
  readonly onWebNotRunning?: (() => void) | undefined;
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const [view, setView] = useState<View>(() => {
    const cached = getCachedWebAccessState(adapter.host);
    return cached ? { kind: "ready", data: cached } : { kind: "loading" };
  });
  const hasReadyDataRef = useRef(view.kind === "ready");
  hasReadyDataRef.current = view.kind === "ready";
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
  const helpPanelId = useId();
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const restored = useCallback(
    (data: WebAccessState) => {
      appliedSeqRef.current = ++requestSeqRef.current;
      setCachedWebAccessState(adapter.host, data);
      setView({ kind: "ready", data });
    },
    [adapter.host],
  );
  const applyIfLatest = useCallback(
    (seq: number, data: WebAccessState) => {
      if (seq > appliedSeqRef.current) {
        appliedSeqRef.current = seq;
        setCachedWebAccessState(adapter.host, data);
        setView({ kind: "ready", data });
      }
    },
    [adapter.host],
  );
  const readLatest = useCallback(() => {
    const seq = ++requestSeqRef.current;
    void adapter.accessToken.get().then(
      (data) => {
        applyIfLatest(seq, data);
      },
      () => undefined,
    );
  }, [adapter, applyIfLatest]);
  const restart = useDirectRestart(restored, t("connectDevices.restartTimeout"));
  const working = busy || restart.target !== null;

  useEffect(() => {
    if (!tokenCopied) return;
    const timer = setTimeout(() => setTokenCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [tokenCopied]);

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++requestSeqRef.current;
    void adapter.accessToken.get().then(
      (data) => {
        if (!controller.signal.aborted) applyIfLatest(seq, data);
      },
      (cause: unknown) => {
        if (controller.signal.aborted || seq <= appliedSeqRef.current) return;
        if (seq !== requestSeqRef.current) return;
        if (adapter.isWebNotRunningError(cause)) {
          clearCachedWebAccessState(adapter.host);
          onWebNotRunning?.();
          return;
        }
        const nextView = viewOfError(cause);
        if (nextView.kind === "disabled") {
          clearCachedWebAccessState(adapter.host);
          setView(nextView);
          return;
        }
        if (!hasReadyDataRef.current) {
          setView(nextView);
        }
      },
    );
    return () => {
      appliedSeqRef.current = ++requestSeqRef.current;
      controller.abort();
    };
  }, [adapter, applyIfLatest, onWebNotRunning]);
  const relayState = view.kind === "ready" ? view.data.relay?.state : undefined;
  const relaySettling = relayState !== undefined && relayPreparing(relayState);
  useEffect(() => {
    if (view.kind !== "ready") return;
    const relay = view.data.relay;
    const outdated =
      relay !== undefined &&
      relay.enabled &&
      relay.kind === "self-hosted" &&
      relay.protocol === "v2" &&
      relay.state.status === "connected" &&
      isSelfHostedRelayOutdated(relay.v2CustomServerVersion, relay.v2LatestVersion) !== null;
    setSelfHostedRelayUpdateAvailable(outdated);
  }, [view]);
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
      readLatest();
    }, 2_000);
    return () => clearTimeout(timer);
  }, [relaySettling, view, readLatest]);
  useEffect(() => {
    return subscribeRelayStateChanged(() => {
      readLatest();
    });
  }, [readLatest]);
  const refresh = async (): Promise<WebAccessState> => {
    const seq = ++requestSeqRef.current;
    const data = await adapter.accessToken.get();
    applyIfLatest(seq, data);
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
      <div role="status" aria-busy="true" className={css.tabbedBody}>
        <span className={css.srOnly}>{t("connectDevices.loading")}</span>
        <SettingsGroup aria-label={t("connectDevices.loading")}>
          <div className={css.skeletonBody} aria-hidden="true">
            <div className={css.methodGrid}>
              <Skeleton height={58} radius="var(--dsw-radius-md)" />
              <Skeleton height={58} radius="var(--dsw-radius-md)" />
            </div>
            <div className={css.skeletonRow}>
              <Skeleton width="55%" height={14} radius="var(--dsw-radius-xs)" />
              <Skeleton width={76} height={30} radius="var(--dsw-radius-sm)" />
            </div>
          </div>
        </SettingsGroup>
        <SettingsGroup aria-label={t("connectDevices.loading")}>
          <div className={css.skeletonBody} aria-hidden="true">
            <div className={css.skeletonRow}>
              <Skeleton width="38%" height={12} radius="var(--dsw-radius-xs)" />
              <Skeleton width={76} height={30} radius="var(--dsw-radius-sm)" />
            </div>
          </div>
        </SettingsGroup>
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
    <div className={css.groups}>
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
            ? async (options?: { force?: boolean }) => {
                const nodes = await adapter.accessToken.probeRelayNodes?.(options);
                await refresh().catch(() => undefined);
                return nodes;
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
      <SettingsGroup aria-label={t("connectDevices.manageTitle")}>
        {data.projectSharing !== undefined && (
          <SettingsRow
            title={t("connectDevices.projectSharing")}
            description={t(
              !active && !data.projectSharing
                ? "connectDevices.projectSharingRequiresAccess"
                : "connectDevices.projectSharingDescription",
            )}
            control={
              <>
                {!!data.projectLinks?.length && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={working}
                    onClick={() =>
                      void run(async () => {
                        await refresh();
                      })
                    }
                  >
                    {t("connectDevices.refresh")}
                  </Button>
                )}
                <Switch
                  label={t("connectDevices.projectSharing")}
                  checked={data.projectSharing}
                  disabled={working || (!active && !data.projectSharing)}
                  onChange={(enabled) => {
                    void run(async () => {
                      await adapter.accessToken.setProjectSharing(enabled);
                      await refresh();
                    });
                  }}
                />
              </>
            }
          />
        )}
        {data.projectSharing && (
          <ProjectLinkRouteRow
            data={data}
            t={t}
            busy={working}
            onChange={(route) => {
              void run(async () => {
                await adapter.accessToken.setProjectLinkRoute(route);
                await refresh();
              });
            }}
          />
        )}
        {data.projectLinks?.map((link) => (
          <ProjectLinkRow
            key={link.id}
            link={link}
            t={t}
            busy={working}
            canCopy={networkUrls.length > 0}
            run={run}
            onRevoke={() => {
              setError(null);
              setConfirming(link);
            }}
          />
        ))}
        <SettingsRow
          title={t("connectDevices.tokenTitle")}
          description={
            <span title={lastUsedAt === null ? undefined : new Date(lastUsedAt).toLocaleString()}>
              {used === undefined
                ? t("connectDevices.neverUsed")
                : t("connectDevices.lastUsed", {
                    time: t(`connectDevices.relative.${used.unit}`, { n: used.n }),
                  })}
            </span>
          }
          control={
            <>
              <Button
                variant="tinted"
                className={settingsControlStyles.tintedAction}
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
                    <UiIcon icon={CheckIcon} size={14} />
                  ) : (
                    <UiIcon icon={CopyIcon} size={14} />
                  )}
                </span>
                <span>{t(tokenCopied ? "connectDevices.copied" : "connectDevices.copyToken")}</span>
              </Button>
              <Button
                variant="outline"
                className={css.inlineAction}
                disabled={working}
                onClick={() => {
                  setError(null);
                  setConfirming("regenerate");
                }}
              >
                {t("connectDevices.regenerate")}
              </Button>
            </>
          }
        />
        {background !== undefined && (
          <AutostartControl state={background} disabled={working} restored={restored} t={t} />
        )}
        <KeepAwakeControl t={t} />
        {remote && adapter.signOut !== undefined && (
          <SettingsRow
            title={t("connectDevices.signOutRowTitle")}
            description={t("connectDevices.signOutHint")}
            control={
              <Button
                variant="outline"
                className={css.inlineAction}
                disabled={working}
                onClick={() => {
                  setError(null);
                  setConfirming("signOut");
                }}
              >
                {t("connectDevices.signOut")}
              </Button>
            }
          />
        )}
        {canStop && (
          <SettingsRow
            title={t("connectDevices.stopTitleShort")}
            description={t("connectDevices.stopHint")}
            control={
              <Button
                variant="outline"
                className={`${css.inlineAction} ${css.dangerOutline}`}
                disabled={working}
                onClick={() => {
                  setError(null);
                  setConfirming("stop");
                }}
              >
                {t("connectDevices.stop")}
              </Button>
            }
          />
        )}
      </SettingsGroup>
      <SettingsGroup aria-label={t("connectDevices.help")}>
        <MobileGuideCard t={t} />
        <SettingsRow
          data-remote-options=""
          title={t("connectDevices.help")}
          mainClassName={css.expandableRowMain}
          onClick={(event) => {
            if ((event.target as HTMLElement).closest("button, a, input")) return;
            setHelpOpen((open) => !open);
          }}
          control={
            <Button
              variant="ghost"
              size="sm"
              className={css.chevronBtn}
              aria-expanded={helpOpen}
              aria-controls={helpPanelId}
              aria-label={t("connectDevices.help")}
              onClick={() => setHelpOpen((open) => !open)}
            >
              <UiIcon
                icon={AltArrowDownIcon}
                size={15}
                className={
                  helpOpen ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron
                }
              />
            </Button>
          }
          expanded={
            helpOpen ? (
              <div id={helpPanelId} className={css.stack}>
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
            ) : undefined
          }
        />
      </SettingsGroup>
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
            typeof confirming === "object"
              ? {
                  title: t("connectDevices.projectRevokeTitle", { project: confirming.title }),
                  description: t("connectDevices.projectRevokeDescription"),
                  confirmLabel: t("connectDevices.projectRevoke"),
                  action: async () => {
                    await adapter.accessToken.revokeProjectLink(confirming.id);
                    setConfirming(null);
                    await refresh();
                  },
                }
              : confirming === "stop"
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
  const [access, setAccess] = useState<"local" | "remote" | null>(null);
  const [accessRevision, setAccessRevision] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const [startingWeb, setStartingWeb] = useState(false);
  const [openingBrowser, setOpeningBrowser] = useState(false);
  const [serviceError, setServiceError] = useState<string | null>(null);

  const handleWebNotRunning = useCallback(() => {
    setWebNotRunning(true);
  }, []);

  useEffect(() => {
    if (!webNotRunning) prefetchRemotePeers(adapter.remotePeers);
  }, [adapter, webNotRunning, reloadKey]);

  useEffect(() => {
    if (webNotRunning) {
      setAccess(null);
      return;
    }
    const controller = new AbortController();
    void adapter
      .readAuthStatus(controller.signal)
      .then((status) => {
        if (controller.signal.aborted) return;
        setAccess(status.authenticated ? (status.local ? "local" : "remote") : null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAccess(null);
      });
    return () => controller.abort();
  }, [adapter, webNotRunning, reloadKey, activeTab, accessRevision]);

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

  const headerActions =
    !webNotRunning && adapter.openInBrowser !== undefined ? (
      <Button
        variant="outline"
        className={css.inlineAction}
        disabled={openingBrowser}
        aria-busy={openingBrowser}
        onClick={() => void handleOpenInBrowser()}
      >
        <span>
          {t(openingBrowser ? "connectDevices.openingInBrowser" : "connectDevices.openInBrowser")}
        </span>
        <UiIcon icon={LinkSquareIcon} size={13} />
      </Button>
    ) : undefined;

  return (
    <div className={css.host} data-connect-devices>
      <SettingsPage
        title={t("remoteAccess")}
        description={t("connectDevices.pageDescription")}
        actions={headerActions}
        width="wide"
      >
        {!webNotRunning && serviceError !== null && (
          <p className={css.error} role="alert">
            {serviceError}
          </p>
        )}
        {webNotRunning ? (
          <SettingsGroup aria-label={t("connectDevices.webNotRunningTitle")}>
            <div className={css.webStoppedBody} data-connect-web-not-running="">
              <div className={css.webStoppedIcon} aria-hidden="true">
                <UiIcon icon={GlobalIcon} size={20} />
              </div>
              <div className={css.webStoppedCopy}>
                <h3 className={css.subTitle}>{t("connectDevices.webNotRunningTitle")}</h3>
                <p className={css.notice}>{t("connectDevices.webNotRunningDescription")}</p>
              </div>
              <div className={css.actions}>
                {adapter.startWebService !== undefined && (
                  <Button
                    variant="tinted"
                    className={settingsControlStyles.tintedAction}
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
                    className={css.inlineAction}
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
                    <UiIcon icon={LinkSquareIcon} size={13} />
                  </Button>
                )}
              </div>
              {serviceError !== null && (
                <p className={css.error} role="alert">
                  {serviceError}
                </p>
              )}
            </div>
          </SettingsGroup>
        ) : (
          <div className={css.tabbedBody}>
            <div className={css.tabBar}>
              <SlidingTabs<ConnectDevicesTab>
                aria-label={t("connectDevices.tabsLabel")}
                variant="tray"
                size="lg"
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
                <ShareThisComputerPanel
                  key={reloadKey}
                  remote={access === "remote"}
                  t={t}
                  onWebNotRunning={handleWebNotRunning}
                />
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
                  <p className={css.callout} role="note" data-desktop-peers-scope-hint="">
                    <UiIcon icon={InfoCircleIcon} size={14} />
                    <span>{t("connectDevices.desktopPeersScopeHint")}</span>
                  </p>
                )}
                <RemotePeersPanel
                  key={reloadKey}
                  localWeb={adapter.host === "web" && access === "local"}
                  onRefreshAccess={() => setAccessRevision((current) => current + 1)}
                  t={t}
                  onOpenShareTab={() => setConnectDevicesTab("share")}
                  onWebNotRunning={handleWebNotRunning}
                />
              </div>
            )}
          </div>
        )}
      </SettingsPage>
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
