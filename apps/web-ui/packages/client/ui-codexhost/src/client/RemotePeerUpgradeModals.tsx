/** Confirmation and legacy-degradation modals for one-click remote peer updates. */
import { type ReactNode } from "react";
import {
  Button,
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  Modal,
  useCopyFeedback,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { copyText } from "./api.ts";
import { normalizeHostPlatform } from "./RemoteHostIcon.tsx";
import type { RemotePeersTranslate as Translate } from "./RemotePeerModals.tsx";
import type { RemotePeerSummaryWithSsh } from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

function CopyCommandRow({
  label,
  command,
  t,
}: {
  label: string;
  command: string;
  t: Translate;
}): ReactNode {
  const { copied, markCopied } = useCopyFeedback();

  const handleCopy = async (): Promise<void> => {
    try {
      await copyText(command);
      markCopied();
    } catch {
      // Clipboard may be unavailable in restricted contexts; command remains selectable.
    }
  };

  return (
    <div className={css.upgradeCommandGroup}>
      <span className={css.upgradeCommandLabel}>{label}</span>
      <div className={css.upgradeCommandBox}>
        <code className={css.upgradeCommandCode}>{command}</code>
        <Button
          variant="outline"
          size="xs"
          icon={
            copied ? <IconCheckOutlineRegular size={12} /> : <IconCopyOutlineRegular size={12} />
          }
          onClick={() => void handleCopy()}
        >
          {t(copied ? "remotePeers.upgrade.legacy.copied" : "remotePeers.upgrade.legacy.copy")}
        </Button>
      </div>
    </div>
  );
}

export function ConfirmRunningTasksUpgradeModal({
  peer,
  runningTaskCount,
  targetVersion,
  busy,
  onClose,
  onConfirm,
  t,
}: {
  peer: RemotePeerSummaryWithSsh;
  runningTaskCount: number;
  targetVersion?: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
  t: Translate;
}): ReactNode {
  const description = targetVersion
    ? t("remotePeers.upgrade.confirmTasks.description", {
        name: peer.name,
        count: runningTaskCount,
        version: targetVersion,
      })
    : t("remotePeers.upgrade.confirmTasks.descriptionNoVersion", {
        name: peer.name,
        count: runningTaskCount,
      });

  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={t("remotePeers.upgrade.confirmTasks.title")}
      description={description}
      closeLabel={t("connectDevices.close")}
      className={css.confirm}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {t("connectDevices.cancel")}
          </Button>
          <Button variant="primary" size="sm" disabled={busy} aria-busy={busy} onClick={onConfirm}>
            {t("remotePeers.upgrade.confirmTasks.confirm")}
          </Button>
        </>
      }
    >
      {null}
    </Modal>
  );
}

export function LegacyPeerUpgradeModal({
  peer,
  mode,
  currentVersion,
  targetVersion,
  reason,
  recommendedCommand,
  fallbackCommand,
  onClose,
  t,
}: {
  peer: RemotePeerSummaryWithSsh;
  mode: "legacy" | "unsupported";
  currentVersion?: string;
  targetVersion?: string;
  reason?: string;
  recommendedCommand: string;
  fallbackCommand?: string;
  onClose: () => void;
  t: Translate;
}): ReactNode {
  const title = t(
    mode === "unsupported"
      ? "remotePeers.upgrade.unsupported.title"
      : "remotePeers.upgrade.legacy.title",
  );
  const description =
    mode === "unsupported"
      ? t("remotePeers.upgrade.unsupported.description", {
          name: peer.name,
          reason: reason ?? "",
        })
      : currentVersion && targetVersion
        ? t("remotePeers.upgrade.legacy.description", {
            name: peer.name,
            current: currentVersion,
            target: targetVersion,
          })
        : t("remotePeers.upgrade.legacy.descriptionNoVersion", {
            name: peer.name,
          });
  const isMac = normalizeHostPlatform(peer.platform) === "darwin";

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      description={description}
      closeLabel={t("connectDevices.close")}
      className={css.upgradeGuideModal}
      footer={
        <Button variant="primary" size="sm" onClick={onClose}>
          {t("remotePeers.syncMesh.done")}
        </Button>
      }
    >
      <div className={css.upgradeGuideBody}>
        <CopyCommandRow
          label={t("remotePeers.upgrade.legacy.commandLabel")}
          command={recommendedCommand}
          t={t}
        />
        {fallbackCommand && fallbackCommand !== recommendedCommand && (
          <CopyCommandRow
            label={t("remotePeers.upgrade.legacy.npmLabel")}
            command={fallbackCommand}
            t={t}
          />
        )}
        {isMac && (
          <p className={css.upgradeGuideHint}>{t("remotePeers.upgrade.legacy.macosHint")}</p>
        )}
      </div>
    </Modal>
  );
}
