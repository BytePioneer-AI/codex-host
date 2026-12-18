/**
 * Unified "Create workspace" modal aligned with Codex Desktop:
 * optional custom name + source folder card with inline local/remote host switching
 * and inline directory browser (`directoryPicker/*` for local, `remote-peers/*` for remote).
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  Button,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconFolderCloseRegular,
  IconLoadingOutlineRegular,
  IconProjectAddOutlineRegular,
  IconSettingsOutlineRegular,
  Menu,
  Modal,
  Toast,
  Tooltip,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import { remotePeersApi } from "./api.ts";
import type { RemotePeerSummaryWithSsh } from "./ssh-peer-contracts.ts";
import {
  dispatchOpenRemotePeersSettings,
  dispatchRemotePeersUpdated,
  dispatchRemoteWorkspaceCreated,
} from "./remote-peers-events.ts";
import { WorkspaceDirectoryBrowser } from "./WorkspaceDirectoryBrowser.tsx";
import {
  createLocalWorkspaceWithTitle,
  extractErrorMessage,
  folderBasename,
  hasLocalWorkspaceNameConflict,
  LOCAL_HOST_TARGET,
  normalizeLocalDirectoryListing,
  normalizeRemoteDirectoryListing,
  resolveInitialHostTarget,
  type CreateWorkspaceHostTarget,
  type UnifiedDirectoryListing,
} from "./create-workspace-model.ts";
import {
  RemoteWorkspaceDialogController,
  type RemoteWorkspaceDialogFace,
} from "./remote-workspace-dialog-controller.ts";

export { RemoteWorkspaceDialogController, type RemoteWorkspaceDialogFace };
import css from "./RemoteWorkspaceDialog.module.css";

const MANAGE_REMOTE_HOSTS_ID = "::manage-remote-hosts";

type Props = PropsRuntime<"shell.overlay"> &
  PropsLocale<"codexhostImport"> &
  RemoteWorkspaceDialogFace;

function LaptopGlyph({ className }: { className?: string }): ReactNode {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="2.25" y="2.75" width="11.5" height="8" rx="1.5" />
      <path d="M1.25 12.75h13.5" />
    </svg>
  );
}

function isNativePickerUnavailableError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const code = (cause as { code?: unknown }).code;
  return code === "directory-picker/unavailable";
}

export function RemoteWorkspaceDialog({
  controller,
  workspaces,
  pickLocalDirectory,
  listLocalDirectory,
  createLocalDirectory,
  startLocalSession,
  t,
}: Props): ReactNode {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const subscribeWorkspaces = useCallback(
    (listener: () => void) => workspaces.list.subscribe(listener),
    [workspaces.list],
  );
  const getWorkspacesSnapshot = useCallback(() => workspaces.list.getSnapshot(), [workspaces.list]);
  const workspaceSnapshot = useSyncExternalStore(
    subscribeWorkspaces,
    getWorkspacesSnapshot,
    getWorkspacesSnapshot,
  );

  const [peersLoading, setPeersLoading] = useState(false);
  const [peersError, setPeersError] = useState<string | null>(null);
  const [peers, setPeers] = useState<RemotePeerSummaryWithSsh[]>([]);
  const [selectedHost, setSelectedHost] = useState<CreateWorkspaceHostTarget>(LOCAL_HOST_TARGET);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);

  const [nameDraft, setNameDraft] = useState("");
  const [selectedPath, setSelectedPath] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [browserInitialPath, setBrowserInitialPath] = useState<string | undefined>(undefined);
  const [browserCandidatePath, setBrowserCandidatePath] = useState("");
  const [pickingNative, setPickingNative] = useState(false);
  const [nativePickerUnavailable, setNativePickerUnavailable] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sectionMoveErrorToast, setSectionMoveErrorToast] = useState(false);

  const nameComposingRef = useRef(false);
  const nameInputId = useId();
  const hostSelectedByUserRef = useRef(false);
  const dialogContextRef = useRef<{
    open: boolean;
    openToken: number;
    selectedHost: CreateWorkspaceHostTarget;
  }>({ open: state.open, openToken: state.openToken, selectedHost });
  dialogContextRef.current = { open: state.open, openToken: state.openToken, selectedHost };

  const loadPeers = useCallback(
    (openOptions: CreateWorkspaceOpenOptions, cancelledRef: { current: boolean }): void => {
      setPeersLoading(true);
      setPeersError(null);
      void remotePeersApi
        .list()
        .then((result) => {
          if (cancelledRef.current) return;
          setPeers(result.peers);
          if (!hostSelectedByUserRef.current) {
            setSelectedHost(resolveInitialHostTarget(openOptions, result.peers));
          }
        })
        .catch((cause: unknown) => {
          if (cancelledRef.current) return;
          setPeers([]);
          setPeersError(extractErrorMessage(cause));
          if (!hostSelectedByUserRef.current) {
            setSelectedHost(LOCAL_HOST_TARGET);
          }
        })
        .finally(() => {
          if (!cancelledRef.current) setPeersLoading(false);
        });
    },
    [],
  );

  useEffect(() => {
    if (!state.open) return;
    const cancelledRef = { current: false };
    hostSelectedByUserRef.current = false;
    setHostMenuOpen(false);
    setNameDraft("");
    setSelectedPath("");
    setBrowsing(false);
    setBrowserInitialPath(undefined);
    setBrowserCandidatePath("");
    setPickingNative(false);
    setSubmitError(null);
    setSectionMoveErrorToast(false);
    setSelectedHost(
      state.initialHostId !== undefined && state.initialHostId.startsWith("remote-peer:")
        ? state.initialHostId
        : LOCAL_HOST_TARGET,
    );

    loadPeers(
      {
        ...(state.initialHostId === undefined ? {} : { hostId: state.initialHostId }),
        ...(state.preferRemote === undefined ? {} : { preferRemote: state.preferRemote }),
      },
      cancelledRef,
    );

    return () => {
      cancelledRef.current = true;
    };
  }, [state.open, state.openToken, state.initialHostId, state.preferRemote, loadPeers]);

  const selectablePeers = useMemo(() => {
    const enabled = peers.filter((peer) => peer.enabled);
    if (
      selectedHost !== LOCAL_HOST_TARGET &&
      !enabled.some((peer) => peer.hostId === selectedHost)
    ) {
      const explicitDisabled = peers.find((peer) => peer.hostId === selectedHost);
      if (explicitDisabled !== undefined) return [explicitDisabled, ...enabled];
    }
    return enabled;
  }, [peers, selectedHost]);

  const activePeer = useMemo(
    () =>
      selectedHost === LOCAL_HOST_TARGET
        ? null
        : (selectablePeers.find((peer) => peer.hostId === selectedHost) ?? null),
    [selectablePeers, selectedHost],
  );
  const workspaceRemoteMeta = useMemo(
    () =>
      selectedHost === LOCAL_HOST_TARGET
        ? undefined
        : workspaceSnapshot.items.find((w) => w.remote?.hostId === selectedHost)?.remote,
    [selectedHost, workspaceSnapshot.items],
  );

  const isLocal = selectedHost === LOCAL_HOST_TARGET;
  const isRemotePeerConnected =
    activePeer !== null && activePeer.enabled && activePeer.state === "connected";
  const isWaitingForInitialPeer = !isLocal && activePeer === null && peersLoading;
  const isRemotePeerOffline = !isLocal && !isWaitingForInitialPeer && !isRemotePeerConnected;
  const canPickLocalNative =
    isLocal && pickLocalDirectory !== undefined && !nativePickerUnavailable;
  const canBrowseActiveHost = isLocal
    ? listLocalDirectory !== undefined || canPickLocalNative
    : isRemotePeerConnected;

  const effectivePath = browsing ? browserCandidatePath : selectedPath;
  const effectiveFolderName = useMemo(() => folderBasename(effectivePath), [effectivePath]);

  const localNameConflict = useMemo(
    () =>
      isLocal
        ? hasLocalWorkspaceNameConflict(workspaceSnapshot.items, nameDraft, effectivePath)
        : false,
    [isLocal, workspaceSnapshot.items, nameDraft, effectivePath],
  );

  const listActiveDirs = useCallback(
    async (path?: string, signal?: AbortSignal): Promise<UnifiedDirectoryListing> => {
      if (isLocal) {
        if (listLocalDirectory === undefined) {
          throw new Error(t("createWorkspace.localBrowseUnavailable"));
        }
        return normalizeLocalDirectoryListing(await listLocalDirectory(path, signal));
      }
      if (activePeer === null) {
        throw new Error(t("remoteWorkspace.noConnectedPeersTitle"));
      }
      return normalizeRemoteDirectoryListing(
        await remotePeersApi.listDirs(activePeer.peerId, path),
      );
    },
    [activePeer, isLocal, listLocalDirectory, t],
  );

  const createActiveDir = useCallback(
    async (parentPath: string, name: string): Promise<string> => {
      if (isLocal) {
        if (createLocalDirectory === undefined) {
          throw new Error(t("createWorkspace.localBrowseUnavailable"));
        }
        return createLocalDirectory(parentPath, name);
      }
      if (activePeer === null) {
        throw new Error(t("remoteWorkspace.noConnectedPeersTitle"));
      }
      const created = await remotePeersApi.createDir(activePeer.peerId, parentPath, name);
      return created.path;
    },
    [activePeer, createLocalDirectory, isLocal, t],
  );

  if (!state.open) {
    return sectionMoveErrorToast ? (
      <Toast
        text={t("createWorkspace.sectionMoveFailed")}
        onDone={() => setSectionMoveErrorToast(false)}
      />
    ) : null;
  }

  const close = (): void => {
    if (!submitting && !pickingNative) controller.close();
  };

  const handleSelectHost = (nextId: string): void => {
    setHostMenuOpen(false);
    if (submitting || pickingNative) return;
    if (nextId === MANAGE_REMOTE_HOSTS_ID) {
      controller.close();
      dispatchOpenRemotePeersSettings();
      return;
    }
    if (nextId === selectedHost) return;
    hostSelectedByUserRef.current = true;
    setSelectedHost(nextId);
    setSelectedPath("");
    setBrowserInitialPath(undefined);
    setBrowserCandidatePath("");
    setSubmitError(null);
    setSectionMoveErrorToast(false);
    const nextPeer =
      nextId === LOCAL_HOST_TARGET
        ? null
        : (selectablePeers.find((peer) => peer.hostId === nextId) ?? null);
    const nextBrowseable =
      nextId === LOCAL_HOST_TARGET
        ? listLocalDirectory !== undefined
        : nextPeer !== null && nextPeer.enabled && nextPeer.state === "connected";
    if (!nextBrowseable) {
      setBrowsing(false);
    }
  };

  const handleOpenBrowser = (startPath?: string): void => {
    if (!canBrowseActiveHost || submitting || pickingNative) return;
    setSubmitError(null);
    setSectionMoveErrorToast(false);
    setBrowserInitialPath(startPath || undefined);
    setBrowsing(true);
  };

  const handleConfirmFolder = (path: string): void => {
    setSelectedPath(path);
    setBrowserCandidatePath(path);
    setBrowsing(false);
    setSubmitError(null);
    setSectionMoveErrorToast(false);
  };

  const handlePickLocalFolder = async (fallbackStartPath?: string): Promise<void> => {
    if (!isLocal || !pickLocalDirectory || submitting || pickingNative) return;
    const expectedToken = state.openToken;
    const expectedHost = selectedHost;
    setHostMenuOpen(false);
    setPickingNative(true);
    setSubmitError(null);
    setSectionMoveErrorToast(false);
    const isStillCurrent = (): boolean => {
      const current = dialogContextRef.current;
      return (
        current.open && current.openToken === expectedToken && current.selectedHost === expectedHost
      );
    };
    try {
      const picked = await pickLocalDirectory();
      if (!isStillCurrent()) return;
      if (picked !== null && picked.trim() !== "") {
        handleConfirmFolder(picked.trim());
      }
    } catch (cause: unknown) {
      if (!isStillCurrent()) return;
      if (isNativePickerUnavailableError(cause)) {
        setNativePickerUnavailable(true);
        if (listLocalDirectory !== undefined) {
          setBrowserInitialPath(fallbackStartPath || undefined);
          setBrowsing(true);
        } else {
          setSubmitError(t("createWorkspace.localBrowseUnavailable"));
        }
      } else {
        setSubmitError(extractErrorMessage(cause));
      }
    } finally {
      if (dialogContextRef.current.openToken === expectedToken) {
        setPickingNative(false);
      }
    }
  };

  const handleChooseFolder = (startPath?: string): void => {
    if (canPickLocalNative) {
      void handlePickLocalFolder(startPath);
      return;
    }
    handleOpenBrowser(startPath);
  };

  const canSubmit =
    !submitting &&
    !pickingNative &&
    !isRemotePeerOffline &&
    !isWaitingForInitialPeer &&
    effectivePath.trim() !== "" &&
    !localNameConflict;

  const handleSubmit = async (): Promise<void> => {
    const targetPath = effectivePath.trim();
    if (!canSubmit || targetPath === "") return;
    const customTitle = nameDraft.trim();
    setSubmitting(true);
    setSubmitError(null);
    setSectionMoveErrorToast(false);
    try {
      if (isLocal) {
        const outcome = await createLocalWorkspaceWithTitle(
          workspaces,
          targetPath,
          customTitle,
          state.sectionId,
        );
        if (outcome.renameError !== undefined) {
          setSubmitError(t("createWorkspace.error.renameFailed", { message: outcome.renameError }));
          return;
        }
        if (outcome.sectionMoveError !== undefined) {
          setSectionMoveErrorToast(true);
        }
        startLocalSession?.(outcome.workspace.workspaceId);
        controller.close();
        return;
      }

      if (activePeer === null) return;
      const created = await remotePeersApi.createWorkspace({
        peerId: activePeer.peerId,
        path: targetPath,
        ...(customTitle !== "" ? { title: customTitle } : {}),
      });
      dispatchRemotePeersUpdated();
      dispatchRemoteWorkspaceCreated({
        hostId: activePeer.hostId,
        path: targetPath,
        ...(created.workspaceId !== undefined ? { workspaceId: created.workspaceId } : {}),
      });
      controller.close();
    } catch (cause: unknown) {
      setSubmitError(
        t("createWorkspace.error.createFailed", { message: extractErrorMessage(cause) }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleNameKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (
      event.key === "Enter" &&
      !nameComposingRef.current &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      if (canSubmit) void handleSubmit();
    }
  };

  const activeHostLabel = isLocal
    ? t("createWorkspace.thisComputer")
    : (activePeer?.name ??
      workspaceRemoteMeta?.displayName ??
      selectedHost.replace(/^remote-peer:/u, ""));
  const activeHostDotColor =
    !isLocal && (activePeer !== null || workspaceRemoteMeta !== undefined)
      ? resolveRemotePeerColor(
          activePeer?.hostId ?? selectedHost,
          activePeer?.color ?? workspaceRemoteMeta?.color,
        )
      : undefined;
  const activeHostDotState = activePeer
    ? activePeer.enabled
      ? activePeer.state
      : "disconnected"
    : (workspaceRemoteMeta?.state ?? "connecting");

  const hostStatusText = (peer: RemotePeerSummaryWithSsh): string =>
    peer.state === "connecting"
      ? t("createWorkspace.hostStatus.connecting")
      : t("createWorkspace.hostStatus.offline");

  const hostMenuItems: MenuEntry[] = [
    {
      id: LOCAL_HOST_TARGET,
      label: t("createWorkspace.thisComputer"),
      icon: <LaptopGlyph className={css.menuLocalIcon} />,
    },
    ...(selectablePeers.length > 0
      ? [
          { type: "separator" as const, id: "remote-peers-separator" },
          ...selectablePeers.map((peer) => {
            const connected = peer.enabled && peer.state === "connected";
            return {
              id: peer.hostId,
              label: (
                <span className={css.menuPeerLabel}>
                  <span className={css.menuPeerName}>{peer.name}</span>
                  {!connected && <span className={css.menuPeerStatus}>{hostStatusText(peer)}</span>}
                </span>
              ),
              icon: (
                <span
                  className={css.peerDot}
                  data-state={peer.enabled ? peer.state : "disconnected"}
                  data-color={resolveRemotePeerColor(peer.hostId, peer.color)}
                  aria-hidden="true"
                />
              ),
            };
          }),
        ]
      : []),
    { type: "separator" as const, id: "manage-remote-separator" },
    {
      id: MANAGE_REMOTE_HOSTS_ID,
      label: t("createWorkspace.manageRemoteHosts"),
      icon: <IconSettingsOutlineRegular size={14} />,
    },
  ];

  const prefixText = t("createWorkspace.addFolderPrefix");
  const suffixText = t("createWorkspace.addFolderSuffix");

  const renderHostSwitcher = (compact = false): ReactNode => (
    <Menu
      open={hostMenuOpen}
      onClose={() => setHostMenuOpen(false)}
      portal
      align={compact ? "start" : "center"}
      items={hostMenuItems}
      selectedId={selectedHost}
      onSelect={handleSelectHost}
      anchor={
        <button
          type="button"
          className={clsx(css.hostTrigger, compact && css.hostTriggerCompact)}
          aria-label={t("createWorkspace.switchHost")}
          aria-haspopup="menu"
          aria-expanded={hostMenuOpen}
          disabled={submitting || pickingNative}
          data-create-workspace-host-trigger=""
          onClick={() => setHostMenuOpen((prev) => !prev)}
        >
          {prefixText !== "" && <span className={css.hostSentenceMuted}>{prefixText}</span>}
          <span className={css.hostSentenceTarget}>
            {!isLocal && activeHostDotColor !== undefined && (
              <span
                className={css.peerDot}
                data-state={activeHostDotState}
                data-color={activeHostDotColor}
                aria-hidden="true"
              />
            )}
            <span className={css.hostSentenceName}>{activeHostLabel}</span>
          </span>
          {suffixText !== "" && <span className={css.hostSentenceMuted}>{suffixText}</span>}
          <IconChevronDownOutlineRegular size={13} className={css.hostChevron} />
        </button>
      }
    />
  );

  const namePlaceholder =
    effectiveFolderName !== ""
      ? t("createWorkspace.namePlaceholderDefault", { name: effectiveFolderName })
      : t("createWorkspace.namePlaceholder");

  return (
    <Modal
      open={state.open}
      onClose={close}
      title={t("createWorkspace.title")}
      headless
      className={css.dialog}
    >
      <div className={css.header}>
        <h2 className={css.title}>{t("createWorkspace.title")}</h2>
        <button
          type="button"
          className={css.closeButton}
          aria-label={t("connectDevices.close")}
          disabled={submitting}
          onClick={close}
        >
          <IconCloseOutlineRegular size={15} />
        </button>
      </div>

      <div className={css.body}>
        <div className={css.nameFieldGroup}>
          <label htmlFor={nameInputId} className={css.srOnly}>
            {t("createWorkspace.nameLabel")}
          </label>
          <div className={clsx(css.nameInputBox, localNameConflict && css.nameInputBoxError)}>
            <span className={css.nameInputIconSlot} aria-hidden="true">
              <IconFolderCloseRegular size={16} />
            </span>
            <input
              id={nameInputId}
              type="text"
              className={css.nameInput}
              data-modal-autofocus=""
              value={nameDraft}
              disabled={submitting}
              maxLength={255}
              placeholder={namePlaceholder}
              onChange={(event) => {
                setNameDraft(event.target.value);
                setSubmitError(null);
                setSectionMoveErrorToast(false);
              }}
              onCompositionStart={() => {
                nameComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                nameComposingRef.current = false;
              }}
              onKeyDown={handleNameKeyDown}
            />
          </div>
          {localNameConflict && (
            <p className={css.fieldError} role="alert">
              {t("createWorkspace.error.duplicateName", { name: nameDraft.trim() })}
            </p>
          )}
        </div>

        <div className={css.sourceSection}>
          <div className={css.sectionLabel}>{t("createWorkspace.sourceFolder")}</div>

          <div
            className={css.sourceCard}
            data-source-state={browsing ? "browsing" : selectedPath ? "selected" : "empty"}
          >
            {isWaitingForInitialPeer ? (
              <div className={css.emptyCardBody}>
                {renderHostSwitcher(false)}
                <div className={css.inlineStatus}>
                  <span className={css.spinner}>
                    <IconLoadingOutlineRegular size={15} />
                  </span>
                  <span>{t("remoteWorkspace.loadingPeers")}</span>
                </div>
              </div>
            ) : isRemotePeerOffline ? (
              <div className={css.emptyCardBody}>
                {renderHostSwitcher(false)}
                <p className={css.offlineDesc}>
                  {t("createWorkspace.offlineHostDesc", {
                    name: activeHostLabel,
                    status: activePeer
                      ? hostStatusText(activePeer)
                      : t("createWorkspace.hostStatus.offline"),
                  })}
                </p>
                <div className={css.offlineActions}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={submitting}
                    onClick={() => handleSelectHost(LOCAL_HOST_TARGET)}
                  >
                    {t("createWorkspace.switchToLocal")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={submitting}
                    onClick={() => handleSelectHost(MANAGE_REMOTE_HOSTS_ID)}
                  >
                    {t("createWorkspace.manageRemoteHosts")}
                  </Button>
                </div>
              </div>
            ) : browsing ? (
              <div className={css.browsingCardBody}>
                <div className={css.cardTopBar}>
                  <div className={css.cardTopHost}>{renderHostSwitcher(true)}</div>
                  <div className={css.cardTopActions}>
                    {canPickLocalNative && (
                      <button
                        type="button"
                        className={css.cardLinkBtn}
                        disabled={submitting || pickingNative}
                        data-create-workspace-system-picker=""
                        onClick={() =>
                          void handlePickLocalFolder(browserCandidatePath || selectedPath)
                        }
                      >
                        {pickingNative
                          ? t("createWorkspace.pickingFolder")
                          : t("createWorkspace.useSystemPicker")}
                      </button>
                    )}
                    <button
                      type="button"
                      className={css.cardLinkBtn}
                      disabled={submitting || pickingNative}
                      onClick={() => setBrowsing(false)}
                    >
                      {t("createWorkspace.collapseBrowser")}
                    </button>
                  </div>
                </div>
                <WorkspaceDirectoryBrowser
                  hostKey={isLocal ? LOCAL_HOST_TARGET : (activePeer?.peerId ?? selectedHost)}
                  initialPath={browserInitialPath}
                  disabled={submitting || pickingNative}
                  listDirs={listActiveDirs}
                  createDir={createActiveDir}
                  onCandidatePathChange={setBrowserCandidatePath}
                  onConfirmFolder={handleConfirmFolder}
                  t={t}
                />
              </div>
            ) : selectedPath !== "" ? (
              <div className={css.selectedCardBody}>
                <div className={css.cardTopBar}>
                  <div className={css.cardTopHost}>{renderHostSwitcher(true)}</div>
                </div>
                <div className={css.selectedFolderRow}>
                  <span className={css.selectedFolderIcon} aria-hidden="true">
                    <IconFolderCloseRegular size={17} />
                  </span>
                  <div className={css.selectedFolderCopy}>
                    <div className={css.selectedFolderName}>{folderBasename(selectedPath)}</div>
                    <div className={css.selectedFolderPath} title={selectedPath}>
                      {selectedPath}
                    </div>
                  </div>
                  <div className={css.selectedFolderActions}>
                    <button
                      type="button"
                      className={css.changeBtn}
                      disabled={submitting || pickingNative || !canBrowseActiveHost}
                      onClick={() => handleChooseFolder(selectedPath)}
                    >
                      {pickingNative
                        ? t("createWorkspace.pickingFolder")
                        : t("createWorkspace.changeFolder")}
                    </button>
                    <Tooltip label={t("createWorkspace.clearFolder")} side="top" delayMs={400}>
                      <button
                        type="button"
                        className={css.clearFolderBtn}
                        aria-label={t("createWorkspace.clearFolder")}
                        disabled={submitting || pickingNative}
                        onClick={() => {
                          setSelectedPath("");
                          setBrowserCandidatePath("");
                          setSubmitError(null);
                          setSectionMoveErrorToast(false);
                        }}
                      >
                        <IconCloseOutlineRegular size={13} />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              </div>
            ) : (
              <div className={css.emptyCardBody}>
                {renderHostSwitcher(false)}
                {canBrowseActiveHost ? (
                  <>
                    <button
                      type="button"
                      className={css.addFolderPill}
                      disabled={submitting || pickingNative}
                      data-create-workspace-add-folder=""
                      onClick={() => handleChooseFolder()}
                    >
                      {pickingNative ? (
                        <span className={css.spinner}>
                          <IconLoadingOutlineRegular size={15} />
                        </span>
                      ) : (
                        <IconProjectAddOutlineRegular size={15} className={css.addFolderPillIcon} />
                      )}
                      <span>
                        {pickingNative
                          ? t("createWorkspace.pickingFolder")
                          : t("createWorkspace.addFolderButton")}
                      </span>
                    </button>
                    {canPickLocalNative && listLocalDirectory !== undefined && (
                      <button
                        type="button"
                        className={css.inlineBrowseLink}
                        disabled={submitting || pickingNative}
                        data-create-workspace-browse-inline=""
                        onClick={() => handleOpenBrowser()}
                      >
                        {t("createWorkspace.browseInline")}
                      </button>
                    )}
                  </>
                ) : (
                  <p className={css.offlineDesc}>{t("createWorkspace.localBrowseUnavailable")}</p>
                )}
              </div>
            )}
          </div>

          {peersError !== null && isLocal && (
            <p className={css.subtleHint} role="status">
              {t("createWorkspace.peersLoadFailed")}
            </p>
          )}
        </div>

        {submitError !== null && (
          <p className={css.error} role="alert">
            {submitError}
          </p>
        )}
      </div>

      <div className={css.footer}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={css.cancelBtn}
          disabled={submitting}
          onClick={close}
        >
          {t("connectDevices.cancel")}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          className={css.submitBtn}
          disabled={!canSubmit}
          aria-busy={submitting}
          data-create-workspace-submit=""
          onClick={() => void handleSubmit()}
        >
          {submitting ? t("createWorkspace.creating") : t("createWorkspace.submit")}
        </Button>
      </div>
    </Modal>
  );
}
