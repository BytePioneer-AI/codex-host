/**
 * Inline approval, plan-review, and user-question tray for Group Chat.
 * Surfaces pending native Harness interactions from BOTH local and remote Peer members
 * directly inside the Group Chat view so users can approve tools or answer questions
 * without switching machines or leaving the group timeline.
 */
import { useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  ApprovalCard,
  Button,
  IconWarningOutlineRegular,
  type ApprovalCardAction,
  type ApprovalCardActionEffect,
  type ApprovalCardFileDiff,
  type ApprovalCardLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import {
  isMixedHostRoom,
  resolveMemberHost,
  type GroupNeedsYouItem,
  type RemotePeerSummaryLike,
} from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import { useImeGuard } from "./ime-guard.ts";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import css from "./GroupInteractionTray.module.css";

interface PendingApprovalActionLike {
  readonly label: string;
  readonly effect: ApprovalCardActionEffect;
}

interface PendingQuestionOptionLike {
  readonly label: string;
  readonly description?: string | undefined;
}

interface PendingQuestionIntentLike {
  readonly kind?: string | undefined;
  readonly toolLabel?: string | undefined;
  readonly command?: string | undefined;
  readonly files?: readonly ApprovalCardFileDiff[] | undefined;
  readonly actions?: readonly PendingApprovalActionLike[] | undefined;
  readonly approve?: string | undefined;
}

interface PendingQuestionItemLike {
  readonly id: string;
  readonly header?: string | undefined;
  readonly question: string;
  readonly detail?: string | undefined;
  readonly multiSelect?: boolean | undefined;
  readonly options?: readonly PendingQuestionOptionLike[] | undefined;
  readonly intent?: PendingQuestionIntentLike | undefined;
}

interface PendingQuestionLike {
  readonly kind: "question" | "plan-review" | "approval";
  readonly key?: string | undefined;
  readonly questions: readonly PendingQuestionItemLike[];
  readonly answer: (answer: {
    readonly answers: readonly {
      readonly id: string;
      readonly selected: readonly string[];
      readonly custom?: string | undefined;
    }[];
  }) => Promise<void>;
  readonly dismiss?: (() => Promise<void>) | undefined;
  readonly snapshot?: (() => { readonly channel?: string | undefined }) | undefined;
}

interface PendingApprovalLike {
  readonly kind: "approval";
  readonly key?: string | undefined;
  readonly toolName: string;
  readonly reason?: string | undefined;
  readonly displayReason?: Readonly<Record<string, string>> | undefined;
  readonly answer: (outcome: "allowed-once" | "rejected") => Promise<void>;
}

function isPendingQuestionLike(value: unknown): value is PendingQuestionLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<PendingQuestionLike>;
  return Array.isArray(candidate.questions) && typeof candidate.answer === "function";
}

function isPendingApprovalLike(value: unknown): value is PendingApprovalLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<PendingApprovalLike>;
  return (
    candidate.kind === "approval" &&
    typeof candidate.toolName === "string" &&
    typeof candidate.answer === "function"
  );
}

function localizedDisplayReason(
  displayReason: Readonly<Record<string, string>> | undefined,
  fallback: string | undefined,
): string | undefined {
  if (displayReason === undefined) return fallback;
  const lang = typeof document !== "undefined" ? document.documentElement.lang || "en" : "en";
  const base = lang.split("-")[0] ?? "en";
  return displayReason[lang] ?? displayReason[base] ?? displayReason.en ?? fallback;
}

function extractApprovalReview(questions: readonly PendingQuestionItemLike[]) {
  if (questions.length !== 1) return undefined;
  const q = questions[0]!;
  const intent = q.intent;
  if (intent?.kind !== "approval" || q.multiSelect === true) return undefined;
  const rawActions = intent.actions ?? [];
  if (rawActions.length === 0) return undefined;
  const options = q.options ?? [];
  const actions: Array<{
    readonly label: string;
    readonly effect: ApprovalCardActionEffect;
    readonly description?: string | undefined;
  }> = [];
  for (const action of rawActions) {
    const matched = options.find((opt) => opt.label === action.label);
    if (matched === undefined) return undefined;
    actions.push({
      label: matched.label,
      effect: action.effect,
      ...(matched.description !== undefined ? { description: matched.description } : {}),
    });
  }
  return {
    id: q.id,
    question: q.question,
    detail: q.detail,
    toolLabel: intent.toolLabel,
    command: intent.command,
    files: intent.files,
    actions,
  };
}

function extractPlanReview(questions: readonly PendingQuestionItemLike[]) {
  if (questions.length !== 1) return undefined;
  const q = questions[0]!;
  const intent = q.intent;
  if (intent?.kind !== "plan-review" || q.detail === undefined || q.multiSelect === true) {
    return undefined;
  }
  const options = q.options ?? [];
  if (options.length > 2) return undefined;
  const approve = options.find((opt) => opt.label === intent.approve);
  if (approve === undefined) return undefined;
  const decline = options.find((opt) => opt.label !== intent.approve);
  return {
    id: q.id,
    question: q.question,
    plan: q.detail,
    approve,
    decline,
  };
}

export interface GroupInteractionTrayProps {
  readonly room: GroupRoom;
  readonly items: readonly GroupNeedsYouItem[];
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly onJumpThread: (threadId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

interface QuestionDraftEntry {
  readonly selected: readonly string[];
  readonly custom: string;
  readonly skipped?: boolean | undefined;
}

function MemberInteractionCard({
  room,
  item,
  pending,
  mixedRoom,
  workspacesSnapshot,
  peersByHostId,
  harnessLabelOf,
  approvalLabels,
  onJumpThread,
  t,
}: {
  readonly room: GroupRoom;
  readonly item: GroupNeedsYouItem;
  readonly pending: unknown;
  readonly mixedRoom: boolean;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly approvalLabels: ApprovalCardLabels;
  readonly onJumpThread: (threadId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftsById, setDraftsById] = useState<Record<string, QuestionDraftEntry>>({});
  const host = resolveMemberHost(item.member, room, workspacesSnapshot, peersByHostId);
  const showHostPill = host.isRemote || mixedRoom;
  const cardIdentity =
    typeof pending === "object" &&
    pending !== null &&
    "key" in pending &&
    typeof (pending as { key?: unknown }).key === "string"
      ? (pending as { key: string }).key
      : `${item.member.memberId}:${item.kind}`;
  const ime = useImeGuard(cardIdentity);

  const renderMemberHeader = (): ReactNode => (
    <div className={css.cardHeader}>
      <div className={css.cardIdentity}>
        <IconWarningOutlineRegular size={14} className={css.warnIcon} />
        <MemberAvatar member={item.member} size={18} />
        <span className={css.memberName}>{item.member.displayName}</span>
        <span className={css.harnessPill}>
          <RoleHarnessIcon harnessId={item.member.harnessId} hostId={host.hostId} size={11} />
          <span>{harnessLabelOf(item.member.harnessId)}</span>
        </span>
        {showHostPill &&
          (host.isRemote && host.hostId !== undefined ? (
            <span
              className={clsx(css.hostPill, !host.online && css.hostPillOffline)}
              data-color={resolveRemotePeerColor(host.hostId, host.color)}
              data-group-interaction-host={host.hostId}
              title={host.displayName}
            >
              <span className={css.hostPillDot} aria-hidden="true" />
              <span className={css.hostPillName}>{host.displayName}</span>
            </span>
          ) : (
            <span className={css.localHostPill}>{t("host.local")}</span>
          ))}
        <span className={css.kindTag}>{t(`needsYou.${item.kind}`)}</span>
      </div>
      <button
        type="button"
        className={css.openThreadBtn}
        onClick={() => onJumpThread(item.member.threadId)}
      >
        {t("interaction.openThread")}
      </button>
    </div>
  );

  // 1. Native Harness Approval routed through PendingQuestion (Codex / Claude / OpenCode / Antigravity)
  if (isPendingQuestionLike(pending)) {
    const approvalReview = extractApprovalReview(pending.questions);
    if (approvalReview !== undefined) {
      const actions: ApprovalCardAction[] = approvalReview.actions.map((action, index) => ({
        id: `${String(index)}:${action.label}`,
        label: action.label,
        effect: action.effect,
        ...(action.description !== undefined ? { tooltip: action.description } : {}),
      }));
      const decide = (action: ApprovalCardAction): void => {
        if (busy) return;
        setBusy(true);
        setError(null);
        const channel = pending.snapshot?.().channel;
        void pending
          .answer({ answers: [{ id: approvalReview.id, selected: [action.label] }] })
          .then(() => {
            if (channel === "rpc" && pending.dismiss) {
              setBusy(false);
              void pending.dismiss().catch(() => undefined);
            }
          })
          .catch((cause: unknown) => {
            setBusy(false);
            const msg = cause instanceof Error ? cause.message : String(cause);
            setError(t("interaction.answerFailed", { message: msg }));
          });
      };
      return (
        <div
          className={css.card}
          data-group-interaction-card={item.member.memberId}
          data-group-interaction-kind="approval"
        >
          {renderMemberHeader()}
          <div className={css.approvalWrap}>
            <ApprovalCard
              cardKey={cardIdentity}
              headline={approvalReview.question}
              meta={approvalReview.toolLabel}
              command={approvalReview.command}
              files={approvalReview.files}
              detail={approvalReview.detail}
              actions={actions}
              busy={busy}
              error={error}
              onAction={decide}
              labels={approvalLabels}
            />
          </div>
        </div>
      );
    }

    // 2. Plan review routed through PendingQuestion
    const planReview = extractPlanReview(pending.questions);
    if (planReview !== undefined) {
      const answerPlan = (label: string): void => {
        if (busy) return;
        setBusy(true);
        setError(null);
        const channel = pending.snapshot?.().channel;
        void pending
          .answer({ answers: [{ id: planReview.id, selected: [label] }] })
          .then(() => {
            if (channel === "rpc" && pending.dismiss) {
              setBusy(false);
              void pending.dismiss().catch(() => undefined);
            }
          })
          .catch((cause: unknown) => {
            setBusy(false);
            const msg = cause instanceof Error ? cause.message : String(cause);
            setError(t("interaction.answerFailed", { message: msg }));
          });
      };
      return (
        <div
          className={css.card}
          data-group-interaction-card={item.member.memberId}
          data-group-interaction-kind="plan-review"
        >
          {renderMemberHeader()}
          <div className={css.questionBody}>
            <div className={css.questionPrompt}>{planReview.question}</div>
            <pre className={css.planPreview}>{planReview.plan}</pre>
            {error !== null && (
              <div className={css.errorText} role="alert">
                {error}
              </div>
            )}
            <div className={css.questionFooter}>
              {planReview.decline !== undefined && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => answerPlan(planReview.decline!.label)}
                >
                  {planReview.decline.label}
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => answerPlan(planReview.approve.label)}
              >
                {planReview.approve.label}
              </Button>
            </div>
          </div>
        </div>
      );
    }

    // 3. Generic interactive User Question(s)
    const toggleOption = (q: PendingQuestionItemLike, label: string): void => {
      setError(null);
      setDraftsById((prev) => {
        const current = prev[q.id] ?? { selected: [], custom: "" };
        if (q.multiSelect === true) {
          const exists = current.selected.includes(label);
          const selected = exists
            ? current.selected.filter((x) => x !== label)
            : [...current.selected, label];
          return { ...prev, [q.id]: { ...current, selected, skipped: false } };
        }
        return { ...prev, [q.id]: { selected: [label], custom: "", skipped: false } };
      });
    };

    const setCustomText = (q: PendingQuestionItemLike, value: string): void => {
      setError(null);
      setDraftsById((prev) => {
        const current = prev[q.id] ?? { selected: [], custom: "" };
        return {
          ...prev,
          [q.id]: {
            selected: q.multiSelect === true ? current.selected : [],
            custom: value,
            skipped: false,
          },
        };
      });
    };

    const toggleSkipQuestion = (q: PendingQuestionItemLike): void => {
      setError(null);
      setDraftsById((prev) => {
        const current = prev[q.id] ?? { selected: [], custom: "" };
        const nextSkipped = current.skipped !== true;
        return {
          ...prev,
          [q.id]: nextSkipped
            ? { selected: [], custom: "", skipped: true }
            : { ...current, skipped: false },
        };
      });
    };

    const submitQuestion = (): void => {
      if (busy) return;
      const answers = pending.questions.map((q) => {
        const entry = draftsById[q.id] ?? { selected: [], custom: "" };
        if (entry.skipped === true) {
          return { id: q.id, selected: [] as readonly string[] };
        }
        const custom = entry.custom.trim();
        return {
          id: q.id,
          selected: custom === "" || q.multiSelect === true ? entry.selected : [],
          ...(custom === "" ? {} : { custom }),
        };
      });
      const hasMissing = pending.questions.some((q, idx) => {
        const entry = draftsById[q.id];
        if (entry?.skipped === true) return false;
        const ans = answers[idx]!;
        return ans.selected.length === 0 && (ans.custom === undefined || ans.custom === "");
      });
      if (hasMissing) {
        setError(t("interaction.answerIncomplete"));
        return;
      }
      setBusy(true);
      setError(null);
      const channel = pending.snapshot?.().channel;
      void pending
        .answer({ answers })
        .then(() => {
          if (channel === "rpc" && pending.dismiss) {
            setBusy(false);
            void pending.dismiss().catch(() => undefined);
          }
        })
        .catch((cause: unknown) => {
          setBusy(false);
          const msg = cause instanceof Error ? cause.message : String(cause);
          setError(t("interaction.answerFailed", { message: msg }));
        });
    };

    return (
      <div
        className={css.card}
        data-group-interaction-card={item.member.memberId}
        data-group-interaction-kind="question"
      >
        {renderMemberHeader()}
        <div className={css.questionBody}>
          {pending.questions.map((q) => {
            const entry = draftsById[q.id] ?? { selected: [], custom: "" };
            const options = q.options ?? [];
            return (
              <div key={q.id} className={css.questionItem}>
                {q.header && <div className={css.questionHeader}>{q.header}</div>}
                <div className={css.questionPrompt}>{q.question}</div>
                {pending.questions.length > 1 && (
                  <Button
                    variant={entry.skipped === true ? "secondary" : "ghost"}
                    size="sm"
                    disabled={busy}
                    aria-pressed={entry.skipped === true}
                    data-group-question-skip={q.id}
                    onClick={() => toggleSkipQuestion(q)}
                  >
                    {entry.skipped === true ? t("interaction.skipped") : t("interaction.skip")}
                  </Button>
                )}
                {q.detail && <div className={css.questionDetail}>{q.detail}</div>}
                {options.length > 0 && (
                  <div className={css.optionList}>
                    {options.map((opt) => {
                      const active = entry.selected.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          className={clsx(css.optionBtn, active && css.optionBtnSelected)}
                          aria-pressed={active}
                          disabled={busy}
                          onClick={() => toggleOption(q, opt.label)}
                        >
                          <span className={css.optionLabel}>{opt.label}</span>
                          {opt.description && (
                            <span className={css.optionDesc}>{opt.description}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
                <input
                  type="text"
                  className={css.customInput}
                  value={entry.custom}
                  disabled={busy}
                  placeholder={t("interaction.otherPlaceholder")}
                  aria-label={q.question}
                  onChange={(e) => setCustomText(q, e.target.value)}
                  onCompositionStart={ime.onCompositionStart}
                  onCompositionEnd={ime.onCompositionEnd}
                  onBlur={ime.onBlur}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !ime.isComposing(e)) {
                      e.preventDefault();
                      submitQuestion();
                    }
                  }}
                />
              </div>
            );
          })}
          {error !== null && (
            <div className={css.errorText} role="alert">
              {error}
            </div>
          )}
          <div className={css.questionFooter}>
            {pending.dismiss !== undefined && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void pending
                    .dismiss?.()
                    .catch((cause: unknown) => {
                      const msg = cause instanceof Error ? cause.message : String(cause);
                      setError(t("interaction.answerFailed", { message: msg }));
                    })
                    .finally(() => setBusy(false));
                }}
              >
                {t("interaction.dismiss")}
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              data-group-interaction-submit={item.member.memberId}
              onClick={submitQuestion}
            >
              {t("interaction.submitAnswer")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // 4. Direct PendingApproval carrier (`allowed-once` / `rejected`)
  if (isPendingApprovalLike(pending)) {
    const reason = localizedDisplayReason(pending.displayReason, pending.reason);
    const actions: ApprovalCardAction[] = [
      { id: "allow-once", label: t("interaction.allowOnce"), effect: "allowOnce" },
      { id: "reject", label: t("interaction.reject"), effect: "deny" },
    ];
    const decide = (action: ApprovalCardAction): void => {
      if (busy) return;
      setBusy(true);
      setError(null);
      const outcome = action.effect === "deny" ? "rejected" : "allowed-once";
      void pending.answer(outcome).catch((cause: unknown) => {
        setBusy(false);
        const msg = cause instanceof Error ? cause.message : String(cause);
        setError(t("interaction.answerFailed", { message: msg }));
      });
    };
    return (
      <div
        className={css.card}
        data-group-interaction-card={item.member.memberId}
        data-group-interaction-kind="approval"
      >
        {renderMemberHeader()}
        <div className={css.approvalWrap}>
          <ApprovalCard
            cardKey={cardIdentity}
            headline={reason ?? t("interaction.approvalFallback", { tool: pending.toolName })}
            meta={pending.toolName}
            actions={actions}
            busy={busy}
            error={error}
            onAction={decide}
            labels={approvalLabels}
          />
        </div>
      </div>
    );
  }

  // 5. Fallback for non-interactive Desktop stubs (still shows member + host + Open Thread button)
  return (
    <div
      className={css.card}
      data-group-interaction-card={item.member.memberId}
      data-group-interaction-kind={item.kind}
    >
      {renderMemberHeader()}
      <div className={css.fallbackBody}>{t("interaction.nonInteractiveHint")}</div>
    </div>
  );
}

export function GroupInteractionTray({
  room,
  items,
  sessionStatuses,
  workspacesSnapshot,
  peersByHostId,
  harnessLabelOf,
  onJumpThread,
  t,
}: GroupInteractionTrayProps): ReactNode {
  const mixedRoom = isMixedHostRoom(room);
  const approvalLabels = useMemo<ApprovalCardLabels>(
    () => ({
      detailAria: t("interaction.detailAria"),
      expand: t("interaction.expand"),
      collapse: t("interaction.collapse"),
      moreOptions: t("interaction.moreOptions"),
      categoryTerminal: t("interaction.categoryTerminal"),
      categoryFiles: t("interaction.categoryFiles"),
      categoryPermission: t("interaction.categoryPermission"),
    }),
    [t],
  );

  if (items.length === 0) return null;

  return (
    <section
      className={css.tray}
      aria-label={t("interaction.trayAria")}
      data-group-interaction-tray=""
    >
      <div className={css.trayInner}>
        {items.map((item) => {
          const pending = sessionStatuses.get(item.threadId)?.pendingInteraction;
          const key =
            typeof pending === "object" &&
            pending !== null &&
            "key" in pending &&
            typeof (pending as { key?: unknown }).key === "string"
              ? `${item.member.memberId}:${(pending as { key: string }).key}`
              : `${item.member.memberId}:${item.kind}`;
          return (
            <MemberInteractionCard
              key={key}
              room={room}
              item={item}
              pending={pending}
              mixedRoom={mixedRoom}
              workspacesSnapshot={workspacesSnapshot}
              peersByHostId={peersByHostId}
              harnessLabelOf={harnessLabelOf}
              approvalLabels={approvalLabels}
              onJumpThread={onJumpThread}
              t={t}
            />
          );
        })}
      </div>
    </section>
  );
}
