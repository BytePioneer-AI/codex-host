/** General Settings row for one-click Chrome Extension setup, live connection state, and shared tabs. */
import { useEffect, useId, useRef, useState } from "react";
import {
  CHROME_EXTENSION_IDLE_DETACH_MODES,
  DEFAULT_CHROME_EXTENSION_IDLE_DETACH_MODE,
  type ChromeExtensionIdleDetachMode,
  type ChromeExtensionSetupResult,
  type ChromeExtensionStatusSnapshot,
} from "@codexhost/shared-contracts/chrome-extension-browser";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconChevronDownOutlineRegular,
  Menu,
  SettingsRow,
  StateDot,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import styles from "./ChromeExtensionRow.module.css";

export interface ChromeExtensionRowInjected {
  hooks: {
    status: ObservableSnapshot<ChromeExtensionStatusSnapshot | null>;
  };
  refresh: () => Promise<void>;
  runGuidedSetup: () => Promise<ChromeExtensionSetupResult | undefined>;
  revealFolder: () => Promise<void>;
  setIdleDetachMode: (mode: ChromeExtensionIdleDetachMode) => Promise<void>;
  ping: (instanceId?: string) => Promise<{ ok: boolean; latencyMs?: number; error?: string }>;
}

export type ChromeExtensionRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"sidebarBrowser"> &
  InjectFace<ChromeExtensionRowInjected>;

export function ChromeExtensionRow({
  useStatus,
  refresh,
  runGuidedSetup,
  revealFolder,
  setIdleDetachMode,
  ping,
  t,
}: ChromeExtensionRowProps) {
  const status = useStatus((current) => current);
  const [expanded, setExpanded] = useState(false);
  const [waitingConnect, setWaitingConnect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [detachMenuOpen, setDetachMenuOpen] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const detachTriggerRef = useRef<HTMLButtonElement>(null);

  const idleDetachMode: ChromeExtensionIdleDetachMode =
    status?.idleDetachMode ?? DEFAULT_CHROME_EXTENSION_IDLE_DETACH_MODE;
  const idleDetachLabel = (mode: ChromeExtensionIdleDetachMode): string => {
    switch (mode) {
      case "immediate":
        return t("settings.chromeExtension.idleDetach.immediate");
      case "60s":
        return t("settings.chromeExtension.idleDetach.60s");
      case "5m":
        return t("settings.chromeExtension.idleDetach.5m");
      case "manual":
        return t("settings.chromeExtension.idleDetach.manual");
    }
  };

  const instances = status?.instances ?? [];
  const sharedTabs = status?.sharedTabs ?? [];
  const connected = instances.length > 0;

  useEffect(() => {
    if (connected && waitingConnect) {
      setWaitingConnect(false);
      setFeedback(null);
    }
  }, [connected, waitingConnect]);

  // Poll gently while the user is dragging the extension into chrome://extensions.
  useEffect(() => {
    if (!waitingConnect || connected) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [waitingConnect, connected, refresh]);

  const statusText = connected
    ? t("settings.chromeExtension.statusConnected", {
        browsers: String(instances.length),
        tabs: String(sharedTabs.length),
      })
    : waitingConnect
      ? t("settings.chromeExtension.waitingConnect")
      : t("settings.chromeExtension.statusDisconnected");

  const handleGuidedSetup = async () => {
    setBusy(true);
    setFeedback(null);
    setExpanded(true);
    try {
      const result = await runGuidedSetup();
      if (result && !result.ok) {
        setFeedback(result.error ?? t("settings.chromeExtension.setupFailed"));
      } else {
        setWaitingConnect(true);
      }
      await refresh();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyPath = async () => {
    const dir = status?.extensionDirectory;
    if (!dir) return;
    try {
      await navigator.clipboard.writeText(dir);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be restricted in non-secure contexts.
    }
  };

  const handlePing = async (instanceId?: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await ping(instanceId);
      if (res.ok && res.latencyMs !== undefined) {
        setFeedback(t("settings.chromeExtension.pingOk", { ms: String(res.latencyMs) }));
      } else if (res.error) {
        setFeedback(res.error);
      }
    } finally {
      setBusy(false);
    }
  };

  const expandedContent = expanded ? (
    <div className={styles.details}>
      {!connected ? (
        <div className={styles.guideBox}>
          <div className={styles.guideTitle}>
            <StateDot state={waitingConnect ? "running" : "idle"} />
            <span>
              {waitingConnect
                ? t("settings.chromeExtension.guideWaitingTitle")
                : t("settings.chromeExtension.guideTitle")}
            </span>
          </div>
          <ol className={styles.guideSteps}>
            <li>{t("settings.chromeExtension.guideStep1")}</li>
            <li>{t("settings.chromeExtension.guideStep2")}</li>
            <li>{t("settings.chromeExtension.guideStep3")}</li>
          </ol>
          <div className={styles.guideActions}>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void revealFolder()}>
              {t("settings.chromeExtension.openFolder")}
            </Button>
            <div className={styles.metaRow}>
              <span>{t("settings.chromeExtension.idleDetach.label")}</span>
              <Menu
                open={detachMenuOpen}
                onClose={() => setDetachMenuOpen(false)}
                items={CHROME_EXTENSION_IDLE_DETACH_MODES.map((mode) => ({
                  id: mode,
                  label: idleDetachLabel(mode),
                }))}
                selectedId={idleDetachMode}
                onSelect={(id: string) => {
                  detachTriggerRef.current?.focus({ preventScroll: true });
                  setDetachMenuOpen(false);
                  void setIdleDetachMode(id as ChromeExtensionIdleDetachMode);
                }}
                align="end"
                portal
                anchor={
                  <button
                    ref={detachTriggerRef}
                    type="button"
                    className={settingsControlStyles.trigger}
                    aria-haspopup="menu"
                    aria-expanded={detachMenuOpen}
                    onClick={() => setDetachMenuOpen((open) => !open)}
                  >
                    <span className={settingsControlStyles.triggerLabel}>
                      {idleDetachLabel(idleDetachMode)}
                    </span>
                    <IconChevronDownOutlineRegular
                      size={14}
                      className={
                        detachMenuOpen
                          ? settingsControlStyles.chevronOpen
                          : settingsControlStyles.chevron
                      }
                    />
                  </button>
                }
              />
            </div>

            {status?.extensionDirectory ? (
              <Button variant="ghost" size="sm" onClick={() => void handleCopyPath()}>
                {copied
                  ? t("settings.chromeExtension.copiedPath")
                  : t("settings.chromeExtension.copyPath")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className={styles.metaRow}>
        <span>{t("settings.chromeExtension.idleDetach.label")}</span>
        <Menu
          open={detachMenuOpen}
          onClose={() => setDetachMenuOpen(false)}
          items={CHROME_EXTENSION_IDLE_DETACH_MODES.map((mode) => ({
            id: mode,
            label: idleDetachLabel(mode),
          }))}
          selectedId={idleDetachMode}
          onSelect={(id: string) => {
            detachTriggerRef.current?.focus({ preventScroll: true });
            setDetachMenuOpen(false);
            void setIdleDetachMode(id as ChromeExtensionIdleDetachMode);
          }}
          align="end"
          portal
          anchor={
            <button
              ref={detachTriggerRef}
              type="button"
              className={settingsControlStyles.trigger}
              aria-haspopup="menu"
              aria-expanded={detachMenuOpen}
              onClick={() => setDetachMenuOpen((open) => !open)}
            >
              <span className={settingsControlStyles.triggerLabel}>
                {idleDetachLabel(idleDetachMode)}
              </span>
              <IconChevronDownOutlineRegular
                size={14}
                className={
                  detachMenuOpen ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron
                }
              />
            </button>
          }
        />
      </div>

      {status?.extensionDirectory ? (
        <div className={styles.metaRow}>
          <span>{t("settings.chromeExtension.extensionPath")}</span>
          <span className={styles.pathValue}>{status.extensionDirectory}</span>
        </div>
      ) : null}

      {status?.registration ? (
        <div className={styles.metaRow}>
          <span>{t("settings.chromeExtension.nativeHost")}</span>
          <span>
            {status.registration.ok
              ? t("settings.chromeExtension.registeredBrowsers", {
                  browsers: status.registration.registeredBrowsers.join(", "),
                })
              : (status.registration.error ?? t("settings.chromeExtension.notRegistered"))}
          </span>
        </div>
      ) : null}

      {instances.length > 0 ? (
        <ul className={styles.list}>
          {instances.map((inst) => (
            <li key={inst.instanceId} className={styles.listItem}>
              <div className={styles.itemMain}>
                <span className={styles.itemTitle}>
                  {inst.browserName} · {inst.profileName}
                </span>
                <span className={styles.itemSubtitle}>
                  {t("settings.chromeExtension.instanceMeta", {
                    tabs: String(inst.sharedTabs.length),
                    version: inst.extensionVersion,
                  })}
                </span>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void handlePing(inst.instanceId)}
              >
                {t("settings.chromeExtension.ping")}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      {sharedTabs.length > 0 ? (
        <ul className={styles.list}>
          {sharedTabs.map((tab) => (
            <li key={tab.tabKey} className={styles.listItem}>
              <div className={styles.itemMain}>
                <span className={styles.itemTitle}>{tab.title || tab.url}</span>
                <span className={styles.itemSubtitle}>{tab.url}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {feedback ? <div className={styles.errorText}>{feedback}</div> : null}
    </div>
  ) : undefined;

  return (
    <SettingsRow
      title={t("settings.chromeExtension.title")}
      titleId={titleId}
      description={t("settings.chromeExtension.description")}
      descriptionId={descriptionId}
      control={
        <div className={styles.controls}>
          <span className={styles.statusBadge}>
            <StateDot state={connected ? "success" : waitingConnect ? "running" : "idle"} />
            <span>{statusText}</span>
          </span>
          <Button
            variant="tinted"
            size="sm"
            disabled={busy}
            onClick={() => void handleGuidedSetup()}
          >
            {connected
              ? t("settings.chromeExtension.reconfigure")
              : t("settings.chromeExtension.setupAndConnect")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              const next = !expanded;
              setExpanded(next);
              if (next) void refresh();
            }}
          >
            {expanded
              ? t("settings.chromeExtension.hideDetails")
              : t("settings.chromeExtension.details")}
          </Button>
        </div>
      }
      expanded={expandedContent}
    />
  );
}
