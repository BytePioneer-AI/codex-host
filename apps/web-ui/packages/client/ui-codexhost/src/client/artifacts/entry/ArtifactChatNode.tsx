/** Clean single-layer conversation stream card for Artifact write events (1:1 & group chat). */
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
import { artifactKindIcon, formatArtifactRelativeTime } from "../artifact-format.ts";
import kindCss from "../artifact-kind.module.css";
import type { ArtifactsTranslate } from "../locales.ts";
import type {} from "../artifact-node.ts";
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
  summary,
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
          <span className={css.mutedIcon}>{artifactKindIcon(effectiveKind, 14)}</span>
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
          <span className={css.mutedIcon}>{artifactKindIcon(effectiveKind, 14)}</span>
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

  const versionText =
    action === "restored" && restoredFromVersion !== undefined
      ? t("card.restoredFrom", { version: restoredFromVersion })
      : action === "updated" && version > 1
        ? t("card.versionTransition", { from: compareFrom, to: version })
        : t("version.label", { version });

  const kindLabel = t(`kind.${effectiveKind}`);
  const actionLabel = t(`card.action.${action}`);
  const timeText = formatArtifactRelativeTime(time, t);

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
          <span
            className={clsx(kindCss.mark, css.iconTile)}
            data-artifact-kind={effectiveKind}
            aria-hidden="true"
          >
            {artifactKindIcon(effectiveKind, 18)}
          </span>
          <div className={css.textBlock}>
            <div className={css.titleRow}>
              <span className={css.titleText} title={effectiveTitle}>
                {effectiveTitle}
              </span>
              <span className={css.versionBadge}>{versionText}</span>
            </div>
            <div className={css.metaRow}>
              <span>{kindLabel}</span>
              <span className={css.sep} aria-hidden="true">
                &middot;
              </span>
              <span>{actionLabel}</span>
              {timeText !== "" && (
                <>
                  <span className={css.sep} aria-hidden="true">
                    &middot;
                  </span>
                  <span>{timeText}</span>
                </>
              )}
            </div>
          </div>
        </div>
        <div
          className={css.actions}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {canCompare && (
            <Tooltip label={t("diff.compareLabel", { from: compareFrom, to: version })} side="top">
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={GitCompareIcon} size={14} />}
                onClick={handleCompare}
              >
                {t("action.compare")}
              </Button>
            </Tooltip>
          )}
          {isActive ? (
            <span className={css.viewingBadge}>{t("history.viewing")}</span>
          ) : (
            <span className={css.openCue} aria-hidden="true">
              <UiIcon icon={ArrowRight01Icon} size={15} />
            </span>
          )}
        </div>
      </div>

      {summary !== undefined && summary.length > 0 && <p className={css.summary}>{summary}</p>}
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
