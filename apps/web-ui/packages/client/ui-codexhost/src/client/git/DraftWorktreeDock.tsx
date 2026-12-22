/** Codex Desktop-aligned Local / Worktree bottom bar for blank single-chat drafts. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { UseProjection, UseSessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  MenuSurface,
  Tooltip,
  useBackDismiss,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  DraftWorktreeSelection,
  WebGitBranchesResult,
  WorktreeInspectResult,
} from "@codexhost/shared-contracts";
import { gitApi, isAbortError } from "./git-api.ts";
import { isValidNewBranchName } from "./GitBranchMenu.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  ClearIcon,
  FolderIcon,
  GitBranchIcon,
  SearchIcon,
} from "./git-workbench-icons.tsx";
import {
  draftWorktreeApi,
  resolveWorktreeAvailability,
  type DraftWorktreeApi,
} from "./draft-worktree-api.ts";
import css from "./DraftWorktreeDock.module.css";

const POPOVER_EXIT_MS = 140;
const POPOVER_VIEWPORT_MARGIN = 12;
const BASE_POPOVER_ESTIMATED_HEIGHT = 326;
const BRANCH_POPOVER_ESTIMATED_HEIGHT = 152;

/**
 * Default worktree popovers open downward below the Hero dock so they do not cover the Hero title
 * or composer input; flip upward only when viewport space below is insufficient and top space is larger.
 */
export function shouldFlipWorktreePopoverUp(
  rect: { readonly top: number; readonly bottom: number },
  viewportHeight: number,
  estimatedHeight: number,
): boolean {
  const spaceBelow = viewportHeight - rect.bottom - POPOVER_VIEWPORT_MARGIN;
  const spaceAbove = rect.top - POPOVER_VIEWPORT_MARGIN;
  return spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
}

export interface DraftWorktreeDockInjected {
  readonly worktreeApi?: DraftWorktreeApi;
}

type DraftWorktreeDockProps = PropsLocale<"codexhostGit"> &
  DraftWorktreeDockInjected & {
    readonly sessionId: SessionId;
    readonly useSessions: UseSessions;
    readonly useProjection: UseProjection;
    readonly setSubmitHold?: (token: string, held: boolean) => void;
  };

export function DraftWorktreeDock({
  sessionId,
  useSessions,
  useProjection,
  setSubmitHold,
  t,
  worktreeApi = draftWorktreeApi,
}: DraftWorktreeDockProps): ReactNode {
  const sessionSummary = useSessions((s) => s.byId[sessionId]);
  const projected = useProjection("draftWorktree");
  const cwd = sessionSummary?.cwd;
  const isBlank = sessionSummary?.blank === true;
  const isRemote = sessionSummary?.projectionValues?.remoteHost !== undefined;

  const [optimistic, setOptimistic] = useState<DraftWorktreeSelection | undefined>(undefined);
  const [inspection, setInspection] = useState<WorktreeInspectResult | undefined>(undefined);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [branches, setBranches] = useState<WebGitBranchesResult | undefined>(undefined);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | undefined>(undefined);

  const [baseOpen, setBaseOpen] = useState(false);
  const [baseFlipUp, setBaseFlipUp] = useState(false);
  const [baseQuery, setBaseQuery] = useState("");
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchFlipUp, setBranchFlipUp] = useState(false);
  const [branchInput, setBranchInput] = useState("");

  const baseContainerRef = useRef<HTMLDivElement | null>(null);
  const basePopoverRef = useRef<HTMLDivElement | null>(null);
  const baseSearchRef = useRef<HTMLInputElement | null>(null);
  const branchContainerRef = useRef<HTMLDivElement | null>(null);
  const branchPopoverRef = useRef<HTMLDivElement | null>(null);
  const branchInputRef = useRef<HTMLInputElement | null>(null);

  const basePresence = usePresenceExit(baseOpen, POPOVER_EXIT_MS);
  const branchPresence = usePresenceExit(branchOpen, POPOVER_EXIT_MS);

  useBackDismiss(basePopoverRef, baseOpen, () => setBaseOpen(false));
  useBackDismiss(branchPopoverRef, branchOpen, () => setBranchOpen(false));

  const selection: DraftWorktreeSelection = optimistic ?? projected ?? { mode: "local" };
  const mode = selection.mode;

  // Reset local transient state whenever the active draft session or workspace folder changes.
  useEffect(() => {
    setOptimistic(undefined);
    setInspection(undefined);
    setBranches(undefined);
    setErrorText(undefined);
    setBaseOpen(false);
    setBranchOpen(false);
    setBaseQuery("");
    setBranchInput("");
  }, [sessionId, cwd]);

  // Reconcile optimistic override once projection matches or updates.
  useEffect(() => {
    if (projected) setOptimistic(undefined);
  }, [projected]);

  const loadInspection = useCallback(
    async (signal?: AbortSignal): Promise<WorktreeInspectResult | undefined> => {
      if (!cwd) return undefined;
      setInspectLoading(true);
      try {
        const result = await worktreeApi.inspect({ sessionId }, { signal });
        if (!signal?.aborted) {
          setInspection(result);
        }
        return result;
      } catch (error) {
        if (!isAbortError(error) && !signal?.aborted) {
          setErrorText(error instanceof Error ? error.message : String(error));
        }
        return undefined;
      } finally {
        if (!signal?.aborted) setInspectLoading(false);
      }
    },
    [cwd, sessionId, worktreeApi],
  );

  // Inspect lazily once the user enters Worktree mode (never adds overhead on default Local).
  useEffect(() => {
    if (mode !== "worktree" || !isBlank || !cwd || isRemote || inspection !== undefined) return;
    const controller = new AbortController();
    void loadInspection(controller.signal);
    return () => controller.abort();
  }, [mode, isBlank, cwd, isRemote, inspection, loadInspection]);

  const loadBranches = useCallback(async () => {
    setBranchesLoading(true);
    try {
      const result = await gitApi.branches({ sessionId });
      setBranches(result);
    } catch {
      // Branch listing can fail on unborn or non-Git repos; leave empty cleanly.
    } finally {
      setBranchesLoading(false);
    }
  }, [sessionId]);

  useLayoutEffect(() => {
    if (!baseOpen) return;
    const updateDirection = (): void => {
      const rect = baseContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setBaseFlipUp(
        shouldFlipWorktreePopoverUp(rect, window.innerHeight, BASE_POPOVER_ESTIMATED_HEIGHT),
      );
    };
    updateDirection();
    window.addEventListener("resize", updateDirection);
    return () => window.removeEventListener("resize", updateDirection);
  }, [baseOpen]);

  useLayoutEffect(() => {
    if (!branchOpen) return;
    const updateDirection = (): void => {
      const rect = branchContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setBranchFlipUp(
        shouldFlipWorktreePopoverUp(rect, window.innerHeight, BRANCH_POPOVER_ESTIMATED_HEIGHT),
      );
    };
    updateDirection();
    window.addEventListener("resize", updateDirection);
    return () => window.removeEventListener("resize", updateDirection);
  }, [branchOpen]);

  useEffect(() => {
    if (!baseOpen) return;
    void loadBranches();
    const timer = window.setTimeout(() => {
      baseSearchRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [baseOpen, loadBranches]);

  useEffect(() => {
    if (!branchOpen) return;
    setBranchInput(selection.branch ?? "");
    const timer = window.setTimeout(() => {
      branchInputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [branchOpen, selection.branch]);

  useEffect(() => {
    if (!baseOpen && !branchOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (baseOpen && !baseContainerRef.current?.contains(target)) setBaseOpen(false);
      if (branchOpen && !branchContainerRef.current?.contains(target)) setBranchOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setBaseOpen(false);
      setBranchOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [baseOpen, branchOpen]);

  // Hold composer submission while Worktree inspection or selection persistence is in flight.
  useEffect(() => {
    setSubmitHold?.("draft-worktree", busy);
    return () => {
      setSubmitHold?.("draft-worktree", false);
    };
  }, [setSubmitHold, busy]);

  const applySelection = useCallback(
    async (next: DraftWorktreeSelection): Promise<void> => {
      setErrorText(undefined);
      setOptimistic(next);
      setBusy(true);
      try {
        const res = await worktreeApi.set({
          sessionId,
          mode: next.mode,
          base: next.mode === "worktree" ? (next.base ?? null) : null,
          branch: next.mode === "worktree" ? (next.branch ?? null) : null,
        });
        setOptimistic(res.draftWorktree);
      } catch (error) {
        setOptimistic(undefined);
        setErrorText(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [sessionId, worktreeApi],
  );

  const handleModeChange = useCallback(
    async (nextMode: "local" | "worktree"): Promise<void> => {
      if (busy || nextMode === mode) return;
      if (nextMode === "local") {
        setBaseOpen(false);
        setBranchOpen(false);
        await applySelection({ mode: "local" });
        return;
      }
      setErrorText(undefined);
      setBusy(true);
      try {
        const result = inspection ?? (await loadInspection());
        if (!result) return;
        const availability = resolveWorktreeAvailability(result);
        if (availability.kind === "unavailable-protected") {
          setErrorText(t("worktree.unavailableProtected"));
          return;
        }
        await applySelection({
          mode: "worktree",
          ...(selection.base ? { base: selection.base } : {}),
          ...(selection.branch ? { branch: selection.branch } : {}),
        });
      } finally {
        setBusy(false);
      }
    },
    [busy, mode, inspection, loadInspection, t, applySelection, selection.base, selection.branch],
  );

  const handleSelectBase = useCallback(
    async (base: string | undefined): Promise<void> => {
      setBaseOpen(false);
      setBaseQuery("");
      await applySelection({
        mode: "worktree",
        ...(base ? { base } : {}),
        ...(selection.branch ? { branch: selection.branch } : {}),
      });
    },
    [applySelection, selection.branch],
  );

  const trimmedBranchInput = branchInput.trim();
  const branchInputValid = trimmedBranchInput === "" || isValidNewBranchName(trimmedBranchInput);

  const handleSubmitBranch = useCallback(
    async (event: FormEvent): Promise<void> => {
      event.preventDefault();
      if (!branchInputValid) return;
      setBranchOpen(false);
      await applySelection({
        mode: "worktree",
        ...(selection.base ? { base: selection.base } : {}),
        ...(trimmedBranchInput ? { branch: trimmedBranchInput } : {}),
      });
    },
    [branchInputValid, applySelection, selection.base, trimmedBranchInput],
  );

  const availability = resolveWorktreeAvailability(inspection);

  const normalizedQuery = baseQuery.trim().toLowerCase();
  const filteredLocal = useMemo(() => {
    const items = branches?.local ?? [];
    if (!normalizedQuery) return items;
    return items.filter((item) => item.name.toLowerCase().includes(normalizedQuery));
  }, [branches, normalizedQuery]);
  const filteredRemote = useMemo(() => {
    const items = branches?.remote ?? [];
    if (!normalizedQuery) return items;
    return items.filter((item) => item.name.toLowerCase().includes(normalizedQuery));
  }, [branches, normalizedQuery]);

  if (!isBlank || !cwd || isRemote) return null;

  const baseDisplayRef =
    selection.base ??
    inspection?.branch ??
    branches?.current ??
    (inspection?.headSha ? inspection.headSha : "HEAD");

  return (
    <div className={css.dock} data-draft-worktree-dock="">
      <div className={css.segmented} role="radiogroup" aria-label={t("worktree.modeGroupAria")}>
        <button
          type="button"
          role="radio"
          aria-checked={mode === "local"}
          className={
            mode === "local" ? `${css.modeButton} ${css.modeButtonActive}` : css.modeButton
          }
          data-worktree-mode="local"
          disabled={busy}
          onClick={() => void handleModeChange("local")}
        >
          <FolderIcon size={12} />
          <span>{t("worktree.modeLocal")}</span>
        </button>
        <Tooltip
          portal
          side="top"
          label={t("worktree.unavailableProtected")}
          disabled={availability.kind !== "unavailable-protected"}
        >
          <button
            type="button"
            role="radio"
            aria-checked={mode === "worktree"}
            className={
              mode === "worktree" ? `${css.modeButton} ${css.modeButtonActive}` : css.modeButton
            }
            data-worktree-mode="worktree"
            disabled={busy || availability.kind === "unavailable-protected"}
            onClick={() => void handleModeChange("worktree")}
          >
            <GitBranchIcon size={12} />
            <span>{t("worktree.modeWorktree")}</span>
          </button>
        </Tooltip>
      </div>

      {mode === "worktree" && availability.kind === "git-with-commits" && (
        <div ref={baseContainerRef} className={css.controlWrap}>
          <Tooltip portal side="top" label={t("worktree.baseButtonTitle")}>
            <button
              type="button"
              className={baseOpen ? `${css.pillButton} ${css.pillButtonOpen}` : css.pillButton}
              aria-haspopup="dialog"
              aria-expanded={baseOpen}
              data-worktree-base-trigger=""
              disabled={busy || inspectLoading}
              onClick={() => {
                setBranchOpen(false);
                setBaseOpen((prev) => !prev);
              }}
            >
              <GitBranchIcon size={12} />
              <span className={css.pillLabel}>
                {t("worktree.baseFrom", { ref: baseDisplayRef })}
              </span>
              <ChevronDownIcon size={12} className={css.chevron} />
            </button>
          </Tooltip>

          {basePresence.mounted && (
            <MenuSurface
              ref={basePopoverRef}
              compact
              material="translucent"
              animateSide={baseFlipUp ? "top" : "bottom"}
              animateAlign="start"
              leaving={basePresence.leaving}
              className={baseFlipUp ? `${css.popover} ${css.popoverAbove}` : css.popover}
              role="dialog"
              aria-hidden={basePresence.leaving || undefined}
              inert={basePresence.leaving || undefined}
              aria-label={t("worktree.baseButtonTitle")}
            >
              <div className={css.searchRow}>
                <div className={css.searchInputWrap}>
                  <SearchIcon size={13} className={css.searchIcon} />
                  <input
                    ref={baseSearchRef}
                    type="text"
                    className={css.searchInput}
                    disabled={basePresence.leaving}
                    value={baseQuery}
                    onChange={(event) => setBaseQuery(event.target.value)}
                    placeholder={t("worktree.baseSearchPlaceholder")}
                    aria-label={t("worktree.baseSearchPlaceholder")}
                  />
                  {baseQuery && (
                    <button
                      type="button"
                      className={css.searchClear}
                      aria-label={t("filter.clear")}
                      onClick={() => setBaseQuery("")}
                    >
                      <ClearIcon size={12} />
                    </button>
                  )}
                </div>
              </div>

              <div className={css.branchList}>
                {!normalizedQuery && (
                  <button
                    type="button"
                    className={
                      selection.base === undefined
                        ? `${css.branchItem} ${css.branchItemActive}`
                        : css.branchItem
                    }
                    onClick={() => void handleSelectBase(undefined)}
                  >
                    <span className={css.branchItemCheck} aria-hidden="true">
                      {selection.base === undefined ? <CheckIcon size={12} /> : null}
                    </span>
                    <span className={css.branchItemName}>{t("worktree.baseCurrentHead")}</span>
                  </button>
                )}

                {branchesLoading && !branches && (
                  <div className={css.emptyText}>{t("branch.loading")}</div>
                )}

                {filteredLocal.length > 0 && (
                  <>
                    <div className={css.sectionHeader}>{t("branch.local")}</div>
                    {filteredLocal.map((branch) => {
                      const active = selection.base === branch.name;
                      return (
                        <button
                          key={branch.name}
                          type="button"
                          className={
                            active ? `${css.branchItem} ${css.branchItemActive}` : css.branchItem
                          }
                          onClick={() => void handleSelectBase(branch.name)}
                        >
                          <span className={css.branchItemCheck} aria-hidden="true">
                            {active ? <CheckIcon size={12} /> : null}
                          </span>
                          <span className={css.branchItemName}>{branch.name}</span>
                        </button>
                      );
                    })}
                  </>
                )}

                {filteredRemote.length > 0 && (
                  <>
                    <div className={css.sectionHeader}>{t("branch.remote")}</div>
                    {filteredRemote.map((branch) => {
                      const active = selection.base === branch.name;
                      return (
                        <button
                          key={`remote:${branch.name}`}
                          type="button"
                          className={
                            active ? `${css.branchItem} ${css.branchItemActive}` : css.branchItem
                          }
                          onClick={() => void handleSelectBase(branch.name)}
                        >
                          <span className={css.branchItemCheck} aria-hidden="true">
                            {active ? <CheckIcon size={12} /> : null}
                          </span>
                          <span className={css.branchItemName}>{branch.name}</span>
                        </button>
                      );
                    })}
                  </>
                )}

                {!branchesLoading &&
                  filteredLocal.length === 0 &&
                  filteredRemote.length === 0 &&
                  normalizedQuery !== "" && (
                    <div className={css.emptyText}>{t("worktree.baseEmpty")}</div>
                  )}
              </div>
            </MenuSurface>
          )}
        </div>
      )}

      {mode === "worktree" && availability.kind !== "unavailable-protected" && (
        <div ref={branchContainerRef} className={css.controlWrap}>
          <Tooltip portal side="top" label={t("worktree.branchTitle")}>
            <button
              type="button"
              className={branchOpen ? `${css.pillButton} ${css.pillButtonOpen}` : css.pillButton}
              aria-haspopup="dialog"
              aria-expanded={branchOpen}
              data-worktree-branch-trigger=""
              disabled={busy}
              onClick={() => {
                setBaseOpen(false);
                setBranchOpen((prev) => !prev);
              }}
            >
              <span className={css.pillLabel}>{selection.branch ?? t("worktree.branchAuto")}</span>
              <ChevronDownIcon size={12} className={css.chevron} />
            </button>
          </Tooltip>

          {branchPresence.mounted && (
            <MenuSurface
              ref={branchPopoverRef}
              compact
              material="translucent"
              animateSide={branchFlipUp ? "top" : "bottom"}
              animateAlign="start"
              leaving={branchPresence.leaving}
              className={branchFlipUp ? `${css.popover} ${css.popoverAbove}` : css.popover}
              role="dialog"
              aria-hidden={branchPresence.leaving || undefined}
              inert={branchPresence.leaving || undefined}
              aria-label={t("worktree.branchTitle")}
            >
              <form className={css.branchForm} onSubmit={(event) => void handleSubmitBranch(event)}>
                <span className={css.branchFormTitle}>{t("worktree.branchTitle")}</span>
                <input
                  ref={branchInputRef}
                  type="text"
                  className={css.branchInput}
                  disabled={branchPresence.leaving}
                  value={branchInput}
                  onChange={(event) => setBranchInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      (event.nativeEvent.isComposing || event.keyCode === 229)
                    ) {
                      event.preventDefault();
                    }
                  }}
                  placeholder={t("worktree.branchPlaceholder")}
                  aria-label={t("worktree.branchPlaceholder")}
                />
                {!branchInputValid && (
                  <span className={css.branchFormError}>{t("worktree.branchInvalid")}</span>
                )}
                <div className={css.branchFormActions}>
                  {selection.branch !== undefined && (
                    <button
                      type="button"
                      className={css.secondaryBtn}
                      onClick={() => {
                        setBranchInput("");
                        setBranchOpen(false);
                        void applySelection({
                          mode: "worktree",
                          ...(selection.base ? { base: selection.base } : {}),
                        });
                      }}
                    >
                      {t("worktree.branchClear")}
                    </button>
                  )}
                  <button
                    type="submit"
                    className={css.primaryBtn}
                    disabled={!branchInputValid || busy}
                  >
                    {t("worktree.branchApply")}
                  </button>
                </div>
              </form>
            </MenuSurface>
          )}
        </div>
      )}

      {mode === "worktree" && availability.kind === "non-git-auto-init" && (
        <span className={css.hint} data-worktree-hint="auto-init">
          {t("worktree.hintAutoInit")}
        </span>
      )}

      {mode === "worktree" && availability.kind === "git-empty-auto-init" && (
        <span className={css.hint} data-worktree-hint="empty-repo">
          {t("worktree.hintEmptyRepo")}
        </span>
      )}

      {errorText && (
        <span className={css.errorNote} role="status">
          {errorText}
        </span>
      )}
    </div>
  );
}
