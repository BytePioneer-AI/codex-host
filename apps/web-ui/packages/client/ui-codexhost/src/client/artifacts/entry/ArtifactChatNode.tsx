/** Conversation stream card with compact header and framed real-content ArtifactMiniPaper preview. */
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
import {
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  GitCompareIcon,
} from "@hugeicons/core-free-icons";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, StateDot, Tag, Tooltip, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactKind, ArtifactStreamAction } from "@codexhost/shared-contracts/artifacts";
import { remoteSessionHostIdOf } from "../../groups/derive.ts";
import { restoreDeletedArtifact } from "../artifacts-api.ts";
import { artifactsStore } from "../artifacts-store.ts";
import {
  artifactFormatExtensionBadge,
  artifactKindIcon,
  formatArtifactRelativeTime,
} from "../artifact-format.ts";
import kindCss from "../artifact-kind.module.css";
import { ArtifactMiniPaper } from "../library/ArtifactMiniPaper.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import type {} from "../artifact-node.ts";
import { ArtifactSpecimen } from "./ArtifactSpecimen.tsx";
import css from "./ArtifactChatNode.module.css";

export function resolveArtifactEntryPath(kind: ArtifactKind, entryPath?: string | null): string {
  const trimmed = entryPath?.trim();
  if (trimmed !== undefined && trimmed.length > 0) return trimmed;
  switch (kind) {
    case "diagram":
      return "diagram.mmd";
    case "web":
      return "index.html";
    case "data":
      return "data.csv";
    case "image":
      return "image.png";
    case "document":
    default:
      return "document.md";
  }
}

export function resolveChatCardOpenVersion(
  cardVersion: number,
  headVersion?: number | undefined,
): number | undefined {
  if (headVersion === undefined || cardVersion >= headVersion) return undefined;
  return cardVersion;
}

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
  const effectiveEntryPath = resolveArtifactEntryPath(effectiveKind, liveSummary?.entryPath);
  const effectiveExcerpt = liveSummary?.excerpt ?? summary ?? "";
  const liveHeadVersion = liveSummary?.headVersion;
  const isActive =
    snapshot.active?.artifactId === artifactId &&
    (snapshot.active.version === undefined
      ? liveHeadVersion === undefined || version >= liveHeadVersion
      : snapshot.active.version === version);
  const canCompare =
    !isDeleted && !isPurged && (action === "updated" || action === "restored") && version > 1;
  const compareFrom = previousVersion ?? Math.max(1, version - 1);

  const handleOpen = useCallback(() => {
    if (isPurged || isDeleted) return;
    const openVersion = resolveChatCardOpenVersion(version, liveHeadVersion);
    artifactsStore.openArtifact({
      artifactId,
      ...(openVersion !== undefined ? { version: openVersion } : {}),
      hostId,
      sessionId,
      mode: "read",
    });
  }, [artifactId, hostId, isDeleted, isPurged, liveHeadVersion, sessionId, version]);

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
            restoring ? (
              <StateDot state="ongoing" />
            ) : (
              <UiIcon icon={ArrowTurnBackwardIcon} size={13} />
            )
          }
          onClick={() => void handleRestoreDeleted()}
        >
          {t("action.restore")}
        </Button>
      </div>
    );
  }

  const isUpdatedTransition = action === "updated" && version > 1;
  const actionLabel =
    action === "restored" && restoredFromVersion !== undefined
      ? t("card.restoredFrom", { version: restoredFromVersion })
      : t(`card.action.${action}`);
  const versionText = isUpdatedTransition
    ? t("card.versionTransition", { from: compareFrom, to: version })
    : t("version.label", { version });

  const kindLabel = t(`kind.${effectiveKind}`);
  const formatBadge = artifactFormatExtensionBadge(effectiveEntryPath);
  const timeText = formatArtifactRelativeTime(time, t);
  const compareTooltip = t("diff.compareLabel", { from: compareFrom, to: version });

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
      aria-label={`${effectiveTitle} (${kindLabel} · ${actionLabel} · ${versionText})`}
      data-artifact-card={artifactId}
      data-artifact-kind={effectiveKind}
      data-artifact-action={action}
      data-artifact-active={isActive ? "true" : undefined}
      onClick={handleOpen}
      onKeyDown={handleCardKeyDown}
    >
      <div className={css.header}>
        <div className={css.titleRow}>
          <span className={css.titleText} title={effectiveTitle}>
            {effectiveTitle}
          </span>

          <div
            className={css.actions}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {canCompare && (
              <Tooltip label={compareTooltip} side="top">
                <button
                  type="button"
                  className={css.compareBtn}
                  aria-label={compareTooltip}
                  onClick={handleCompare}
                >
                  <UiIcon icon={GitCompareIcon} size={14} />
                </button>
              </Tooltip>
            )}
            {isActive ? (
              <span className={css.viewingStatus}>
                <span className={css.viewingDot} aria-hidden="true" />
                <span>{t("history.viewing")}</span>
              </span>
            ) : (
              <span className={css.openCue} aria-hidden="true">
                <UiIcon icon={ArrowRight01Icon} size={15} />
              </span>
            )}
          </div>
        </div>

        <div className={css.metaRow}>
          <span className={css.kindMark} data-kind={effectiveKind}>
            {artifactKindIcon(effectiveKind, 12)}
            <span>{kindLabel}</span>
          </span>
          {formatBadge !== null && (
            <span className={kindCss.formatBadge} data-artifact-format-badge={formatBadge}>
              {formatBadge}
            </span>
          )}
          <span className={css.metaSep} aria-hidden="true">
            ·
          </span>
          <span className={css.metaAction}>{actionLabel}</span>
          <span className={css.metaSep} aria-hidden="true">
            ·
          </span>
          <span className={clsx(css.versionText, isUpdatedTransition && css.versionUpdated)}>
            {versionText}
          </span>
          {timeText !== "" && (
            <>
              <span className={css.metaSep} aria-hidden="true">
                ·
              </span>
              <span className={css.metaTime}>{timeText}</span>
            </>
          )}
        </div>
      </div>

      <div className={css.previewStage}>
        <div className={css.previewMat}>
          <div
            className={clsx(
              css.previewPaper,
              effectiveKind !== "diagram" && effectiveKind !== "image" && css.previewPaperFade,
            )}
            aria-hidden="true"
            inert
          >
            <ArtifactMiniPaper
              artifactId={artifactId}
              version={version}
              entryPath={effectiveEntryPath}
              kind={effectiveKind}
              title={effectiveTitle}
              excerpt={effectiveExcerpt}
              totalBytes={liveSummary?.totalBytes}
              t={t}
            />
          </div>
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
