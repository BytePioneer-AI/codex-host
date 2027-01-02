/** Edit modal for standard (Share link / Relay / LAN / Tailscale) and SSH remote peers. */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { CopyIcon } from "@solar-icons/react/linear";
import {
  Button,
  Modal,
  Switch,
  UiIcon,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  resolveRemotePeerColor,
  type RemotePeerColor,
} from "@codexhost/shared-contracts/remote-peers";
import type {
  RemotePeerTestParams,
  RemotePeerTestResult,
  RemotePeerUpdateParams,
} from "@codexhost/shared-contracts";
import { ApiError } from "./api.ts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import { PeerColorPicker } from "./PeerColorPicker.tsx";
import { parseRelayV2AccessLink } from "./relay-v2-link.ts";
import { dispatchRemotePeersUpdated } from "./remote-peers-events.ts";
import { CheckMarkIcon } from "./RemoteHostIcon.tsx";
import {
  errorMessageOf,
  TRANSPORT_LABEL,
  type RemotePeersTranslate,
} from "./RemotePeerPairing.tsx";
import {
  RemotePeerSshForm,
  RemotePeerSshSetupView,
  type SshSetupStepState,
} from "./RemotePeerSshForm.tsx";
import {
  isSshCodexhostInstallRequired,
  isSshCodexhostOutdatedCode,
  isSshPeer,
  parseSshHostInput,
  type RemotePeerSshConfigHost,
  type RemotePeerSshConnectParams,
  type RemotePeerSshTestResult,
  type RemotePeerSummaryWithSsh,
} from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

type EditMode = "link" | "manual";

interface InitialStandardSnapshot {
  readonly fallback: boolean;
  readonly connectionUrl: string;
  readonly origin: string;
  readonly token: string;
}

interface InitialSshSnapshot {
  readonly host: string;
  readonly user: string | undefined;
  readonly port: number | undefined;
  readonly identityFile: string | undefined;
  readonly remoteDataDir: string | undefined;
  readonly keyInstalled: boolean;
  readonly managedIdentityFile: string | undefined;
}

function parseStandardLinkParts(raw: string): { origin: string; token: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || parseRelayV2AccessLink(trimmed) !== null) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
    const token =
      (hash ? new URLSearchParams(hash).get("token")?.trim() : undefined) ||
      url.searchParams.get("token")?.trim() ||
      "";
    return { origin: url.origin, token };
  } catch {
    return null;
  }
}

function formatStandardLink(origin: string, token: string): string | null {
  const trimmedOrigin = origin.trim().replace(/\/+$/u, "");
  const trimmedToken = token.trim();
  if (!trimmedOrigin || !trimmedToken) return null;
  try {
    const url = new URL(trimmedOrigin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.origin}/#token=${encodeURIComponent(trimmedToken)}`;
  } catch {
    return null;
  }
}

export function EditPeerModal({
  peer,
  liveRoute,
  localWeb,
  onClose,
  onSaved,
  eventSource,
  t,
}: {
  peer: RemotePeerSummaryWithSsh;
  liveRoute: RemotePeerSummaryWithSsh["route"];
  localWeb: boolean;
  onClose: () => void;
  onSaved: (updated: RemotePeerSummaryWithSsh) => void;
  eventSource?: unknown;
  t: RemotePeersTranslate;
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const peersApi = adapter.remotePeers;
  const sshPeer = isSshPeer(peer);
  const initialIsRelayV2 = peer.transportKind === "relay-v2";

  const [name, setName] = useState(peer.name);
  const [color, setColor] = useState<RemotePeerColor>(() =>
    resolveRemotePeerColor(peer.hostId, peer.color),
  );
  const [colorTouched, setColorTouched] = useState(false);
  const [enabled, setEnabled] = useState(peer.enabled);
  const [lanOverride, setLanOverride] = useState<boolean>();
  const preferLan = lanOverride ?? peer.preferLan ?? false;
  const route = liveRoute?.current;

  const [savedExtensionNotifications, setSavedExtensionNotifications] = useState(
    peer.extensionNotifications ?? false,
  );
  const [notificationOverride, setNotificationOverride] = useState<boolean>();
  const extensionNotifications = notificationOverride ?? savedExtensionNotifications;
  const canEditExtensionNotifications =
    localWeb && (peer.nodeId !== undefined || savedExtensionNotifications);
  const [loadingEditable, setLoadingEditable] = useState(true);
  const [editableFallback, setEditableFallback] = useState(false);

  // Standard (non-SSH) credentials state.
  const [mode, setMode] = useState<EditMode>("link");
  const [connectionUrl, setConnectionUrl] = useState("");
  const [origin, setOrigin] = useState(initialIsRelayV2 ? "" : peer.origin);
  const [token, setToken] = useState("");
  const [linkCopied, setLinkCopied] = useState(false);
  const [testResult, setTestResult] = useState<RemotePeerTestResult | null>(null);

  // SSH connection state (password stays strictly ephemeral and is cleared on close/unmount).
  const [sshSessionId] = useState(() => randomUUID());
  const [sshConfigHosts, setSshConfigHosts] = useState<RemotePeerSshConfigHost[]>([]);
  const [sshSelectedConfigAlias, setSshSelectedConfigAlias] = useState("");
  const [sshHost, setSshHost] = useState(peer.ssh?.host ?? "");
  const [sshUser, setSshUser] = useState(peer.ssh?.user ?? "");
  const [sshPort, setSshPort] = useState(peer.ssh?.port !== undefined ? String(peer.ssh.port) : "");
  const [sshIdentityFile, setSshIdentityFile] = useState("");
  const [sshManagedKeyInstalled, setSshManagedKeyInstalled] = useState(
    Boolean(peer.ssh?.keyInstalled),
  );
  const [sshManagedIdentityFile, setSshManagedIdentityFile] = useState<string | undefined>(
    undefined,
  );
  const [sshClearManagedKey, setSshClearManagedKey] = useState(false);
  const [sshPassword, setSshPassword] = useState("");
  const [sshInstallAuthorizedKey, setSshInstallAuthorizedKey] = useState(true);
  const [sshTestResult, setSshTestResult] = useState<RemotePeerSshTestResult | null>(null);
  const [sshSetupStep, setSshSetupStep] = useState<SshSetupStepState | null>(null);

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const initialStandardRef = useRef<InitialStandardSnapshot>({
    fallback: false,
    connectionUrl: "",
    origin: initialIsRelayV2 ? "" : peer.origin,
    token: "",
  });
  const initialSshRef = useRef<InitialSshSnapshot>({
    host: peer.ssh?.host ?? "",
    user: peer.ssh?.user,
    port: peer.ssh?.port,
    identityFile: undefined,
    remoteDataDir: undefined,
    keyInstalled: Boolean(peer.ssh?.keyInstalled),
    managedIdentityFile: undefined,
  });
  const testSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const nameId = useId();
  const linkId = useId();
  const originId = useId();
  const tokenId = useId();
  const editFormId = useId();

  const sshSetupBusy =
    sshSetupStep !== null &&
    (sshSetupStep.phase === "installing" || sshSetupStep.phase === "connecting");
  const modalBusy = saving || sshSetupBusy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testSeqRef.current += 1;
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      setSshPassword("");
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadingEditable(true);
    setEditableFallback(false);
    void peersApi
      .getEditable(peer.peerId)
      .then((editable) => {
        if (cancelled || !mountedRef.current) return;
        setSavedExtensionNotifications(editable.extensionNotifications ?? false);
        if (sshPeer && editable.ssh) {
          const initialSsh: InitialSshSnapshot = {
            host: editable.ssh.host,
            user: editable.ssh.user,
            port: editable.ssh.port,
            identityFile: editable.ssh.identityFile,
            remoteDataDir: editable.ssh.remoteDataDir,
            keyInstalled: Boolean(editable.ssh.keyInstalled),
            managedIdentityFile: editable.ssh.managedIdentityFile,
          };
          initialSshRef.current = initialSsh;
          setSshHost(editable.ssh.host);
          setSshUser(editable.ssh.user ?? "");
          setSshPort(editable.ssh.port !== undefined ? String(editable.ssh.port) : "");
          setSshIdentityFile(editable.ssh.identityFile ?? "");
          setSshManagedKeyInstalled(Boolean(editable.ssh.keyInstalled));
          setSshManagedIdentityFile(editable.ssh.managedIdentityFile);
          setSshClearManagedKey(false);
        } else if (!sshPeer) {
          const nextUrl = editable.connectionUrl ?? "";
          const nextOrigin =
            editable.transportKind === "relay-v2" ? "" : (editable.origin ?? peer.origin);
          const nextToken = editable.token ?? "";
          initialStandardRef.current = {
            fallback: false,
            connectionUrl: nextUrl,
            origin: nextOrigin,
            token: nextToken,
          };
          setConnectionUrl(nextUrl);
          setOrigin(nextOrigin);
          setToken(nextToken);
          setMode("link");
        }
        setLoadingEditable(false);
      })
      .catch(() => {
        if (cancelled || !mountedRef.current) return;
        // Older Host/Web versions may not expose `getEditable`; degrade cleanly without blocking edits.
        setEditableFallback(true);
        if (sshPeer) {
          initialSshRef.current = {
            host: peer.ssh?.host ?? "",
            user: peer.ssh?.user,
            port: peer.ssh?.port,
            identityFile: undefined,
            remoteDataDir: undefined,
            keyInstalled: Boolean(peer.ssh?.keyInstalled),
            managedIdentityFile: undefined,
          };
        } else {
          initialStandardRef.current = {
            fallback: true,
            connectionUrl: "",
            origin: initialIsRelayV2 ? "" : peer.origin,
            token: "",
          };
        }
        setLoadingEditable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [initialIsRelayV2, peer.origin, peer.peerId, peer.ssh, peersApi, sshPeer]);

  useEffect(() => {
    if (!sshPeer) return;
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
  }, [peersApi, sshPeer]);

  const closeAndClearSecrets = useCallback((): void => {
    setSshPassword("");
    onClose();
  }, [onClose]);

  const resetStandardTest = useCallback((): void => {
    testSeqRef.current += 1;
    setTesting(false);
    setError(null);
    setTestResult(null);
  }, []);

  const resetSshTest = useCallback((): void => {
    testSeqRef.current += 1;
    setTesting(false);
    setError(null);
    setSshTestResult(null);
    setSshSetupStep(null);
  }, []);

  const currentLinkIsRelayV2 = parseRelayV2AccessLink(connectionUrl) !== null;
  const isRelayV2LinkOnly =
    !sshPeer && (currentLinkIsRelayV2 || (initialIsRelayV2 && connectionUrl.trim().length === 0));
  const sshEditUnsupported = sshPeer && editableFallback;

  useEffect(() => {
    if (isRelayV2LinkOnly && mode !== "link") {
      setMode("link");
    }
  }, [isRelayV2LinkOnly, mode]);

  const handleToggleStandardMode = (): void => {
    if (modalBusy || loadingEditable || isRelayV2LinkOnly) return;
    setError(null);
    setTestResult(null);
    if (mode === "link") {
      const parsed = parseStandardLinkParts(connectionUrl);
      if (parsed) {
        setOrigin(parsed.origin);
        if (parsed.token) setToken(parsed.token);
      }
      setMode("manual");
      return;
    }
    const formatted = formatStandardLink(origin, token);
    if (formatted) {
      setConnectionUrl(formatted);
    }
    setMode("link");
  };

  const handleCopyLink = (): void => {
    const trimmed = connectionUrl.trim();
    if (!trimmed) return;
    void adapter
      .copyText(trimmed)
      .then(() => {
        if (!mountedRef.current) return;
        setLinkCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setLinkCopied(false);
        }, 2_000);
      })
      .catch(() => {
        if (mountedRef.current) {
          setError(t("connectDevices.copyFailed"));
        }
      });
  };

  const handleSelectSshConfigHost = (alias: string): void => {
    setSshSelectedConfigAlias(alias);
    resetSshTest();
    if (!alias) return;
    const entry = sshConfigHosts.find((item) => item.alias === alias);
    if (!entry) return;
    setSshHost(entry.alias);
    setSshUser(entry.user ?? "");
    setSshPort(entry.port !== undefined ? String(entry.port) : "");
    setSshIdentityFile(entry.identityFile ?? "");
    if (entry.identityFile) {
      setSshClearManagedKey(false);
    }
  };

  const handleSshHostBlur = (): void => {
    const parsed = parseSshHostInput(sshHost);
    if (parsed.host && parsed.host !== sshHost.trim()) {
      setSshHost(parsed.host);
    }
    if (parsed.user && sshUser.trim() === "") {
      setSshUser(parsed.user);
    }
    if (parsed.port !== undefined && (sshPort.trim() === "" || sshPort.trim() === "22")) {
      setSshPort(String(parsed.port));
    }
  };

  const buildUpdatePayload = (trimmedName: string): RemotePeerUpdateParams => ({
    peerId: peer.peerId,
    name: trimmedName,
    enabled,
    ...(colorTouched ? { color } : {}),
    ...(localWeb && initialIsRelayV2 && lanOverride !== undefined
      ? { preferLan: lanOverride }
      : {}),
    ...(canEditExtensionNotifications && extensionNotifications !== savedExtensionNotifications
      ? { extensionNotifications }
      : {}),
  });

  const buildSshSubmission = ():
    | {
        ok: true;
        changed: boolean;
        testParams: RemotePeerSshConnectParams;
        updatePayload: RemotePeerUpdateParams;
      }
    | { ok: false; message: string } => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      return { ok: false, message: t("remotePeers.error.nameRequired") };
    }
    const basePayload = buildUpdatePayload(trimmedName);
    const initial = initialSshRef.current;
    if (sshEditUnsupported) {
      return {
        ok: true,
        changed: false,
        testParams: {
          host: initial.host,
          ...(initial.port !== undefined ? { port: initial.port } : {}),
          ...(initial.user ? { user: initial.user } : {}),
          authMode: "auto",
          sessionId: sshSessionId,
        },
        updatePayload: basePayload,
      };
    }
    const parsed = parseSshHostInput(sshHost);
    const resolvedHost = parsed.host.trim();
    if (!resolvedHost) {
      return { ok: false, message: t("remotePeers.ssh.error.hostRequired") };
    }
    const trimmedUser = sshUser.trim();
    const resolvedUser = trimmedUser || parsed.user || undefined;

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
    const managedKeyActive =
      sshManagedKeyInstalled && !sshClearManagedKey && !trimmedIdentity && !hasPassword;

    const hostChanged = resolvedHost !== initial.host;
    const userChanged = (resolvedUser ?? undefined) !== (initial.user ?? undefined);
    const portChanged = resolvedPort !== initial.port;
    const customIdentityChanged =
      (trimmedIdentity || undefined) !== (initial.identityFile ?? undefined);
    const managedKeyCleared = initial.keyInstalled && !managedKeyActive;
    const changed =
      hostChanged ||
      userChanged ||
      portChanged ||
      customIdentityChanged ||
      managedKeyCleared ||
      hasPassword;

    const testIdentityFile = hasPassword
      ? undefined
      : trimmedIdentity || (managedKeyActive ? sshManagedIdentityFile : undefined);
    const testAuthMode = hasPassword ? "password" : trimmedIdentity ? "key" : "auto";
    const testParams: RemotePeerSshConnectParams = {
      host: resolvedHost,
      ...(resolvedPort !== undefined ? { port: resolvedPort } : {}),
      ...(resolvedUser ? { user: resolvedUser } : {}),
      ...(testIdentityFile ? { identityFile: testIdentityFile } : {}),
      ...(initial.remoteDataDir !== undefined ? { remoteDataDir: initial.remoteDataDir } : {}),
      authMode: testAuthMode,
      ...(hasPassword
        ? {
            password: sshPassword,
            installAuthorizedKey: sshInstallAuthorizedKey,
          }
        : {}),
      sessionId: sshSessionId,
    };

    if (!changed) {
      return { ok: true, changed: false, testParams, updatePayload: basePayload };
    }

    const sshPatch: NonNullable<RemotePeerUpdateParams["ssh"]> = {
      host: resolvedHost,
      port: resolvedPort ?? null,
      user: resolvedUser ?? null,
      authMode: testAuthMode,
      ...(hasPassword
        ? { identityFile: null }
        : trimmedIdentity
          ? { identityFile: trimmedIdentity }
          : sshClearManagedKey || initial.identityFile !== undefined
            ? { identityFile: null }
            : {}),
    };

    const updatePayload: RemotePeerUpdateParams = {
      ...basePayload,
      ssh: sshPatch,
      ...(hasPassword
        ? {
            password: sshPassword,
            installAuthorizedKey: sshInstallAuthorizedKey,
          }
        : {}),
      sessionId: sshSessionId,
    };

    return { ok: true, changed: true, testParams, updatePayload };
  };

  const buildStandardTestParams = ():
    { ok: true; params: RemotePeerTestParams } | { ok: false; message: string } => {
    if (mode === "link") {
      const trimmedUrl = connectionUrl.trim();
      if (!trimmedUrl) {
        if (editableFallback) return { ok: true, params: { peerId: peer.peerId } };
        return { ok: false, message: t("remotePeers.error.linkRequired") };
      }
      return { ok: true, params: { connectionUrl: trimmedUrl } };
    }
    const trimmedOrigin = origin.trim();
    const trimmedToken = token.trim();
    if (!trimmedOrigin) {
      return { ok: false, message: t("remotePeers.error.originRequired") };
    }
    if (!trimmedToken) {
      if (editableFallback && trimmedOrigin === peer.origin) {
        return { ok: true, params: { peerId: peer.peerId } };
      }
      return { ok: false, message: t("remotePeers.error.tokenRequired") };
    }
    return { ok: true, params: { origin: trimmedOrigin, token: trimmedToken } };
  };

  const handleTest = async (): Promise<void> => {
    if (loadingEditable || modalBusy || sshEditUnsupported) return;
    if (sshPeer) {
      const built = buildSshSubmission();
      if (!built.ok) {
        setError(built.message);
        setSshTestResult(null);
        setSshSetupStep(null);
        return;
      }
      const seq = ++testSeqRef.current;
      setTesting(true);
      setError(null);
      setSshTestResult(null);
      setSshSetupStep(null);
      try {
        const result = await peersApi.testSsh(built.testParams);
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

    const built = buildStandardTestParams();
    if (!built.ok) {
      setError(built.message);
      setTestResult(null);
      return;
    }
    const seq = ++testSeqRef.current;
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await peersApi.test(built.params);
      if (seq !== testSeqRef.current || !mountedRef.current) return;
      setTestResult(result);
    } catch (cause) {
      if (seq !== testSeqRef.current || !mountedRef.current) return;
      setTestResult({ ok: false, error: errorMessageOf(cause) });
    } finally {
      if (seq === testSeqRef.current && mountedRef.current) {
        setTesting(false);
      }
    }
  };

  const handleRunSshSetup = async (): Promise<void> => {
    const current = sshSetupStep;
    if (!current || sshSetupBusy) return;
    const built = buildSshSubmission();
    if (!built.ok) {
      setSshSetupStep(null);
      setError(built.message);
      return;
    }

    const seq = ++testSeqRef.current;
    setError(null);
    let installedVersion = current.installedVersion;
    const skipInstall = current.phase === "error" && current.failedStep === "connect";

    if (!skipInstall) {
      setSshSetupStep({
        outdated: current.outdated,
        intent: current.intent,
        phase: "installing",
      });
      try {
        const result = await peersApi.installSsh(built.testParams);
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

    if (current.intent === "edit") {
      try {
        const { peer: updated } = await peersApi.update(built.updatePayload);
        if (seq !== testSeqRef.current || !mountedRef.current) return;
        setSshPassword("");
        dispatchRemotePeersUpdated(eventSource === undefined ? undefined : { source: eventSource });
        onSaved(updated);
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
      const testRes = await peersApi.testSsh(built.testParams);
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

  const submit = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    if (loadingEditable || modalBusy) return;

    if (sshPeer) {
      const built = buildSshSubmission();
      if (!built.ok) {
        setError(built.message);
        return;
      }
      testSeqRef.current += 1;
      setTesting(false);
      setSaving(true);
      setError(null);
      try {
        const { peer: updated } = await peersApi.update(built.updatePayload);
        if (!mountedRef.current) return;
        setSshPassword("");
        dispatchRemotePeersUpdated(eventSource === undefined ? undefined : { source: eventSource });
        onSaved(updated);
      } catch (cause) {
        if (!mountedRef.current) return;
        if (cause instanceof ApiError && isSshCodexhostInstallRequired(cause.code)) {
          setSshSetupStep({
            outdated: isSshCodexhostOutdatedCode(cause.code),
            intent: "edit",
            phase: "confirm",
          });
        } else {
          setError(t("remotePeers.actionFailed", { message: errorMessageOf(cause) }));
        }
      } finally {
        if (mountedRef.current) setSaving(false);
      }
      return;
    }

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t("remotePeers.error.nameRequired"));
      return;
    }
    const payload = buildUpdatePayload(trimmedName);
    const initial = initialStandardRef.current;
    if (mode === "link") {
      const trimmedUrl = connectionUrl.trim();
      if (!initial.fallback) {
        if (!trimmedUrl) {
          setError(t("remotePeers.error.linkRequired"));
          return;
        }
        if (trimmedUrl !== initial.connectionUrl.trim()) {
          payload.connectionUrl = trimmedUrl;
        }
      } else if (trimmedUrl) {
        payload.connectionUrl = trimmedUrl;
      }
    } else {
      const trimmedOrigin = origin.trim();
      const trimmedToken = token.trim();
      if (!initial.fallback) {
        if (!trimmedOrigin) {
          setError(t("remotePeers.error.originRequired"));
          return;
        }
        if (!trimmedToken) {
          setError(t("remotePeers.error.tokenRequired"));
          return;
        }
        const originChanged =
          trimmedOrigin.replace(/\/+$/u, "") !== initial.origin.trim().replace(/\/+$/u, "");
        const tokenChanged = trimmedToken !== initial.token;
        if (originChanged || tokenChanged) {
          payload.origin = trimmedOrigin;
          payload.token = trimmedToken;
        }
      } else {
        if (trimmedOrigin && trimmedOrigin !== peer.origin) payload.origin = trimmedOrigin;
        if (trimmedToken) payload.token = trimmedToken;
      }
    }

    testSeqRef.current += 1;
    setTesting(false);
    setSaving(true);
    setError(null);
    try {
      const { peer: updated } = await peersApi.update(payload);
      if (!mountedRef.current) return;
      dispatchRemotePeersUpdated(eventSource === undefined ? undefined : { source: eventSource });
      onSaved(updated);
    } catch (cause) {
      if (mountedRef.current) {
        setError(t("remotePeers.actionFailed", { message: errorMessageOf(cause) }));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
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

  const inSshSetupStep = sshPeer && sshSetupStep !== null;

  const sshSetupTargetSummary = (() => {
    const parsed = parseSshHostInput(sshHost);
    const resolvedHost = parsed.host.trim() || sshHost.trim();
    const resolvedUser = sshUser.trim() || parsed.user;
    const trimmedPort = sshPort.trim();
    const portSuffix = trimmedPort && trimmedPort !== "22" ? `:${trimmedPort}` : "";
    const endpoint = resolvedUser
      ? `${resolvedUser}@${resolvedHost}${portSuffix}`
      : `${resolvedHost}${portSuffix}`;
    return {
      displayName: name.trim() || resolvedHost,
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
    if (sshSetupStep.intent === "edit") {
      return t(
        sshSetupStep.outdated
          ? "remotePeers.ssh.setup.updateAndSave"
          : "remotePeers.ssh.setup.installAndSave",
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
      title={t("remotePeers.editTitle", { name: peer.name })}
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
                setError(null);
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
              disabled={modalBusy || loadingEditable || testing || sshEditUnsupported}
              aria-busy={testing}
              onClick={() => void handleTest()}
            >
              {t(testing ? "remotePeers.testing" : "remotePeers.testConnection")}
            </Button>
            <Button
              variant="tinted"
              className={settingsControlStyles.tintedAction}
              type="submit"
              form={editFormId}
              disabled={modalBusy || loadingEditable}
              aria-busy={saving}
            >
              {t(saving ? "remotePeers.saving" : "remotePeers.save")}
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
        <form id={editFormId} className={css.modalForm} onSubmit={(event) => void submit(event)}>
          <div className={css.field}>
            <label htmlFor={nameId} className={css.label}>
              {t("remotePeers.field.name")}
            </label>
            <input
              id={nameId}
              className={settingsControlStyles.input}
              value={name}
              disabled={modalBusy}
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
              disabled={modalBusy}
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
              disabled={modalBusy}
              label={t("remotePeers.field.enabled")}
              onChange={setEnabled}
            />
          </div>
          {initialIsRelayV2 && (
            <div className={css.switchRow}>
              <div className={css.switchText}>
                <span className={css.switchTitle}>{t("remotePeers.field.preferLan")}</span>
                <span className={css.hint}>{t("remotePeers.field.preferLanHint")}</span>
                {route && (
                  <span className={css.hint} role="status">
                    {route === "lan"
                      ? liveRoute?.oldRelayStreams
                        ? t("remotePeers.field.routeMixed")
                        : t("remotePeers.field.routeLan")
                      : route === "relay"
                        ? t("remotePeers.field.routeRelay")
                        : t("remotePeers.field.routeOffline")}
                  </span>
                )}
              </div>
              <Switch
                checked={preferLan}
                disabled={!localWeb || modalBusy || loadingEditable}
                label={t("remotePeers.field.preferLan")}
                onChange={setLanOverride}
              />
            </div>
          )}
          {canEditExtensionNotifications && (
            <div className={css.switchRow}>
              <div className={css.switchText}>
                <span className={css.switchTitle}>
                  {t("remotePeers.field.extensionNotifications")}
                </span>
                <span className={css.hint}>
                  {t("remotePeers.field.extensionNotificationsHint")}
                </span>
              </div>
              <Switch
                checked={extensionNotifications}
                disabled={modalBusy || loadingEditable}
                label={t("remotePeers.field.extensionNotifications")}
                onChange={setNotificationOverride}
              />
            </div>
          )}

          {sshPeer ? (
            <div className={css.credentialsBox}>
              <div className={css.fieldHead}>
                <span className={css.label}>{t("remotePeers.ssh.editSummaryTitle")}</span>
              </div>
              {loadingEditable ? (
                <div className={css.editableLoading} role="status">
                  {t("remotePeers.editLoading")}
                </div>
              ) : (
                <>
                  {editableFallback && (
                    <p className={css.hint} role="status">
                      {t("remotePeers.ssh.editUpgradeRequired")}
                    </p>
                  )}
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
                      resetSshTest();
                    }}
                    onHostBlur={handleSshHostBlur}
                    user={sshUser}
                    onUserChange={(next) => {
                      setSshUser(next);
                      resetSshTest();
                    }}
                    port={sshPort}
                    onPortChange={(next) => {
                      setSshPort(next);
                      resetSshTest();
                    }}
                    identityFile={sshIdentityFile}
                    onIdentityFileChange={(next) => {
                      setSshIdentityFile(next);
                      if (next.trim()) {
                        setSshClearManagedKey(false);
                      }
                      resetSshTest();
                    }}
                    password={sshPassword}
                    onPasswordChange={(next) => {
                      setSshPassword(next);
                      resetSshTest();
                    }}
                    installAuthorizedKey={sshInstallAuthorizedKey}
                    onInstallAuthorizedKeyChange={setSshInstallAuthorizedKey}
                    disabled={modalBusy || editableFallback}
                    testResult={sshTestResult}
                    autoFocusHost={false}
                    managedKeyActive={sshManagedKeyInstalled && !sshClearManagedKey}
                    onClearManagedKey={
                      editableFallback
                        ? undefined
                        : () => {
                            setSshClearManagedKey(true);
                            resetSshTest();
                          }
                    }
                    passwordPlaceholder={t("remotePeers.ssh.passwordEditPlaceholder")}
                    t={t}
                  />
                </>
              )}
            </div>
          ) : (
            <div className={css.credentialsBox}>
              <div className={css.fieldHead}>
                <span className={css.label}>{t("remotePeers.editCredentialsTitle")}</span>
                {!isRelayV2LinkOnly && !loadingEditable && (
                  <button
                    type="button"
                    className={css.modeToggle}
                    disabled={modalBusy}
                    onClick={handleToggleStandardMode}
                  >
                    {t(mode === "link" ? "remotePeers.switchToManual" : "remotePeers.switchToLink")}
                  </button>
                )}
              </div>
              {loadingEditable ? (
                <div className={css.editableLoading} role="status">
                  {t("remotePeers.editLoading")}
                </div>
              ) : mode === "link" ? (
                <div className={css.field}>
                  <label htmlFor={linkId} className={css.label}>
                    {t(
                      editableFallback
                        ? "remotePeers.field.linkOptional"
                        : "remotePeers.field.link",
                    )}
                  </label>
                  <div className={css.linkInputRow}>
                    <input
                      id={linkId}
                      type="text"
                      className={settingsControlStyles.input}
                      value={connectionUrl}
                      disabled={modalBusy}
                      placeholder={t("remotePeers.placeholder.link")}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        setConnectionUrl(event.target.value);
                        setLinkCopied(false);
                        resetStandardTest();
                      }}
                    />
                    <Button
                      variant="outline"
                      type="button"
                      className={css.linkCopyButton}
                      disabled={modalBusy || connectionUrl.trim().length === 0}
                      onClick={handleCopyLink}
                    >
                      {linkCopied ? (
                        <CheckMarkIcon className={css.testCheckIcon} />
                      ) : (
                        <UiIcon icon={CopyIcon} size={14} />
                      )}
                      <span>
                        {t(linkCopied ? "connectDevices.copied" : "remotePeers.copyLink")}
                      </span>
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className={css.field}>
                    <label htmlFor={originId} className={css.label}>
                      {t("remotePeers.field.origin")}
                    </label>
                    <input
                      id={originId}
                      type="text"
                      className={settingsControlStyles.input}
                      value={origin}
                      disabled={modalBusy}
                      placeholder={t("remotePeers.placeholder.origin")}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        setOrigin(event.target.value);
                        resetStandardTest();
                      }}
                    />
                  </div>
                  <div className={css.field}>
                    <label htmlFor={tokenId} className={css.label}>
                      {t(
                        editableFallback
                          ? "remotePeers.field.tokenOptional"
                          : "remotePeers.field.token",
                      )}
                    </label>
                    <input
                      id={tokenId}
                      type="text"
                      className={settingsControlStyles.input}
                      value={token}
                      disabled={modalBusy}
                      placeholder={t(
                        editableFallback
                          ? "remotePeers.placeholder.tokenKeep"
                          : "remotePeers.placeholder.token",
                      )}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        setToken(event.target.value);
                        resetStandardTest();
                      }}
                    />
                  </div>
                </>
              )}

              {testResult !== null && testSummary !== null && (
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
            </div>
          )}

          {error !== null && (
            <p className={css.error} role="alert">
              {error}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
