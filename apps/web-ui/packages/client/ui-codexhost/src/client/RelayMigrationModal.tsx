/** One-click Relay v1 -> v2 migration confirmation, live step progress, and completion summary modal. */
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  Button,
  Checkbox,
  IconCheckCircleOutlineRegular,
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconInfoOutlineRegular,
  IconRightUpOutlineRegular,
  IconWarningOutlineRegular,
  Modal,
  SegmentedControl,
  StateDot,
  Tag,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  RelayMigrateToV2Params,
  RelayMigrateToV2Result,
  RelayV2MigrationPeerInspection,
  RelayV2MigrationProgressEvent,
  RelayV2MigrationStepPhase,
  WebAccessState,
  WebRelayKind,
} from "@codexhost/shared-contracts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import {
  dispatchRelayV2Ready,
  isLegacyRelayV1Hostname,
  isLoopbackHostname,
  subscribeRelayMigrationProgress,
} from "./relay-migration-events.ts";
import { isIpLiteralUrl, parseRelayV2Input } from "./relay-v2-link.ts";
import css from "./ConnectDevicesSection.module.css";

type Translate = PropsLocale<"codexhostImport">["t"];
type ModalPhase = "confirm" | "running" | "done";

const RELAY_V2_PIN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const MIGRATION_STEPS: readonly {
  readonly phase: Exclude<RelayV2MigrationStepPhase, "completed" | "failed">;
  readonly labelKey: Parameters<Translate>[0];
}[] = [
  { phase: "inspecting", labelKey: "connectDevices.relay.v2Migrate.step.inspect" },
  { phase: "upgrading-peers", labelKey: "connectDevices.relay.v2Migrate.step.upgrade" },
  { phase: "establishing-v2", labelKey: "connectDevices.relay.v2Migrate.step.sync" },
  { phase: "verifying-and-committing", labelKey: "connectDevices.relay.v2Migrate.step.commit" },
];

function stepOrder(phase: RelayV2MigrationStepPhase): number {
  switch (phase) {
    case "inspecting":
      return 0;
    case "upgrading-peers":
      return 1;
    case "establishing-v2":
      return 2;
    case "verifying-and-committing":
      return 3;
    case "completed":
      return 4;
    case "failed":
      return -1;
  }
}

function readinessLabelKey(
  readiness: RelayV2MigrationPeerInspection["readiness"],
): Parameters<Translate>[0] {
  switch (readiness) {
    case "online-v2-ready":
      return "connectDevices.relay.v2Migrate.readiness.onlineV2Ready";
    case "online-needs-upgrade":
      return "connectDevices.relay.v2Migrate.readiness.onlineNeedsUpgrade";
    case "offline-skipped":
      return "connectDevices.relay.v2Migrate.readiness.offlineSkipped";
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function RelayMigrationModal({
  open,
  relay,
  remoteSession,
  onClose,
  onCompleted,
  t,
}: {
  open: boolean;
  relay: NonNullable<WebAccessState["relay"]>;
  remoteSession: boolean;
  onClose: () => void;
  onCompleted: (result: RelayMigrateToV2Result) => Promise<void> | void;
  t: Translate;
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const targetControlId = useId();
  const [phase, setPhase] = useState<ModalPhase>("confirm");
  const [inspecting, setInspecting] = useState(true);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectedPeers, setInspectedPeers] = useState<RelayV2MigrationPeerInspection[]>([]);
  const [upgradePeers, setUpgradePeers] = useState(true);
  const [switchRemotePeers, setSwitchRemotePeers] = useState(true);

  const [targetKind, setTargetKind] = useState<WebRelayKind>(relay.kind);
  const [v2UrlInput, setV2UrlInput] = useState(relay.v2CustomUrl ?? "");
  const [v2AccessKey, setV2AccessKey] = useState("");
  const [v2Pin, setV2Pin] = useState(relay.v2CustomPin ?? "");

  const [activePhase, setActivePhase] = useState<RelayV2MigrationStepPhase>("inspecting");
  const [progressDetail, setProgressDetail] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<RelayMigrateToV2Result | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const needsSelfHostedTarget = targetKind === "self-hosted";
  const parsedV2 = parseRelayV2Input(v2UrlInput);
  const validSelfHostedUrl = !needsSelfHostedTarget || parsedV2 !== null;
  const trimmedPin = v2Pin.trim();
  const validPin =
    !needsSelfHostedTarget || trimmedPin === "" || RELAY_V2_PIN_PATTERN.test(trimmedPin);
  const showPinInput =
    needsSelfHostedTarget &&
    (trimmedPin !== "" ||
      relay.v2CustomPin !== undefined ||
      isIpLiteralUrl(parsedV2?.relayUrl ?? v2UrlInput));

  useEffect(() => {
    if (!open) return;
    setPhase("confirm");
    setInspecting(true);
    setInspectError(null);
    setInspectedPeers([]);
    setResult(null);
    setRunError(null);
    setCopiedLink(false);
    setTargetKind(relay.kind);
    setV2UrlInput(relay.v2CustomUrl ?? "");
    setV2AccessKey("");
    setV2Pin(relay.v2CustomPin ?? "");

    const migrate = adapter.accessToken.migrateToV2;
    if (!migrate) {
      setInspecting(false);
      return;
    }

    let cancelled = false;
    void migrate({ dryRun: true }).then(
      (inspection) => {
        if (cancelled) return;
        setInspectedPeers(inspection.inspectedPeers);
        setInspecting(false);
      },
      (cause: unknown) => {
        if (cancelled) return;
        setInspectError(
          t("connectDevices.relay.v2Migrate.inspectFailed", { message: messageOf(cause) }),
        );
        setInspecting(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, adapter, relay.kind, relay.v2CustomUrl, relay.v2CustomPin, t]);

  useEffect(() => {
    if (phase !== "running") return;
    return subscribeRelayMigrationProgress((event: RelayV2MigrationProgressEvent) => {
      setActivePhase(event.phase);
      if (event.detail) {
        setProgressDetail(event.detail);
      } else if (event.totalPeers !== undefined && event.totalPeers > 0) {
        setProgressDetail(`${String(event.completedPeers ?? 0)} / ${String(event.totalPeers)}`);
      } else {
        setProgressDetail(undefined);
      }
    });
  }, [phase]);

  useEffect(() => {
    if (!copiedLink) return;
    const timer = setTimeout(() => setCopiedLink(false), 2_000);
    return () => clearTimeout(timer);
  }, [copiedLink]);

  if (!open) return null;

  const outdatedCount = inspectedPeers.filter(
    (peer) => peer.readiness === "online-needs-upgrade",
  ).length;
  const onlineLegacyV1Count = inspectedPeers.filter(
    (peer) => peer.readiness !== "offline-skipped" && peer.usesLegacyRelayV1 === true,
  ).length;
  const canStart =
    !inspecting && adapter.accessToken.migrateToV2 !== undefined && validSelfHostedUrl && validPin;

  const handleV2UrlChange = (raw: string): void => {
    const parsed = parseRelayV2Input(raw);
    if (parsed?.parsedFromFragment) {
      setV2UrlInput(parsed.relayUrl);
      if (parsed.accessKey !== undefined) setV2AccessKey(parsed.accessKey);
      if (parsed.pin !== undefined) setV2Pin(parsed.pin);
      return;
    }
    setV2UrlInput(raw);
  };

  const handleStart = async (): Promise<void> => {
    const migrate = adapter.accessToken.migrateToV2;
    if (!migrate || !canStart) return;
    setPhase("running");
    setActivePhase(outdatedCount > 0 && upgradePeers ? "upgrading-peers" : "establishing-v2");
    setProgressDetail(undefined);
    setRunError(null);
    setResult(null);

    const params: RelayMigrateToV2Params = {
      upgradePeers,
      switchRemotePeers,
      kind: targetKind,
      ...(needsSelfHostedTarget && parsedV2
        ? {
            relayUrl: parsedV2.relayUrl,
            ...(v2AccessKey.trim() || parsedV2.accessKey
              ? { accessKey: v2AccessKey.trim() || parsedV2.accessKey }
              : {}),
            ...(trimmedPin || parsedV2.pin ? { pin: trimmedPin || parsedV2.pin } : {}),
          }
        : {}),
    };

    try {
      const outcome = await migrate(params);
      setResult(outcome);
      setActivePhase(outcome.status === "rolled-back" ? "failed" : "completed");
      setPhase("done");
      if (outcome.status === "migrated" || outcome.status === "partial") {
        if (outcome.localRelayUrl && outcome.localHostId) {
          dispatchRelayV2Ready({
            entryUrl: outcome.localV2ShareUrl ?? outcome.localV2Url ?? "",
            relayUrl: outcome.localRelayUrl,
            hostId: outcome.localHostId,
            ...(outcome.localPin ? { pin: outcome.localPin } : {}),
            ...(outcome.localV2Url ? { v2Link: outcome.localV2Url } : {}),
          });
        }
        await onCompleted(outcome);
      }
    } catch (cause) {
      setRunError(messageOf(cause));
      setActivePhase("failed");
      setPhase("done");
    }
  };

  const canJumpFromBrowser =
    typeof window !== "undefined" &&
    window.__CODEXHOST_RELAY_V2__ === undefined &&
    (isLegacyRelayV1Hostname(window.location.hostname) ||
      (!isLoopbackHostname(window.location.hostname) && remoteSession));

  const currentStepIdx = stepOrder(activePhase);

  return (
    <Modal
      open={open}
      dismissible={phase !== "running"}
      onClose={() => {
        if (phase !== "running") onClose();
      }}
      title={t("connectDevices.relay.v2Migrate.title")}
      description={
        phase === "confirm" ? t("connectDevices.relay.v2Migrate.description") : undefined
      }
      closeLabel={t("connectDevices.close")}
      className={css.v2MigrateModal}
      footer={
        phase === "confirm" ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t("connectDevices.cancel")}
            </Button>
            <Button
              variant="tinted"
              className={settingsControlStyles.tintedAction}
              disabled={!canStart}
              aria-busy={inspecting}
              onClick={() => void handleStart()}
            >
              {t("connectDevices.relay.v2Migrate.confirm")}
            </Button>
          </>
        ) : phase === "running" ? (
          <span className={css.meta}>{t("connectDevices.relay.v2Migrate.runningHint")}</span>
        ) : (
          <>
            {(runError !== null || result?.status === "rolled-back") && (
              <Button variant="outline" onClick={() => setPhase("confirm")}>
                {t("connectDevices.relay.v2Migrate.retry")}
              </Button>
            )}
            <Button
              variant="tinted"
              className={settingsControlStyles.tintedAction}
              onClick={onClose}
            >
              {t("connectDevices.relay.v2Migrate.done")}
            </Button>
          </>
        )
      }
    >
      <div className={css.stack} data-relay-v2-migration-phase={phase}>
        {phase === "confirm" && (
          <>
            {relay.kind === "self-hosted" && (
              <div className={css.stackSm}>
                <SegmentedControl<WebRelayKind>
                  id={targetControlId}
                  label={t("connectDevices.relay.v2Migrate.selfHostedTargetLabel")}
                  value={targetKind}
                  options={[
                    {
                      value: "official",
                      label: t("connectDevices.relay.v2Migrate.selfHostedOfficial"),
                    },
                    {
                      value: "self-hosted",
                      label: t("connectDevices.relay.v2Migrate.selfHostedCustom"),
                    },
                  ]}
                  onChange={setTargetKind}
                />
                {needsSelfHostedTarget && (
                  <div className={css.stackSm}>
                    <label className={`${css.routeText} ${css.notice}`}>
                      {t("connectDevices.selfRelay.v2Url")}
                      <input
                        className={settingsControlStyles.input}
                        value={v2UrlInput}
                        placeholder="https://relay.example.com:8443#accessKey=chrv2_…"
                        onChange={(event) => handleV2UrlChange(event.target.value)}
                        aria-invalid={v2UrlInput.trim() !== "" && !validSelfHostedUrl}
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                    </label>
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
                      />
                    </label>
                    {showPinInput && (
                      <label className={`${css.routeText} ${css.notice}`}>
                        {t("connectDevices.selfRelay.v2Pin")}
                        <input
                          className={settingsControlStyles.input}
                          value={v2Pin}
                          placeholder="base64url SPKI SHA-256 (43 chars)"
                          onChange={(event) => setV2Pin(event.target.value)}
                          aria-invalid={!validPin}
                          autoCapitalize="none"
                          spellCheck={false}
                        />
                      </label>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className={css.stackSm}>
              {inspecting ? (
                <div className={css.callout} role="status">
                  <StateDot state="ongoing" size={14} inheritColor />
                  <span>{t("connectDevices.relay.v2Migrate.inspecting")}</span>
                </div>
              ) : inspectError !== null ? (
                <p className={css.error} role="alert">
                  {inspectError}
                </p>
              ) : inspectedPeers.length === 0 ? (
                <p className={css.callout}>
                  <IconInfoOutlineRegular size={14} aria-hidden="true" />
                  <span>{t("connectDevices.relay.v2Migrate.noPeers")}</span>
                </p>
              ) : (
                <>
                  <div className={css.v2MigrateListHeader}>
                    <span>
                      {t("connectDevices.relay.v2Migrate.peersHeading", {
                        count: inspectedPeers.length,
                      })}
                    </span>
                  </div>
                  <ul className={css.subpanelList} data-relay-v2-migration-peers>
                    {inspectedPeers.map((peer) => (
                      <li key={peer.peerId} className={css.subpanelRow}>
                        <div className={css.rowFlex}>
                          <span className={css.itemName}>{peer.name}</span>
                          {peer.version && (
                            <span className={`${css.meta} ${css.tabular}`}>v{peer.version}</span>
                          )}
                        </div>
                        <Tag
                          tone={
                            peer.readiness === "online-v2-ready"
                              ? "success"
                              : peer.readiness === "online-needs-upgrade"
                                ? "warning"
                                : "neutral"
                          }
                        >
                          {t(readinessLabelKey(peer.readiness))}
                        </Tag>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>

            {!inspecting && (outdatedCount > 0 || onlineLegacyV1Count > 0) && (
              <div className={css.stackSm}>
                {outdatedCount > 0 && (
                  <label className={css.v2MigrateOptionRow}>
                    <Checkbox checked={upgradePeers} onChange={setUpgradePeers} />
                    <span>{t("connectDevices.relay.v2Migrate.upgradePeersOption")}</span>
                  </label>
                )}
                {onlineLegacyV1Count > 0 && (
                  <label className={css.v2MigrateOptionRow}>
                    <Checkbox checked={switchRemotePeers} onChange={setSwitchRemotePeers} />
                    <span>{t("connectDevices.relay.v2Migrate.switchRemoteOption")}</span>
                  </label>
                )}
              </div>
            )}
          </>
        )}

        {phase === "running" && (
          <ol className={css.v2MigrateStepper} aria-live="polite" data-relay-v2-migration-stepper>
            {MIGRATION_STEPS.map((step, index) => {
              const stepStatus =
                currentStepIdx > index ? "done" : currentStepIdx === index ? "active" : "pending";
              return (
                <li
                  key={step.phase}
                  className={css.v2MigrateStepItem}
                  data-step-status={stepStatus}
                >
                  <span className={css.v2MigrateStepIcon} aria-hidden="true">
                    {stepStatus === "done" ? (
                      <IconCheckCircleOutlineRegular size={16} />
                    ) : stepStatus === "active" ? (
                      <StateDot state="ongoing" size={15} inheritColor />
                    ) : (
                      <span className={css.v2MigrateStepDot} />
                    )}
                  </span>
                  <div className={css.routeText}>
                    <span>{t(step.labelKey)}</span>
                    {stepStatus === "active" && progressDetail && (
                      <span className={`${css.meta} ${css.tabular}`}>{progressDetail}</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}

        {phase === "done" && (
          <div className={css.stack} data-relay-v2-migration-summary={result?.status ?? "error"}>
            {runError !== null || result?.status === "rolled-back" ? (
              <div className={css.callout} data-outcome="rolled-back" role="alert">
                <IconWarningOutlineRegular size={16} aria-hidden="true" />
                <div className={css.routeText}>
                  <strong className={css.routeTitle}>
                    {t("connectDevices.relay.v2Migrate.summary.rolledBack")}
                  </strong>
                  <span className={css.notice}>{runError ?? result?.error}</span>
                </div>
              </div>
            ) : (
              <div
                className={css.callout}
                data-outcome={result?.status ?? "migrated"}
                role="status"
              >
                <IconCheckCircleOutlineRegular size={16} aria-hidden="true" />
                <div className={css.routeText}>
                  <strong className={css.routeTitle}>
                    {t(
                      result?.status === "partial"
                        ? "connectDevices.relay.v2Migrate.summary.partial"
                        : "connectDevices.relay.v2Migrate.summary.migrated",
                    )}
                  </strong>
                  {result?.status === "partial" && (
                    <span className={css.notice}>
                      {t("connectDevices.relay.v2Migrate.summary.partialHint")}
                    </span>
                  )}
                </div>
              </div>
            )}

            {result && result.upgradedPeers.length > 0 && (
              <div className={css.stackSm}>
                <span className={css.v2MigrateListHeader}>
                  {t("connectDevices.relay.v2Migrate.summary.upgradedPeers", {
                    count: result.upgradedPeers.length,
                  })}
                </span>
                <ul className={css.subpanelList}>
                  {result.upgradedPeers.map((peer) => (
                    <li key={peer.peerId} className={css.subpanelRow}>
                      <span className={css.itemName}>{peer.name}</span>
                      <span className={`${css.meta} ${css.tabular}`}>
                        {peer.previousVersion && peer.updatedVersion
                          ? `v${peer.previousVersion} → v${peer.updatedVersion}`
                          : peer.updatedVersion
                            ? `v${peer.updatedVersion}`
                            : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {result && result.migratedPeers.length > 0 && (
              <div className={css.stackSm}>
                <span className={css.v2MigrateListHeader}>
                  {t("connectDevices.relay.v2Migrate.summary.migratedPeers", {
                    count: result.migratedPeers.length,
                  })}
                </span>
                <ul className={css.subpanelList}>
                  {result.migratedPeers.map((peer) => (
                    <li key={peer.peerId} className={css.subpanelRow}>
                      <span className={css.itemName}>{peer.name}</span>
                      <Tag tone="success">
                        <IconCheckOutlineRegular size={12} aria-hidden="true" />
                      </Tag>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {result && result.skippedOfflinePeers.length > 0 && (
              <div className={css.stackSm}>
                <span className={css.v2MigrateListHeader}>
                  {t("connectDevices.relay.v2Migrate.summary.skippedOffline", {
                    count: result.skippedOfflinePeers.length,
                  })}
                </span>
                <ul className={css.subpanelList}>
                  {result.skippedOfflinePeers.map((peer) => (
                    <li key={peer.peerId} className={css.subpanelRow}>
                      <span className={css.itemName}>{peer.name}</span>
                      <Tag tone="neutral">
                        {t("connectDevices.relay.v2Migrate.summary.offlineSkippedBadge")}
                      </Tag>
                    </li>
                  ))}
                </ul>
                <p className={css.meta}>{t("connectDevices.relay.v2Migrate.summary.offlineTip")}</p>
              </div>
            )}

            {result && result.failedPeers.length > 0 && (
              <div className={css.stackSm}>
                <span className={css.v2MigrateListHeader}>
                  {t("connectDevices.relay.v2Migrate.summary.failedPeers", {
                    count: result.failedPeers.length,
                  })}
                </span>
                <ul className={css.subpanelList}>
                  {result.failedPeers.map((peer) => (
                    <li key={peer.peerId} className={`${css.subpanelRow} ${css.subpanelRowStack}`}>
                      <span className={css.itemName}>{peer.name}</span>
                      {peer.error && <span className={css.error}>{peer.error}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {result?.localV2Url && result.status !== "rolled-back" && (
              <div className={css.actions}>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void adapter.copyText(result.localV2Url!).then(
                      () => setCopiedLink(true),
                      () => undefined,
                    );
                  }}
                >
                  {copiedLink ? (
                    <IconCheckOutlineRegular size={14} />
                  ) : (
                    <IconCopyOutlineRegular size={14} />
                  )}
                  <span>
                    {t(
                      copiedLink
                        ? "connectDevices.copied"
                        : "connectDevices.relay.v2Migrate.summary.copyV2Link",
                    )}
                  </span>
                </Button>
                {canJumpFromBrowser && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      window.location.href = result.localV2Url!;
                    }}
                  >
                    <span>{t("connectDevices.relay.v2Migrate.summary.jumpNow")}</span>
                    <IconRightUpOutlineRegular size={14} />
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
