/**
 * Bottom fixed JetBrains-style Commit area:
 * - Amend checkbox, recent commit message history menu (localStorage, last 10), AI draft button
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
import css from "./GitCommitBox.module.css";

const HISTORY_STORAGE_KEY = "codexhost.git.commitMessageHistory";
const MAX_HISTORY_ITEMS = 10;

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
  readonly t: TranslateNS<"codexhostGit">;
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
  t,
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

  useEffect(() => {
    const tracker = observeComposition(document);
    compositionRef.current = tracker;
    return () => {
      tracker.dispose();
      if (compositionRef.current === tracker) compositionRef.current = null;
    };
  }, []);

  const isBusy = busyAction !== undefined;
  const canCommitNow = canWrite && !isBusy && (checkedCount > 0 || amend);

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
        setMessage(chosen);
        setValidationError(undefined);
        textareaRef.current?.focus();
      }
      setHistoryOpen(false);
    },
    [history],
  );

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
            onChange={(next) => {
              setAmend(next);
              setValidationError(undefined);
            }}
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
