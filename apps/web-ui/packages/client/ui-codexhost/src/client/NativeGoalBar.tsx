import { useId, useRef, useState, useSyncExternalStore } from "react";
import { NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS } from "@codexhost/shared-contracts/constants";
import type { NativeCodexGoal, NativeCodexGoalView } from "@codexhost/shared-contracts";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./NativeGoalBar.module.css";

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    codexGoal: NativeCodexGoalView | null;
  }
}

type GoalProps = PropsLocale<"codexhostImport"> & {
  goal: NativeCodexGoal;
  error: string | null;
  offline: boolean;
  running: boolean;
  runGoal: (line: string) => Promise<void>;
};

function GoalControls({ goal, error, offline, running, runGoal, t }: GoalProps) {
  const [dialog, setDialog] = useState<"edit" | "clear" | null>(null);
  const [objective, setObjective] = useState(goal.objective);
  const original = useRef(goal.objective);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const lengthId = useId();
  const objectiveLength = Array.from(objective.trim()).length;
  const tooLong = objectiveLength > NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS;
  const active = goal.status === "active";
  const complete = goal.status === "complete";
  const disabled = busy || offline || error !== null;
  const conflict = dialog === "edit" && original.current !== goal.objective;
  const submit = async (line: string) => {
    if (pending.current || busy || offline || (error !== null && line !== "/goal")) return;
    pending.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await runGoal(line);
      setDialog(null);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const openEditor = () => {
    original.current = goal.objective;
    setObjective(goal.objective);
    setFailure(null);
    setDialog("edit");
  };
  return (
    <section
      className={`${css.bar} ${complete ? css.complete : ""}`}
      aria-label={t("goal.title")}
      aria-busy={busy}
    >
      <div className={css.summary}>
        <div className={css.heading}>
          <strong>{t("goal.title")}</strong>
          <span className={css.status} role="status">
            {t(`goal.status.${goal.status}`)}
          </span>
          <span className={css.usage}>
            {t("goal.tokens", { used: goal.tokensUsed.toLocaleString() })}
            {goal.tokenBudget === null ? "" : ` / ${goal.tokenBudget.toLocaleString()}`}
          </span>
        </div>
        {!complete ? (
          <details className={css.objective}>
            <summary>{goal.objective}</summary>
            <p>{goal.objective}</p>
          </details>
        ) : null}
        {goal.status === "paused" && running ? (
          <p className={css.hint}>{t("goal.pausedRunning")}</p>
        ) : null}
        {error ? (
          <p className={css.error} role="status">
            {t("goal.refreshFailed")}
          </p>
        ) : null}
        {offline ? <p className={css.hint}>{t("goal.offline")}</p> : null}
        {failure && dialog === null ? (
          <p className={css.error} role="alert">
            {failure}
          </p>
        ) : null}
      </div>
      <div className={css.actions}>
        {error && !offline ? (
          <Button size="sm" disabled={busy} onClick={() => void submit("/goal")}>
            {t("goal.retry")}
          </Button>
        ) : null}
        {complete ? (
          <Button size="sm" disabled={busy || offline} onClick={() => void submit("/goal")}>
            {t("goal.viewResult")}
          </Button>
        ) : (
          <>
            <Button size="sm" disabled={disabled} onClick={openEditor}>
              {t("goal.edit")}
            </Button>
            {goal.status !== "complete" ? (
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => void submit(active ? "/goal pause" : "/goal resume")}
              >
                {t(active ? "goal.pause" : "goal.resume")}
              </Button>
            ) : null}
            <Button
              size="sm"
              disabled={disabled}
              onClick={() => {
                setFailure(null);
                setDialog("clear");
              }}
            >
              {t("goal.clear")}
            </Button>
          </>
        )}
      </div>
      <Modal
        open={dialog !== null}
        dismissible={!busy}
        onClose={() => {
          if (!busy) setDialog(null);
        }}
        title={t(dialog === "clear" ? "goal.clearTitle" : "goal.editTitle")}
        closeLabel={t("goal.cancel")}
        footer={
          <>
            <Button disabled={busy} onClick={() => setDialog(null)}>
              {t("goal.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={
                disabled || (dialog === "edit" && (!objective.trim() || tooLong || conflict))
              }
              onClick={() =>
                void submit(dialog === "clear" ? "/goal clear" : `/goal edit ${objective.trim()}`)
              }
            >
              {t(busy ? "goal.saving" : dialog === "clear" ? "goal.clear" : "goal.save")}
            </Button>
          </>
        }
      >
        {dialog === "edit" ? (
          <label className={css.editor}>
            <span>{t("goal.objective")}</span>
            <textarea
              data-modal-autofocus
              value={objective}
              rows={5}
              maxLength={NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS * 2}
              aria-describedby={lengthId}
              aria-invalid={tooLong}
              onChange={(event) => setObjective(event.target.value)}
            />
            <span id={lengthId} className={css.hint}>
              {objectiveLength} / {NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS}
            </span>
            {goal.status === "complete" || goal.status === "budgetLimited" ? (
              <span className={css.hint}>{t("goal.reactivates")}</span>
            ) : null}
          </label>
        ) : (
          <p>{t("goal.clearDescription")}</p>
        )}
        {conflict ? (
          <p className={css.error} role="alert">
            {t("goal.changed")}
          </p>
        ) : null}
        {failure ? (
          <p className={css.error} role="alert">
            {failure}
          </p>
        ) : null}
      </Modal>
    </section>
  );
}

export function NativeGoalBar({
  sessionId,
  useProjection,
  useSession,
  runGoal,
  connection,
  t,
}: PropsRuntime<"conversation.input.dock"> &
  PropsLocale<"codexhostImport"> & {
    runGoal: (line: string) => Promise<void>;
    connection: Pick<ConnectionHandle, "state">;
  }) {
  const value = useProjection("codexGoal");
  const nativeConnection = useProjection("nativeConnection");
  const carrier = useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot);
  const running = useSession((session) => session.running) ?? false;
  if (!sessionId || !value?.goal) return null;
  return (
    <GoalControls
      key={sessionId}
      goal={value.goal}
      error={value.error}
      offline={
        carrier !== "connected" ||
        (nativeConnection !== undefined && nativeConnection?.state !== "connected")
      }
      running={running}
      runGoal={runGoal}
      t={t}
    />
  );
}
