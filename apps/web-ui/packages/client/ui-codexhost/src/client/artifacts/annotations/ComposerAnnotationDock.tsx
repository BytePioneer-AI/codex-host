/** Single-line expandable artifact annotation capsule for both 1:1 (`conversation.input.dock`) and Group Chat. */
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { AltArrowDownIcon, AltArrowUpIcon, ChatRoundIcon } from "@solar-icons/react/linear";
import type { ArtifactCommentTargetScope } from "@codexhost/shared-contracts/artifacts";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, IconCloseOutlineRegular, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { remoteSessionHostIdOf } from "../../groups/derive.ts";
import { artifactsStore } from "../artifacts-store.ts";
import { useArtifactsTranslate } from "../entry/GroupArtifactEvents.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import {
  artifactCommentsStore,
  normalizeTargetScopeHostId,
  summarizeCommentAnchor,
  useScopeArtifactDrafts,
} from "./artifact-comments-store.ts";
import css from "./ComposerAnnotationDock.module.css";

export interface ComposerAnnotationCapsuleProps {
  readonly scope: ArtifactCommentTargetScope;
  readonly sessionId?: string | undefined;
  readonly t?: ArtifactsTranslate | undefined;
}

export const ComposerAnnotationCapsule = memo(function ComposerAnnotationCapsule({
  scope,
  sessionId,
  t: providedT,
}: ComposerAnnotationCapsuleProps): ReactNode {
  const fallbackT = useArtifactsTranslate();
  const t = providedT ?? fallbackT;
  const drafts = useScopeArtifactDrafts(scope);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    artifactCommentsStore.setActiveScope(scope);
  }, [scope]);

  if (drafts.length === 0) return null;

  const normalizedHost = normalizeTargetScopeHostId(scope.hostId);
  const rpcHostId = normalizedHost === "local" ? undefined : normalizedHost;

  return (
    <div className={css.wrap} data-artifact-annotation-dock="">
      <div className={css.capsule}>
        <button
          type="button"
          className={css.trigger}
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className={css.icon} aria-hidden="true">
            <UiIcon icon={ChatRoundIcon} size={14} />
          </span>
          <span>{t("annotations.capsuleCount", { count: drafts.length })}</span>
          <span className={css.hint}>{t("annotations.capsuleSendHint")}</span>
        </button>
        <Button
          variant="ghost"
          size="sm"
          className={css.removeBtn}
          aria-label={expanded ? t("annotations.collapseCapsule") : t("annotations.expandCapsule")}
          icon={<UiIcon icon={expanded ? AltArrowUpIcon : AltArrowDownIcon} size={13} />}
          onClick={() => setExpanded((prev) => !prev)}
        />
      </div>

      {expanded && (
        <div className={css.list} data-artifact-annotation-capsule-list="">
          {drafts.map(({ comment, artifactTitle }) => {
            const anchorText = summarizeCommentAnchor(comment.anchor);
            return (
              <div key={comment.id} className={css.row}>
                <div className={css.rowCopy}>
                  <button
                    type="button"
                    className={css.rowTitle}
                    onClick={() => {
                      artifactsStore.openArtifact({
                        artifactId: comment.artifactId,
                        version: comment.anchorVersion,
                        hostId: rpcHostId,
                        sessionId,
                        mode: "read",
                      });
                    }}
                  >
                    {artifactTitle}
                    {anchorText.length > 0 ? ` · ${anchorText}` : ""}
                  </button>
                  <p className={css.rowBody}>{comment.body}</p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className={css.removeBtn}
                  aria-label={t("annotations.deleteDraft")}
                  icon={<IconCloseOutlineRegular size={12} />}
                  onClick={() => {
                    void artifactCommentsStore.deleteDraft(
                      comment.id,
                      comment.artifactId,
                      rpcHostId,
                    );
                  }}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});

type ConversationInputDockProps = PropsRuntime<"conversation.input.dock"> &
  PropsLocale<"codexhostArtifacts">;

export const ComposerAnnotationDock = memo(function ComposerAnnotationDock({
  sessionId,
  t,
}: ConversationInputDockProps): ReactNode {
  const hostId = normalizeTargetScopeHostId(remoteSessionHostIdOf(sessionId));
  const scope = useMemo<ArtifactCommentTargetScope | null>(
    () =>
      sessionId !== undefined && sessionId.length > 0
        ? { hostId, scopeKind: "thread", threadId: sessionId }
        : null,
    [hostId, sessionId],
  );
  if (scope === null) return null;
  return <ComposerAnnotationCapsule scope={scope} sessionId={sessionId} t={t} />;
});
