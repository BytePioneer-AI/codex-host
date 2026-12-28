/** Chooses a connection method without changing the listener until the user enables it. */
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import {
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Globe02Icon,
  LinkSquare02Icon,
  ServerStack01Icon,
  Shield01Icon,
  Tick02Icon,
  Wifi01Icon,
} from "@hugeicons/core-free-icons";
import {
  Button,
  Menu,
  SettingsGroup,
  SettingsRow,
  Tag,
  UiIcon,
  type UiIconData,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  WebAccessRouteKind,
  WebAccessState,
  WebRelayProtocol,
  WebRelayV2Node,
} from "@codexhost/shared-contracts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import { QrCode } from "./QrCode.tsx";
import { RelayControl } from "./RelayControl.tsx";
import {
  buildRelayV2AccessLink,
  formatRelayV2LinkDisplay,
  type WebRelaySetSettings,
} from "./relay-v2-link.ts";
import { SelfHostedRelayHelp } from "./SelfHostedRelayHelp.tsx";
import { resolveRouteBadge } from "./route-badge.ts";
import { useActiveAccessRoutes } from "./use-active-access-routes.ts";
import css from "./ConnectDevicesSection.module.css";

type Translate = PropsLocale<"codexhostImport">["t"];
type Kind = WebAccessRouteKind;
const LABEL = {
  public: "connectDevices.kindPublic",
  relay: "connectDevices.relay.title",
  "self-hosted-relay": "connectDevices.selfRelay.title",
  "tailscale-funnel": "connectDevices.kindFunnel",
  "tailscale-https": "connectDevices.kindTailscale",
  tailscale: "connectDevices.kindTailscale",
  lan: "connectDevices.kindLan",
  virtual: "connectDevices.kindVirtual",
} as const;
const SUMMARY = {
  "tailscale-https": "connectDevices.httpsSummary",
  relay: "connectDevices.relay.summary",
  "self-hosted-relay": "connectDevices.selfRelay.summary",
  lan: "connectDevices.lanSummary",
} as const;
const METHOD_ICON: Partial<Record<Kind, UiIconData>> = {
  relay: Globe02Icon,
  lan: Wifi01Icon,
  "tailscale-https": Shield01Icon,
  "self-hosted-relay": ServerStack01Icon,
};
const HINT: Partial<Record<Kind, Parameters<Translate>[0]>> = {
  public: "connectDevices.kindPublicHint",
  "tailscale-funnel": "connectDevices.kindFunnelHint",
  virtual: "connectDevices.kindVirtualHint",
};
const PREFERENCE: Kind[] = [
  "public",
  "relay",
  "self-hosted-relay",
  "tailscale-funnel",
  "tailscale-https",
  "tailscale",
  "lan",
  "virtual",
];

export function ConnectionCard({
  data,
  busy,
  restarting,
  statusActive,
  statusLabel,
  onEnable,
  onRelay,
  onRefresh,
  onProbeRelayNodes,
  onOpenV2Migration,
  v2MigrationPeerHint,
  t,
}: {
  data: WebAccessState;
  busy: boolean;
  restarting: boolean;
  statusActive?: boolean | undefined;
  statusLabel?: string | undefined;
  onEnable: (method: "direct" | "https") => void;
  onRelay: (enabled: boolean, settings?: WebRelaySetSettings) => void;
  onRefresh: () => void;
  onProbeRelayNodes?:
    ((options?: { force?: boolean }) => Promise<WebRelayV2Node[] | void>) | undefined;
  onOpenV2Migration?: (() => void) | undefined;
  v2MigrationPeerHint?: string | undefined;
  t: Translate;
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const activeRoutes = useActiveAccessRoutes(adapter.accessToken);
  const { networkUrls, tailscale, background, secret, relay } = data;
  const relayMethod = relay?.kind === "self-hosted" ? "self-hosted-relay" : "relay";
  const addresses = [
    ...networkUrls,
    ...(data.directCandidates ?? []).filter(
      (entry) => !networkUrls.some((active) => active.url === entry.url),
    ),
  ];
  const [chosenMethod, setMethod] = useState<Kind>();
  // An enabled relay is shown while it prepares, before its address becomes usable.
  const isRelay = (kind: Kind) => kind === "relay" || kind === "self-hosted-relay";
  const relayOn =
    relay !== undefined &&
    (relay.enabled || (relay.state.status === "off" && relay.state.reason !== undefined));
  const method =
    (chosenMethod !== undefined && isRelay(chosenMethod) && relay === undefined
      ? undefined
      : chosenMethod) ??
    PREFERENCE.find((kind) =>
      isRelay(kind)
        ? kind === relayMethod && relayOn
        : networkUrls.some((entry) => entry.kind === kind),
    ) ??
    (relay !== undefined
      ? "relay"
      : addresses.some((entry) => entry.kind === "lan")
        ? "lan"
        : "tailscale-https");
  // Only keep a relay card on legacy v1 while that card itself is actively running v1;
  // inactive cards and new setups always default to v2.
  const selectedRelayKind = method === "relay" ? "official" : "self-hosted";
  const activeRelayProtocol: WebRelayProtocol =
    relay?.enabled &&
    relay.kind === selectedRelayKind &&
    (relay.state.protocol ?? relay.protocol ?? "v1") === "v1"
      ? "v1"
      : "v2";
  const [selectedUrl, setSelectedUrl] = useState<string>();
  const [revealedLink, setRevealedLink] = useState<string>();
  const [addressMenu, setAddressMenu] = useState(false);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [extrasOpen, setExtrasOpen] = useState(false);
  const group = useId();
  const extrasPanelId = useId();
  const choices = addresses.filter((entry) =>
    entry.kind === "relay" ? method === relayMethod : entry.kind === method,
  );
  const selected = choices.find((entry) => entry.url === selectedUrl) ?? choices[0];
  const relayV2Connected =
    isRelay(method) &&
    relay !== undefined &&
    method === relayMethod &&
    relay.state.status === "connected" &&
    (relay.state.protocol === "v2" || relay.protocol === "v2");
  const relayV2EntryUrl = relayV2Connected
    ? (selected?.url ??
      (relay.state.status === "connected" ? relay.state.url : undefined) ??
      relay.v2OfficialWebEntryUrl)
    : undefined;
  const ready =
    !restarting &&
    (relayV2Connected
      ? relayV2EntryUrl !== undefined
      : selected !== undefined && networkUrls.some((entry) => entry.url === selected.url));
  const link = !ready
    ? undefined
    : relayV2Connected && relayV2EntryUrl !== undefined && relay.state.status === "connected"
      ? buildRelayV2AccessLink({
          entryUrl: relayV2EntryUrl,
          relayUrl:
            relay.state.relayUrl ??
            (relay.kind === "official" ? relay.v2OfficialUrl : relay.v2CustomUrl),
          hostId: relay.state.hostId,
          secret,
          pin: relay.kind === "self-hosted" ? relay.v2CustomPin : undefined,
          ...(relay.kind === "official" && relay.v2Nodes
            ? { officialNodeUrls: relay.v2Nodes.map((node) => node.url) }
            : {}),
        })
      : selected !== undefined
        ? `${selected.url}#token=${secret}`
        : undefined;
  const revealed = link !== undefined && revealedLink === link;
  const hint = ready ? HINT[method] : undefined;
  const https = method === "tailscale-https";
  const direct = method === "lan" || method === "tailscale" || method === "virtual";
  const canEnable = https
    ? tailscale.status === "not-serving"
    : direct && background !== undefined && !background.lan && selected !== undefined;
  const primaryMethods: Kind[] = useMemo(
    () => [
      ...(relay !== undefined ? (["relay", "self-hosted-relay"] as const) : []),
      "lan",
      "tailscale-https",
    ],
    [relay],
  );
  const extras = PREFERENCE.filter(
    (kind) =>
      kind !== "lan" &&
      !isRelay(kind) &&
      kind !== "tailscale-https" &&
      kind !== "tailscale" &&
      addresses.some((entry) => entry.kind === kind),
  );

  const tailscaleChosen = method === "tailscale-https" || method === "tailscale";
  const hasTailscaleIp = addresses.some((entry) => entry.kind === "tailscale");
  const choose = (kind: Kind): void => {
    setMethod(kind);
    setSelectedUrl(undefined);
  };

  useEffect(() => {
    setCopied("idle");
    setRevealedLink(undefined);
  }, [link]);
  useEffect(() => {
    if (copied === "idle") return;
    const timer = setTimeout(() => setCopied("idle"), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const methodInExtras = extras.includes(method);
  useEffect(() => {
    if (methodInExtras) setExtrasOpen(true);
  }, [methodInExtras]);

  const routeHost = (kind: Kind): string | undefined => {
    if (isRelay(kind)) {
      if (kind === "relay") return undefined;
      if (activeRelayProtocol === "v2") {
        return relay?.v2CustomUrl ?? relay?.customHost;
      }
      return relay?.customHost;
    }
    const shown =
      kind === "tailscale-https" && tailscaleChosen
        ? selected
        : kind === "tailscale-https"
          ? (addresses.find((entry) => entry.kind === kind) ??
            addresses.find((entry) => entry.kind === "tailscale"))
          : kind === method
            ? selected
            : addresses.find((entry) => entry.kind === kind);
    return shown === undefined ? undefined : new URL(shown.url).host;
  };

  const primaryOption = (kind: Kind): ReactNode => {
    const checked = kind === "tailscale-https" ? tailscaleChosen : method === kind;
    const badge = resolveRouteBadge(kind, data, activeRoutes);
    const announce = kind === relayMethod && !checked;
    const methodIcon = METHOD_ICON[kind];
    return (
      <label
        key={kind}
        className={css.methodCard}
        data-connect-route={kind}
        data-selected={checked}
        data-active={badge?.inUse === true}
      >
        <input
          type="radio"
          name={group}
          checked={checked}
          disabled={busy}
          className={css.srOnly}
          onChange={() => choose(kind)}
        />
        {methodIcon !== undefined && (
          <span className={css.methodIcon} aria-hidden="true">
            <UiIcon icon={methodIcon} size={15} />
          </span>
        )}
        <span className={css.routeText}>
          <span
            className={css.routeTitle}
            aria-live={announce ? "polite" : undefined}
            aria-atomic={announce || undefined}
          >
            <span>{t(LABEL[kind])}</span>
            {badge !== null && <Tag tone={badge.tone}>{t(badge.label)}</Tag>}
          </span>
          {(kind === "lan" ||
            kind === "tailscale-https" ||
            kind === "relay" ||
            kind === "self-hosted-relay") && <span className={css.meta}>{t(SUMMARY[kind])}</span>}
        </span>
      </label>
    );
  };

  const advancedOption = (kind: Kind): ReactNode => {
    const checked = method === kind;
    const badge = resolveRouteBadge(kind, data, activeRoutes);
    return (
      <label
        key={kind}
        className={css.extraRoute}
        data-connect-route={kind}
        data-selected={checked}
        data-active={badge?.inUse === true}
      >
        <input
          type="radio"
          name={group}
          checked={checked}
          disabled={busy}
          onChange={() => choose(kind)}
        />
        <span className={css.routeText}>
          <span className={css.routeTitle}>
            <span>{t(LABEL[kind])}</span>
            {badge !== null && <Tag tone={badge.tone}>{t(badge.label)}</Tag>}
            <span className={css.routeAddress}>{routeHost(kind)}</span>
          </span>
        </span>
      </label>
    );
  };

  const addressBlock =
    selected !== undefined || (relayV2Connected && link !== undefined) ? (
      <div className={css.stackSm}>
        {ready && !isRelay(method) && hint === undefined && (
          <p className={css.ready}>
            <UiIcon icon={CheckmarkCircle02Icon} size={15} />
            <span>{t("connectDevices.readyHint")}</span>
          </p>
        )}
        <div className={css.actions}>
          {relayV2Connected && link !== undefined ? (
            <a
              aria-label={t("connectDevices.relay.openLink")}
              className={`${settingsControlStyles.input} ${css.addressInput} ${css.relayAccessLink}`}
              href={link}
              target="_blank"
              rel="noreferrer"
              title={t("connectDevices.relay.openLink")}
            >
              <span className={css.relayAccessLinkText}>
                {formatRelayV2LinkDisplay(link, {
                  officialNodeUrls:
                    relay?.kind === "official" ? relay.v2Nodes?.map((node) => node.url) : undefined,
                })}
              </span>
              <UiIcon icon={LinkSquare02Icon} size={14} />
            </a>
          ) : choices.length > 1 && selected !== undefined ? (
            <Menu
              open={addressMenu}
              onClose={() => setAddressMenu(false)}
              portal
              className={css.addressMenu}
              anchor={
                <button
                  aria-label={t("connectDevices.address")}
                  type="button"
                  className={`${settingsControlStyles.trigger} ${css.addressTrigger}`}
                  disabled={busy}
                  aria-haspopup="menu"
                  aria-expanded={addressMenu}
                  onClick={() => setAddressMenu(!addressMenu)}
                >
                  <span className={settingsControlStyles.triggerLabel}>
                    {new URL(selected.url).host}
                  </span>
                  <UiIcon
                    icon={ArrowDown01Icon}
                    size={14}
                    className={
                      addressMenu
                        ? settingsControlStyles.chevronOpen
                        : settingsControlStyles.chevron
                    }
                  />
                </button>
              }
              items={choices.map((entry) => ({
                id: entry.url,
                label: new URL(entry.url).host,
              }))}
              selectedId={selected.url}
              onSelect={(url) => {
                setAddressMenu(false);
                setSelectedUrl(url);
              }}
            />
          ) : selected !== undefined ? (
            <input
              aria-label={t("connectDevices.address")}
              className={`${settingsControlStyles.input} ${css.addressInput}`}
              value={new URL(selected.url).host}
              readOnly
            />
          ) : null}
          {link !== undefined && (
            <Button
              variant="primary"
              className={css.inlineAction}
              disabled={busy}
              onClick={() => {
                void adapter.copyText(link).then(
                  () => setCopied("copied"),
                  () => setCopied("failed"),
                );
              }}
            >
              <span
                key={copied === "copied" ? "check" : "copy"}
                className={css.copyIconPop}
                aria-hidden="true"
              >
                {copied === "copied" ? (
                  <UiIcon icon={Tick02Icon} size={14} />
                ) : (
                  <UiIcon icon={Copy01Icon} size={14} />
                )}
              </span>
              <span>
                {t(
                  copied === "copied"
                    ? "connectDevices.copied"
                    : copied === "failed"
                      ? "connectDevices.copyFailed"
                      : "connectDevices.copyLink",
                )}
              </span>
            </Button>
          )}
        </div>
      </div>
    ) : null;

  return (
    <div className={css.groups}>
      <SettingsGroup
        cardClassName={css.plainGroupCard}
        title={
          <span className={css.groupTitleRow}>
            <span>{t("connectDevices.connectVia")}</span>
            {statusLabel !== undefined && (
              <Tag tone={statusActive === true ? "success" : "neutral"} className={css.statusTag}>
                <span
                  className={css.statusDot}
                  data-active={statusActive === true}
                  aria-hidden="true"
                />
                <span>{statusLabel}</span>
              </Tag>
            )}
          </span>
        }
      >
        <div
          className={css.methodGrid}
          role="radiogroup"
          aria-label={t("connectDevices.connectVia")}
        >
          {primaryMethods.map(primaryOption)}
        </div>
      </SettingsGroup>

      <SettingsGroup aria-label={t(LABEL[method])}>
        <div
          key={tailscaleChosen ? "tailscale" : method}
          className={css.connectionMain}
          data-has-qr={link !== undefined}
        >
          {link !== undefined && (
            <div className={css.scan}>
              <button
                type="button"
                className={css.qrButton}
                aria-label={t(revealed ? "connectDevices.hideQr" : "connectDevices.viewQr")}
                aria-pressed={revealed}
                disabled={busy}
                onClick={() => setRevealedLink(revealed ? undefined : link)}
              >
                <span className={css.qrFrame} data-revealed={revealed}>
                  <QrCode
                    value={link}
                    label={t("connectDevices.qrLabel")}
                    className={revealed ? css.qr : `${css.qr} ${css.qrObscured}`}
                  />
                  <span className={css.qrCover} data-revealed={revealed} aria-hidden="true">
                    <UiIcon icon={Shield01Icon} size={18} className={css.qrCoverIcon} />
                    <span>{t("connectDevices.viewQr")}</span>
                    <small>{t("connectDevices.qrSensitive")}</small>
                  </span>
                </span>
                {revealed && <span className={css.qrAction}>{t("connectDevices.hideQr")}</span>}
              </button>
            </div>
          )}
          <div className={css.connectionDetails}>
            {tailscaleChosen && hasTailscaleIp && (
              <div className={css.subRoutes} role="radiogroup" aria-label="Tailscale">
                <label className={css.subRoute}>
                  <input
                    type="radio"
                    name={`${group}-tailscale`}
                    checked={method === "tailscale-https"}
                    disabled={busy}
                    onChange={() => choose("tailscale-https")}
                  />
                  {t("connectDevices.tailscaleViaHttps")}
                </label>
                <label className={css.subRoute} data-connect-route="tailscale">
                  <input
                    type="radio"
                    name={`${group}-tailscale`}
                    checked={method === "tailscale"}
                    disabled={busy}
                    onChange={() => choose("tailscale")}
                  />
                  {t("connectDevices.tailscaleViaIp")}
                </label>
              </div>
            )}
            {isRelay(method) && relay !== undefined && (
              <RelayControl
                key={method}
                kind={method === "relay" ? "official" : "self-hosted"}
                relay={relay}
                protocol={activeRelayProtocol}
                busy={busy}
                onChange={onRelay}
                onRefresh={onRefresh}
                onProbeNodes={onProbeRelayNodes}
                onOpenV2Migration={onOpenV2Migration}
                v2MigrationPeerHint={v2MigrationPeerHint}
                t={t}
              >
                {addressBlock}
              </RelayControl>
            )}
            {!isRelay(method) && (!ready || hint !== undefined) && (
              <div
                className={css.stackSm}
                data-tailscale-status={
                  https && tailscale.status !== "serving" ? tailscale.status : undefined
                }
              >
                {hint !== undefined ? (
                  <p className={css.ready}>
                    <UiIcon icon={CheckmarkCircle02Icon} size={15} />
                    <span>{t(hint)}</span>
                  </p>
                ) : restarting ? (
                  <p role="status" className={css.notice}>
                    {t("connectDevices.restarting")}
                  </p>
                ) : https ? (
                  <>
                    <p className={css.notice}>
                      {t(
                        tailscale.status === "not-serving"
                          ? "connectDevices.httpsSetup"
                          : tailscale.status === "serving"
                            ? "connectDevices.refreshHint"
                            : `connectDevices.tailscale.${tailscale.status}`,
                      )}
                    </p>
                    {tailscale.status === "occupied" && (
                      <p className={css.meta}>{tailscale.target}</p>
                    )}
                    {tailscale.status === "error" && (
                      <p className={css.error}>{tailscale.message}</p>
                    )}
                    {tailscale.status === "not-installed" && (
                      <a
                        className={css.link}
                        href="https://tailscale.com/download"
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t("connectDevices.remote.tailscaleLink")}
                      </a>
                    )}
                    {tailscale.status === "https-disabled" && (
                      <a
                        className={css.link}
                        href="https://login.tailscale.com/admin/dns"
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t("connectDevices.openTailscale")}
                      </a>
                    )}
                    {tailscale.status === "not-serving" && (
                      <p className={css.meta}>{t("connectDevices.httpsPersistence")}</p>
                    )}
                  </>
                ) : (
                  <>
                    <p className={css.notice}>
                      {t(
                        canEnable
                          ? "connectDevices.lanSummary"
                          : background === undefined
                            ? "connectDevices.localListener"
                            : "connectDevices.noAddress",
                      )}
                    </p>
                    {canEnable && <p className={css.meta}>{t("connectDevices.enableImpact")}</p>}
                  </>
                )}
                {!ready && !restarting && (
                  <div className={css.actions}>
                    {canEnable && (
                      <Button
                        variant="tinted"
                        className={settingsControlStyles.tintedAction}
                        disabled={busy}
                        aria-busy={busy}
                        onClick={() => onEnable(https ? "https" : "direct")}
                      >
                        {t(
                          busy
                            ? "connectDevices.preparing"
                            : https
                              ? "connectDevices.enableTailscale"
                              : "connectDevices.enableLan",
                        )}
                      </Button>
                    )}
                    {(https || !canEnable) && (
                      <Button
                        variant="outline"
                        className={css.inlineAction}
                        disabled={busy}
                        onClick={onRefresh}
                      >
                        {t("connectDevices.refresh")}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
            {(!isRelay(method) || relay === undefined) && addressBlock}
            {method === "self-hosted-relay" &&
              relay !== undefined &&
              activeRelayProtocol !== "v2" && (
                <SelfHostedRelayHelp t={t} protocol={activeRelayProtocol} />
              )}
          </div>
        </div>
        {extras.length > 0 && (
          <SettingsRow
            title={t("connectDevices.otherMethods")}
            mainClassName={css.expandableRowMain}
            onClick={(event) => {
              if ((event.target as HTMLElement).closest("button, a, input")) return;
              setExtrasOpen((open) => !open);
            }}
            control={
              <Button
                variant="ghost"
                size="sm"
                className={css.chevronBtn}
                aria-expanded={extrasOpen}
                aria-controls={extrasPanelId}
                aria-label={t("connectDevices.otherMethods")}
                onClick={() => setExtrasOpen((open) => !open)}
              >
                <UiIcon
                  icon={ArrowDown01Icon}
                  size={15}
                  className={
                    extrasOpen ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron
                  }
                />
              </Button>
            }
            expanded={
              extrasOpen ? (
                <div id={extrasPanelId} className={css.extraRoutes}>
                  {extras.map(advancedOption)}
                </div>
              ) : undefined
            }
          />
        )}
      </SettingsGroup>
    </div>
  );
}
