import { useEffect, useId, useState, type ReactNode } from "react";
import {
  Button,
  Checkbox,
  IconCheckCircleOutlineRegular,
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCopyOutlineRegular,
  IconRightUpOutlineRegular,
  SegmentedControl,
  SelectField,
  type SelectFieldOption,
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
} from "@codexhost/shared-contracts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import { isIpLiteralUrl, parseRelayV2Input, type WebRelaySetSettings } from "./relay-v2-link.ts";
import css from "./ConnectDevicesSection.module.css";

const SELF_HOSTED_V2_INSTALL_CMD =
  "curl -fsSL https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/services/relay-v2/install.sh | sudo bash";
const SELF_HOSTED_DOCS_URL =
  "https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md";

type RelayState = NonNullable<WebAccessState["relay"]>["state"];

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

/** The relay's part of the connection card: protocol mode, settings before enabling, and live state. */
export function RelayControl({
  kind,
  relay,
  protocol,
  onProtocolChange,
  busy,
  onChange,
  onRefresh,
  onOpenV2Migration,
  v2MigrationPeerHint,
  t,
}: {
  kind: WebRelayKind;
  relay: NonNullable<WebAccessState["relay"]>;
  protocol: WebRelayProtocol;
  onProtocolChange(next: WebRelayProtocol): void;
  busy: boolean;
  onChange(enabled: boolean, settings?: WebRelaySetSettings): void;
  onRefresh(): void;
  onOpenV2Migration?: (() => void) | undefined;
  v2MigrationPeerHint?: string | undefined;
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
  const protocolControlId = useId();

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
  const v2UrlInputId = useId();
  const v2UrlHint = useId();
  const v2PinHint = useId();
  const v2ManualPanelId = useId();
  const v2NodeSelectId = useId();

  // Official Relay v2 multi-node selection
  const [v2NodeId, setV2NodeId] = useState(relay.v2NodeId ?? "auto");
  const [v2AllowCommunity, setV2AllowCommunity] = useState(relay.v2AllowCommunity === true);

  useEffect(() => {
    setV2NodeId(relay.v2NodeId ?? "auto");
  }, [relay.v2NodeId]);

  useEffect(() => {
    setV2AllowCommunity(relay.v2AllowCommunity === true);
  }, [relay.v2AllowCommunity]);

  const directoryNodes = relay.v2Nodes ?? [];
  const healthyDirectoryNodes = directoryNodes.filter((node) => node.healthy !== false);
  const hasCommunityNodes = healthyDirectoryNodes.some((node) => node.tier === "community");
  const visibleNodes = healthyDirectoryNodes.filter(
    (node) => node.tier !== "community" || v2AllowCommunity,
  );
  const showOfficialNodeSelector =
    official &&
    isV2 &&
    (healthyDirectoryNodes.length > 1 || hasCommunityNodes || relay.v2NodeId !== undefined);
  const activeConnectedNodeLabel =
    current && state.status === "connected"
      ? (state.nodeLabel ??
        healthyDirectoryNodes.find((n) => n.id === state.nodeId)?.label ??
        state.nodeId)
      : undefined;
  const v2NodeOptions: SelectFieldOption<string>[] = [
    {
      value: "auto",
      label: activeConnectedNodeLabel
        ? t("connectDevices.relay.v2NodeAutoActive", { node: activeConnectedNodeLabel })
        : t("connectDevices.relay.v2NodeAuto"),
    },
    ...visibleNodes.map((node) => {
      const metaParts = [
        node.region,
        node.tier === "community" ? t("connectDevices.relay.v2NodeCommunityTag") : undefined,
        node.rttMs !== undefined
          ? t("connectDevices.relay.v2NodeRtt", { ms: Math.round(node.rttMs) })
          : undefined,
      ].filter((part): part is string => Boolean(part));
      return {
        value: node.id,
        label: node.label ?? node.region ?? node.id,
        ...(metaParts.length > 0 ? { description: metaParts.join(" · ") } : {}),
      };
    }),
  ];
  const effectiveV2NodeId = v2NodeOptions.some((option) => option.value === v2NodeId)
    ? v2NodeId
    : "auto";

  const handleV2NodeChange = (nextNodeId: string): void => {
    setV2NodeId(nextNodeId);
    if (current && relay.enabled && official && isV2) {
      onChange(true, {
        kind: "official",
        protocol: "v2",
        nodeId: nextNodeId,
        allowCommunity: v2AllowCommunity,
      });
    }
  };

  const handleV2AllowCommunityChange = (nextAllow: boolean): void => {
    setV2AllowCommunity(nextAllow);
    const nextNode =
      !nextAllow && healthyDirectoryNodes.find((n) => n.id === v2NodeId)?.tier === "community"
        ? "auto"
        : v2NodeId;
    if (nextNode !== v2NodeId) setV2NodeId(nextNode);
    if (current && relay.enabled && official && isV2) {
      onChange(true, {
        kind: "official",
        protocol: "v2",
        nodeId: nextNode,
        allowCommunity: nextAllow,
      });
    }
  };

  useEffect(() => {
    if (installCmdCopied === "idle") return;
    const timer = setTimeout(() => setInstallCmdCopied("idle"), 2_000);
    return () => clearTimeout(timer);
  }, [installCmdCopied]);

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
  const showSelfHostedV2Steps = isV2 && !official && state.status === "off";
  const showStatusLine =
    !isV2 || state.status !== "off" || state.reason !== undefined || quotaUntil !== undefined;

  const failure = "certificate" in state ? state.certificate?.failure : undefined;
  // Renewal runs while the current certificate still works, so only a pause needs the user.
  const paused = !isV2 && failure?.paused === true;
  const usable = state.status === "connected" && !paused && quotaUntil === undefined;

  const message =
    quotaUntil !== undefined
      ? t("connectDevices.relay.quota")
      : state.status === "off" && state.reason !== undefined
        ? t(`connectDevices.relay.${state.reason}`)
        : state.status === "connecting" && state.reason !== undefined
          ? t(
              state.reason === "full"
                ? "connectDevices.relay.full"
                : state.reason === "draining"
                  ? "connectDevices.relay.draining"
                  : "connectDevices.relay.connectionFailed",
            )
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

  return (
    <div
      className={css.connectionHelp}
      data-relay-status={state.status}
      data-relay-protocol={protocol}
    >
      <div className={css.protocolSwitchRow}>
        <SegmentedControl<WebRelayProtocol>
          id={protocolControlId}
          label={t("connectDevices.relay.protocolLabel")}
          value={protocol}
          disabled={busy || relay.enabled}
          className={css.protocolControl}
          options={[
            { value: "v2", label: t("connectDevices.relay.protocolV2") },
            { value: "v1", label: t("connectDevices.relay.protocolV1") },
          ]}
          onChange={onProtocolChange}
        />
        <p className={css.meta}>
          {t(isV2 ? "connectDevices.relay.protocolV2Desc" : "connectDevices.relay.protocolV1Desc")}
        </p>
      </div>

      <div
        id={`${protocolControlId}-${protocol}-panel`}
        role="tabpanel"
        aria-labelledby={`${protocolControlId}-${protocol}`}
        className={css.connectionHelp}
      >
        {activeAddressLabel && (
          <p className={css.meta}>
            {t("connectDevices.selfRelay.address", { host: activeAddressLabel })}
          </p>
        )}
        {blocked && <p className={css.notice}>{t("connectDevices.relay.closeFirst")}</p>}
        {showStatusLine && (
          <p className={usable ? css.ready : css.notice} role="status">
            {usable && <IconCheckCircleOutlineRegular />}
            <span>{message}</span>
          </p>
        )}
        {quotaUntil !== undefined && (
          <p className={css.meta}>
            {t("connectDevices.relay.quotaUntil", { date: new Date(quotaUntil).toLocaleString() })}
          </p>
        )}
        {paused && (
          <p className={css.meta}>{failure?.detail ?? t("connectDevices.relay.unreachable")}</p>
        )}
        {showOfficialNodeSelector && (
          <div className={css.v2NodeRow} data-relay-v2-nodes="">
            <div className={css.v2NodeField}>
              <label className={css.v2NodeLabel} htmlFor={v2NodeSelectId}>
                {t("connectDevices.relay.v2NodeLabel")}
              </label>
              <SelectField
                id={v2NodeSelectId}
                size="sm"
                value={effectiveV2NodeId}
                options={v2NodeOptions}
                disabled={busy || blocked}
                showSelectedDescription={false}
                className={css.v2NodeSelect}
                onChange={handleV2NodeChange}
              />
            </div>
            {hasCommunityNodes && (
              <Checkbox
                checked={v2AllowCommunity}
                disabled={busy || blocked}
                label={t("connectDevices.relay.v2NodeAllowCommunity")}
                onChange={handleV2AllowCommunityChange}
              />
            )}
          </div>
        )}
        {state.status === "off" ? (
          <form
            className={css.connectionHelp}
            onSubmit={(event) => {
              event.preventDefault();
              if (isV2) {
                if (official) {
                  onChange(true, {
                    kind: "official",
                    protocol: "v2",
                    ...(effectiveV2NodeId !== "auto" ? { nodeId: effectiveV2NodeId } : {}),
                    ...(v2AllowCommunity ? { allowCommunity: true } : {}),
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
              <div className={css.v2SetupFlow} data-self-relay-v2-setup="">
                <div className={css.v2SetupStep}>
                  <div className={css.v2StepHeader}>
                    <span className={css.v2StepBadge} aria-hidden="true">
                      1
                    </span>
                    <span className={css.v2StepTitle}>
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
                      className={css.v2CmdCopyBtn}
                      disabled={busy}
                      onClick={() => {
                        void adapter.copyText(SELF_HOSTED_V2_INSTALL_CMD).then(
                          () => setInstallCmdCopied("copied"),
                          () => setInstallCmdCopied("failed"),
                        );
                      }}
                    >
                      {installCmdCopied === "copied" ? (
                        <IconCheckOutlineRegular size={13} />
                      ) : (
                        <IconCopyOutlineRegular size={13} />
                      )}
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

                <div className={css.v2SetupStep}>
                  <label className={css.v2StepHeader} htmlFor={v2UrlInputId}>
                    <span className={css.v2StepBadge} aria-hidden="true">
                      2
                    </span>
                    <span className={css.v2StepTitle}>
                      {t("connectDevices.selfRelay.v2Step2Title")}
                    </span>
                  </label>
                  <div className={css.v2LinkRow}>
                    <input
                      id={v2UrlInputId}
                      className={css.input}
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
                      variant="primary"
                      disabled={busy || blocked || !validV2Url || invalidV2Pin}
                      aria-busy={busy}
                    >
                      {t(busy ? "connectDevices.preparing" : "connectDevices.relay.enable")}
                    </Button>
                  </div>
                  {v2ParsedFromLink && !invalidV2Url && (
                    <p className={css.ready}>
                      <IconCheckCircleOutlineRegular />
                      <span>{t("connectDevices.selfRelay.v2LinkParsed")}</span>
                    </p>
                  )}
                  {invalidV2Url && (
                    <p id={v2UrlHint} className={css.error} role="alert">
                      {t("connectDevices.selfRelay.v2InvalidUrl")}
                    </p>
                  )}
                  <div className={css.v2ManualDisclosure}>
                    <button
                      type="button"
                      className={css.v2ManualToggle}
                      aria-expanded={v2ManualExpanded}
                      aria-controls={v2ManualPanelId}
                      onClick={() => setV2ManualOpen((open) => !open)}
                      data-self-relay-manual-toggle=""
                    >
                      <IconChevronRightOutlineRegular
                        size={13}
                        className={v2ManualExpanded ? css.v2ManualChevronOpen : css.v2ManualChevron}
                        aria-hidden="true"
                      />
                      <span>{t("connectDevices.selfRelay.v2ManualKeyToggle")}</span>
                    </button>
                    {v2ManualExpanded && (
                      <div id={v2ManualPanelId} className={css.v2ManualFields}>
                        <label className={`${css.relayField} ${css.notice}`}>
                          {t("connectDevices.selfRelay.v2AccessKey")}
                          <input
                            type="password"
                            className={css.input}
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
                            <label className={`${css.relayField} ${css.notice}`}>
                              {t("connectDevices.selfRelay.v2Pin")}
                              <input
                                className={css.input}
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
                    )}
                  </div>
                </div>
              </div>
            )}

            {!isV2 && !official && (
              <div className={css.relayFields}>
                <label className={`${css.relayField} ${css.notice}`}>
                  {t("connectDevices.selfRelay.host")}
                  <input
                    className={css.input}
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
                <label className={`${css.relayField} ${css.notice}`}>
                  {t("connectDevices.selfRelay.name")}
                  <input
                    className={css.input}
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
              <div className={css.relayFields}>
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
                <label className={`${css.relayField} ${css.notice}`}>
                  {t("connectDevices.relay.name")}
                  <input
                    className={css.input}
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
                  <label className={`${css.relayField} ${css.notice}`}>
                    {t("connectDevices.relay.inviteLabel")}
                    <input
                      className={css.input}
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
                  variant="primary"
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
                  {t(busy ? "connectDevices.preparing" : "connectDevices.relay.enable")}
                </Button>
              </div>
            )}
          </form>
        ) : (
          <>
            <div className={css.actions}>
              {!usable && (
                <Button variant="outline" disabled={busy} onClick={onRefresh}>
                  {t("connectDevices.refresh")}
                </Button>
              )}
              <Button variant="outline" disabled={busy} onClick={() => onChange(false, { kind })}>
                {t("connectDevices.relay.disable")}
              </Button>
            </div>
            {current &&
              relay.enabled &&
              !isV2 &&
              state.status === "connected" &&
              onOpenV2Migration !== undefined && (
                <div className={css.v2UpgradeCard} data-relay-v2-upgrade-card="">
                  <div className={css.v2UpgradeHeader}>
                    <svg
                      width={15}
                      height={15}
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className={css.v2UpgradeIcon}
                      aria-hidden="true"
                    >
                      <path d="M13 2L4 14h7l-1 8 10-12h-7l0-8z" />
                    </svg>
                    <span>{t("connectDevices.relay.v2Upgrade.title")}</span>
                  </div>
                  <p className={css.v2UpgradeDescription}>
                    {t("connectDevices.relay.v2Upgrade.description")}
                  </p>
                  {v2MigrationPeerHint !== undefined && (
                    <p className={css.v2UpgradePeerNote}>{v2MigrationPeerHint}</p>
                  )}
                  <div className={css.v2UpgradeActions}>
                    <Button variant="outline" size="sm" disabled={busy} onClick={onOpenV2Migration}>
                      <span>{t("connectDevices.relay.v2Upgrade.cta")}</span>
                      <IconRightUpOutlineRegular size={13} />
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
