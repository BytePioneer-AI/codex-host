/** Explicit Separate worktrees dialog: edit → preview → confirm launch. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import { Button, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { WORKTREE_BATCH_LIMIT } from "@codexhost/shared-contracts/delegation-worktrees";
import { SelectField } from "../SelectField.tsx";
import { worktreesApi } from "./delegation-worktrees-api.ts";
import { WORKTREES_LOCALE_NS, type WorktreesLocaleKey } from "./delegation-worktrees-locales.ts";
import {
  addWorktreeTargetFromCatalog,
  applyWorktreeBlock,
  applyWorktreeLaunchResult,
  applyWorktreePreviewSuccess,
  beginWorktreeLaunch,
  beginWorktreePreview,
  buildWorktreeDraftTargets,
  buildWorktreePreviewParams,
  canConfirmLaunch,
  canRequestPreview,
  classifyWorktreeRequestError,
  createWorktreeFlowState,
  extractLocalHarnessMentionsFromDraft,
  formatWorktreeFileClaims,
  parseWorktreeFileClaims,
  previewHasBlockingIssues,
  removeWorktreeTarget,
  returnToWorktreeEdit,
  sharedTaskFromDraftText,
  shortenWorktreeSha,
  updateWorktreeTarget,
  validateWorktreeDraft,
  worktreeStatusRequest,
  type WorktreeCatalogHarness,
  type WorktreeDraftTarget,
  type WorktreeFlowState,
} from "./delegation-worktrees-model.ts";
import { useImeGuard } from "../groups/ime-guard.ts";
import css from "./SeparateWorktreesDialog.module.css";

type T = TranslateNS<typeof WORKTREES_LOCALE_NS>;

export interface SeparateWorktreesDialogProps {
  readonly open: boolean;
  readonly parentThreadId: string;
  readonly initialTargets: readonly WorktreeDraftTarget[];
  readonly catalog: readonly WorktreeCatalogHarness[];
  readonly onClose: () => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly t: T;
}

function issueLabel(t: T, issue: "branch" | "path" | "overlap" | "unavailable"): string {
  const key = `preview.issue.${issue}` as WorktreesLocaleKey;
  return t(key);
}

function validationMessage(t: T, state: WorktreeFlowState): string | undefined {
  const { reasons } = validateWorktreeDraft(state);
  if (reasons.includes("empty")) return t("validation.empty");
  if (reasons.includes("completed-only")) return t("validation.completedOnly");
  if (reasons.includes("task")) return t("validation.task");
  if (reasons.includes("branch")) return t("validation.branch");
  if (reasons.includes("overlap")) return t("validation.overlap");
  return undefined;
}

function blockMessage(t: T, state: WorktreeFlowState): string | undefined {
  const block = state.block;
  if (block === undefined) return undefined;
  switch (block.kind) {
    case "offline":
      return t("block.offline");
    case "safe-mode":
      return t("block.safe-mode");
    case "unsupported":
      return t("block.unsupported");
    case "stale":
      return t("block.stale");
    case "unknown":
      return block.canRetire ? t("block.missing") : t("block.unknown");
    case "error":
      return t("block.error", { message: block.message });
  }
}

export function SeparateWorktreesDialog({
  open,
  parentThreadId,
  initialTargets,
  catalog,
  onClose,
  onOpenThread,
  t,
}: SeparateWorktreesDialogProps): ReactNode {
  const launchLock = useRef(false);
  const previewLock = useRef(false);
  const [state, setState] = useState<WorktreeFlowState>(() =>
    createWorktreeFlowState(parentThreadId, initialTargets),
  );
  const [catalogPick, setCatalogPick] = useState("");
  const ime = useImeGuard(open);

  useEffect(() => {
    if (!open) return;
    launchLock.current = false;
    previewLock.current = false;
    setCatalogPick("");
    setState(createWorktreeFlowState(parentThreadId, initialTargets));
  }, [open, parentThreadId, initialTargets]);

  const busy = state.phase === "previewing" || state.phase === "launching";
  const uncertain = state.block?.kind === "unknown";
  const showEditors =
    !uncertain &&
    (state.phase === "edit" || state.phase === "blocked" || state.phase === "previewing");
  const validation = useMemo(() => validateWorktreeDraft(state), [state]);
  const validationText = validationMessage(t, state);
  const blockText = blockMessage(t, state);

  const onPreview = useCallback(async () => {
    if (previewLock.current || !canRequestPreview(state)) return;
    previewLock.current = true;
    const next = beginWorktreePreview(state);
    setState(next);
    try {
      const params = buildWorktreePreviewParams(next);
      if (params === undefined) {
        setState((current) =>
          applyWorktreeBlock(current, {
            kind: "error",
            message: "Draft is incomplete.",
          }),
        );
        return;
      }
      const preview = await worktreesApi.preview(params);
      setState((current) => applyWorktreePreviewSuccess(current, preview));
    } catch (error) {
      setState((current) => applyWorktreeBlock(current, classifyWorktreeRequestError(error)));
    } finally {
      previewLock.current = false;
    }
  }, [state]);

  const onLaunch = useCallback(async () => {
    if (launchLock.current || !canConfirmLaunch(state)) return;
    launchLock.current = true;
    const requestId = randomUUID();
    const started = beginWorktreeLaunch(state, requestId);
    if (started === undefined) {
      launchLock.current = false;
      return;
    }
    setState(started.state);
    try {
      const result = await worktreesApi.launch(started.params);
      setState((current) => applyWorktreeLaunchResult(current, result));
    } catch (error) {
      setState((current) => applyWorktreeBlock(current, classifyWorktreeRequestError(error)));
    } finally {
      launchLock.current = false;
    }
  }, [state]);

  const onCheckStatus = useCallback(
    async (retire = false) => {
      const params = worktreeStatusRequest(state, retire);
      if (!params || launchLock.current) return;
      launchLock.current = true;
      const checking = { ...state, phase: "launching" as const };
      setState(checking);
      try {
        const result = await worktreesApi.launch(params);
        setState((current) => {
          if (current !== checking) return current;
          return applyWorktreeLaunchResult(current, result);
        });
      } catch {
        // No receipt is not evidence that it is safe to start a new batch.
        setState((current) => (current === checking ? state : current));
      } finally {
        launchLock.current = false;
      }
    },
    [state],
  );

  const catalogOptions = useMemo(
    () =>
      catalog.map((row) => ({
        value: row.id,
        label: row.name,
      })),
    [catalog],
  );

  const footer = (
    <div className={css.footer}>
      <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
        {state.phase === "result" ? t("dialog.close") : t("dialog.cancel")}
      </Button>
      {!uncertain &&
      (state.phase === "preview" ||
        (state.phase === "result" && state.targets.length > state.completedIds.size)) ? (
        <Button
          type="button"
          variant="outline"
          onClick={() => setState((current) => returnToWorktreeEdit(current))}
          disabled={busy}
        >
          {t("dialog.editAgain")}
        </Button>
      ) : null}
      {showEditors ? (
        <Button
          type="button"
          variant="primary"
          onClick={() => void onPreview()}
          disabled={!canRequestPreview(state) || busy}
          data-modal-autofocus
        >
          {state.phase === "previewing" ? t("dialog.previewing") : t("dialog.preview")}
        </Button>
      ) : null}
      {uncertain && state.block?.canRetire && (
        <Button
          type="button"
          variant="outline"
          onClick={() => void onCheckStatus(true)}
          disabled={busy}
        >
          {t("dialog.retire")}
        </Button>
      )}
      {uncertain && state.pendingLaunch ? (
        <Button
          type="button"
          variant="outline"
          onClick={() => void onCheckStatus()}
          disabled={busy}
        >
          {busy ? t("dialog.checking") : t("dialog.checkStatus")}
        </Button>
      ) : state.phase === "preview" || state.phase === "launching" ? (
        <Button
          type="button"
          variant="primary"
          onClick={() => void onLaunch()}
          disabled={!canConfirmLaunch(state) || busy}
        >
          {state.phase === "launching" ? t("dialog.launching") : t("dialog.confirm")}
        </Button>
      ) : null}
    </div>
  );

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={t("dialog.title")}
      description={showEditors ? t("dialog.description") : undefined}
      closeLabel={t("dialog.close")}
      className={css.modal}
      contentClassName={css.content}
      footer={footer}
      shortcutModal="codexhost-worktrees"
    >
      {showEditors && <p className={css.hint}>{t("dialog.sharedFolderHint")}</p>}

      {showEditors ? (
        <>
          <div className={css.targets}>
            {state.targets.map((target) => (
              <TargetEditor
                key={target.id}
                target={target}
                disabled={busy || state.completedIds.has(target.id)}
                overlap={validation.overlapIds.has(target.id)}
                completed={state.completedIds.has(target.id)}
                onChange={(patch) =>
                  setState((current) => updateWorktreeTarget(current, target.id, patch))
                }
                onRemove={() => setState((current) => removeWorktreeTarget(current, target.id))}
                t={t}
                ime={ime}
              />
            ))}
          </div>
          {state.targets.length < WORKTREE_BATCH_LIMIT ? (
            <div className={css.toolbar}>
              <SelectField
                ariaLabel={t("catalog.pick")}
                value={catalogPick}
                options={[{ value: "", label: t("catalog.pick") }, ...catalogOptions]}
                onChange={setCatalogPick}
                disabled={busy || catalogOptions.length === 0}
              />
              <Button
                type="button"
                variant="outline"
                disabled={busy || !catalogPick}
                onClick={() => {
                  const harness = catalog.find((row) => row.id === catalogPick);
                  if (!harness) return;
                  setState((current) => addWorktreeTargetFromCatalog(current, harness));
                  setCatalogPick("");
                }}
              >
                {t("dialog.addTarget")}
              </Button>
            </div>
          ) : null}
          {catalogOptions.length === 0 ? <p className={css.hint}>{t("catalog.empty")}</p> : null}
          {validationText ? <p className={css.error}>{validationText}</p> : null}
        </>
      ) : null}

      {state.preview !== undefined && (state.phase === "preview" || state.phase === "launching") ? (
        <section className={css.previewPanel} aria-live="polite">
          <div className={css.metaRow}>
            <span className={css.metaLabel}>{t("preview.parent")}</span>
            <span className={css.metaValue} title={state.preview.cwd}>
              {state.preview.cwd}
            </span>
          </div>
          <div className={css.metaRow}>
            <span className={css.metaLabel}>{t("preview.base")}</span>
            <span className={css.metaValue} title={state.preview.base}>
              {shortenWorktreeSha(state.preview.base)}
            </span>
          </div>
          {state.preview.execution === "unattended-full-access" ? (
            <p className={css.warning} role="note">
              {t("preview.execution")}
            </p>
          ) : null}
          {state.preview.dirty ? <p className={css.warning}>{t("preview.dirty")}</p> : null}
          {state.preview.targets.map((row) => {
            const owner = state.targets.find((target) => target.id === row.id);
            return (
              <div key={row.id} className={css.previewTarget}>
                <strong className={css.owner}>{owner?.label ?? row.id}</strong>
                {owner && (
                  <>
                    <div className={css.metaRow}>
                      <span className={css.metaLabel}>{t("target.task")}</span>
                      <span className={css.taskSummary}>{owner.task}</span>
                    </div>
                    {owner.files.length > 0 && (
                      <div className={css.metaRow}>
                        <span className={css.metaLabel}>{t("target.files")}</span>
                        <span className={css.metaValue}>{owner.files.join(", ")}</span>
                      </div>
                    )}
                  </>
                )}
                <div className={css.metaRow}>
                  <span className={css.metaLabel}>{t("target.branch")}</span>
                  <span className={css.metaValue}>{row.branch}</span>
                </div>
                <div className={css.metaRow}>
                  <span className={css.metaLabel}>{t("preview.path")}</span>
                  <span className={css.metaValue} title={row.path}>
                    {row.path}
                  </span>
                </div>
                {row.issues.length > 0 ? (
                  <div className={css.issues}>
                    {row.issues.map((issue) => (
                      <span key={issue} className={css.issue}>
                        {issueLabel(t, issue)}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
          {previewHasBlockingIssues(state.preview, state.completedIds) ? (
            <p className={css.error}>{t("preview.blocking")}</p>
          ) : null}
        </section>
      ) : null}

      {state.launchRows.length > 0 ? (
        <section className={css.resultPanel} aria-live="polite">
          {state.launchRows.map((row) => {
            const owner = state.targets.find((target) => target.id === row.id);
            return (
              <div key={row.id} className={css.resultRow}>
                <strong className={css.owner}>{owner?.label ?? row.id}</strong>
                <span
                  className={`${css.status} ${
                    row.status === "started"
                      ? css.statusStarted
                      : row.status === "unknown"
                        ? css.statusUnknown
                        : css.statusFailed
                  }`}
                >
                  {row.status === "started"
                    ? t("result.started")
                    : row.status === "unknown"
                      ? t("result.unknown")
                      : t("result.failed")}
                </span>
                {(!row.retained || row.status === "started") && row.path && (
                  <div className={css.metaRow}>
                    <span className={css.metaLabel}>{t("result.path")}</span>
                    <span className={css.metaValue} title={row.path}>
                      {row.path}
                    </span>
                  </div>
                )}
                {row.retained && row.status !== "started" ? (
                  <p className={css.hint}>{t("result.retained", { path: row.path })}</p>
                ) : null}
                {row.message ? <p className={css.error}>{row.message}</p> : null}
                {row.threadId !== undefined ? (
                  <button
                    type="button"
                    className={css.linkButton}
                    onClick={() => onOpenThread(row.threadId!)}
                  >
                    {t("result.openThread")}
                  </button>
                ) : null}
              </div>
            );
          })}
        </section>
      ) : null}

      {blockText ? (
        <section className={css.blockPanel} role="alert">
          <p className={css.error}>{blockText}</p>
        </section>
      ) : null}
    </Modal>
  );
}

interface TargetEditorProps {
  readonly target: WorktreeDraftTarget;
  readonly disabled: boolean;
  readonly overlap: boolean;
  readonly completed: boolean;
  readonly onChange: (patch: Partial<Omit<WorktreeDraftTarget, "id" | "harnessId">>) => void;
  readonly onRemove: () => void;
  readonly t: T;
  readonly ime: ReturnType<typeof useImeGuard>;
}

function TargetEditor({
  target,
  disabled,
  overlap,
  completed,
  onChange,
  onRemove,
  t,
  ime,
}: TargetEditorProps): ReactNode {
  const taskId = useId();
  const branchId = useId();
  const filesId = useId();
  return (
    <article className={css.card}>
      <div className={css.cardHeader}>
        <span className={css.owner} title={target.harnessId}>
          {t("target.owner")}: {target.label}
        </span>
        {!completed ? (
          <Button type="button" variant="ghost" disabled={disabled} onClick={onRemove}>
            {t("dialog.removeTarget")}
          </Button>
        ) : null}
      </div>
      <div className={css.field}>
        <label className={css.label} htmlFor={taskId}>
          {t("target.task")}
        </label>
        <textarea
          id={taskId}
          className={css.textarea}
          value={target.task}
          disabled={disabled}
          placeholder={t("target.taskPlaceholder")}
          onChange={(event) => onChange({ task: event.target.value })}
          onCompositionStart={() => ime.onCompositionStart()}
          onCompositionEnd={() => ime.onCompositionEnd()}
          onBlur={() => ime.onBlur()}
          onKeyDown={(event) => {
            if (ime.isComposing(event)) event.stopPropagation();
          }}
        />
      </div>
      <div className={css.field}>
        <label className={css.label} htmlFor={branchId}>
          {t("target.branch")}
        </label>
        <input
          id={branchId}
          className={css.input}
          value={target.branch}
          disabled={disabled}
          onChange={(event) => onChange({ branch: event.target.value })}
        />
      </div>
      <div className={`${css.field} ${overlap ? css.overlap : ""}`}>
        <label className={css.label} htmlFor={filesId}>
          {t("target.files")}
        </label>
        <p className={css.fieldHint}>{t("target.filesHint")}</p>
        <textarea
          id={filesId}
          className={css.textarea}
          defaultValue={formatWorktreeFileClaims(target.files)}
          disabled={disabled}
          placeholder={t("target.filesPlaceholder")}
          onChange={(event) => onChange({ files: parseWorktreeFileClaims(event.target.value) })}
        />
      </div>
    </article>
  );
}

/** Prefill dialog targets from current composer draft text + optional catalog fallback. */
export function prefillWorktreeTargetsFromDraft(
  draftText: string,
  references: readonly { readonly ref: string; readonly label?: string }[],
  catalog: readonly WorktreeCatalogHarness[],
): WorktreeDraftTarget[] {
  const mentions = extractLocalHarnessMentionsFromDraft(draftText, references);
  const shared = sharedTaskFromDraftText(draftText);
  const fromDraft = buildWorktreeDraftTargets(mentions, shared);
  if (fromDraft.length > 0) return fromDraft;
  return buildWorktreeDraftTargets(
    catalog.slice(0, 2).map((row) => ({ harnessId: row.id, label: row.name })),
    shared,
  );
}
