/**
 * Unified "Create workspace" & "Workspace settings" modal aligned with Codex Desktop:
 * - Create mode: optional custom name + local multi-root or remote single-root folder card
 *   with inline host switching and inline directory browser (`WorkspaceDirectoryBrowser`).
 * - Edit mode: rename + multi-root folder management + native multi-folder Harness badges +
 *   Default Harness selector + dirty-field delta save with optimistic concurrency + remove action.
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
  StateDot,
  IconProjectAddOutlineRegular,
  IconSettingsOutlineRegular,
  Menu,
  Modal,
  Toast,
  Tooltip,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  MAX_WORKSPACE_ROOT_PATHS,
  workspaceRootPathKey,
  type ProjectHarnessSelection,
} from "@codexhost/shared-contracts";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import { remotePeersApi } from "./api.ts";
import type { RemotePeerSummaryWithSsh } from "./ssh-peer-contracts.ts";
import {
  dispatchOpenRemotePeersSettings,
  dispatchRemotePeersUpdated,
  dispatchRemoteWorkspaceCreated,
  dispatchRequestDeleteWorkspace,
} from "./remote-peers-events.ts";
import { WorkspaceDirectoryBrowser } from "./WorkspaceDirectoryBrowser.tsx";
import {
  callWorkspaceSettings,
  createLocalMultiRootWorkspace,
  extractErrorMessage,
  folderBasename,
  hasLocalWorkspaceNameConflict,
  LOCAL_HOST_TARGET,
  normalizeLocalDirectoryListing,
  normalizeRemoteDirectoryListing,
  parentDirectoryOf,
  resolveInitialHostTarget,
  sameRootPaths,
  type CreateWorkspaceHostTarget,
  type CreateWorkspaceOpenOptions,
  type UnifiedDirectoryListing,
  type WorkspaceSettingsResponse,
} from "./create-workspace-model.ts";
import {
  RemoteWorkspaceDialogController,
  type RemoteWorkspaceDialogFace,
} from "./remote-workspace-dialog-controller.ts";
import {
  MultiRootEngineSupportStrip,
  WorkspaceDefaultHarnessSection,
} from "./WorkspaceDefaultHarnessSection.tsx";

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

export function RemoteWorkspaceDialog({
  controller,
  workspaces,
  listLocalDirectory,
  createLocalDirectory,
  startLocalSession,
  startRemoteProjectlessSession,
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

  const isEdit = state.mode === "edit" && state.workspaceId !== undefined;

  const [peersLoading, setPeersLoading] = useState(false);
  const [peersError, setPeersError] = useState<string | null>(null);
  const [peers, setPeers] = useState<RemotePeerSummaryWithSsh[]>([]);
  const [selectedHost, setSelectedHost] = useState<CreateWorkspaceHostTarget>(LOCAL_HOST_TARGET);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);

  const [nameDraft, setNameDraft] = useState("");
  const [rootPaths, setRootPaths] = useState<string[]>([]);
  const [browsing, setBrowsing] = useState(false);
  const [replaceIndex, setReplaceIndex] = useState<number | null>(null);
  const [browserInitialPath, setBrowserInitialPath] = useState<string | undefined>(undefined);
  const [browserCandidatePath, setBrowserCandidatePath] = useState("");
  const [projectless, setProjectless] = useState(false);
  const [folderNotice, setFolderNotice] = useState<string | null>(null);

  // Edit-mode workspace/settings state
  const [settingsConfig, setSettingsConfig] = useState<WorkspaceSettingsResponse | undefined>(
    undefined,
  );
  const [settingsLoadFailed, setSettingsLoadFailed] = useState(false);
  const [harnessMode, setHarnessMode] = useState<ProjectHarnessSelection["mode"]>("global");
  const [harnessId, setHarnessId] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sectionMoveErrorToast, setSectionMoveErrorToast] = useState(false);

  const nameComposingRef = useRef(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputId = useId();
  const hostSelectedByUserRef = useRef(false);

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
            setProjectless(false);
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
    setBrowsing(false);
    setReplaceIndex(null);
    setBrowserInitialPath(undefined);
    setBrowserCandidatePath("");
    setFolderNotice(null);
    setSubmitError(null);
    setSectionMoveErrorToast(false);

    if (state.mode === "edit" && state.workspaceId !== undefined) {
      const workspaceId = state.workspaceId;
      const fallbackRoots = state.initialRootPaths ? [...state.initialRootPaths] : [];
      setSelectedHost(LOCAL_HOST_TARGET);
      setProjectless(false);
      setNameDraft(state.initialTitle ?? "");
      setRootPaths(fallbackRoots);
      setSettingsConfig(undefined);
      setSettingsLoadFailed(false);
      setHarnessMode("global");
      setHarnessId("");

      const abort = new AbortController();
      void callWorkspaceSettings({ workspaceId }, abort.signal)
        .then((response) => {
          if (abort.signal.aborted) return;
          setSettingsConfig(response);
          setNameDraft(response.title);
          setRootPaths(response.rootPaths.length > 0 ? response.rootPaths : fallbackRoots);
          setHarnessMode(response.selection.mode);
          setHarnessId(response.selection.mode === "manual" ? response.selection.harnessId : "");
        })
        .catch(() => {
          if (!abort.signal.aborted) setSettingsLoadFailed(true);
        });
      return () => {
        abort.abort();
      };
    }

    setSettingsConfig(undefined);
    setSettingsLoadFailed(false);
    setNameDraft("");
    setRootPaths([]);
    setProjectless(false);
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
  }, [
    state.open,
    state.openToken,
    state.mode,
    state.workspaceId,
    state.initialTitle,
    state.initialRootPaths,
    state.initialHostId,
    state.preferRemote,
    loadPeers,
  ]);

  // Restore initial keyboard focus to the workspace name input once Edit settings finish loading.
  useEffect(() => {
    if (!state.open || !isEdit || settingsConfig === undefined) return;
    const input = nameInputRef.current;
    if (!input) return;
    const active = document.activeElement;
    if (active === null || active === document.body || active.closest("[role='dialog']") !== null) {
      input.focus();
      input.select();
    }
  }, [state.open, isEdit, settingsConfig]);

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

  const isLocal = isEdit || selectedHost === LOCAL_HOST_TARGET;
  const isRemotePeerConnected =
    activePeer !== null && activePeer.enabled && activePeer.state === "connected";
  const canStartProjectless =
    startRemoteProjectlessSession !== undefined &&
    !isLocal &&
    isRemotePeerConnected &&
    activePeer?.supportsProjectlessWorkspaces === true;
  // A no-project choice only holds while the current host still offers it.
  const projectlessSelected = projectless && canStartProjectless;
  const isWaitingForInitialPeer = !isLocal && activePeer === null && peersLoading;
  const isRemotePeerOffline = !isLocal && !isWaitingForInitialPeer && !isRemotePeerConnected;
  const canBrowseActiveHost = isLocal ? listLocalDirectory !== undefined : isRemotePeerConnected;

  const effectivePrimaryPath = rootPaths[0] ?? (browsing ? browserCandidatePath : "");
  const effectiveFolderName = useMemo(
    () => folderBasename(effectivePrimaryPath),
    [effectivePrimaryPath],
  );

  const localNameConflict = useMemo(
    () =>
      isLocal
        ? hasLocalWorkspaceNameConflict(
            workspaceSnapshot.items,
            nameDraft,
            isEdit ? undefined : effectivePrimaryPath,
            isEdit ? state.workspaceId : undefined,
          )
        : false,
    [isLocal, workspaceSnapshot.items, nameDraft, isEdit, effectivePrimaryPath, state.workspaceId],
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

  // Edit-mode dirty flags and validation (untouched unavailable Harness never blocks saving other fields).
  const trimmedName = nameDraft.trim();
  const titleChanged =
    isEdit && settingsConfig !== undefined && trimmedName !== settingsConfig.title;
  const rootsChanged =
    isEdit && settingsConfig !== undefined && !sameRootPaths(rootPaths, settingsConfig.rootPaths);
  const harnessChanged =
    isEdit &&
    settingsConfig !== undefined &&
    (harnessMode !== settingsConfig.selection.mode ||
      (harnessMode === "manual" &&
        (settingsConfig.selection.mode !== "manual" ||
          harnessId !== settingsConfig.selection.harnessId)));
  const selectedHarnessUnavailable =
    isEdit &&
    harnessMode === "manual" &&
    !settingsConfig?.harnesses.some((item) => item.id === harnessId);
  const editUnchanged = !titleChanged && !rootsChanged && !harnessChanged;
  const editInvalid =
    settingsConfig === undefined ||
    trimmedName === "" ||
    (titleChanged && localNameConflict) ||
    rootPaths.length === 0 ||
    rootPaths.length > MAX_WORKSPACE_ROOT_PATHS ||
    (harnessChanged &&
      harnessMode === "manual" &&
      (harnessId === "" || selectedHarnessUnavailable));

  if (!state.open) {
    return sectionMoveErrorToast ? (
      <Toast
        text={t("createWorkspace.sectionMoveFailed")}
        onDone={() => setSectionMoveErrorToast(false)}
      />
    ) : null;
  }

  const close = (): void => {
    if (!submitting) controller.close();
  };

  const handleSelectHost = (nextId: string): void => {
    setHostMenuOpen(false);
    if (nextId === MANAGE_REMOTE_HOSTS_ID) {
      controller.close();
      dispatchOpenRemotePeersSettings();
      return;
    }
    if (nextId === selectedHost) return;
    hostSelectedByUserRef.current = true;
    setSelectedHost(nextId);
    setRootPaths([]);
    setProjectless(false);
    setReplaceIndex(null);
    setBrowserInitialPath(undefined);
    setBrowserCandidatePath("");
    setFolderNotice(null);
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

  const handleOpenBrowser = (startPath?: string, nextReplaceIndex: number | null = null): void => {
    if (!canBrowseActiveHost || submitting) return;
    setFolderNotice(null);
    setSubmitError(null);
    setSectionMoveErrorToast(false);
    setProjectless(false);
    setReplaceIndex(nextReplaceIndex);
    setBrowserInitialPath(startPath || undefined);
    setBrowsing(true);
  };

  const handleConfirmFolder = (pickedPath: string): void => {
    const trimmed = pickedPath.trim();
    if (!trimmed) return;
    if (!isLocal) {
      setRootPaths([trimmed]);
      setBrowserCandidatePath(trimmed);
      setReplaceIndex(null);
      setBrowsing(false);
      setFolderNotice(null);
      setSubmitError(null);
      return;
    }
    const key = workspaceRootPathKey(trimmed);
    const duplicate = rootPaths.some(
      (existing, index) => index !== replaceIndex && workspaceRootPathKey(existing) === key,
    );
    if (duplicate) {
      setFolderNotice(t("createWorkspace.duplicateFolder"));
      setBrowsing(false);
      setReplaceIndex(null);
      return;
    }
    if (replaceIndex === null && rootPaths.length >= MAX_WORKSPACE_ROOT_PATHS) {
      setFolderNotice(t("createWorkspace.tooManyFolders", { max: MAX_WORKSPACE_ROOT_PATHS }));
      setBrowsing(false);
      return;
    }
    setRootPaths((previous) => {
      if (replaceIndex !== null && replaceIndex >= 0 && replaceIndex < previous.length) {
        return previous.map((entry, idx) => (idx === replaceIndex ? trimmed : entry));
      }
      return [...previous, trimmed];
    });
    setBrowserCandidatePath(trimmed);
    setReplaceIndex(null);
    setBrowsing(false);
    setFolderNotice(null);
    setSubmitError(null);
    setSectionMoveErrorToast(false);
  };

  const handleSetPrimaryFolder = (index: number): void => {
    if (index <= 0 || index >= rootPaths.length) return;
    setFolderNotice(null);
    setSubmitError(null);
    setRootPaths((previous) => {
      const target = previous[index]!;
      return [target, ...previous.filter((_, idx) => idx !== index)];
    });
  };

  const handleRemoveFolder = (index: number): void => {
    if (isEdit && rootPaths.length <= 1) return;
    setFolderNotice(null);
    setSubmitError(null);
    setRootPaths((previous) => previous.filter((_, idx) => idx !== index));
    if (!isEdit && rootPaths.length === 1) {
      setBrowserCandidatePath("");
    }
  };

  const createPathsToSubmit = rootPaths;

  const canSubmit = isEdit
    ? !submitting && !editUnchanged && !editInvalid
    : !submitting &&
      !browsing &&
      !isRemotePeerOffline &&
      !isWaitingForInitialPeer &&
      (projectlessSelected || rootPaths.length > 0) &&
      !localNameConflict;

  const handleSubmit = async (): Promise<void> => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    setSectionMoveErrorToast(false);
    try {
      if (isEdit && state.workspaceId !== undefined && settingsConfig !== undefined) {
        const selection: ProjectHarnessSelection =
          harnessMode === "manual" ? { mode: "manual", harnessId } : { mode: harnessMode };
        await callWorkspaceSettings({
          workspaceId: state.workspaceId,
          ...(titleChanged ? { title: trimmedName } : {}),
          ...(rootsChanged ? { rootPaths, expectedRootPaths: settingsConfig.rootPaths } : {}),
          ...(harnessChanged ? { selection } : {}),
        });
        controller.close();
        return;
      }

      if (isLocal) {
        const outcome = await createLocalMultiRootWorkspace(
          workspaces,
          createPathsToSubmit,
          trimmedName,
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
      if (projectlessSelected) {
        if (startRemoteProjectlessSession === undefined) return;
        // No project is registered: the draft opens now and the peer allocates its directory
        // when the first message starts the Thread.
        await startRemoteProjectlessSession(activePeer.hostId);
        controller.close();
        return;
      }

      const targetPath = createPathsToSubmit[0]!;
      const created = await remotePeersApi.createWorkspace({
        peerId: activePeer.peerId,
        path: targetPath,
        ...(trimmedName !== "" ? { title: trimmedName } : {}),
      });
      dispatchRemotePeersUpdated();
      dispatchRemoteWorkspaceCreated({
        hostId: activePeer.hostId,
        path: targetPath,
        ...(created.workspaceId !== undefined ? { workspaceId: created.workspaceId } : {}),
      });
      controller.close();
    } catch (cause: unknown) {
      const message = extractErrorMessage(cause);
      setSubmitError(
        isEdit
          ? t("workspaceSettings.saveFailed", { message })
          : t("createWorkspace.error.createFailed", { message }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemoveWorkspace = (): void => {
    if (!isEdit || state.workspaceId === undefined || submitting) return;
    const workspaceId = state.workspaceId;
    const title = settingsConfig?.title ?? (trimmedName || state.initialTitle || "");
    controller.close();
    dispatchRequestDeleteWorkspace({ workspaceId, title });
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

  const renderHostSwitcher = (compact = false): ReactNode =>
    isEdit ? (
      <span className={css.editHostStatic}>
        <LaptopGlyph className={css.menuLocalIcon} />
        <span>{t("createWorkspace.thisComputer")}</span>
      </span>
    ) : (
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
            disabled={submitting}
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

  const modalTitle = isEdit ? t("workspaceSettings.title") : t("createWorkspace.title");
  const namePlaceholder =
    effectiveFolderName !== ""
      ? t("createWorkspace.namePlaceholderDefault", { name: effectiveFolderName })
      : t("createWorkspace.namePlaceholder");
  const showNameConflict = (!isEdit || titleChanged) && localNameConflict;
  const isNameInvalid = showNameConflict || (isEdit && trimmedName === "");
  const sourceSectionLabel = isLocal
    ? t("createWorkspace.sourceFolders")
    : t("createWorkspace.sourceFolder");

  return (
    <Modal
      open={state.open}
      dismissible={!submitting}
      onClose={close}
      title={modalTitle}
      headless
      className={css.dialog}
    >
      <div className={css.header}>
        <h2 className={css.title}>{modalTitle}</h2>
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
        {isEdit && settingsConfig === undefined ? (
          settingsLoadFailed ? (
            <p className={css.error} role="alert">
              {t("workspaceSettings.loadFailed")}
            </p>
          ) : (
            <div className={css.settingsLoadingState} role="status">
              <StateDot state="ongoing" size={16} inheritColor />
              <span>{t("workspaceSettings.loading")}</span>
            </div>
          )
        ) : (
          <>
            {!projectlessSelected && (
              <div className={css.nameFieldGroup}>
                <label htmlFor={nameInputId} className={css.srOnly}>
                  {t("createWorkspace.nameLabel")}
                </label>
                <div className={clsx(css.nameInputBox, isNameInvalid && css.nameInputBoxError)}>
                  <span className={css.nameInputIconSlot} aria-hidden="true">
                    <IconFolderCloseRegular size={16} />
                  </span>
                  <input
                    ref={nameInputRef}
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
                {showNameConflict && (
                  <p className={css.fieldError} role="alert">
                    {t("createWorkspace.error.duplicateName", { name: trimmedName })}
                  </p>
                )}
              </div>
            )}

            <div className={css.sourceSection}>
              <div className={css.sectionLabel}>{sourceSectionLabel}</div>

              <div
                className={css.sourceCard}
                data-source-state={
                  browsing ? "browsing" : rootPaths.length > 0 ? "selected" : "empty"
                }
              >
                {isWaitingForInitialPeer ? (
                  <div className={css.emptyCardBody}>
                    {renderHostSwitcher(false)}
                    <div className={css.inlineStatus}>
                      <StateDot state="ongoing" size={15} inheritColor />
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
                      <button
                        type="button"
                        className={css.cardLinkBtn}
                        disabled={submitting}
                        onClick={() => {
                          setBrowsing(false);
                          setReplaceIndex(null);
                        }}
                      >
                        {t("createWorkspace.collapseBrowser")}
                      </button>
                    </div>
                    <WorkspaceDirectoryBrowser
                      hostKey={isLocal ? LOCAL_HOST_TARGET : (activePeer?.peerId ?? selectedHost)}
                      initialPath={browserInitialPath}
                      disabled={submitting}
                      listDirs={listActiveDirs}
                      createDir={createActiveDir}
                      onCandidatePathChange={setBrowserCandidatePath}
                      onConfirmFolder={handleConfirmFolder}
                      t={t}
                    />
                  </div>
                ) : rootPaths.length > 0 ? (
                  <div className={css.selectedCardBody}>
                    <div className={css.cardTopBar}>
                      <div className={css.cardTopHost}>{renderHostSwitcher(true)}</div>
                      {isLocal && rootPaths.length > 1 && (
                        <span className={css.folderCountBadge}>
                          {t("workspaceSettings.folderCount", { count: rootPaths.length })}
                        </span>
                      )}
                    </div>
                    <div className={css.folderStack} data-workspace-settings-folders="">
                      {rootPaths.map((folderPath, index) => {
                        const isPrimary = index === 0;
                        const showPrimaryBadge =
                          isLocal && (isEdit || rootPaths.length > 1) && isPrimary;
                        const canRemove = isEdit ? rootPaths.length > 1 : true;
                        const showChange = !isEdit && rootPaths.length === 1;
                        return (
                          <div
                            key={folderPath}
                            className={css.selectedFolderRow}
                            data-workspace-folder-row=""
                            data-primary={isPrimary ? "true" : undefined}
                          >
                            <span className={css.selectedFolderIcon} aria-hidden="true">
                              <IconFolderCloseRegular size={17} />
                            </span>
                            <div className={css.selectedFolderCopy}>
                              <div className={css.selectedFolderHeading}>
                                <span className={css.selectedFolderName}>
                                  {folderBasename(folderPath)}
                                </span>
                                {showPrimaryBadge && (
                                  <span className={css.primaryBadge}>
                                    {t("createWorkspace.primaryBadge")}
                                  </span>
                                )}
                              </div>
                              <div className={css.selectedFolderPath} title={folderPath}>
                                {folderPath}
                              </div>
                            </div>
                            <div className={css.selectedFolderActions}>
                              {showChange && (
                                <button
                                  type="button"
                                  className={css.changeBtn}
                                  disabled={submitting || !canBrowseActiveHost}
                                  onClick={() => handleOpenBrowser(folderPath, 0)}
                                >
                                  {t("createWorkspace.changeFolder")}
                                </button>
                              )}
                              {isLocal && !isPrimary && (
                                <button
                                  type="button"
                                  className={css.changeBtn}
                                  disabled={submitting}
                                  onClick={() => handleSetPrimaryFolder(index)}
                                >
                                  {t("createWorkspace.setPrimary")}
                                </button>
                              )}
                              {canRemove && (
                                <Tooltip
                                  label={
                                    !isEdit && rootPaths.length === 1
                                      ? t("createWorkspace.clearFolder")
                                      : t("createWorkspace.removeFolder")
                                  }
                                  side="top"
                                  delayMs={400}
                                >
                                  <button
                                    type="button"
                                    className={css.clearFolderBtn}
                                    aria-label={
                                      !isEdit && rootPaths.length === 1
                                        ? t("createWorkspace.clearFolder")
                                        : t("createWorkspace.removeFolder")
                                    }
                                    disabled={submitting}
                                    onClick={() => handleRemoveFolder(index)}
                                  >
                                    <IconCloseOutlineRegular size={13} />
                                  </button>
                                </Tooltip>
                              )}
                            </div>
                          </div>
                        );
                      })}
                      {isLocal && canBrowseActiveHost && (
                        <button
                          type="button"
                          className={css.addMoreFolderBtn}
                          disabled={submitting}
                          data-create-workspace-add-folder=""
                          data-workspace-settings-add-folder=""
                          onClick={() =>
                            handleOpenBrowser(parentDirectoryOf(rootPaths.at(-1)), null)
                          }
                        >
                          <IconProjectAddOutlineRegular
                            size={14}
                            className={css.addFolderPillIcon}
                          />
                          <span>{t("createWorkspace.addAnotherFolder")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                ) : projectlessSelected ? (
                  <div className={css.emptyCardBody}>
                    {renderHostSwitcher(false)}
                    <p className={css.offlineDesc}>{t("createWorkspace.projectlessSelected")}</p>
                    <button
                      type="button"
                      className={`${css.cardLinkBtn} ${css.chooseFolderBtn}`}
                      disabled={submitting}
                      onClick={() => setProjectless(false)}
                    >
                      {t("createWorkspace.chooseFolderInstead")}
                    </button>
                  </div>
                ) : (
                  <div className={css.emptyCardBody}>
                    {renderHostSwitcher(false)}
                    {canBrowseActiveHost ? (
                      <button
                        type="button"
                        className={css.addFolderPill}
                        disabled={submitting}
                        data-create-workspace-add-folder=""
                        onClick={() => handleOpenBrowser(undefined, null)}
                      >
                        <IconProjectAddOutlineRegular size={15} className={css.addFolderPillIcon} />
                        <span>{t("createWorkspace.addFolderButton")}</span>
                      </button>
                    ) : (
                      <p className={css.offlineDesc}>
                        {t("createWorkspace.localBrowseUnavailable")}
                      </p>
                    )}
                    {canStartProjectless && (
                      <button
                        type="button"
                        className={css.projectlessOption}
                        disabled={submitting}
                        data-create-workspace-projectless=""
                        onClick={() => setProjectless(true)}
                      >
                        {t("createWorkspace.startWithoutFolder")}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {folderNotice !== null && (
                <p className={css.fieldError} role="alert">
                  {folderNotice}
                </p>
              )}

              {isLocal && <MultiRootEngineSupportStrip t={t} />}

              {!isEdit && peersError !== null && isLocal && (
                <p className={css.subtleHint} role="status">
                  {t("createWorkspace.peersLoadFailed")}
                </p>
              )}
            </div>

            {isEdit && settingsConfig !== undefined && (
              <WorkspaceDefaultHarnessSection
                config={settingsConfig}
                mode={harnessMode}
                harnessId={harnessId}
                disabled={submitting}
                onModeChange={(nextMode, fallbackId) => {
                  setHarnessMode(nextMode);
                  if (fallbackId !== undefined) setHarnessId(fallbackId);
                  setSubmitError(null);
                }}
                onHarnessChange={(nextId) => {
                  setHarnessId(nextId);
                  setSubmitError(null);
                }}
                t={t}
              />
            )}

            {submitError !== null && (
              <p className={css.error} role="alert">
                {submitError}
              </p>
            )}
          </>
        )}
      </div>

      <div className={clsx(css.footer, isEdit && css.footerEdit)}>
        {isEdit && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={css.removeWorkspaceBtn}
            disabled={submitting}
            onClick={handleRemoveWorkspace}
          >
            {t("workspaceSettings.removeWorkspace")}
          </Button>
        )}
        <div className={css.footerActions}>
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
            data-workspace-settings-save={isEdit ? "" : undefined}
            onClick={() => void handleSubmit()}
          >
            {isEdit
              ? submitting
                ? t("workspaceSettings.saving")
                : t("workspaceSettings.save")
              : submitting
                ? t("createWorkspace.creating")
                : projectlessSelected
                  ? t("createWorkspace.submitProjectless")
                  : t("createWorkspace.submit")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
