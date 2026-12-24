/** Add, edit, and remove modal sheets for remote CodexHost peer management. */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { ChevronDown } from "lucide-react";
import {
  Button,
  Checkbox,
  Modal,
  SlidingTabs,
  Switch,
  settingsControlStyles,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  REMOTE_PEER_COLORS,
  remotePeerWorkspaceId,
  resolveRemotePeerColor,
  type RemotePeerColor,
} from "@codexhost/shared-contracts/remote-peers";
import type {
  RemotePeerAddParams,
  RemotePeerPairingReport,
  RemotePeerSetLocalNameResult,
  RemotePeerTestParams,
  RemotePeerTestResult,
  RemotePeerUpdateParams,
} from "@codexhost/shared-contracts";
import { ApiError } from "./api.ts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import { PeerColorPicker } from "./PeerColorPicker.tsx";
import {
  dispatchRemotePeersUpdated,
  persistAndDispatchHostScopeWorkspaceSelection,
} from "./remote-peers-events.ts";
import { CheckMarkIcon } from "./RemoteHostIcon.tsx";
import {
  errorMessageOf,
  isMeshEligiblePeer,
  SelfOriginPicker,
  TRANSPORT_LABEL,
  useShareableSelfOrigins,
  type RemotePeersTranslate,
} from "./RemotePeerPairing.tsx";
import {
  RemotePeerSshForm,
  RemotePeerSshSetupView,
  type SshSetupStepState,
} from "./RemotePeerSshForm.tsx";
import {
  DEFAULT_SSH_USER,
  formatPeerEndpointDisplay,
  isSshCodexhostInstallRequired,
  isSshCodexhostOutdatedCode,
  isSshPeer,
  parseSshHostInput,
  resolveSshUser,
  type RemotePeerSshConfigHost,
  type RemotePeerSshConnectParams,
  type RemotePeerSshTestResult,
  type RemotePeerSummaryWithSsh,
} from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

export { errorMessageOf, TRANSPORT_LABEL, type RemotePeersTranslate };

const AUTO_PROBE_DEBOUNCE_MS = 400;

function hasCompleteConnectionLink(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const queryToken = url.searchParams.get("token")?.trim();
    if (queryToken) return true;
    const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
    if (!hash) return false;
    const hashToken = new URLSearchParams(hash).get("token")?.trim();
    return Boolean(hashToken);
  } catch {
    return false;
  }
}

function ChevronDownIcon({ className, expanded }: { className?: string; expanded: boolean }) {
  return (
    <span className={className} data-expanded={expanded} aria-hidden="true">
      <ChevronDown size={13} strokeWidth={1.7} />
    </span>
  );
}

type AddMode = "link" | "manual";
type AddConnectionTab = "standard" | "ssh";

export function AddPeerModal({
  initialTab = "standard",
  suggestedColor,
  existingPeers,
  onClose,
  onAdded,
  onOpenShareTab: _onOpenShareTab,
  t,
}: {
  initialTab?: AddConnectionTab;
  suggestedColor?: RemotePeerColor;
  existingPeers: readonly RemotePeerSummaryWithSsh[];
  onClose: () => void;
  onAdded: (pairing?: RemotePeerPairingReport) => Promise<void>;
  onOpenShareTab: () => void;
  t: RemotePeersTranslate;
}): ReactNode {
  const { remotePeers: peersApi } = useConnectDevicesAdapter();
  const tabControlId = useId();
  const [connectionTab, setConnectionTab] = useState<AddConnectionTab>(initialTab);
  const addConnectionTabOptions = useMemo<SlidingTabOption<AddConnectionTab>[]>(
    () => [
      {
        value: "standard",
        label: t("remotePeers.ssh.tabStandard"),
        controls: `${tabControlId}-standard-panel`,
      },
      {
        value: "ssh",
        label: t("remotePeers.ssh.tabSsh"),
        controls: `${tabControlId}-ssh-panel`,
      },
    ],
    [t, tabControlId],
  );
  const [mode, setMode] = useState<AddMode>("link");
  const [connectionUrl, setConnectionUrl] = useState("");
  const [origin, setOrigin] = useState("");
  const [token, setToken] = useState("");
  const [displayName, setDisplayName] = useState("");
  const color: RemotePeerColor = suggestedColor ?? REMOTE_PEER_COLORS[0];
  const [testing, setTesting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [testResult, setTestResult] = useState<RemotePeerTestResult | null>(null);
  const [selectedProjectIds, setSelectedProjectIds] = useState<ReadonlySet<string> | null>(null);
  const [projectsExpanded, setProjectsExpanded] = useState(false);
  const [pairBack, setPairBack] = useState(false);
  const [selectedSelfOrigin, setSelectedSelfOrigin] = useState<string | undefined>(undefined);
  const [selectedMeshPeerIds, setSelectedMeshPeerIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [formError, setFormError] = useState<string | null>(null);

  // SSH connection state (password is strictly ephemeral and wiped on close/switch).
  const [sshSessionId] = useState(() => randomUUID());
  const [sshConfigHosts, setSshConfigHosts] = useState<RemotePeerSshConfigHost[]>([]);
  const [sshSelectedConfigAlias, setSshSelectedConfigAlias] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [sshUser, setSshUser] = useState(DEFAULT_SSH_USER);
  const [sshPort, setSshPort] = useState("22");
  const [sshIdentityFile, setSshIdentityFile] = useState("");
  const [sshPassword, setSshPassword] = useState("");
  const [sshInstallAuthorizedKey, setSshInstallAuthorizedKey] = useState(true);
  const [sshTestResult, setSshTestResult] = useState<RemotePeerSshTestResult | null>(null);
  const [sshSetupStep, setSshSetupStep] = useState<SshSetupStepState | null>(null);

  const isSshTab = connectionTab === "ssh";
  const sshSetupBusy =
    sshSetupStep !== null &&
    (sshSetupStep.phase === "installing" || sshSetupStep.phase === "connecting");
  const modalBusy = adding || sshSetupBusy;

  const selfState = useShareableSelfOrigins();
  const meshCandidates = existingPeers.filter(isMeshEligiblePeer);
  const targetUnsupported =
    testResult !== null && testResult.ok && testResult.supportsPeerPairing === false;
  const hasSelfShare = selfState.origins.length > 0;
  const effectiveSelfOrigin =
    selfState.origins.find((item) => item.origin === selectedSelfOrigin)?.origin ??
    selfState.origins[0]?.origin;
  const effectivePairBack = !isSshTab && !targetUnsupported && pairBack && hasSelfShare;
  const effectiveMeshPeerIds =
    isSshTab || targetUnsupported
      ? []
      : meshCandidates
          .filter((peer) => selectedMeshPeerIds.has(peer.peerId))
          .map((peer) => peer.peerId);
  const allMeshSelected =
    meshCandidates.length > 0 && effectiveMeshPeerIds.length === meshCandidates.length;
  const willPair = effectivePairBack || effectiveMeshPeerIds.length > 0;

  const testSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const sshConfigLoadedRef = useRef(false);
  const lastAutoProbedLinkRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testSeqRef.current += 1;
      setSshPassword("");
    };
  }, []);

  useEffect(() => {
    if (!isSshTab || sshConfigLoadedRef.current) return;
    sshConfigLoadedRef.current = true;
    let cancelled = false;
    void peersApi
      .listSshConfigHosts()
      .then((result) => {
        if (!cancelled && mountedRef.current) {
          setSshConfigHosts(result.hosts);
        }
      })
      .catch(() => {
        // SSH config listing is optional; allow manual entry silently.
      });
    return () => {
      cancelled = true;
    };
  }, [isSshTab, peersApi]);

  const linkId = useId();
  const originId = useId();
  const tokenId = useId();
  const nameId = useId();
  const formId = useId();
  const projectsListId = useId();

  const closeAndClearSecrets = useCallback((): void => {
    setSshPassword("");
    onClose();
  }, [onClose]);

  const resetProbeState = useCallback((): void => {
    testSeqRef.current += 1;
    lastAutoProbedLinkRef.current = null;
    setTesting(false);
    setFormError(null);
    setTestResult(null);
    setSelectedProjectIds(null);
    setProjectsExpanded(false);
  }, []);

  const resetSshProbeState = useCallback((): void => {
    testSeqRef.current += 1;
    setTesting(false);
    setFormError(null);
    setSshTestResult(null);
    setSshSetupStep(null);
  }, []);

  const handleTabChange = (next: AddConnectionTab): void => {
    if (next === connectionTab || modalBusy) return;
    setConnectionTab(next);
    if (next !== "ssh") {
      setSshPassword("");
    }
    resetProbeState();
    resetSshProbeState();
  };

  const handleSelectSshConfigHost = (alias: string): void => {
    setSshSelectedConfigAlias(alias);
    resetSshProbeState();
    if (!alias) return;
    const entry = sshConfigHosts.find((item) => item.alias === alias);
    if (!entry) return;
    setSshHost(entry.alias);
    setSshUser(entry.user ?? "");
    setSshPort(entry.port !== undefined ? String(entry.port) : "22");
    setSshIdentityFile(entry.identityFile ?? "");
  };

  const handleSshHostBlur = (): void => {
    const parsed = parseSshHostInput(sshHost);
    if (parsed.host && parsed.host !== sshHost.trim()) {
      setSshHost(parsed.host);
    }
    if (parsed.user && (sshUser.trim() === "" || sshUser.trim() === DEFAULT_SSH_USER)) {
      setSshUser(parsed.user);
    }
    if (parsed.port !== undefined && (sshPort.trim() === "" || sshPort.trim() === "22")) {
      setSshPort(String(parsed.port));
    }
  };

  const buildSshParams = ():
    { ok: true; params: RemotePeerSshConnectParams } | { ok: false; message: string } => {
    const parsed = parseSshHostInput(sshHost);
    const resolvedHost = parsed.host.trim();
    if (!resolvedHost) {
      return { ok: false, message: t("remotePeers.ssh.error.hostRequired") };
    }
    const resolvedUser = resolveSshUser(sshUser, parsed.user);
    const trimmedPort = sshPort.trim();
    let resolvedPort: number | undefined = parsed.port;
    if (trimmedPort !== "") {
      if (!/^\d{1,5}$/u.test(trimmedPort)) {
        return { ok: false, message: t("remotePeers.ssh.error.portInvalid") };
      }
      const numericPort = Number(trimmedPort);
      if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
        return { ok: false, message: t("remotePeers.ssh.error.portInvalid") };
      }
      if (parsed.port !== undefined && trimmedPort === "22") {
        resolvedPort = parsed.port;
      } else {
        resolvedPort = numericPort;
      }
    }
    const hasPassword = sshPassword.length > 0;
    const trimmedIdentity = sshIdentityFile.trim();
    const trimmedName = displayName.trim();
    const authMode = hasPassword ? "password" : trimmedIdentity ? "key" : "auto";
    const params: RemotePeerSshConnectParams = {
      host: resolvedHost,
      ...(resolvedPort !== undefined ? { port: resolvedPort } : {}),
      ...(resolvedUser ? { user: resolvedUser } : {}),
      ...(!hasPassword && trimmedIdentity ? { identityFile: trimmedIdentity } : {}),
      authMode,
      ...(hasPassword
        ? {
            password: sshPassword,
            installAuthorizedKey: sshInstallAuthorizedKey,
          }
        : {}),
      ...(trimmedName ? { name: trimmedName } : {}),
      color,
      sessionId: sshSessionId,
    };
    return { ok: true, params };
  };

  const buildCredentials = ():
    | { ok: true; testParams: RemotePeerTestParams; addParams: RemotePeerAddParams }
    | { ok: false; message: string } => {
    const trimmedName = displayName.trim();
    if (mode === "link") {
      const trimmedUrl = connectionUrl.trim();
      if (!trimmedUrl) {
        return { ok: false, message: t("remotePeers.error.linkRequired") };
      }
      return {
        ok: true,
        testParams: { connectionUrl: trimmedUrl },
        addParams: {
          connectionUrl: trimmedUrl,
          ...(trimmedName ? { name: trimmedName } : {}),
          color,
        },
      };
    }
    const trimmedOrigin = origin.trim();
    const trimmedToken = token.trim();
    if (!trimmedOrigin) {
      return { ok: false, message: t("remotePeers.error.originRequired") };
    }
    if (!trimmedToken) {
      return { ok: false, message: t("remotePeers.error.tokenRequired") };
    }
    return {
      ok: true,
      testParams: { origin: trimmedOrigin, token: trimmedToken },
      addParams: {
        origin: trimmedOrigin,
        token: trimmedToken,
        ...(trimmedName ? { name: trimmedName } : {}),
        color,
      },
    };
  };

  const runProbe = useCallback(
    async (params: RemotePeerTestParams): Promise<void> => {
      const seq = ++testSeqRef.current;
      setTesting(true);
      setFormError(null);
      setTestResult(null);
      setSelectedProjectIds(null);
      setProjectsExpanded(false);
      try {
        const result = await peersApi.test(params);
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        setTestResult(result);
        if (result.ok && result.projects !== undefined && result.projects.length > 0) {
          setSelectedProjectIds(new Set(result.projects.map((project) => project.id)));
        }
      } catch (cause) {
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        setTestResult({ ok: false, error: errorMessageOf(cause) });
      } finally {
        if (seq === testSeqRef.current && mountedRef.current) {
          setTesting(false);
        }
      }
    },
    [peersApi],
  );

  useEffect(() => {
    if (isSshTab || mode !== "link" || adding) return;
    const trimmed = connectionUrl.trim();
    if (!hasCompleteConnectionLink(trimmed) || lastAutoProbedLinkRef.current === trimmed) return;
    const timer = setTimeout(() => {
      if (!mountedRef.current) return;
      lastAutoProbedLinkRef.current = trimmed;
      void runProbe({ connectionUrl: trimmed });
    }, AUTO_PROBE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [adding, connectionUrl, isSshTab, mode, runProbe]);

  const handleTest = async (): Promise<void> => {
    if (isSshTab) {
      const built = buildSshParams();
      if (!built.ok) {
        setFormError(built.message);
        setSshTestResult(null);
        setSshSetupStep(null);
        return;
      }
      const seq = ++testSeqRef.current;
      setTesting(true);
      setFormError(null);
      setSshTestResult(null);
      setSshSetupStep(null);
      try {
        const result = await peersApi.testSsh(built.params);
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        if (isSshCodexhostInstallRequired(result.errorCode)) {
          setSshSetupStep({
            outdated: isSshCodexhostOutdatedCode(result.errorCode),
            intent: "test",
            phase: "confirm",
          });
        } else {
          setSshTestResult(result);
        }
      } catch (cause) {
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        if (cause instanceof ApiError && isSshCodexhostInstallRequired(cause.code)) {
          setSshSetupStep({
            outdated: isSshCodexhostOutdatedCode(cause.code),
            intent: "test",
            phase: "confirm",
          });
        } else {
          setSshTestResult({
            ok: false,
            codexhostInstalled: false,
            error: errorMessageOf(cause),
          });
        }
      } finally {
        if (seq === testSeqRef.current && mountedRef.current) {
          setTesting(false);
        }
      }
      return;
    }

    const built = buildCredentials();
    if (!built.ok) {
      setFormError(built.message);
      setTestResult(null);
      setSelectedProjectIds(null);
      setProjectsExpanded(false);
      return;
    }
    if (mode === "link") {
      lastAutoProbedLinkRef.current = connectionUrl.trim();
    }
    await runProbe(built.testParams);
  };

  const handleRunSshSetup = async (): Promise<void> => {
    const current = sshSetupStep;
    if (!current || sshSetupBusy) return;
    const built = buildSshParams();
    if (!built.ok) {
      setSshSetupStep(null);
      setFormError(built.message);
      return;
    }

    const seq = ++testSeqRef.current;
    setFormError(null);
    let installedVersion = current.installedVersion;
    const skipInstall = current.phase === "error" && current.failedStep === "connect";

    if (!skipInstall) {
      setSshSetupStep({
        outdated: current.outdated,
        intent: current.intent,
        phase: "installing",
      });
      try {
        const result = await peersApi.installSsh(built.params);
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        if (!result.ok) {
          setSshSetupStep({
            outdated: current.outdated,
            intent: current.intent,
            phase: "error",
            failedStep: "install",
            errorMessage: result.message || t("remotePeers.testFailed"),
          });
          return;
        }
        installedVersion = result.version;
      } catch (cause) {
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        setSshSetupStep({
          outdated: current.outdated,
          intent: current.intent,
          phase: "error",
          failedStep: "install",
          errorMessage: errorMessageOf(cause),
        });
        return;
      }
    }

    setSshSetupStep({
      outdated: current.outdated,
      intent: current.intent,
      phase: "connecting",
      ...(installedVersion ? { installedVersion } : {}),
    });

    if (current.intent === "add") {
      try {
        await peersApi.addSsh(built.params);
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        setSshPassword("");
        dispatchRemotePeersUpdated();
        await onAdded();
        closeAndClearSecrets();
      } catch (cause) {
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        setSshSetupStep({
          outdated: current.outdated,
          intent: current.intent,
          phase: "error",
          failedStep: "connect",
          ...(installedVersion ? { installedVersion } : {}),
          errorMessage: errorMessageOf(cause),
        });
      }
      return;
    }

    try {
      const testRes = await peersApi.testSsh(built.params);
      if (seq !== testSeqRef.current || !mountedRef.current) return;
      if (testRes.ok && testRes.codexhostInstalled) {
        setSshSetupStep(null);
        setSshTestResult(testRes);
        return;
      }
      setSshSetupStep({
        outdated: current.outdated,
        intent: current.intent,
        phase: "error",
        failedStep: "connect",
        ...(installedVersion ? { installedVersion } : {}),
        errorMessage: testRes.error || t("remotePeers.testFailed"),
      });
    } catch (cause) {
      if (seq !== testSeqRef.current || !mountedRef.current) return;
      setSshSetupStep({
        outdated: current.outdated,
        intent: current.intent,
        phase: "error",
        failedStep: "connect",
        ...(installedVersion ? { installedVersion } : {}),
        errorMessage: errorMessageOf(cause),
      });
    }
  };

  const probedProjects = testResult !== null && testResult.ok ? (testResult.projects ?? []) : [];
  const selectedCount =
    selectedProjectIds === null
      ? probedProjects.length
      : probedProjects.reduce(
          (count, project) => count + (selectedProjectIds.has(project.id) ? 1 : 0),
          0,
        );
  const allProjectsSelected = selectedCount === probedProjects.length;

  const toggleProjectSelection = (projectId: string): void => {
    setSelectedProjectIds((current) => {
      const next = new Set(current ?? probedProjects.map((project) => project.id));
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const toggleMeshPeer = (peerId: string): void => {
    setSelectedMeshPeerIds((current) => {
      const next = new Set(current);
      if (next.has(peerId)) next.delete(peerId);
      else next.add(peerId);
      return next;
    });
  };

  const handleAdd = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    if (isSshTab) {
      const built = buildSshParams();
      if (!built.ok) {
        setFormError(built.message);
        return;
      }
      testSeqRef.current += 1;
      setTesting(false);
      setAdding(true);
      setFormError(null);
      try {
        await peersApi.addSsh(built.params);
        setSshPassword("");
        dispatchRemotePeersUpdated();
        await onAdded();
        closeAndClearSecrets();
      } catch (cause) {
        if (cause instanceof ApiError && isSshCodexhostInstallRequired(cause.code)) {
          setSshSetupStep({
            outdated: isSshCodexhostOutdatedCode(cause.code),
            intent: "add",
            phase: "confirm",
          });
        } else {
          setFormError(t("remotePeers.actionFailed", { message: errorMessageOf(cause) }));
        }
      } finally {
        if (mountedRef.current) {
          setAdding(false);
        }
      }
      return;
    }

    const built = buildCredentials();
    if (!built.ok) {
      setFormError(built.message);
      return;
    }
    const addParams: RemotePeerAddParams = {
      ...built.addParams,
      ...(effectivePairBack
        ? {
            pairBack: true,
            ...(effectiveSelfOrigin !== undefined ? { selfOrigin: effectiveSelfOrigin } : {}),
          }
        : {}),
      ...(effectiveMeshPeerIds.length > 0 ? { meshPeerIds: effectiveMeshPeerIds } : {}),
    };
    testSeqRef.current += 1;
    setTesting(false);
    setAdding(true);
    setFormError(null);
    try {
      const { peer, pairing } = await peersApi.add(addParams);
      if (
        probedProjects.length > 0 &&
        selectedProjectIds !== null &&
        selectedCount < probedProjects.length
      ) {
        const workspaceIds = probedProjects
          .filter((project) => selectedProjectIds.has(project.id))
          .map((project) => remotePeerWorkspaceId(peer.hostId, project.id));
        persistAndDispatchHostScopeWorkspaceSelection(peer.hostId, workspaceIds);
      }
      dispatchRemotePeersUpdated();
      await onAdded(pairing);
      closeAndClearSecrets();
    } catch (cause) {
      setFormError(t("remotePeers.actionFailed", { message: errorMessageOf(cause) }));
    } finally {
      setAdding(false);
    }
  };

  const testSummary =
    testResult !== null && testResult.ok
      ? [
          t("remotePeers.testSuccess"),
          testResult.latencyMs !== undefined
            ? t("remotePeers.latencyMs", { ms: testResult.latencyMs })
            : undefined,
          testResult.projectCount !== undefined
            ? t("remotePeers.projectCount", { count: testResult.projectCount })
            : undefined,
          testResult.transportKind !== undefined
            ? t(TRANSPORT_LABEL[testResult.transportKind])
            : undefined,
          testResult.hostname,
        ]
          .filter(Boolean)
          .join(" · ")
      : testResult !== null
        ? [t("remotePeers.testFailed"), testResult.error].filter(Boolean).join(" · ")
        : null;

  const inSshSetupStep = isSshTab && sshSetupStep !== null;

  const sshSetupTargetSummary = (() => {
    const parsed = parseSshHostInput(sshHost);
    const resolvedHost = parsed.host.trim() || sshHost.trim();
    const resolvedUser = resolveSshUser(sshUser, parsed.user);
    const trimmedPort = sshPort.trim();
    const portSuffix = trimmedPort && trimmedPort !== "22" ? `:${trimmedPort}` : "";
    const endpoint = resolvedUser
      ? `${resolvedUser}@${resolvedHost}${portSuffix}`
      : `${resolvedHost}${portSuffix}`;
    return {
      displayName: displayName.trim() || resolvedHost,
      endpoint,
    };
  })();

  const sshSetupPrimaryLabel = (() => {
    if (!sshSetupStep) return "";
    if (sshSetupStep.phase === "installing") return t("remotePeers.ssh.installing");
    if (sshSetupStep.phase === "connecting") return t("remotePeers.ssh.setup.connecting");
    if (sshSetupStep.phase === "error") {
      return t(
        sshSetupStep.failedStep === "connect"
          ? "remotePeers.ssh.setup.retryConnect"
          : "remotePeers.ssh.setup.retryInstall",
      );
    }
    if (sshSetupStep.intent === "add") {
      return t(
        sshSetupStep.outdated
          ? "remotePeers.ssh.setup.updateAndConnect"
          : "remotePeers.ssh.setup.installAndConnect",
      );
    }
    return t(
      sshSetupStep.outdated
        ? "remotePeers.ssh.setup.updateAndTest"
        : "remotePeers.ssh.setup.installAndTest",
    );
  })();

  return (
    <Modal
      open
      onClose={() => {
        if (!modalBusy) closeAndClearSecrets();
      }}
      title={t("remotePeers.addTitle")}
      closeLabel={t("connectDevices.close")}
      className={css.addModal}
      footer={
        inSshSetupStep ? (
          <>
            <Button
              variant="ghost"
              className={css.inlineAction}
              disabled={sshSetupBusy}
              onClick={() => {
                setSshSetupStep(null);
                setFormError(null);
              }}
            >
              {t("remotePeers.ssh.setup.back")}
            </Button>
            <Button
              variant="tinted"
              className={settingsControlStyles.tintedAction}
              disabled={sshSetupBusy}
              aria-busy={sshSetupBusy}
              onClick={() => void handleRunSshSetup()}
            >
              {sshSetupPrimaryLabel}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              className={css.inlineAction}
              disabled={modalBusy}
              onClick={closeAndClearSecrets}
            >
              {t("connectDevices.cancel")}
            </Button>
            <Button
              variant="outline"
              className={css.inlineAction}
              disabled={modalBusy || testing}
              aria-busy={testing}
              onClick={() => void handleTest()}
            >
              {t(testing ? "remotePeers.testing" : "remotePeers.testConnection")}
            </Button>
            <Button
              variant="tinted"
              className={settingsControlStyles.tintedAction}
              type="submit"
              form={formId}
              disabled={modalBusy}
              aria-busy={adding}
            >
              {t(
                isSshTab
                  ? adding
                    ? "remotePeers.ssh.addingAndConnecting"
                    : "remotePeers.ssh.addAndConnect"
                  : adding
                    ? willPair
                      ? "remotePeers.addingAndPairing"
                      : "remotePeers.adding"
                    : "remotePeers.add",
              )}
            </Button>
          </>
        )
      }
    >
      {inSshSetupStep && sshSetupStep !== null ? (
        <RemotePeerSshSetupView
          setup={sshSetupStep}
          displayName={sshSetupTargetSummary.displayName}
          targetEndpoint={sshSetupTargetSummary.endpoint}
          color={color}
          t={t}
        />
      ) : (
        <form id={formId} className={css.modalForm} onSubmit={(event) => void handleAdd(event)}>
          <SlidingTabs<AddConnectionTab>
            aria-label={t("remotePeers.ssh.tabLabel")}
            variant="tray"
            size="lg"
            kind="tabs"
            fullWidth
            value={connectionTab}
            disabled={modalBusy}
            className={css.addModeSegmented}
            options={addConnectionTabOptions}
            onChange={handleTabChange}
          />

          {isSshTab ? (
            <div
              id={`${tabControlId}-ssh-panel`}
              role="tabpanel"
              aria-label={t("remotePeers.ssh.tabSsh")}
              className={css.modalTabPanel}
            >
              <RemotePeerSshForm
                configHosts={sshConfigHosts}
                selectedConfigAlias={sshSelectedConfigAlias}
                onSelectConfigHost={handleSelectSshConfigHost}
                host={sshHost}
                onHostChange={(next) => {
                  setSshHost(next);
                  if (sshSelectedConfigAlias && next !== sshSelectedConfigAlias) {
                    setSshSelectedConfigAlias("");
                  }
                  resetSshProbeState();
                }}
                onHostBlur={handleSshHostBlur}
                user={sshUser}
                onUserChange={(next) => {
                  setSshUser(next);
                  resetSshProbeState();
                }}
                port={sshPort}
                onPortChange={(next) => {
                  setSshPort(next);
                  resetSshProbeState();
                }}
                identityFile={sshIdentityFile}
                onIdentityFileChange={(next) => {
                  setSshIdentityFile(next);
                  resetSshProbeState();
                }}
                password={sshPassword}
                onPasswordChange={(next) => {
                  setSshPassword(next);
                  resetSshProbeState();
                }}
                installAuthorizedKey={sshInstallAuthorizedKey}
                onInstallAuthorizedKeyChange={setSshInstallAuthorizedKey}
                disabled={modalBusy}
                testResult={sshTestResult}
                t={t}
              />
            </div>
          ) : (
            <div
              id={`${tabControlId}-standard-panel`}
              role="tabpanel"
              aria-label={t("remotePeers.ssh.tabStandard")}
              className={css.modalTabPanel}
            >
              {mode === "link" ? (
                <div className={css.field}>
                  <div className={css.fieldHead}>
                    <label htmlFor={linkId} className={css.label}>
                      {t("remotePeers.field.link")}
                    </label>
                    <button
                      type="button"
                      className={css.modeToggle}
                      disabled={adding}
                      onClick={() => {
                        setMode("manual");
                        resetProbeState();
                      }}
                    >
                      {t("remotePeers.switchToManual")}
                    </button>
                  </div>
                  <input
                    id={linkId}
                    className={settingsControlStyles.input}
                    value={connectionUrl}
                    disabled={adding}
                    placeholder={t("remotePeers.placeholder.link")}
                    autoComplete="off"
                    spellCheck={false}
                    data-modal-autofocus
                    onChange={(event) => {
                      setConnectionUrl(event.target.value);
                      resetProbeState();
                    }}
                  />
                </div>
              ) : (
                <>
                  <div className={css.field}>
                    <div className={css.fieldHead}>
                      <label htmlFor={originId} className={css.label}>
                        {t("remotePeers.field.origin")}
                      </label>
                      <button
                        type="button"
                        className={css.modeToggle}
                        disabled={adding}
                        onClick={() => {
                          setMode("link");
                          resetProbeState();
                        }}
                      >
                        {t("remotePeers.switchToLink")}
                      </button>
                    </div>
                    <input
                      id={originId}
                      className={settingsControlStyles.input}
                      value={origin}
                      disabled={adding}
                      placeholder={t("remotePeers.placeholder.origin")}
                      autoComplete="off"
                      spellCheck={false}
                      data-modal-autofocus
                      onChange={(event) => {
                        setOrigin(event.target.value);
                        resetProbeState();
                      }}
                    />
                  </div>
                  <div className={css.field}>
                    <label htmlFor={tokenId} className={css.label}>
                      {t("remotePeers.field.token")}
                    </label>
                    <input
                      id={tokenId}
                      type="password"
                      className={settingsControlStyles.input}
                      value={token}
                      disabled={adding}
                      placeholder={t("remotePeers.placeholder.token")}
                      autoComplete="new-password"
                      onChange={(event) => {
                        setToken(event.target.value);
                        resetProbeState();
                      }}
                    />
                  </div>
                </>
              )}
            </div>
          )}

          <div className={css.field}>
            <label htmlFor={nameId} className={css.label}>
              {t("remotePeers.field.nameOptional")}
            </label>
            <input
              id={nameId}
              className={settingsControlStyles.input}
              value={displayName}
              disabled={modalBusy}
              maxLength={120}
              placeholder={
                isSshTab && sshHost.trim() ? sshHost.trim() : t("remotePeers.placeholder.name")
              }
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </div>

          {!isSshTab && testResult !== null && testSummary !== null && (
            <div
              className={css.testInline}
              data-ok={testResult.ok}
              role={testResult.ok ? "status" : "alert"}
            >
              {testResult.ok ? (
                <CheckMarkIcon className={css.testCheckIcon} />
              ) : (
                <span className={css.testDot} aria-hidden="true" />
              )}
              <span className={css.testInlineText} title={testSummary}>
                {testSummary}
              </span>
            </div>
          )}

          {!isSshTab && probedProjects.length > 0 && (
            <div className={css.projectsSection}>
              <button
                type="button"
                className={css.projectsHeader}
                aria-expanded={projectsExpanded}
                aria-controls={projectsListId}
                disabled={adding}
                onClick={() => setProjectsExpanded((prev) => !prev)}
              >
                <span className={css.projectsHeaderLabel}>
                  {allProjectsSelected
                    ? t("remotePeers.projectsScope.all", { count: probedProjects.length })
                    : t("remotePeers.projectsScope.selected", {
                        selected: selectedCount,
                        total: probedProjects.length,
                      })}
                </span>
                <ChevronDownIcon className={css.projectsChevron} expanded={projectsExpanded} />
              </button>
              <div
                id={projectsListId}
                className={css.projectsCollapse}
                data-open={projectsExpanded ? "true" : "false"}
                aria-hidden={!projectsExpanded}
                inert={!projectsExpanded || undefined}
              >
                <div className={css.projectsCollapseInner}>
                  <div className={css.projectsBody}>
                    <div className={css.projectsToolbar}>
                      <button
                        type="button"
                        className={css.projectsAction}
                        disabled={adding || allProjectsSelected}
                        onClick={() =>
                          setSelectedProjectIds(
                            new Set(probedProjects.map((project) => project.id)),
                          )
                        }
                      >
                        {t("remotePeers.projectsScope.selectAll")}
                      </button>
                      <button
                        type="button"
                        className={css.projectsAction}
                        disabled={adding || selectedCount === 0}
                        onClick={() => setSelectedProjectIds(new Set())}
                      >
                        {t("remotePeers.projectsScope.clear")}
                      </button>
                    </div>
                    <div className={css.projectsList}>
                      {probedProjects.map((project) => {
                        const checked =
                          selectedProjectIds === null || selectedProjectIds.has(project.id);
                        return (
                          <Checkbox
                            key={project.id}
                            size="sm"
                            checked={checked}
                            disabled={adding}
                            title={project.path}
                            className={css.projectRow}
                            onChange={() => toggleProjectSelection(project.id)}
                            label={
                              <span className={css.projectText}>
                                <span className={css.projectName}>{project.name}</span>
                                <span className={css.projectPath}>{project.path}</span>
                              </span>
                            }
                          />
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {!isSshTab && !targetUnsupported && (hasSelfShare || meshCandidates.length > 0) && (
            <div className={css.pairingSection}>
              {hasSelfShare && (
                <>
                  <div className={css.pairingSwitchRow}>
                    <div className={css.switchText}>
                      <span className={css.switchTitle}>{t("remotePeers.pairing.pairBack")}</span>
                      <span className={css.hint}>{t("remotePeers.pairing.pairBackHint")}</span>
                    </div>
                    <Switch
                      checked={effectivePairBack}
                      disabled={adding}
                      label={t("remotePeers.pairing.pairBack")}
                      onChange={setPairBack}
                    />
                  </div>

                  {effectivePairBack && (
                    <SelfOriginPicker
                      origins={selfState.origins}
                      value={effectiveSelfOrigin}
                      onChange={setSelectedSelfOrigin}
                      disabled={adding}
                      t={t}
                    />
                  )}
                </>
              )}

              {meshCandidates.length > 0 && (
                <>
                  {hasSelfShare && <div className={css.pairingDivider} />}
                  <div className={css.meshInlineBlock}>
                    <div className={css.meshBoxHeader}>
                      <span className={css.meshInlineTitle}>
                        {t("remotePeers.pairing.meshTitle")}
                      </span>
                      {meshCandidates.length >= 2 && (
                        <div className={css.meshToolbarActions}>
                          <button
                            type="button"
                            className={css.projectsAction}
                            disabled={adding || allMeshSelected}
                            onClick={() =>
                              setSelectedMeshPeerIds(
                                new Set(meshCandidates.map((peer) => peer.peerId)),
                              )
                            }
                          >
                            {t("remotePeers.projectsScope.selectAll")}
                          </button>
                          <button
                            type="button"
                            className={css.projectsAction}
                            disabled={adding || effectiveMeshPeerIds.length === 0}
                            onClick={() => setSelectedMeshPeerIds(new Set())}
                          >
                            {t("remotePeers.projectsScope.clear")}
                          </button>
                        </div>
                      )}
                    </div>
                    <div className={css.meshHostList}>
                      {meshCandidates.map((peer) => {
                        const checked = selectedMeshPeerIds.has(peer.peerId);
                        const peerColor = resolveRemotePeerColor(peer.hostId, peer.color);
                        return (
                          <Checkbox
                            key={peer.peerId}
                            size="sm"
                            checked={checked}
                            disabled={adding}
                            className={css.meshHostRow}
                            onChange={() => toggleMeshPeer(peer.peerId)}
                            label={
                              <span className={css.meshHostLabel}>
                                <span
                                  className={css.colorDot}
                                  data-color={peerColor}
                                  data-state={peer.state}
                                  aria-hidden="true"
                                />
                                <span className={css.meshHostName}>{peer.name}</span>
                                <span className={css.meshHostMeta}>
                                  {t(TRANSPORT_LABEL[peer.transportKind])}
                                </span>
                              </span>
                            }
                          />
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {formError !== null && (
            <p className={css.error} role="alert">
              {formError}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}

export function EditPeerModal({
  peer,
  onClose,
  onSaved,
  eventSource,
  t,
}: {
  peer: RemotePeerSummaryWithSsh;
  onClose: () => void;
  onSaved: (updated: RemotePeerSummaryWithSsh) => void;
  eventSource?: unknown;
  t: RemotePeersTranslate;
}): ReactNode {
  const { remotePeers: peersApi } = useConnectDevicesAdapter();
  const sshPeer = isSshPeer(peer);
  const [name, setName] = useState(peer.name);
  const [color, setColor] = useState<RemotePeerColor>(() =>
    resolveRemotePeerColor(peer.hostId, peer.color),
  );
  const [colorTouched, setColorTouched] = useState(false);
  const [enabled, setEnabled] = useState(peer.enabled);
  const [mode, setMode] = useState<AddMode>("link");
  const [connectionUrl, setConnectionUrl] = useState("");
  const [origin, setOrigin] = useState(peer.origin);
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameId = useId();
  const linkId = useId();
  const originId = useId();
  const tokenId = useId();
  const editFormId = useId();

  const submit = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t("remotePeers.error.nameRequired"));
      return;
    }
    const payload: RemotePeerUpdateParams = {
      peerId: peer.peerId,
      name: trimmedName,
      enabled,
      ...(colorTouched ? { color } : {}),
    };
    if (!sshPeer) {
      if (mode === "link") {
        const trimmedUrl = connectionUrl.trim();
        if (trimmedUrl) payload.connectionUrl = trimmedUrl;
      } else {
        const trimmedOrigin = origin.trim();
        const trimmedToken = token.trim();
        if (trimmedOrigin && trimmedOrigin !== peer.origin) payload.origin = trimmedOrigin;
        if (trimmedToken) payload.token = trimmedToken;
      }
    }
    setSaving(true);
    setError(null);
    try {
      const { peer: updated } = await peersApi.update(payload);
      dispatchRemotePeersUpdated(eventSource === undefined ? undefined : { source: eventSource });
      onSaved(updated);
    } catch (cause) {
      setError(t("remotePeers.actionFailed", { message: errorMessageOf(cause) }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      title={t("remotePeers.editTitle", { name: peer.name })}
      closeLabel={t("connectDevices.close")}
      className={css.addModal}
      footer={
        <>
          <Button variant="ghost" className={css.inlineAction} disabled={saving} onClick={onClose}>
            {t("connectDevices.cancel")}
          </Button>
          <Button
            variant="tinted"
            className={settingsControlStyles.tintedAction}
            type="submit"
            form={editFormId}
            disabled={saving}
            aria-busy={saving}
          >
            {t(saving ? "remotePeers.saving" : "remotePeers.save")}
          </Button>
        </>
      }
    >
      <form id={editFormId} className={css.modalForm} onSubmit={(event) => void submit(event)}>
        <div className={css.field}>
          <label htmlFor={nameId} className={css.label}>
            {t("remotePeers.field.name")}
          </label>
          <input
            id={nameId}
            className={settingsControlStyles.input}
            value={name}
            disabled={saving}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            data-modal-autofocus
          />
        </div>
        <div className={css.field}>
          <span className={css.label}>{t("remotePeers.field.color")}</span>
          <PeerColorPicker
            value={color}
            onChange={(next) => {
              setColor(next);
              setColorTouched(true);
            }}
            disabled={saving}
            t={t}
          />
        </div>
        <div className={css.switchRow}>
          <div className={css.switchText}>
            <span className={css.switchTitle}>{t("remotePeers.field.enabled")}</span>
            <span className={css.hint}>{t("remotePeers.field.enabledHint")}</span>
          </div>
          <Switch
            checked={enabled}
            disabled={saving}
            label={t("remotePeers.field.enabled")}
            onChange={setEnabled}
          />
        </div>
        {sshPeer ? (
          <div className={css.credentialsBox}>
            <div className={css.fieldHead}>
              <span className={css.label}>{t("remotePeers.ssh.editSummaryTitle")}</span>
              <span className={css.sshEndpointPill}>{formatPeerEndpointDisplay(peer)}</span>
            </div>
            <p className={css.hint}>{t("remotePeers.ssh.editSummaryHint")}</p>
          </div>
        ) : (
          <div className={css.credentialsBox}>
            <div className={css.fieldHead}>
              <span className={css.label}>{t("remotePeers.editCredentialsTitle")}</span>
              <button
                type="button"
                className={css.modeToggle}
                disabled={saving}
                onClick={() => {
                  setMode((prev) => (prev === "link" ? "manual" : "link"));
                  setError(null);
                }}
              >
                {t(mode === "link" ? "remotePeers.switchToManual" : "remotePeers.switchToLink")}
              </button>
            </div>
            <p className={css.hint}>{t("remotePeers.editCredentialsHint")}</p>
            {mode === "link" ? (
              <div className={css.field}>
                <label htmlFor={linkId} className={css.label}>
                  {t("remotePeers.field.linkOptional")}
                </label>
                <input
                  id={linkId}
                  className={settingsControlStyles.input}
                  value={connectionUrl}
                  disabled={saving}
                  placeholder={t("remotePeers.placeholder.link")}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setConnectionUrl(event.target.value)}
                />
              </div>
            ) : (
              <>
                <div className={css.field}>
                  <label htmlFor={originId} className={css.label}>
                    {t("remotePeers.field.origin")}
                  </label>
                  <input
                    id={originId}
                    className={settingsControlStyles.input}
                    value={origin}
                    disabled={saving}
                    placeholder={t("remotePeers.placeholder.origin")}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setOrigin(event.target.value)}
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor={tokenId} className={css.label}>
                    {t("remotePeers.field.tokenOptional")}
                  </label>
                  <input
                    id={tokenId}
                    type="password"
                    className={settingsControlStyles.input}
                    value={token}
                    disabled={saving}
                    placeholder={t("remotePeers.placeholder.tokenKeep")}
                    autoComplete="new-password"
                    onChange={(event) => setToken(event.target.value)}
                  />
                </div>
              </>
            )}
          </div>
        )}
        {error !== null && (
          <p className={css.error} role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

export function EditLocalComputerModal({
  currentName,
  defaultName,
  customName,
  onClose,
  onSaved,
  eventSource,
  t,
}: {
  currentName: string;
  defaultName: string;
  customName: string | null;
  onClose: () => void;
  onSaved: (updated: RemotePeerSetLocalNameResult) => void;
  eventSource?: unknown;
  t: RemotePeersTranslate;
}): ReactNode {
  const { remotePeers: peersApi } = useConnectDevicesAdapter();
  const [name, setName] = useState(customName ?? currentName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameId = useId();
  const editFormId = useId();

  const submit = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    const trimmed = name.trim();
    const nextValue =
      trimmed === "" || (customName === null && defaultName !== "" && trimmed === defaultName)
        ? null
        : trimmed;
    setSaving(true);
    setError(null);
    try {
      const updated = await peersApi.setLocalName(nextValue);
      dispatchRemotePeersUpdated(eventSource === undefined ? undefined : { source: eventSource });
      onSaved(updated);
    } catch (cause) {
      setError(t("remotePeers.actionFailed", { message: errorMessageOf(cause) }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      title={t("remotePeers.local.editTitle")}
      closeLabel={t("connectDevices.close")}
      className={css.addModal}
      footer={
        <>
          <Button variant="ghost" className={css.inlineAction} disabled={saving} onClick={onClose}>
            {t("connectDevices.cancel")}
          </Button>
          <Button
            variant="tinted"
            className={settingsControlStyles.tintedAction}
            type="submit"
            form={editFormId}
            disabled={saving}
            aria-busy={saving}
          >
            {t(saving ? "remotePeers.saving" : "remotePeers.save")}
          </Button>
        </>
      }
    >
      <form id={editFormId} className={css.modalForm} onSubmit={(event) => void submit(event)}>
        <div className={css.field}>
          <label htmlFor={nameId} className={css.label}>
            {t("remotePeers.field.name")}
          </label>
          <input
            id={nameId}
            className={settingsControlStyles.input}
            value={name}
            placeholder={defaultName || undefined}
            disabled={saving}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            data-modal-autofocus
          />
          <p className={css.hint}>
            {defaultName
              ? t("remotePeers.local.nameHint", { name: defaultName })
              : t("remotePeers.local.nameHintNoDefault")}
          </p>
        </div>
        {error !== null && (
          <p className={css.error} role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

export function RemovePeerModal({
  peer,
  busy,
  error,
  onClose,
  onConfirm,
  t,
}: {
  peer: RemotePeerSummaryWithSsh;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
  t: RemotePeersTranslate;
}): ReactNode {
  const originDisplay =
    isSshPeer(peer) || peer.transportKind === "relay-v2"
      ? formatPeerEndpointDisplay(peer, {
          officialRelayLabel: t("remotePeers.pairing.selfKind.officialRelay"),
        })
      : peer.origin;
  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={t("remotePeers.removeTitle", { name: peer.name })}
      description={t("remotePeers.removeDescription", { origin: originDisplay })}
      closeLabel={t("connectDevices.close")}
      className={css.confirm}
      footer={
        <>
          <Button variant="ghost" className={css.inlineAction} disabled={busy} onClick={onClose}>
            {t("connectDevices.cancel")}
          </Button>
          <Button
            variant="primary"
            className={`${css.inlineAction} ${css.dangerConfirm}`}
            disabled={busy}
            aria-busy={busy}
            onClick={onConfirm}
          >
            {t(busy ? "remotePeers.removing" : "remotePeers.removeConfirm")}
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
