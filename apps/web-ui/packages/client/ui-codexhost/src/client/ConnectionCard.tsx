/** Chooses a connection method without changing the listener until the user enables it. */
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Globe,
  Server,
  Shield,
  SlidersHorizontal,
  Wifi,
} from "lucide-react";
import { Button, DisclosureRow, Menu } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  WebAccessState,
  WebNetworkAccessUrl,
  WebRelayProtocol,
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
import css from "./ConnectDevicesSection.module.css";

type Translate = PropsLocale<"codexhostImport">["t"];
type Kind = WebNetworkAccessUrl["kind"] | "self-hosted-relay";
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
const METHOD_ICON: Partial<Record<Kind, typeof Globe>> = {
  relay: Globe,
  lan: Wifi,
  "tailscale-https": Shield,
  "self-hosted-relay": Server,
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
  onOpenV2Migration?: (() => void) | undefined;
  v2MigrationPeerHint?: string | undefined;
  t: Translate;
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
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
  // Active legacy v1 connections and saved/prefilled v1 configs keep their protocol until
  // migrated; new setups always default to v2.
  const isSavedV1ForKind = (target: "official" | "self-hosted"): boolean => {
    if (relay === undefined) return false;
    if (relay.kind === target && relay.protocol === "v1") return true;
    if (relay.protocol === "v2") return false;
    return target === "official"
      ? relay.officialHostname !== undefined
      : relay.customHost !== undefined || relay.customHostname !== undefined;
  };
  const selectedRelayKind = method === "relay" ? "official" : "self-hosted";
  const activeRelayProtocol: WebRelayProtocol = relay?.enabled
    ? (relay.state.protocol ?? relay.protocol ?? "v1")
    : isSavedV1ForKind(selectedRelayKind)
      ? "v1"
      : "v2";
  const [selectedUrl, setSelectedUrl] = useState<string>();
  const [revealedLink, setRevealedLink] = useState<string>();
  const [addressMenu, setAddressMenu] = useState(false);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [extrasOpen, setExtrasOpen] = useState(false);
  const group = useId();
  const methodHeadingId = useId();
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
      ...(relay !== undefined ? (["relay"] as const) : []),
      "lan",
      "tailscale-https",
      ...(relay !== undefined ? (["self-hosted-relay"] as const) : []),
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

  const routeActive = (kind: Kind): boolean => {
    if (isRelay(kind)) return relay?.enabled === true && kind === relayMethod;
    if (kind === "tailscale-https")
      return networkUrls.some(
        (entry) => entry.kind === "tailscale-https" || entry.kind === "tailscale",
      );
    return networkUrls.some((entry) => entry.kind === kind);
  };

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
    const active = routeActive(kind);
    const Icon = METHOD_ICON[kind];
    return (
      <label
        key={kind}
        className={css.methodCard}
        data-connect-route={kind}
        data-selected={checked}
        data-active={active}
      >
        <input
          type="radio"
          name={group}
          checked={checked}
          disabled={busy}
          className={css.srOnly}
          onChange={() => choose(kind)}
        />
        {Icon !== undefined && (
          <span className={css.methodIcon} aria-hidden="true">
            <Icon size={15} strokeWidth={1.7} />
          </span>
        )}
        <span className={css.routeText}>
          <span className={css.routeTitle}>
            <span>{t(LABEL[kind])}</span>
            {active && <span className={css.activeBadge}>{t("connectDevices.relay.inUse")}</span>}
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
    const active = routeActive(kind);
    return (
      <label key={kind} className={css.route} data-connect-route={kind}>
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
            {active && <span className={css.activeBadge}>{t("connectDevices.relay.inUse")}</span>}
            <span className={css.routeAddress}>{routeHost(kind)}</span>
          </span>
        </span>
      </label>
    );
  };

  return (
    <section className={css.connectionCard}>
      <div className={css.methodBar}>
        <div className={css.routes} role="radiogroup" aria-labelledby={methodHeadingId}>
          <div className={css.methodHeader}>
            <span id={methodHeadingId} className={css.fieldTitle}>
              {t("connectDevices.connectVia")}
            </span>
            {statusLabel !== undefined && (
              <span className={css.status} data-active={statusActive === true}>
                {statusLabel}
              </span>
            )}
          </div>
          <div className={css.methodGrid}>{primaryMethods.map(primaryOption)}</div>
        </div>
      </div>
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
              <span className={css.qrFrame}>
                <QrCode
                  value={link}
                  label={t("connectDevices.qrLabel")}
                  className={revealed ? css.qr : `${css.qr} ${css.qrObscured}`}
                />
                <span className={css.qrCover} data-revealed={revealed} aria-hidden="true">
                  <Shield size={20} strokeWidth={1.7} />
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
              onProtocolChange={() => undefined}
              busy={busy}
              onChange={onRelay}
              onRefresh={onRefresh}
              onOpenV2Migration={onOpenV2Migration}
              v2MigrationPeerHint={v2MigrationPeerHint}
              t={t}
            />
          )}
          {!isRelay(method) && (!ready || hint !== undefined) && (
            <div
              className={css.connectionHelp}
              data-tailscale-status={
                https && tailscale.status !== "serving" ? tailscale.status : undefined
              }
            >
              {hint !== undefined ? (
                <p className={css.ready}>
                  <CheckCircle2 size={15} strokeWidth={1.7} />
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
                  {tailscale.status === "error" && <p className={css.error}>{tailscale.message}</p>}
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
                      variant="primary"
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
                    <Button variant="outline" disabled={busy} onClick={onRefresh}>
                      {t("connectDevices.refresh")}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          {(selected !== undefined || (relayV2Connected && link !== undefined)) && (
            <div className={css.addressBlock}>
              {ready && !isRelay(method) && hint === undefined && (
                <p className={css.ready}>
                  <CheckCircle2 size={15} strokeWidth={1.7} />
                  <span>{t("connectDevices.readyHint")}</span>
                </p>
              )}
              <div className={css.addressRow}>
                {relayV2Connected && link !== undefined ? (
                  <a
                    aria-label={t("connectDevices.relay.openLink")}
                    className={`${css.input} ${css.relayAccessLink}`}
                    href={link}
                    target="_blank"
                    rel="noreferrer"
                    title={t("connectDevices.relay.openLink")}
                  >
                    <span className={css.relayAccessLinkText}>
                      {formatRelayV2LinkDisplay(link)}
                    </span>
                    <ExternalLink size={14} strokeWidth={1.7} />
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
                        className={`${css.input} ${css.addressTrigger}`}
                        disabled={busy}
                        aria-haspopup="menu"
                        aria-expanded={addressMenu}
                        onClick={() => setAddressMenu(!addressMenu)}
                      >
                        <span>{new URL(selected.url).host}</span>
                        <ChevronDown size={14} strokeWidth={1.7} />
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
                    className={css.input}
                    value={new URL(selected.url).host}
                    readOnly
                  />
                ) : null}
                {link !== undefined && (
                  <Button
                    variant="primary"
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
                        <Check size={14} strokeWidth={1.7} />
                      ) : (
                        <Copy size={14} strokeWidth={1.7} />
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
          )}
          {method === "self-hosted-relay" &&
            relay !== undefined &&
            activeRelayProtocol !== "v2" && (
              <SelfHostedRelayHelp t={t} protocol={activeRelayProtocol} />
            )}
        </div>
      </div>
      {extras.length > 0 && (
        <div className={css.moreMethods}>
          <DisclosureRow
            icon={<SlidersHorizontal size={14} strokeWidth={1.7} />}
            title={t("connectDevices.otherMethods")}
            open={extrasOpen}
            expandable
            expandOnRowClick
            onToggle={() => setExtrasOpen((open) => !open)}
            rowClassName={css.moreMethodsRow}
            titleClassName={css.moreMethodsTitle}
          >
            <div className={css.extraRoutes}>{extras.map(advancedOption)}</div>
          </DisclosureRow>
        </div>
      )}
    </section>
  );
}
