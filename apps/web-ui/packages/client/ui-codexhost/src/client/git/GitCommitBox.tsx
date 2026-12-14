/**
 * Bottom fixed JetBrains-style Commit area:
 * - Amend checkbox with auto-fill of latest commit message (and clean auto-clear on uncheck)
 * - Subject 50-char soft ruler (visible while typing) + one-click blank-line fix when line 2 is non-empty
 * - Recent commit message history menu (localStorage, last 10) + AI draft button
 * - Multi-line commit textarea with CJK IME guard, Cmd/Ctrl+Enter submit, >=16px font on mobile
 * - Primary "Commit" + secondary "Commit & Push..." buttons
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import {
  Checkbox,
  Menu,
  Tooltip,
  observeComposition,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { ClockHistoryIcon, SparkleIcon } from "./git-workbench-icons.tsx";
import type { GitBusyAction } from "./git-store.ts";
import type { GitCommitNode } from "./git-workbench-types.ts";
import css from "./GitCommitBox.module.css";

const HISTORY_STORAGE_KEY = "codexhost.git.commitMessageHistory";
const MAX_HISTORY_ITEMS = 10;
export const SUBJECT_RECOMMENDED_LIMIT = 50;

export interface CommitMessageAnalysis {
  readonly subjectLength: number;
  readonly isOverSubjectLimit: boolean;
  readonly needsBlankSecondLine: boolean;
}

export function formatCommitMessage(
  commit: Pick<GitCommitNode, "subject" | "body"> | undefined,
): string {
  if (!commit) return "";
  const subject = commit.subject.trimEnd();
  const body = commit.body?.trim();
  return body ? `${subject}\n\n${body}` : subject;
}

export function analyzeCommitMessage(message: string): CommitMessageAnalysis {
  const lines = message.split(/\r?\n/);
  const subject = lines[0] ?? "";
  const subjectLength = subject.length;
  const needsBlankSecondLine = lines.length >= 2 && (lines[1] ?? "").trim().length > 0;
  return {
    subjectLength,
    isOverSubjectLimit: subjectLength > SUBJECT_RECOMMENDED_LIMIT,
    needsBlankSecondLine,
  };
}

export function insertBlankLineAfterSubject(message: string): string {
  const lines = message.split(/\r?\n/);
  if (lines.length < 2 || (lines[1] ?? "").trim().length === 0) {
    return message;
  }
  return [lines[0], "", ...lines.slice(1)].join("\n");
}

function loadCommitHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, MAX_HISTORY_ITEMS);
  } catch {
    return [];
  }
}

function saveCommitHistory(message: string, prev: readonly string[]): string[] {
  const trimmed = message.trim();
  if (!trimmed) return [...prev];
  const next = [trimmed, ...prev.filter((item) => item !== trimmed)].slice(0, MAX_HISTORY_ITEMS);
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore private-mode / quota storage failures.
  }
  return next;
}

export interface GitCommitBoxProps {
  readonly canWrite: boolean;
  readonly checkedCount: number;
  readonly busyAction: GitBusyAction | undefined;
  readonly repoRoot?: string;
  readonly repoLabel?: string;
  readonly latestCommit?: GitCommitNode;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onRequestLatestCommit?: (repoRoot?: string) => Promise<GitCommitNode | undefined>;
  readonly onCommit: (
    message: string,
    options?: { readonly amend?: boolean; readonly push?: boolean; readonly repoRoot?: string },
  ) => Promise<boolean>;
  readonly onDraftWithAi: () => void;
}

export function GitCommitBox({
  canWrite,
  checkedCount,
  busyAction,
  repoRoot,
  repoLabel,
  latestCommit,
  t,
  onRequestLatestCommit,
  onCommit,
  onDraftWithAi,
}: GitCommitBoxProps): ReactNode {
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [validationError, setValidationError] = useState<string | undefined>(undefined);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<readonly string[]>(() => loadCommitHistory());

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const autoFilledRef = useRef<string | null>(null);
  const amendRequestSeqRef = useRef(0);
  const latestMessageRef = useRef(message);
  latestMessageRef.current = message;
  const amendRef = useRef(amend);
  amendRef.current = amend;

  useEffect(() => {
    const tracker = observeComposition(document);
    compositionRef.current = tracker;
    return () => {
      tracker.dispose();
      if (compositionRef.current === tracker) compositionRef.current = null;
    };
  }, []);

  // Reset Amend auto-fill marker when switching active repository.
  useEffect(() => {
    autoFilledRef.current = null;
    amendRequestSeqRef.current += 1;
  }, [repoRoot]);

  const isBusy = busyAction !== undefined;
  const canCommitNow = canWrite && !isBusy && (checkedCount > 0 || amend);
  const analysis = useMemo(() => analyzeCommitMessage(message), [message]);

  const handleAmendChange = useCallback(
    (next: boolean) => {
      setAmend(next);
      setValidationError(undefined);
      const reqSeq = ++amendRequestSeqRef.current;

      if (!next) {
        if (autoFilledRef.current !== null && latestMessageRef.current === autoFilledRef.current) {
          setMessage("");
        }
        autoFilledRef.current = null;
        return;
      }

      const currentMsg = latestMessageRef.current;
      const canAutoFill =
        currentMsg.trim().length === 0 ||
        (autoFilledRef.current !== null && currentMsg === autoFilledRef.current);
      if (!canAutoFill) return;

      const applyCommit = (commit: GitCommitNode | undefined): void => {
        if (!commit || !amendRef.current || amendRequestSeqRef.current !== reqSeq) return;
        const stillEligible =
          latestMessageRef.current.trim().length === 0 ||
          (autoFilledRef.current !== null && latestMessageRef.current === autoFilledRef.current);
        if (!stillEligible) return;
        const formatted = formatCommitMessage(commit);
        if (!formatted) return;
        autoFilledRef.current = formatted;
        setMessage(formatted);
      };

      if (latestCommit) {
        applyCommit(latestCommit);
      } else if (onRequestLatestCommit) {
        void onRequestLatestCommit(repoRoot).then((fetched) => {
          applyCommit(fetched);
        });
      }
    },
    [latestCommit, onRequestLatestCommit, repoRoot],
  );

  const submitCommit = useCallback(
    async (push: boolean): Promise<void> => {
      if (!canWrite || isBusy) return;
      if (checkedCount === 0 && !amend) {
        setValidationError(t("commit.nothingStaged"));
        return;
      }
      const trimmed = message.trim();
      if (!trimmed) {
        setValidationError(t("commit.emptyMessage"));
        textareaRef.current?.focus();
        return;
      }
      setValidationError(undefined);
      const ok = await onCommit(trimmed, {
        ...(amend ? { amend: true } : {}),
        ...(push ? { push: true } : {}),
        ...(repoRoot ? { repoRoot } : {}),
      });
      if (ok) {
        setHistory((prev) => saveCommitHistory(trimmed, prev));
        setMessage("");
        setAmend(false);
        autoFilledRef.current = null;
      }
    },
    [amend, canWrite, checkedCount, isBusy, message, onCommit, repoRoot, t],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || compositionRef.current?.guards(event.nativeEvent)) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitCommit(event.shiftKey);
    }
  };

  const historyMenuItems = useMemo<MenuEntry[]>(() => {
    if (history.length === 0) {
      return [{ id: "__empty__", label: t("commit.historyEmpty"), disabled: true }];
    }
    return history.map((item, idx) => {
      const firstLine = item.split("\n")[0] ?? item;
      const truncated = firstLine.length > 56 ? `${firstLine.slice(0, 55)}…` : firstLine;
      return {
        id: String(idx),
        label: truncated,
      };
    });
  }, [history, t]);

  const handleSelectHistory = useCallback(
    (id: string) => {
      const idx = Number.parseInt(id, 10);
      const chosen = history[idx];
      if (chosen) {
        autoFilledRef.current = null;
        setMessage(chosen);
        setValidationError(undefined);
        textareaRef.current?.focus();
      }
      setHistoryOpen(false);
    },
    [history],
  );

  const handleInsertBlankLine = useCallback(() => {
    setMessage((prev) => insertBlankLineAfterSubject(prev));
    textareaRef.current?.focus();
  }, []);

  return (
    <div className={css.root}>
      <div className={css.topBar}>
        <div className={css.topLeft}>
          <Checkbox
            checked={amend}
            disabled={!canWrite || isBusy}
            label={t("commit.amend")}
            title={t("commit.amendHint")}
            className={css.amendCheckbox}
            onChange={handleAmendChange}
          />

          <Menu
            open={historyOpen}
            onClose={() => setHistoryOpen(false)}
            items={historyMenuItems}
            onSelect={handleSelectHistory}
            side="top"
            align="start"
            portal
            anchor={
              <Tooltip label={t("commit.history")} side="top" portal>
                <button
                  type="button"
                  className={css.iconBtn}
                  disabled={!canWrite}
                  aria-label={t("commit.history")}
                  aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen((prev) => !prev)}
                >
                  <ClockHistoryIcon size={14} />
                </button>
              </Tooltip>
            }
          />

          <Tooltip label={t("commit.draftWithAi")} side="top" portal>
            <button
              type="button"
              className={css.iconBtn}
              disabled={!canWrite}
              aria-label={t("commit.draftWithAi")}
              onClick={onDraftWithAi}
            >
              <SparkleIcon size={14} />
            </button>
          </Tooltip>
        </div>

        <div className={css.topRight}>
          {message.length > 0 && (
            <Tooltip
              label={t("commit.subjectLimitHint", { count: String(analysis.subjectLength) })}
              side="top"
              portal
            >
              <span
                className={
                  analysis.isOverSubjectLimit
                    ? `${css.subjectCounter} ${css.subjectCounterWarn}`
                    : css.subjectCounter
                }
              >
                {analysis.subjectLength}/{SUBJECT_RECOMMENDED_LIMIT}
              </span>
            </Tooltip>
          )}
          {repoLabel && (
            <span className={css.repoTag} title={repoLabel}>
              {repoLabel}
            </span>
          )}
          {checkedCount > 0 && (
            <span className={css.checkedCount}>
              {t("commit.checkedSummary", { count: String(checkedCount) })}
            </span>
          )}
        </div>
      </div>

      <textarea
        ref={textareaRef}
        className={css.textarea}
        value={message}
        disabled={!canWrite || isBusy}
        placeholder={t("commit.placeholder")}
        aria-label={t("commit.placeholder")}
        rows={3}
        onChange={(event) => {
          setMessage(event.target.value);
          if (validationError) setValidationError(undefined);
        }}
        onKeyDown={handleKeyDown}
      />

      {analysis.needsBlankSecondLine && (
        <div className={css.blankLineRow}>
          <span className={css.blankLineHint}>{t("commit.blankLineHint")}</span>
          <button type="button" className={css.blankLineBtn} onClick={handleInsertBlankLine}>
            {t("commit.insertBlankLine")}
          </button>
        </div>
      )}

      {validationError && (
        <div className={css.validationError} role="alert">
          {validationError}
        </div>
      )}

      <div className={css.actionsRow}>
        <Tooltip
          label={t("commit.nothingStaged")}
          disabled={canCommitNow || !canWrite || isBusy}
          side="top"
          portal
        >
          <button
            type="button"
            className={css.primaryBtn}
            disabled={!canCommitNow}
            onClick={() => void submitCommit(false)}
          >
            {busyAction === "commit" ? `${t("commit.button")}…` : t("commit.button")}
          </button>
        </Tooltip>

        <Tooltip
          label={t("commit.nothingStaged")}
          disabled={canCommitNow || !canWrite || isBusy}
          side="top"
          portal
        >
          <button
            type="button"
            className={css.secondaryBtn}
            disabled={!canCommitNow}
            onClick={() => void submitCommit(true)}
          >
            {busyAction === "commitAndPush"
              ? `${t("commit.commitAndPush")}…`
              : t("commit.commitAndPush")}
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
