/** Collapsible room Tasks view for the Group Chat header. Create starts from a public message. */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import type { GroupRoom, RoomTask, RoomTaskDraft } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  Checkbox,
  IconChevronDownOutlineRegular,
  Input,
  Modal,
  SelectField,
  Tag,
  type SelectFieldOption,
  Textarea,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { visibleRoomMembers } from "./derive.ts";
import { useImeGuard } from "./ime-guard.ts";
import {
  deriveRoomTasksView,
  draftErrorLocaleKey,
  occupyingOwnerIds,
  parseRoomTaskPaths,
  validateRoomTaskDraft,
  type RoomTaskStatus,
  type RoomTaskView,
} from "./room-tasks-model.ts";
import type { RoomTasksController } from "./use-room-tasks.ts";
import css from "./RoomTasksPanel.module.css";

export interface RoomTasksCreateRequest {
  readonly roomId: string;
  readonly sourceSeq: number;
}

export interface RoomTasksPanelProps {
  readonly room: GroupRoom;
  readonly leaderMemberId?: string | undefined;
  readonly controller: RoomTasksController;
  readonly createRequest: RoomTasksCreateRequest | null;
  readonly onCreateConsumed: () => void;
  readonly onRevealMessage: (seq: number) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function statusTone(status: RoomTaskStatus): TagTone {
  switch (status) {
    case "done":
      return "success";
    case "failed":
      return "danger";
    case "running":
    case "ready":
      return "info";
    case "needsInput":
    case "review":
    case "waiting":
    case "unknown":
      return "warning";
    default:
      return "quiet";
  }
}

export function RoomTasksPanel({
  room,
  leaderMemberId,
  controller,
  createRequest,
  onCreateConsumed,
  onRevealMessage,
  onOpenThread,
  t,
}: RoomTasksPanelProps): ReactNode {
  const [open, setOpen] = useState(false);
  // Only reopening the editor can pair a newer revision with its current task definition.
  const [editing, setEditing] = useState<{
    readonly task: RoomTask;
    readonly revision: number;
  } | null>(null);
  const [creatingSeq, setCreatingSeq] = useState<number | null>(null);
  const [accepting, setAccepting] = useState<{ item: RoomTaskView; revision: number } | null>(null);
  const members = useMemo(() => visibleRoomMembers(room), [room]);
  const view = useMemo(
    () =>
      deriveRoomTasksView(
        controller.result,
        { leaderMemberId: leaderMemberId ?? room.leaderMemberId, members },
        {
          busyTaskId: controller.busyTaskId,
          unavailable: controller.availability !== "ready",
        },
      ),
    [
      controller.availability,
      controller.busyTaskId,
      controller.result,
      leaderMemberId,
      members,
      room.leaderMemberId,
    ],
  );
  const unavailable = controller.availability === "unavailable";
  const readOnly = controller.result.readOnly;
  const actionsBlocked = unavailable || readOnly || controller.availability !== "ready";

  useEffect(() => {
    setOpen(false);
    setEditing(null);
    setCreatingSeq(null);
    setAccepting(null);
  }, [room.roomId]);

  useEffect(() => {
    if (!open) return;
    void controller.reload();
  }, [controller.reload, open]);

  useEffect(() => {
    if (createRequest === null || createRequest.roomId !== room.roomId) return;
    if (controller.availability === "loading") return;
    if (actionsBlocked) {
      onCreateConsumed();
      return;
    }
    setOpen(true);
    setCreatingSeq(createRequest.sourceSeq);
    onCreateConsumed();
  }, [actionsBlocked, controller.availability, createRequest, onCreateConsumed, room.roomId]);

  const leaderLabel =
    view.leaderName !== null
      ? `${t("tasks.leader")}: ${view.leaderName}`
      : `${t("tasks.leader")}: ${t("tasks.leaderNone")}`;

  return (
    <section
      className={css.panel}
      data-room-tasks=""
      data-room-tasks-open={open ? "true" : undefined}
    >
      <button
        type="button"
        className={css.toggle}
        aria-expanded={open}
        aria-controls="room-tasks-panel"
        onClick={() => setOpen((prev) => !prev)}
      >
        <IconChevronDownOutlineRegular
          size={14}
          className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron}
        />
        <span className={css.title}>{t("header.tasks")}</span>
        <span className={css.count}>{String(view.tasks.length)}</span>
        <span className={css.meta}>{leaderLabel}</span>
      </button>
      {open && (
        <div
          id="room-tasks-panel"
          className={css.body}
          role="region"
          aria-label={t("header.tasks")}
        >
          {controller.availability === "loading" && (
            <p className={css.notice}>{t("tasks.loading")}</p>
          )}
          {unavailable && <p className={css.notice}>{t("tasks.unavailable")}</p>}
          {controller.availability === "error" && (
            <p className={css.error} role="alert">
              {t("tasks.failed", { message: controller.error ?? "" })}
              <Button variant="outline" size="sm" onClick={() => void controller.reload()}>
                {t("tasks.retry")}
              </Button>
            </p>
          )}
          {readOnly && controller.availability === "ready" && (
            <p className={css.notice}>{t("tasks.readOnly")}</p>
          )}
          {controller.error !== null && controller.availability === "ready" && (
            <p className={css.error} role="alert">
              {controller.error}
            </p>
          )}
          {controller.availability === "ready" && view.tasks.length === 0 && (
            <p className={css.empty}>
              {t("tasks.empty")} {t("tasks.emptyHint")}
            </p>
          )}
          {view.tasks.length > 0 && (
            <ul className={css.list}>
              {view.tasks.map((item) => (
                <li key={item.task.id} className={css.card} data-room-task-id={item.task.id}>
                  <div className={css.cardTop}>
                    <p className={css.deliverable}>{item.task.deliverable}</p>
                    <Tag tone={statusTone(item.status)}>{t(item.statusKey)}</Tag>
                  </div>
                  <div className={css.facts}>
                    <span>
                      <span className={css.factLabel}>{t("tasks.owner")}: </span>
                      {item.ownerName ?? t("tasks.ownerRemoved")}
                    </span>
                    <span>
                      <span className={css.factLabel}>{t("tasks.leader")}: </span>
                      {view.leaderName ?? t("tasks.leaderNone")}
                    </span>
                  </div>
                  <p className={css.check}>
                    <span className={css.factLabel}>{t("tasks.check")}: </span>
                    {item.task.check}
                  </p>
                  {item.task.paths.length > 0 && (
                    <p className={css.paths}>
                      <span className={css.factLabel}>{t("tasks.paths")}: </span>
                      {item.task.paths.map((path) => (
                        <Fragment key={path}>
                          {item.task.paths.length > 1 && <br />}
                          {path}
                        </Fragment>
                      ))}
                    </p>
                  )}
                  {item.task.dependsOn.length > 0 && (
                    <p className={css.deps}>
                      <span className={css.factLabel}>{t("tasks.dependencies")}: </span>
                      {item.task.dependsOn
                        .map(
                          (id) =>
                            view.tasks.find((entry) => entry.task.id === id)?.task.deliverable ??
                            id,
                        )
                        .join(", ")}
                    </p>
                  )}
                  {item.task.evidence && (
                    <p className={css.check}>
                      <span className={css.factLabel}>{t("tasks.evidence")}: </span>
                      {item.task.evidence}
                    </p>
                  )}
                  {item.task.attempts.length > 0 && (
                    <RoomTaskAttemptHistory task={item.task} t={t} />
                  )}
                  {item.reason !== undefined && (
                    <p className={css.reason}>
                      <span className={css.factLabel}>{t("tasks.reason")}: </span>
                      {item.reason}
                    </p>
                  )}
                  <div className={css.links}>
                    <button
                      type="button"
                      className={css.linkBtn}
                      onClick={() => onRevealMessage(item.sourceSeq)}
                    >
                      {t("tasks.source", { seq: String(item.sourceSeq) })}
                    </button>
                    <button
                      type="button"
                      className={css.linkBtn}
                      disabled={!item.canOpenOwnerThread}
                      onClick={() => onOpenThread(item.ownerThreadId)}
                    >
                      {t("tasks.openThread")}
                    </button>
                  </div>
                  {!actionsBlocked && (
                    <div className={css.actions}>
                      {item.actions.canStart && (
                        <Button
                          className={css.actionBtn}
                          variant="primary"
                          size="sm"
                          onClick={() => void controller.start(item.task.id)}
                        >
                          {item.status === "failed" ? t("tasks.retryTurn") : t("tasks.start")}
                        </Button>
                      )}
                      {item.actions.canRefresh && (
                        <Button
                          className={css.actionBtn}
                          variant="outline"
                          size="sm"
                          onClick={() => void controller.refresh(item.task.id)}
                        >
                          {t("tasks.refresh")}
                        </Button>
                      )}
                      {item.actions.canStop && (
                        <Button
                          className={css.actionBtn}
                          variant="outline"
                          size="sm"
                          onClick={() => void controller.stop(item.task.id)}
                        >
                          {t("tasks.stop")}
                        </Button>
                      )}
                      {item.actions.canAccept && (
                        <Button
                          className={css.actionBtn}
                          variant="primary"
                          size="sm"
                          onClick={() =>
                            setAccepting({ item, revision: controller.result.revision })
                          }
                        >
                          {item.status === "review" ? t("tasks.accept") : t("tasks.verify")}
                        </Button>
                      )}
                      {item.actions.canEdit && (
                        <Button
                          className={css.actionBtn}
                          variant="ghost"
                          size="sm"
                          onClick={() => setEditing({ task: item.task, revision: view.revision })}
                        >
                          {t("tasks.edit")}
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <RoomTaskDraftModal
        key={room.roomId + ":" + (editing?.task.id ?? creatingSeq ?? "closed")}
        open={creatingSeq !== null || editing !== null}
        mode={editing !== null ? "edit" : "create"}
        sourceSeq={creatingSeq}
        task={editing?.task ?? null}
        tasks={controller.result.tasks}
        members={members}
        busy={controller.creating || controller.busyTaskId !== null}
        onClose={() => {
          setCreatingSeq(null);
          setEditing(null);
        }}
        onSubmit={async (draft) => {
          let ok = false;
          if (editing !== null) {
            const { revision } = controller.result;
            if (revision !== editing.revision) {
              return "stale";
            }
            ok = await controller.edit(editing.task.id, draft, editing.revision);
          } else if (creatingSeq !== null) {
            ok = await controller.create(creatingSeq, draft);
          }
          if (ok) {
            setCreatingSeq(null);
            setEditing(null);
          }
          return ok;
        }}
        t={t}
      />
      <RoomTaskAcceptModal
        task={accepting?.item ?? null}
        busy={controller.busyTaskId !== null}
        onClose={() => setAccepting(null)}
        onAccept={async (evidence) => {
          if (accepting === null) return false;
          const { item, revision } = accepting;
          const ok = await controller.accept(
            item.task.id,
            evidence,
            revision,
            item.status === "review" ? undefined : item.latestAttemptId,
          );
          if (ok) setAccepting(null);
          return ok;
        }}
        t={t}
      />
    </section>
  );
}

function RoomTaskAttemptHistory({
  task,
  t,
}: {
  readonly task: RoomTask;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const panelId = `room-task-attempts-${task.id}`;
  return (
    <div className={css.history}>
      <button
        type="button"
        className={css.linkBtn}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((prev) => !prev)}
      >
        <IconChevronDownOutlineRegular
          size={12}
          aria-hidden="true"
          className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron}
        />{" "}
        {t("tasks.attempts")} ({task.attempts.length})
      </button>
      {open && (
        <div id={panelId}>
          {[...task.attempts].reverse().map((attempt) => (
            <div key={attempt.requestId} className={css.receipt}>
              <strong>
                {attempt.status === "interrupted"
                  ? t("tasks.interrupted")
                  : attempt.status === "sending"
                    ? t("tasks.sending")
                    : attempt.status === "completed"
                      ? t("tasks.completed")
                      : t(`tasks.status.${attempt.status}`)}
              </strong>
              <time dateTime={new Date(attempt.startedAt).toISOString()}>
                {new Date(attempt.startedAt).toLocaleString()}
              </time>
              {attempt.step && <span>{attempt.step.deliverable}</span>}
              <code>
                {attempt.hostId} / {attempt.threadId}
              </code>
              {attempt.turnId ? (
                <code>Turn {attempt.turnId}</code>
              ) : (
                !attempt.reason && <span>{t("tasks.unconfirmed")}</span>
              )}
              {attempt.reason && <span>{attempt.reason}</span>}
              {attempt.evidence && <span>{attempt.evidence}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function RoomTaskDraftModal({
  open,
  mode,
  sourceSeq,
  task,
  tasks,
  members,
  busy,
  onClose,
  onSubmit,
  t,
}: {
  readonly open: boolean;
  readonly mode: "create" | "edit";
  readonly sourceSeq: number | null;
  readonly task: RoomTask | null;
  readonly tasks: readonly RoomTask[];
  readonly members: ReturnType<typeof visibleRoomMembers>;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (draft: RoomTaskDraft) => Promise<boolean | "stale">;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const occupied = useMemo(() => occupyingOwnerIds(tasks, task?.id), [tasks, task?.id]);
  const ownerOptions = useMemo<readonly SelectFieldOption<string>[]>(
    () =>
      members.map((member) => ({
        value: member.memberId,
        label: member.displayName,
        disabled:
          occupied.has(member.memberId) ||
          member.status !== "active" ||
          !!member.hostId ||
          !!member.remote,
      })),
    [members, occupied],
  );
  const defaultOwner =
    task?.ownerId ?? ownerOptions.find((option) => !option.disabled)?.value ?? "";
  const [ownerId, setOwnerId] = useState(defaultOwner);
  const [deliverable, setDeliverable] = useState(task?.deliverable ?? "");
  const [check, setCheck] = useState(task?.check ?? "");
  const [pathsText, setPathsText] = useState(task?.paths.join("\n") ?? "");
  const [dependsOn, setDependsOn] = useState<readonly string[]>(task?.dependsOn ?? []);
  const [error, setError] = useState<string | null>(null);
  const ime = useImeGuard(open ? (task?.id ?? `create-${String(sourceSeq)}`) : null);

  const otherTasks = tasks.filter((entry) => entry.id !== task?.id);
  const missingDependencies = dependsOn.filter((id) => !otherTasks.some((item) => item.id === id));

  const submit = async (): Promise<void> => {
    const draft: RoomTaskDraft = {
      ownerId,
      deliverable: deliverable.trim(),
      check: check.trim(),
      paths: parseRoomTaskPaths(pathsText),
      dependsOn: [...dependsOn],
    };
    const draftError = validateRoomTaskDraft({
      draft,
      tasks,
      members,
      editingTaskId: task?.id,
    });
    if (draftError !== null) {
      setError(t(draftErrorLocaleKey(draftError)));
      return;
    }
    setError(null);
    const outcome = await onSubmit(draft);
    if (outcome === "stale") setError(t("tasks.error.stale"));
    else if (!outcome) setError(t("tasks.error.submit"));
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={mode === "edit" ? t("tasks.editTitle") : t("tasks.createTitle")}
      description={sourceSeq !== null ? t("tasks.source", { seq: String(sourceSeq) }) : undefined}
      closeLabel={t("close")}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={
              busy || !ownerOptions.some((option) => option.value === ownerId && !option.disabled)
            }
            onClick={() => void submit()}
          >
            {mode === "edit" ? t("save") : t("tasks.create")}
          </Button>
        </>
      }
    >
      <div className={css.form}>
        <label className={css.field}>
          <span className={css.label}>{t("tasks.owner")}</span>
          <SelectField
            value={ownerId}
            options={ownerOptions}
            onChange={setOwnerId}
            ariaLabel={t("tasks.owner")}
            placeholder={t("tasks.owner")}
            portal
          />
        </label>
        <label className={css.field}>
          <span className={css.label}>{t("tasks.deliverable")}</span>
          <Input
            data-modal-autofocus
            value={deliverable}
            onChange={(event) => setDeliverable(event.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
          />
        </label>
        <label className={css.field}>
          <span className={css.label}>{t("tasks.check")}</span>
          <Textarea
            value={check}
            onChange={(event) => setCheck(event.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
          />
        </label>
        <label className={css.field}>
          <span className={css.label}>{t("tasks.paths")}</span>
          <Textarea
            value={pathsText}
            placeholder={t("tasks.pathsPlaceholder")}
            onChange={(event) => setPathsText(event.target.value)}
          />
        </label>
        <div className={css.field}>
          <span className={css.label}>{t("tasks.dependencies")}</span>
          {otherTasks.length === 0 && missingDependencies.length === 0 ? (
            <span className={css.notice}>{t("tasks.depsNone")}</span>
          ) : (
            <div className={css.depsList}>
              {missingDependencies.map((id) => (
                <Checkbox
                  key={id}
                  checked
                  label={t("tasks.missingDependency", { id })}
                  onChange={() => setDependsOn((prev) => prev.filter((entry) => entry !== id))}
                />
              ))}
              {otherTasks.map((entry) => (
                <Checkbox
                  key={entry.id}
                  checked={dependsOn.includes(entry.id)}
                  label={entry.deliverable}
                  onChange={(next) => {
                    setDependsOn((prev) =>
                      next ? [...prev, entry.id] : prev.filter((id) => id !== entry.id),
                    );
                  }}
                />
              ))}
            </div>
          )}
        </div>
        {error !== null && (
          <p className={css.formError} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

function RoomTaskAcceptModal({
  task,
  busy,
  onClose,
  onAccept,
  t,
}: {
  readonly task: RoomTaskView | null;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onAccept: (evidence: string) => Promise<boolean>;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const [evidence, setEvidence] = useState("");
  const [error, setError] = useState<string | null>(null);
  const ime = useImeGuard(task?.task.id ?? null);
  const manual = task !== null && task.status !== "review";

  useEffect(() => {
    setEvidence(manual ? "" : (task?.evidence ?? ""));
    setError(null);
  }, [task, manual]);

  return (
    <Modal
      open={task !== null}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={manual ? t("tasks.verify") : t("tasks.acceptTitle")}
      description={task?.task.check}
      closeLabel={t("close")}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || evidence.trim() === ""}
            onClick={() => {
              void onAccept(evidence.trim()).then((ok) => {
                if (!ok) setError(t("tasks.error.submit"));
              });
            }}
          >
            {manual ? t("tasks.verifyAccept") : t("tasks.accept")}
          </Button>
        </>
      }
    >
      {manual && <p>{t("tasks.verifyHelp")}</p>}
      <label className={css.field}>
        <span className={css.label}>{t("tasks.evidence")}</span>
        <Textarea
          data-modal-autofocus
          value={evidence}
          placeholder={t("tasks.evidencePlaceholder")}
          onChange={(event) => setEvidence(event.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onBlur={ime.onBlur}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              (event.ctrlKey || event.metaKey) &&
              !ime.isComposing(event)
            ) {
              event.preventDefault();
            }
          }}
        />
      </label>
      {error !== null && (
        <p className={css.formError} role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
