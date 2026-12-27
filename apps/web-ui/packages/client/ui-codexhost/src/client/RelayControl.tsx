import { useEffect, useId, useState, type ReactNode } from "react";
import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  FlashIcon,
  Key01Icon,
  LinkSquare02Icon,
  RefreshIcon,
  ShutDownIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  Button,
  DisclosureRow,
  settingsControlStyles,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  webRelayHostSchema,
  webRelayNameSchema,
  webRelayPinSchema,
  webRelayUrlSchema,
  type WebAccessState,
  type WebRelayKind,
  type WebRelayProtocol,
  type WebRelayV2Node,
} from "@codexhost/shared-contracts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import { OfficialRelayNodesPanel, parseRelayHealthHistory } from "./OfficialRelayNodesPanel.tsx";
import { isIpLiteralUrl, parseRelayV2Input, type WebRelaySetSettings } from "./relay-v2-link.ts";
import css from "./ConnectDevicesSection.module.css";

export { parseRelayHealthHistory };

const SELF_HOSTED_V2_INSTALL_CMD = "curl -fsSL https://app.chost.dev/install.sh | sudo bash";
const SELF_HOSTED_V2_UPGRADE_CMD =
  "curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --upgrade";
const SELF_HOSTED_DOCS_URL =
  "https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md";
const SELF_HOSTED_UPDATE_POLL_INTERVAL_MS = 2_000;
const SELF_HOSTED_UPDATE_MAX_POLLS = 15;

type RelayState = NonNullable<WebAccessState["relay"]>["state"];
type SelfHostedUpdateState =
  | { readonly phase: "idle" }
  | { readonly phase: "updating"; readonly targetVersion: string }
  | { readonly phase: "failed"; readonly message: string };

const CORE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseCoreSemVer(raw: string | undefined): readonly [number, number, number] | null {
  if (typeof raw !== "string") return null;
  const match = CORE_SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return [major, minor, patch] as const;
}

/**
 * Returns formatted versions when a connected self-hosted Relay v2 server is strictly behind
 * the authoritative latest Relay v2 release from R2 `latest.json` (full core semver `server < latest`).
 * Unknown or non-semver strings return `null`.
 */
export function isSelfHostedRelayOutdated(
  serverVersion: string | undefined,
  latestVersion: string | undefined,
): { readonly serverVersion: string; readonly targetVersion: string } | null {
  const server = parseCoreSemVer(serverVersion);
  const latest = parseCoreSemVer(latestVersion);
  if (server === null || latest === null) return null;
  if (latest[0] === 0 && latest[1] === 0 && latest[2] === 0) return null;
  const behind =
    server[0] < latest[0] ||
    (server[0] === latest[0] && server[1] < latest[1]) ||
    (server[0] === latest[0] && server[1] === latest[1] && server[2] < latest[2]);
  if (!behind) return null;
  return {
    serverVersion: `${String(server[0])}.${String(server[1])}.${String(server[2])}`,
    targetVersion: `${String(latest[0])}.${String(latest[1])}.${String(latest[2])}`,
  };
}

/**
 * Registration and (in v1) the first certificate are one "preparing" step for users; certificates
 * are an implementation detail that surfaces only when a failure needs their attention.
 */
export function relayPreparing(state: RelayState): boolean {
  return (
    state.status === "connecting" ||
    (state.status === "missing-certificate" && state.certificate.failure === undefined)
  );
}

function relayConnectingMessage(
  state: Extract<RelayState, { status: "connecting" }>,
  t: PropsLocale<"codexhostImport">["t"],
): string {
  if (state.reason === "full") return t("connectDevices.relay.full");
  if (state.reason === "draining") return t("connectDevices.relay.draining");
  if (state.reason === "quota-draining") return t("connectDevices.relay.quotaDraining");
  switch (state.errorCode) {
    case "timeout":
      return t("connectDevices.relay.connectionFailed.timeout");
    case "refused":
      return t("connectDevices.relay.connectionFailed.refused");
    case "dns":
      return t("connectDevices.relay.connectionFailed.dns");
    case "tls-pin":
      return t("connectDevices.relay.connectionFailed.tlsPin");
    case "tls-cert":
      return t("connectDevices.relay.connectionFailed.tlsCert");
    case "http-status":
      return state.httpStatus !== undefined
        ? t("connectDevices.relay.connectionFailed.httpStatus", {
            status: String(state.httpStatus),
          })
        : t("connectDevices.relay.connectionFailed.httpStatusGeneric");
    default:
      return t("connectDevices.relay.connectionFailed");
  }
}

/** The relay's part of the connection card: protocol mode, settings before enabling, and live state. */
export function RelayControl({
  kind,
  relay,
  protocol,
  busy,
  onChange,
  onRefresh,
  onProbeNodes,
  onOpenV2Migration,
  v2MigrationPeerHint,
  children,
  t,
}: {
  kind: WebRelayKind;
  relay: NonNullable<WebAccessState["relay"]>;
  protocol: WebRelayProtocol;
  busy: boolean;
  onChange(enabled: boolean, settings?: WebRelaySetSettings): void;
  onRefresh(): void;
  onProbeNodes?: ((options?: { force?: boolean }) => Promise<WebRelayV2Node[] | void>) | undefined;
  onOpenV2Migration?: (() => void) | undefined;
  v2MigrationPeerHint?: string | undefined;
  children?: ReactNode;
  t: PropsLocale<"codexhostImport">["t"];
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const current = kind === relay.kind;
  const state: RelayState = current ? relay.state : { status: "off" };
  const official = kind === "official";
  const isV2 = protocol === "v2";
  const showInvite = !isV2 && official && state.status === "off" && state.reason === "invite";
  const hostname = official ? relay.officialHostname : relay.customHostname;
  const quotaUntil = current ? relay.quotaUntil : undefined;
  const blocked = relay.enabled && !current;

  // Relay v1 self-hosted & official fields
  const savedDomain = relay.customHost?.startsWith("relay.")
    ? relay.customHost.slice(6)
    : (hostname?.split(".").slice(1).join(".") ?? "");
  const [domain, setDomain] = useState(savedDomain);
  // Preserve an existing nonstandard control endpoint until the user edits its domain.
  const host =
    domain === savedDomain && relay.customHost ? relay.customHost : domain ? `relay.${domain}` : "";
  const hostChanged = host !== (relay.customHost ?? "");
  const validHost = webRelayHostSchema.safeParse(host).success;
  const invalidHost =
    domain !== "" && (!webRelayHostSchema.safeParse(domain).success || (!validHost && hostChanged));
  const hostHint = useId();
  const [name, setName] = useState(official ? "" : (hostname?.split(".")[0] ?? ""));
  const [invite, setInvite] = useState("");
  const nameHint = useId();
  const invalidName =
    name !== "" &&
    (official
      ? !/^[a-z0-9]{4,20}$/.test(name)
      : !webRelayNameSchema.safeParse(name).success ||
        `${name}.${domain}` === host ||
        (domain !== "" && !webRelayHostSchema.safeParse(`${name}.${domain}`).success));

  // Relay v2 self-hosted fields
  const [v2UrlInput, setV2UrlInput] = useState(relay.v2CustomUrl ?? "");
  const [v2AccessKey, setV2AccessKey] = useState("");
  const [v2Pin, setV2Pin] = useState(relay.v2CustomPin ?? "");
  const [v2ParsedFromLink, setV2ParsedFromLink] = useState(false);
  const [v2ManualOpen, setV2ManualOpen] = useState(
    () => state.status === "off" && state.reason === "unauthorized",
  );
  const [installCmdCopied, setInstallCmdCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [upgradeCmdCopied, setUpgradeCmdCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [selfUpdateState, setSelfUpdateState] = useState<SelfHostedUpdateState>({ phase: "idle" });
  const v2UrlInputId = useId();
  const v2UrlHint = useId();
  const v2PinHint = useId();

  useEffect(() => {
    if (installCmdCopied === "idle") return;
    const timer = setTimeout(() => setInstallCmdCopied("idle"), 2_000);
    return () => clearTimeout(timer);
  }, [installCmdCopied]);

  useEffect(() => {
    if (upgradeCmdCopied === "idle") return;
    const timer = setTimeout(() => setUpgradeCmdCopied("idle"), 2_000);
    return () => clearTimeout(timer);
  }, [upgradeCmdCopied]);

  useEffect(() => {
    if (selfUpdateState.phase !== "updating") return;
    if (
      state.status === "connected" &&
      parseCoreSemVer(relay.v2CustomServerVersion) !== null &&
      isSelfHostedRelayOutdated(relay.v2CustomServerVersion, selfUpdateState.targetVersion) === null
    ) {
      setSelfUpdateState({ phase: "idle" });
    }
  }, [selfUpdateState, state.status, relay.v2CustomServerVersion]);

  useEffect(() => {
    if (selfUpdateState.phase !== "updating") return;
    let polls = 0;
    const timer = setInterval(() => {
      polls += 1;
      if (polls > SELF_HOSTED_UPDATE_MAX_POLLS) {
        clearInterval(timer);
        setSelfUpdateState({
          phase: "failed",
          message: t("connectDevices.selfRelay.v2UpdateTimeout"),
        });
        return;
      }
      onRefresh();
    }, SELF_HOSTED_UPDATE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [selfUpdateState.phase, onRefresh, t]);

  const trimmedV2Url = v2UrlInput.trim();
  const parsedV2 = parseRelayV2Input(trimmedV2Url);
  const validV2Url =
    trimmedV2Url !== "" && (parsedV2 !== null || webRelayUrlSchema.safeParse(trimmedV2Url).success);
  const invalidV2Url = trimmedV2Url !== "" && !validV2Url;
  const trimmedV2Pin = v2Pin.trim();
  const invalidV2Pin = trimmedV2Pin !== "" && !webRelayPinSchema.safeParse(trimmedV2Pin).success;
  const showV2PinField =
    trimmedV2Pin !== "" ||
    relay.v2CustomPin !== undefined ||
    isIpLiteralUrl(parsedV2?.relayUrl ?? trimmedV2Url);
  const v2ManualExpanded =
    v2ManualOpen || invalidV2Pin || (state.status === "off" && state.reason === "unauthorized");
  const isOfficialV2Off = isV2 && official && state.status === "off";
  const showStatusLine =
    !isV2 || state.status !== "off" || state.reason !== undefined || quotaUntil !== undefined;

  const failure = "certificate" in state ? state.certificate?.failure : undefined;
  // Renewal runs while the current certificate still works, so only a pause needs the user.
  const paused = !isV2 && failure?.paused === true;
  const usable = state.status === "connected" && !paused && quotaUntil === undefined;
  const selfHostedUpgradeHint =
    !official && isV2 && current && state.status === "connected"
      ? isSelfHostedRelayOutdated(relay.v2CustomServerVersion, relay.v2LatestVersion)
      : null;
  const canRemoteSelfUpdate =
    relay.v2CustomRemoteSelfUpdateSupported === true &&
    adapter.accessToken.updateSelfHostedRelay !== undefined;
  const showSelfHostedUpgradeBar =
    !official &&
    isV2 &&
    current &&
    (selfHostedUpgradeHint !== null || selfUpdateState.phase === "updating");

  const handleTriggerSelfHostedUpdate = (): void => {
    const updateFn = adapter.accessToken.updateSelfHostedRelay;
    if (!updateFn || selfUpdateState.phase === "updating") return;
    const initialTarget = selfHostedUpgradeHint?.targetVersion ?? relay.v2LatestVersion ?? "";
    setSelfUpdateState({ phase: "updating", targetVersion: initialTarget });
    void updateFn().then(
      (result) => {
        if (result.status === "up-to-date") {
          setSelfUpdateState({ phase: "idle" });
          onRefresh();
          return;
        }
        setSelfUpdateState({
          phase: "updating",
          targetVersion: result.targetVersion ?? initialTarget,
        });
      },
      (cause: unknown) => {
        const detail = cause instanceof Error ? cause.message : String(cause);
        setSelfUpdateState({
          phase: "failed",
          message: t("connectDevices.selfRelay.v2UpdateFailed", { message: detail }),
        });
      },
    );
  };

  const message =
    quotaUntil !== undefined
      ? t("connectDevices.relay.quota")
      : state.status === "off" && state.reason !== undefined
        ? t(`connectDevices.relay.${state.reason}`)
        : state.status === "connecting" && state.reason !== undefined
          ? relayConnectingMessage(state, t)
          : usable
            ? t(isV2 ? "connectDevices.relay.v2Hint" : "connectDevices.relay.hint")
            : state.status === "stopped"
              ? t(`connectDevices.relay.${state.reason}`)
              : paused
                ? t("connectDevices.relay.paused")
                : state.status === "off"
                  ? t(
                      isV2
                        ? official
                          ? "connectDevices.relay.v2Off"
                          : "connectDevices.selfRelay.v2Off"
                        : official
                          ? "connectDevices.relay.off"
                          : "connectDevices.selfRelay.off",
                    )
                  : relayPreparing(state)
                    ? t(
                        isV2
                          ? "connectDevices.relay.v2Connecting"
                          : "connectDevices.relay.preparing",
                      )
                    : t("connectDevices.relay.unavailable", {
                        date: new Date(failure?.retryAt ?? "").toLocaleString(),
                      });

  const activeAddressLabel = official
    ? undefined
    : isV2
      ? current && relay.enabled
        ? ((relay.state.status === "connected" ? relay.state.relayUrl : undefined) ??
          relay.v2CustomUrl)
        : undefined
      : current && relay.enabled
        ? relay.customHost
        : undefined;

  const handleV2UrlChange = (raw: string): void => {
    const parsed = parseRelayV2Input(raw);
    if (parsed?.parsedFromFragment) {
      setV2UrlInput(parsed.relayUrl);
      if (parsed.accessKey !== undefined) setV2AccessKey(parsed.accessKey);
      if (parsed.pin !== undefined) setV2Pin(parsed.pin);
      setV2ParsedFromLink(true);
      return;
    }
    setV2UrlInput(raw);
    if (v2ParsedFromLink) setV2ParsedFromLink(false);
  };

  const officialMultiNodeSection =
    official && isV2 ? (
      <OfficialRelayNodesPanel
        relay={relay}
        state={state}
        current={current}
        blocked={blocked}
        busy={busy}
        onRefresh={onRefresh}
        onProbeNodes={onProbeNodes}
        t={t}
      />
    ) : null;

  return (
    <div className={css.stackSm} data-relay-status={state.status} data-relay-protocol={protocol}>
      <div className={css.stackSm}>
        {activeAddressLabel && (
          <p className={css.meta}>
            {t("connectDevices.selfRelay.address", { host: activeAddressLabel })}
          </p>
        )}
        {blocked && <p className={css.notice}>{t("connectDevices.relay.closeFirst")}</p>}
        {showStatusLine && (
          <p className={usable ? css.ready : css.notice} role="status">
            {usable && <UiIcon icon={CheckmarkCircle02Icon} size={15} />}
            <span>{message}</span>
          </p>
        )}
        {showSelfHostedUpgradeBar && (
          <div className={css.v2SelfUpgradeNotice} data-self-relay-v2-upgrade-hint="">
            <div className={css.v2SelfUpgradeCopy}>
              <p className={`${css.meta} ${css.tabular}`}>
                {selfHostedUpgradeHint !== null
                  ? t("connectDevices.selfRelay.v2OutdatedHint", {
                      current: selfHostedUpgradeHint.serverVersion,
                      target: selfHostedUpgradeHint.targetVersion,
                    })
                  : selfUpdateState.phase === "updating"
                    ? t("connectDevices.selfRelay.v2UpdatingRelay")
                    : null}
              </p>
              {selfUpdateState.phase === "failed" && (
                <p className={css.error} role="alert" data-self-relay-v2-update-error="">
                  {selfUpdateState.message}
                </p>
              )}
            </div>
            <div className={css.actions}>
              {canRemoteSelfUpdate && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={busy || selfUpdateState.phase === "updating"}
                  aria-busy={selfUpdateState.phase === "updating"}
                  data-self-relay-v2-upgrade-trigger=""
                  onClick={handleTriggerSelfHostedUpdate}
                >
                  {selfUpdateState.phase === "updating" && (
                    <UiIcon icon={RefreshIcon} size={13} className={css.spin} />
                  )}
                  <span>
                    {t(
                      selfUpdateState.phase === "updating"
                        ? "connectDevices.selfRelay.v2UpdatingRelay"
                        : "connectDevices.selfRelay.v2UpdateRelay",
                    )}
                  </span>
                </Button>
              )}
              {(!canRemoteSelfUpdate || selfUpdateState.phase === "failed") && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  data-self-relay-v2-upgrade-copy=""
                  onClick={() => {
                    void adapter.copyText(SELF_HOSTED_V2_UPGRADE_CMD).then(
                      () => setUpgradeCmdCopied("copied"),
                      () => setUpgradeCmdCopied("failed"),
                    );
                  }}
                >
                  <span
                    key={upgradeCmdCopied === "copied" ? "check" : "copy"}
                    className={css.copyIconPop}
                    aria-hidden="true"
                  >
                    {upgradeCmdCopied === "copied" ? (
                      <UiIcon icon={Tick02Icon} size={13} />
                    ) : (
                      <UiIcon icon={Copy01Icon} size={13} />
                    )}
                  </span>
                  <span>
                    {t(
                      upgradeCmdCopied === "copied"
                        ? "connectDevices.copied"
                        : upgradeCmdCopied === "failed"
                          ? "connectDevices.copyFailed"
                          : "connectDevices.selfRelay.v2CopyUpgradeCmd",
                    )}
                  </span>
                </Button>
              )}
            </div>
          </div>
        )}
        {quotaUntil !== undefined && (
          <p className={css.meta}>
            {t("connectDevices.relay.quotaUntil", { date: new Date(quotaUntil).toLocaleString() })}
          </p>
        )}
        {paused && (
          <p className={css.meta}>{failure?.detail ?? t("connectDevices.relay.unreachable")}</p>
        )}
        {isOfficialV2Off && (
          <div className={css.v2OfficialOffBar} data-relay-v2-off-bar="">
            <div className={css.v2OfficialOffCopy}>
              <p className={css.v2OfficialOffTitle}>{t("connectDevices.relay.v2Off")}</p>
              <p className={css.meta}>{t("connectDevices.relay.v2OffDetail")}</p>
            </div>
            <Button
              type="button"
              variant="primary"
              className={`${css.inlineAction} ${css.v2OfficialEnableBtn}`}
              disabled={busy || blocked}
              aria-busy={busy}
              data-relay-v2-enable=""
              onClick={() =>
                onChange(true, {
                  kind: "official",
                  protocol: "v2",
                })
              }
            >
              <UiIcon icon={ShutDownIcon} size={14} />
              <span>
                {t(busy ? "connectDevices.preparing" : "connectDevices.relay.enableOfficial")}
              </span>
            </Button>
          </div>
        )}
        {officialMultiNodeSection}
        {state.status === "off" ? (
          isOfficialV2Off ? null : (
            <form
              className={css.stackSm}
              onSubmit={(event) => {
                event.preventDefault();
                if (isV2) {
                  if (official) {
                    onChange(true, {
                      kind: "official",
                      protocol: "v2",
                    });
                    return;
                  }
                  const resolvedUrl = parsedV2?.relayUrl ?? trimmedV2Url;
                  const resolvedKey = v2AccessKey.trim() || parsedV2?.accessKey;
                  const resolvedPin = trimmedV2Pin || parsedV2?.pin;
                  onChange(true, {
                    kind: "self-hosted",
                    protocol: "v2",
                    relayUrl: resolvedUrl,
                    ...(resolvedKey ? { accessKey: resolvedKey } : {}),
                    ...(resolvedPin ? { pin: resolvedPin } : {}),
                  });
                  return;
                }
                onChange(true, {
                  kind,
                  protocol: "v1",
                  ...(official && hostname === undefined ? { name, invite } : {}),
                  ...(!official ? { name, ...(hostChanged ? { host } : {}) } : {}),
                });
              }}
            >
              {isV2 && !official && (
                <div className={css.stack} data-self-relay-v2-setup="">
                  <div className={css.stackSm}>
                    <div className={css.rowInline}>
                      <span className={css.v2StepBadge} aria-hidden="true">
                        1
                      </span>
                      <span className={css.itemName}>
                        {t("connectDevices.selfRelay.v2Step1Title")}
                      </span>
                    </div>
                    <div className={css.v2CmdBox}>
                      <code className={css.v2CmdCode} data-self-relay-install-cmd="">
                        {SELF_HOSTED_V2_INSTALL_CMD}
                      </code>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          void adapter.copyText(SELF_HOSTED_V2_INSTALL_CMD).then(
                            () => setInstallCmdCopied("copied"),
                            () => setInstallCmdCopied("failed"),
                          );
                        }}
                      >
                        <span
                          key={installCmdCopied === "copied" ? "check" : "copy"}
                          className={css.copyIconPop}
                          aria-hidden="true"
                        >
                          {installCmdCopied === "copied" ? (
                            <UiIcon icon={Tick02Icon} size={13} />
                          ) : (
                            <UiIcon icon={Copy01Icon} size={13} />
                          )}
                        </span>
                        <span>
                          {t(
                            installCmdCopied === "copied"
                              ? "connectDevices.copied"
                              : installCmdCopied === "failed"
                                ? "connectDevices.copyFailed"
                                : "connectDevices.selfRelay.v2CopyCmd",
                          )}
                        </span>
                      </Button>
                    </div>
                    <p className={css.meta}>
                      {t("connectDevices.selfRelay.v2Step1Hint")}{" "}
                      <a
                        className={css.link}
                        href={SELF_HOSTED_DOCS_URL}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t("connectDevices.selfRelay.docs")}
                      </a>
                    </p>
                  </div>

                  <div className={css.stackSm}>
                    <label className={css.rowInline} htmlFor={v2UrlInputId}>
                      <span className={css.v2StepBadge} aria-hidden="true">
                        2
                      </span>
                      <span className={css.itemName}>
                        {t("connectDevices.selfRelay.v2Step2Title")}
                      </span>
                    </label>
                    <div className={css.actions}>
                      <input
                        id={v2UrlInputId}
                        className={`${settingsControlStyles.input} ${css.addressInput}`}
                        value={v2UrlInput}
                        placeholder="https://...#accessKey=chrv2_..."
                        onChange={(event) => handleV2UrlChange(event.target.value)}
                        aria-invalid={invalidV2Url}
                        aria-describedby={invalidV2Url ? v2UrlHint : undefined}
                        autoCapitalize="none"
                        spellCheck={false}
                        disabled={busy || blocked}
                      />
                      <Button
                        type="submit"
                        variant="tinted"
                        className={settingsControlStyles.tintedAction}
                        disabled={busy || blocked || !validV2Url || invalidV2Pin}
                        aria-busy={busy}
                      >
                        {t(
                          busy
                            ? "connectDevices.preparing"
                            : official
                              ? "connectDevices.relay.enableOfficial"
                              : "connectDevices.relay.enable",
                        )}
                      </Button>
                    </div>
                    {v2ParsedFromLink && !invalidV2Url && (
                      <p className={css.ready}>
                        <UiIcon icon={CheckmarkCircle02Icon} size={15} />
                        <span>{t("connectDevices.selfRelay.v2LinkParsed")}</span>
                      </p>
                    )}
                    {invalidV2Url && (
                      <p id={v2UrlHint} className={css.error} role="alert">
                        {t("connectDevices.selfRelay.v2InvalidUrl")}
                      </p>
                    )}
                    <div className={css.stackSm} data-self-relay-manual-toggle="">
                      <DisclosureRow
                        icon={<UiIcon icon={Key01Icon} size={13} />}
                        title={t("connectDevices.selfRelay.v2ManualKeyToggle")}
                        open={v2ManualExpanded}
                        expandable
                        expandOnRowClick
                        onToggle={() => setV2ManualOpen((open) => !open)}
                        rowClassName={css.compactDisclosureRow}
                        titleClassName={css.compactDisclosureTitle}
                      >
                        <div className={css.v2ManualFields}>
                          <label className={`${css.routeText} ${css.notice}`}>
                            {t("connectDevices.selfRelay.v2AccessKey")}
                            <input
                              type="password"
                              className={settingsControlStyles.input}
                              value={v2AccessKey}
                              placeholder={t(
                                relay.v2AccessKeyConfigured
                                  ? "connectDevices.selfRelay.v2AccessKeySaved"
                                  : "connectDevices.selfRelay.v2AccessKeyPlaceholder",
                              )}
                              onChange={(event) => setV2AccessKey(event.target.value)}
                              autoComplete="off"
                              autoCapitalize="none"
                              spellCheck={false}
                              disabled={busy || blocked}
                            />
                          </label>
                          {showV2PinField && (
                            <>
                              <label className={`${css.routeText} ${css.notice}`}>
                                {t("connectDevices.selfRelay.v2Pin")}
                                <input
                                  className={settingsControlStyles.input}
                                  value={v2Pin}
                                  placeholder="base64url SPKI SHA-256 (43 chars)"
                                  onChange={(event) => setV2Pin(event.target.value)}
                                  aria-invalid={invalidV2Pin}
                                  aria-describedby={v2PinHint}
                                  autoCapitalize="none"
                                  spellCheck={false}
                                  disabled={busy || blocked}
                                />
                              </label>
                              <p
                                id={v2PinHint}
                                className={invalidV2Pin ? css.error : css.meta}
                                role={invalidV2Pin ? "alert" : undefined}
                              >
                                {t(
                                  invalidV2Pin
                                    ? "connectDevices.selfRelay.v2InvalidPin"
                                    : "connectDevices.selfRelay.v2PinHint",
                                )}
                              </p>
                            </>
                          )}
                        </div>
                      </DisclosureRow>
                    </div>
                  </div>
                </div>
              )}

              {!isV2 && !official && (
                <div className={css.stackSm}>
                  <label className={`${css.routeText} ${css.notice}`}>
                    {t("connectDevices.selfRelay.host")}
                    <input
                      className={settingsControlStyles.input}
                      value={domain}
                      placeholder="example.com"
                      onChange={(event) => setDomain(event.target.value.toLowerCase())}
                      aria-invalid={invalidHost}
                      aria-describedby={hostHint}
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={busy || blocked}
                    />
                  </label>
                  <p
                    id={hostHint}
                    className={invalidHost ? css.error : css.meta}
                    role={invalidHost ? "alert" : undefined}
                  >
                    {t(
                      invalidHost
                        ? "connectDevices.selfRelay.invalidHost"
                        : "connectDevices.selfRelay.hostHint",
                    )}
                  </p>
                  <label className={`${css.routeText} ${css.notice}`}>
                    {t("connectDevices.selfRelay.name")}
                    <input
                      className={settingsControlStyles.input}
                      value={name}
                      placeholder="mycomputer"
                      onChange={(event) => setName(event.target.value.toLowerCase())}
                      aria-invalid={invalidName}
                      aria-describedby={nameHint}
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={busy || blocked}
                    />
                  </label>
                  <p
                    id={nameHint}
                    className={invalidName ? css.error : css.meta}
                    role={invalidName ? "alert" : undefined}
                  >
                    {t(
                      invalidName
                        ? "connectDevices.selfRelay.invalidName"
                        : "connectDevices.selfRelay.nameHint",
                    )}
                  </p>
                  <div className={css.relayPreview}>
                    <p className={css.notice}>{t("connectDevices.selfRelay.previewTitle")}</p>
                    <div className={css.relayPreviewAddress}>
                      <span>https://</span>
                      <span>
                        <strong>{name || t("connectDevices.selfRelay.previewAutoName")}</strong>
                        <small>{t("connectDevices.selfRelay.name")}</small>
                      </span>
                      <span aria-hidden="true">.</span>
                      <span>
                        <strong>{domain || "example.com"}</strong>
                        <small>{t("connectDevices.selfRelay.host")}</small>
                      </span>
                    </div>
                  </div>
                  {host && (
                    <p className={css.meta}>{t("connectDevices.selfRelay.address", { host })}</p>
                  )}
                </div>
              )}

              {!isV2 && official && hostname === undefined && (
                <div className={css.stackSm}>
                  {showInvite && (
                    <p className={css.meta}>
                      {t("connectDevices.relay.beta")}{" "}
                      <a
                        className={css.link}
                        href="https://github.com/BytePioneer-AI/codex-host#join-the-community"
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t("connectDevices.relay.betaLink")}
                      </a>
                    </p>
                  )}
                  <label className={`${css.routeText} ${css.notice}`}>
                    {t("connectDevices.relay.name")}
                    <input
                      className={settingsControlStyles.input}
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      pattern="[a-z0-9]{4,20}"
                      aria-invalid={invalidName}
                      aria-describedby={nameHint}
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={busy}
                    />
                  </label>
                  <p id={nameHint} className={css.meta}>
                    {t("connectDevices.relay.nameHint")}
                  </p>
                  {showInvite && (
                    <label className={`${css.routeText} ${css.notice}`}>
                      {t("connectDevices.relay.inviteLabel")}
                      <input
                        className={settingsControlStyles.input}
                        value={invite}
                        onChange={(event) => setInvite(event.target.value)}
                        autoCapitalize="none"
                        spellCheck={false}
                        disabled={busy}
                      />
                    </label>
                  )}
                </div>
              )}

              {!(isV2 && !official) && (
                <div className={css.actions}>
                  <Button
                    type="submit"
                    variant="tinted"
                    className={settingsControlStyles.tintedAction}
                    disabled={
                      busy ||
                      blocked ||
                      (isV2
                        ? false
                        : official
                          ? hostname === undefined && invalidName
                          : host === "" || invalidHost || invalidName)
                    }
                    aria-busy={busy}
                  >
                    {t(
                      busy
                        ? "connectDevices.preparing"
                        : official
                          ? "connectDevices.relay.enableOfficial"
                          : "connectDevices.relay.enable",
                    )}
                  </Button>
                </div>
              )}
            </form>
          )
        ) : (
          <>
            {children}
            {usable ? (
              <div className={css.actions}>
                <button
                  type="button"
                  className={css.quietDangerButton}
                  disabled={busy}
                  onClick={() => onChange(false, { kind })}
                >
                  <UiIcon icon={ShutDownIcon} size={13} />
                  <span>{t("connectDevices.relay.disable")}</span>
                </button>
              </div>
            ) : (
              <div className={css.actions}>
                <Button
                  variant="outline"
                  className={css.inlineAction}
                  disabled={busy}
                  onClick={onRefresh}
                >
                  {t("connectDevices.refresh")}
                </Button>
                <Button
                  variant="outline"
                  className={css.inlineAction}
                  disabled={busy}
                  onClick={() => onChange(false, { kind })}
                >
                  {t("connectDevices.relay.disable")}
                </Button>
              </div>
            )}
            {current &&
              relay.enabled &&
              !isV2 &&
              state.status === "connected" &&
              onOpenV2Migration !== undefined && (
                <div className={css.subpanel} data-relay-v2-upgrade-card="">
                  <div className={css.v2UpgradeHeader}>
                    <UiIcon icon={FlashIcon} size={15} className={css.v2UpgradeIcon} />
                    <span>{t("connectDevices.relay.v2Upgrade.title")}</span>
                  </div>
                  <p className={css.notice}>{t("connectDevices.relay.v2Upgrade.description")}</p>
                  {v2MigrationPeerHint !== undefined && (
                    <p className={`${css.meta} ${css.tabular}`}>{v2MigrationPeerHint}</p>
                  )}
                  <div className={css.actions}>
                    <Button variant="outline" size="sm" disabled={busy} onClick={onOpenV2Migration}>
                      <span>{t("connectDevices.relay.v2Upgrade.cta")}</span>
                      <UiIcon icon={LinkSquare02Icon} size={13} />
                    </Button>
                  </div>
                </div>
              )}
          </>
        )}
      </div>
    </div>
  );
}
