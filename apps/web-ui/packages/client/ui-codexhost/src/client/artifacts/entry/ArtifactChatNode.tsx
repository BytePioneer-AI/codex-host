/** Slim single-layer conversation stream card with pure-CSS medium specimen for Artifact events. */
import {
  memo,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { ArrowRight01Icon, GitCompareIcon, RotateLeft01Icon } from "@hugeicons/core-free-icons";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, StateDot, Tag, Tooltip, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactKind, ArtifactStreamAction } from "@codexhost/shared-contracts/artifacts";
import { remoteSessionHostIdOf } from "../../groups/derive.ts";
import { restoreDeletedArtifact } from "../artifacts-api.ts";
import { artifactsStore } from "../artifacts-store.ts";
import { formatArtifactRelativeTime } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import type {} from "../artifact-node.ts";
import { ArtifactSpecimen } from "./ArtifactSpecimen.tsx";
import css from "./ArtifactChatNode.module.css";

export interface ArtifactEventCardProps {
  readonly artifactId: string;
  readonly version: number;
  readonly previousVersion?: number | undefined;
  readonly restoredFromVersion?: number | undefined;
  readonly action: ArtifactStreamAction;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly summary?: string | undefined;
  readonly time: number | string;
  readonly hostId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly deletedAt?: string | null | undefined;
  readonly className?: string | undefined;
  readonly t: ArtifactsTranslate;
}

export const ArtifactEventCard = memo(function ArtifactEventCard({
  artifactId,
  version,
  previousVersion,
  restoredFromVersion,
  action,
  kind,
  title,
  time,
  hostId,
  sessionId,
  deletedAt,
  className,
  t,
}: ArtifactEventCardProps): ReactNode {
  const [restoring, setRestoring] = useState(false);

  const snapshot = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );

  useEffect(() => {
    artifactsStore.ensureSummary(artifactId, hostId);
  }, [artifactId, hostId]);

  const cached = artifactsStore.getCachedSummary(artifactId, hostId);
  const liveSummary = cached?.summary;
  const isPurged = cached?.status === "not_found";
  const isDeleted = !isPurged && (liveSummary?.deletedAt ?? deletedAt ?? null) !== null;
  const effectiveTitle = liveSummary?.title ?? title;
  const effectiveKind = liveSummary?.kind ?? kind;
  const isActive = snapshot.active?.artifactId === artifactId;
  const isComparingActive = isActive && snapshot.active?.mode === "compare";
  const canCompare =
    !isDeleted && !isPurged && (action === "updated" || action === "restored") && version > 1;
  const compareFrom = previousVersion ?? Math.max(1, version - 1);

  const handleOpen = useCallback(() => {
    if (isPurged || isDeleted) return;
    artifactsStore.openArtifact({ artifactId, version, hostId, sessionId, mode: "read" });
  }, [artifactId, hostId, isDeleted, isPurged, sessionId, version]);

  const handleCompare = useCallback(() => {
    if (!canCompare) return;
    artifactsStore.openArtifact({
      artifactId,
      version,
      compareFromVersion: compareFrom,
      hostId,
      sessionId,
      mode: "compare",
    });
  }, [artifactId, canCompare, compareFrom, hostId, sessionId, version]);

  const handleRestoreDeleted = useCallback(async () => {
    if (restoring) return;
    setRestoring(true);
    try {
      const restored = await restoreDeletedArtifact(artifactId, { hostId });
      artifactsStore.recordSummary(restored, hostId);
      artifactsStore.notifyMutation(artifactId, hostId);
    } catch {
      // Keep muted row intact if restore fails.
    } finally {
      setRestoring(false);
    }
  }, [artifactId, hostId, restoring]);

  if (isPurged) {
    return (
      <div
        className={clsx(css.card, css.cardMuted, className)}
        data-artifact-card={artifactId}
        data-artifact-state="purged"
      >
        <div className={css.statusLead}>
          <ArtifactSpecimen kind={effectiveKind} muted />
          <span className={css.mutedTitle}>{effectiveTitle}</span>
          <Tag tone="quiet">{t("card.purged")}</Tag>
        </div>
      </div>
    );
  }

  if (isDeleted) {
    return (
      <div
        className={clsx(css.card, css.cardMuted, className)}
        data-artifact-card={artifactId}
        data-artifact-state="deleted"
      >
        <div className={css.statusLead}>
          <ArtifactSpecimen kind={effectiveKind} muted />
          <span className={css.mutedTitle}>{effectiveTitle}</span>
          <Tag tone="neutral">{t("card.deleted")}</Tag>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={restoring}
          icon={
            restoring ? <StateDot state="ongoing" /> : <UiIcon icon={RotateLeft01Icon} size={13} />
          }
          onClick={() => void handleRestoreDeleted()}
        >
          {t("action.restore")}
        </Button>
      </div>
    );
  }

  const isUpdatedTransition = action === "updated" && version > 1;
  const versionText =
    action === "restored" && restoredFromVersion !== undefined
      ? t("card.restoredFrom", { version: restoredFromVersion })
      : isUpdatedTransition
        ? t("card.versionTransition", { from: compareFrom, to: version })
        : t("version.label", { version });

  const kindLabel = t(`kind.${effectiveKind}`);
  const timeText = formatArtifactRelativeTime(time, t);
  const secondaryNote = timeText !== "" ? timeText : t(`card.action.${action}`);

  const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handleOpen();
    }
  };

  return (
    <div
      className={clsx(css.card, isActive && css.cardActive, className)}
      role="button"
      tabIndex={0}
      aria-label={`${effectiveTitle} (${kindLabel} ${versionText})`}
      data-artifact-card={artifactId}
      data-artifact-kind={effectiveKind}
      data-artifact-action={action}
      data-artifact-active={isActive ? "true" : undefined}
      onClick={handleOpen}
      onKeyDown={handleCardKeyDown}
    >
      <div className={css.mainLine}>
        <div className={css.identity}>
          <ArtifactSpecimen kind={effectiveKind} active={isActive} />
          <div className={css.textBlock}>
            <span className={css.titleText} title={effectiveTitle}>
              {effectiveTitle}
            </span>
            <div className={css.metaRow}>
              <span className={css.metaKind}>{kindLabel}</span>
              <span className={css.metaSep} aria-hidden="true" />
              <span className={clsx(css.versionText, isUpdatedTransition && css.versionUpdated)}>
                {versionText}
              </span>
              {secondaryNote !== "" && <span className={css.metaNote}>{secondaryNote}</span>}
            </div>
          </div>
        </div>

        <div
          className={css.actions}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {isActive && (
            <span className={css.viewingStatus}>
              <span className={css.viewingDot} aria-hidden="true" />
              <span>{t("history.viewing")}</span>
            </span>
          )}
          {canCompare && (
            <Tooltip label={t("diff.compareLabel", { from: compareFrom, to: version })} side="top">
              <button
                type="button"
                className={clsx(css.compareBtn, isComparingActive && css.compareBtnActive)}
                onClick={handleCompare}
              >
                <UiIcon icon={GitCompareIcon} size={13} />
                <span>{t("action.compare")}</span>
              </button>
            </Tooltip>
          )}
          {!isActive && !canCompare && (
            <span className={css.openCue} aria-hidden="true">
              <UiIcon icon={ArrowRight01Icon} size={15} />
            </span>
          )}
        </div>
      </div>
    </div>
  );
});

type ArtifactChatNodeProps = PropsRuntime<"conversation.chat.node", "artifact"> &
  PropsLocale<"codexhostArtifacts">;

export const ArtifactChatNode = memo(function ArtifactChatNode({
  node,
  sessionId,
  t,
}: ArtifactChatNodeProps): ReactNode {
  const hostId = node.data.hostId ?? remoteSessionHostIdOf(sessionId);
  return (
    <div className={css.row} data-artifact-chat-node={node.data.artifactId}>
      <ArtifactEventCard
        artifactId={node.data.artifactId}
        version={node.data.version}
        previousVersion={node.data.previousVersion}
        restoredFromVersion={node.data.restoredFromVersion}
        action={node.data.action}
        kind={node.data.kind}
        title={node.data.title}
        summary={node.data.summary}
        time={node.data.time}
        hostId={hostId}
        sessionId={sessionId}
        t={t}
      />
    </div>
  );
});
