/** Create Group Chat & Add Members glassmorphic modal with 3-in-1 member picker (Roles / Plain Harness / Existing Threads). */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  harnessThinkingOptionIdSchema,
  selectionKeyToRoleModel,
  type AgentRole,
  type GroupCreateMemberInput,
  type GroupRoom,
  type GroupUnmentionedPolicy,
  type RoleAccentColor,
  type RoleAvatar as RoleAvatarRef,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  Checkbox,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconWarningOutlineRegular,
  Modal,
  RoleBadgeGlyph,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import { groupsApi } from "./api.ts";
import { PLAIN_HARNESS_ACCENT, resolveAccentHex, RoleBezelAvatar } from "./GroupAvatarStack.tsx";
import css from "./GroupEditorModal.module.css";

type PickerTab = "roles" | "harnesses" | "existing";

interface DraftMember {
  readonly key: string;
  readonly kind: "role" | "harness" | "existing";
  readonly roleSlug?: string | undefined;
  readonly roleAvatar?: RoleAvatarRef | undefined;
  readonly roleAccent?: RoleAccentColor | undefined;
  readonly harnessId?: string | undefined;
  readonly harnessLabel?: string | undefined;
  readonly threadId?: string | undefined;
  readonly defaultName: string;
  readonly displayName: string;
  readonly note: string;
  readonly model?: string | undefined;
  readonly modelLabel?: string | undefined;
  readonly thinkingOptionId?: string | undefined;
  readonly thinkingLabel?: string | undefined;
  readonly worktree: boolean;
}

export interface GroupEditorModalProps {
  readonly open: boolean;
  readonly mode: "create" | "add-member";
  readonly existingRoom?: GroupRoom | undefined;
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly loadRoles: () => Promise<readonly AgentRole[]>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly searchSessions?:
    | ((
        query: string,
        signal: AbortSignal,
      ) => Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]>)
    | undefined;
  readonly loadSessionSummary?: ((sessionId: SessionId) => Promise<void>) | undefined;
  readonly loadMoreSessions?: (() => Promise<void>) | undefined;
  readonly onCreateRoom?:
    | ((input: {
        title?: string;
        defaultCwd?: string;
        unmentionedPolicy: GroupUnmentionedPolicy;
        allowAgentMentions: boolean;
        maxAgentHops: number;
        members: GroupCreateMemberInput[];
      }) => Promise<unknown>)
    | undefined;
  readonly onAddMembers?:
    | ((
        entries: ReadonlyArray<{ readonly key: string; readonly input: GroupCreateMemberInput }>,
        onMemberAdded: (key: string) => void,
      ) => Promise<unknown>)
    | undefined;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function defaultLocalCwd(workspaces: WorkspaceSnapshot, sessions: SessionListState): string {
  const localWorkspaces = workspaces.items.filter(
    (item) => !item.remote && !String(item.workspaceId).startsWith("web-remote:") && item.path,
  );
  const activeSessionId = Object.values(sessions.byId).find(
    (item) => (item.retainedBy.mainView ?? 0) > 0,
  )?.id;
  const activeWorkspace =
    activeSessionId === undefined
      ? undefined
      : localWorkspaces.find((item) => item.sessionIds.includes(activeSessionId));
  return activeWorkspace?.path ?? localWorkspaces[0]?.path ?? "";
}

function harnessDisplayName(catalog: ModelCatalog | null, harnessId: string): string {
  return (
    catalog?.groups.find((g) => g.id === harnessId)?.name ??
    catalog?.failures?.find((f) => f.id === harnessId)?.name ??
    catalog?.notInstalled?.find((n) => n.id === harnessId)?.name ??
    harnessId
  );
}

function resolveThinkingEfforts(group: ModelProviderGroup, chosenModel: string) {
  if (chosenModel.length > 0) {
    return group.models.find((m) => m.id === chosenModel)?.reasoning?.efforts ?? [];
  }
  return group.models.find((m) => (m.reasoning?.efforts.length ?? 0) > 0)?.reasoning?.efforts ?? [];
}

let draftSeq = 0;

export function GroupEditorModal({
  open,
  mode,
  existingRoom,
  rolesStore,
  loadRoles,
  harnessCatalog,
  workspacesList,
  sessionsList,
  searchSessions,
  loadSessionSummary,
  loadMoreSessions,
  onCreateRoom,
  onAddMembers,
  onClose,
  t,
}: GroupEditorModalProps): ReactNode {
  const roleState = useSyncExternalStore(
    (fn) => rolesStore.subscribe(fn),
    () => rolesStore.getSnapshot(),
  );
  const catalogState = useSyncExternalStore(
    (fn) => harnessCatalog.subscribe(fn),
    () => harnessCatalog.getSnapshot(),
  );
  const workspacesSnapshot = useSyncExternalStore(
    (fn) => workspacesList.subscribe(fn),
    () => workspacesList.getSnapshot(),
  );
  const sessionsSnapshot = useSyncExternalStore(
    (fn) => sessionsList.subscribe(fn),
    () => sessionsList.getSnapshot(),
  );

  const [title, setTitle] = useState("");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [isGitRepo, setIsGitRepo] = useState(false);
  const [tab, setTab] = useState<PickerTab>("roles");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<DraftMember[]>([]);
  const [harnessModels, setHarnessModels] = useState<Record<string, string>>({});
  const [harnessThinking, setHarnessThinking] = useState<Record<string, string>>({});
  const [collabOpen, setCollabOpen] = useState(false);
  const [unmentionedPolicy, setUnmentionedPolicy] = useState<GroupUnmentionedPolicy>("none");
  const [allowAgentMentions, setAllowAgentMentions] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [existingVisibleLimit, setExistingVisibleLimit] = useState(60);
  const [loadingMoreExisting, setLoadingMoreExisting] = useState(false);
  const [remoteHits, setRemoteHits] = useState<{
    readonly query: string;
    readonly loading: boolean;
    readonly items: readonly { readonly sessionId: SessionId; readonly snippet: string }[];
  }>({ query: "", loading: false, items: [] });
  const requestedSummaryIdsRef = useRef(new Set<string>());
  const userTouchedWorkspaceRef = useRef(false);

  const localWorkspaces = useMemo(
    () =>
      workspacesSnapshot.items.filter(
        (item) => !item.remote && !String(item.workspaceId).startsWith("web-remote:") && item.path,
      ),
    [workspacesSnapshot.items],
  );

  // Reset form each time modal opens or closes.
  useEffect(() => {
    if (!open) {
      setHarnessModels({});
      setHarnessThinking({});
      return;
    }
    void loadRoles().catch(() => undefined);
    setTitle("");
    setDefaultCwd(
      mode === "add-member" && existingRoom
        ? existingRoom.defaultCwd
        : defaultLocalCwd(workspacesSnapshot, sessionsSnapshot),
    );
    setTab(roleState.roles.length > 0 ? "roles" : "harnesses");
    setSearch("");
    setSelected([]);
    setHarnessModels({});
    setHarnessThinking({});
    setCollabOpen(false);
    setUnmentionedPolicy("none");
    setAllowAgentMentions(true);
    setSubmitting(false);
    setError(null);
    setExistingVisibleLimit(60);
    setLoadingMoreExisting(false);
    setRemoteHits({ query: "", loading: false, items: [] });
    requestedSummaryIdsRef.current.clear();
    userTouchedWorkspaceRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally reset only on open transition
  }, [open, mode, existingRoom?.roomId]);

  // Fill default workspace if workspaces load slightly after open (unless the user already chose one).
  useEffect(() => {
    if (!open || mode !== "create" || defaultCwd !== "" || userTouchedWorkspaceRef.current) return;
    const candidate = defaultLocalCwd(workspacesSnapshot, sessionsSnapshot);
    if (candidate !== "") setDefaultCwd(candidate);
  }, [open, mode, defaultCwd, workspacesSnapshot, sessionsSnapshot]);

  const effectiveCwd =
    (mode === "add-member" ? existingRoom?.defaultCwd : defaultCwd)?.trim() ?? "";

  useEffect(() => {
    if (!open || effectiveCwd === "") {
      setIsGitRepo(false);
      return;
    }
    let cancelled = false;
    setIsGitRepo(false);
    void groupsApi
      .inspectCwd({
        cwd: effectiveCwd,
        ...(mode === "add-member" && existingRoom ? { roomId: existingRoom.roomId } : {}),
      })
      .then((result) => {
        if (!cancelled) setIsGitRepo(result.isGitRepo);
      })
      .catch(() => {
        if (!cancelled) setIsGitRepo(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, effectiveCwd, mode, existingRoom?.roomId]);

  // Clear any previously toggled worktree flags when switching to a non-Git or projectless workspace.
  useEffect(() => {
    if (isGitRepo) return;
    setSelected((prev) =>
      prev.some((item) => item.worktree)
        ? prev.map((item) => (item.worktree ? { ...item, worktree: false } : item))
        : prev,
    );
  }, [isGitRepo]);

  const existingThreadIds = useMemo(() => {
    const set = new Set<string>();
    if (existingRoom) {
      for (const member of existingRoom.members) {
        if (member.status !== "removed") set.add(member.threadId);
      }
    }
    return set;
  }, [existingRoom]);

  const harnesses: readonly ModelProviderGroup[] = catalogState.value?.groups ?? [];
  const query = search.trim().toLowerCase();

  const filteredRoles = useMemo(
    () =>
      roleState.roles.filter((role) => {
        if (!query) return true;
        return (
          role.name.toLowerCase().includes(query) ||
          role.description.toLowerCase().includes(query) ||
          role.harnessId.toLowerCase().includes(query)
        );
      }),
    [roleState.roles, query],
  );

  const filteredHarnesses = useMemo(
    () =>
      harnesses.filter((group) => {
        if (!query) return true;
        return group.name.toLowerCase().includes(query) || group.id.toLowerCase().includes(query);
      }),
    [harnesses, query],
  );

  useEffect(() => {
    const trimmed = search.trim();
    if (!open || tab !== "existing" || trimmed.length === 0 || !searchSessions) {
      setRemoteHits({ query: "", loading: false, items: [] });
      return;
    }
    const normalized = trimmed.toLowerCase();
    const controller = new AbortController();
    setRemoteHits({ query: normalized, loading: true, items: [] });
    const timer = window.setTimeout(() => {
      searchSessions(trimmed, controller.signal)
        .then((items) => {
          if (controller.signal.aborted) return;
          setRemoteHits({ query: normalized, loading: false, items });
          if (loadSessionSummary) {
            const byId = sessionsList.getSnapshot().byId;
            for (const hit of items) {
              const sid = String(hit.sessionId);
              if (sid.startsWith("web-remote:")) continue;
              if (byId[hit.sessionId] !== undefined || requestedSummaryIdsRef.current.has(sid)) {
                continue;
              }
              requestedSummaryIdsRef.current.add(sid);
              void loadSessionSummary(hit.sessionId).catch(() => undefined);
            }
          }
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setRemoteHits({ query: normalized, loading: false, items: [] });
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, tab, search, searchSessions, loadSessionSummary, sessionsList]);

  const { existingThreads, hasMoreExisting, totalLocalExisting } = useMemo(() => {
    const workspaceNameBySession = new Map<string, string>();
    for (const ws of localWorkspaces) {
      const label = ws.title || workspaceTitleOf(ws.path ?? "") || ws.path || "";
      for (const sid of ws.sessionIds) workspaceNameBySession.set(sid, label);
    }
    const archived = new Set(workspacesSnapshot.archivedSessionIds);
    const activeHits = query.length > 0 && remoteHits.query === query ? remoteHits.items : [];
    const snippetById = new Map<string, string>();
    for (const hit of activeHits) {
      if (!snippetById.has(hit.sessionId) && hit.snippet.trim().length > 0) {
        snippetById.set(hit.sessionId, hit.snippet.trim());
      }
    }

    const toRow = (id: SessionId) => {
      const summary = sessionsSnapshot.byId[id];
      if (!summary || summary.blank || archived.has(id)) return null;
      if (summary.projectionValues?.remoteHost) return null;
      if (String(id).startsWith("web-remote:")) return null;
      const label = summary.displayTitle || String(id);
      const wsName =
        workspaceNameBySession.get(id) ?? (summary.cwd ? workspaceTitleOf(summary.cwd) : "");
      const harness = summary.projectionValues?.harnessIdentity;
      const roleSnap = summary.projectionValues?.roleSnapshot ?? undefined;
      return {
        id,
        title: label,
        workspaceLabel: wsName,
        harnessId: harness?.id ?? "codex",
        harnessLabel:
          harness?.name ?? harnessDisplayName(catalogState.value, harness?.id ?? "codex"),
        roleSnapshot: roleSnap,
        updatedAt: summary.updatedAt,
        snippet: snippetById.get(id),
      };
    };

    const localMatched = sessionsSnapshot.ids
      .flatMap((id) => {
        const row = toRow(id);
        if (!row) return [];
        if (
          query &&
          !row.title.toLowerCase().includes(query) &&
          !row.workspaceLabel.toLowerCase().includes(query) &&
          !row.harnessLabel.toLowerCase().includes(query) &&
          !(row.roleSnapshot?.name.toLowerCase().includes(query) ?? false)
        ) {
          return [];
        }
        return [row];
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (query.length === 0) {
      return {
        existingThreads: localMatched.slice(0, existingVisibleLimit),
        totalLocalExisting: localMatched.length,
        hasMoreExisting:
          localMatched.length > existingVisibleLimit ||
          (sessionsSnapshot.hasMore === true && loadMoreSessions !== undefined),
      };
    }

    const seen = new Set<string>(localMatched.map((item) => item.id));
    const merged = [...localMatched];
    for (const hit of activeHits) {
      if (seen.has(hit.sessionId) || archived.has(hit.sessionId)) continue;
      if (String(hit.sessionId).startsWith("web-remote:")) continue;
      const row = toRow(hit.sessionId);
      if (row) {
        seen.add(hit.sessionId);
        merged.push(row);
      } else if (sessionsSnapshot.byId[hit.sessionId] === undefined) {
        seen.add(hit.sessionId);
        merged.push({
          id: hit.sessionId,
          title: hit.snippet.trim() || String(hit.sessionId),
          workspaceLabel: "",
          harnessId: "codex",
          harnessLabel: harnessDisplayName(catalogState.value, "codex"),
          roleSnapshot: undefined,
          updatedAt: 0,
          snippet: hit.snippet.trim() || undefined,
        });
      }
    }
    return {
      existingThreads: merged,
      totalLocalExisting: localMatched.length,
      hasMoreExisting: false,
    };
  }, [
    localWorkspaces,
    workspacesSnapshot.archivedSessionIds,
    sessionsSnapshot.ids,
    sessionsSnapshot.byId,
    sessionsSnapshot.hasMore,
    catalogState.value,
    query,
    remoteHits,
    existingVisibleLimit,
    loadMoreSessions,
  ]);

  const handleLoadMoreExisting = async (): Promise<void> => {
    if (loadingMoreExisting) return;
    if (existingVisibleLimit < totalLocalExisting) {
      setExistingVisibleLimit((n) => n + 60);
      return;
    }
    if (!loadMoreSessions || !sessionsSnapshot.hasMore) return;
    setLoadingMoreExisting(true);
    try {
      await loadMoreSessions();
      setExistingVisibleLimit((n) => n + 60);
    } finally {
      setLoadingMoreExisting(false);
    }
  };

  const roleCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of selected) {
      if (item.kind === "role" && item.roleSlug) {
        map.set(item.roleSlug, (map.get(item.roleSlug) ?? 0) + 1);
      }
    }
    return map;
  }, [selected]);

  const selectedThreadIds = useMemo(
    () =>
      new Set(selected.filter((s) => s.kind === "existing" && s.threadId).map((s) => s.threadId!)),
    [selected],
  );

  const addRoleMember = (role: AgentRole): void => {
    setError(null);
    setSelected((prev) => [
      ...prev,
      {
        key: `draft-${String(++draftSeq)}`,
        kind: "role",
        roleSlug: role.slug,
        roleAvatar: role.avatar,
        roleAccent: role.accentColor,
        harnessId: role.harnessId,
        harnessLabel: harnessDisplayName(catalogState.value, role.harnessId),
        defaultName: role.name,
        displayName: role.name,
        note: role.description,
        worktree: false,
      },
    ]);
  };

  const addHarnessMember = (group: ModelProviderGroup): void => {
    setError(null);
    const chosenModel = harnessModels[group.id] ?? "";
    const modelLabel =
      chosenModel.length > 0
        ? (group.models.find((m) => m.id === chosenModel)?.name ?? chosenModel)
        : undefined;
    const thinkingEfforts = resolveThinkingEfforts(group, chosenModel);
    const rawThinking = harnessThinking[group.id] ?? "";
    const matchedEffort =
      rawThinking.length > 0
        ? thinkingEfforts.find((effort) => effort.id === rawThinking)
        : undefined;
    setSelected((prev) => [
      ...prev,
      {
        key: `draft-${String(++draftSeq)}`,
        kind: "harness",
        harnessId: group.id,
        harnessLabel: group.name,
        defaultName: group.name,
        displayName: group.name,
        note: "",
        ...(chosenModel ? { model: chosenModel, modelLabel } : {}),
        ...(matchedEffort
          ? { thinkingOptionId: matchedEffort.id, thinkingLabel: matchedEffort.name }
          : {}),
        worktree: false,
      },
    ]);
  };

  const toggleExistingThread = (thread: (typeof existingThreads)[number]): void => {
    setError(null);
    if (existingThreadIds.has(thread.id)) return;
    if (selectedThreadIds.has(thread.id)) {
      setSelected((prev) => prev.filter((item) => item.threadId !== thread.id));
      return;
    }
    const initialName = thread.roleSnapshot?.name ?? thread.title;
    setSelected((prev) => [
      ...prev,
      {
        key: `draft-${String(++draftSeq)}`,
        kind: "existing",
        threadId: thread.id,
        harnessId: thread.harnessId,
        harnessLabel: thread.harnessLabel,
        roleAvatar: thread.roleSnapshot?.avatar,
        roleAccent: thread.roleSnapshot?.accentColor,
        defaultName: initialName,
        displayName: initialName,
        note: "",
        worktree: false,
      },
    ]);
  };

  const updateDraft = (key: string, patch: Partial<DraftMember>): void => {
    setSelected((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  };

  const removeDraft = (key: string): void => {
    setSelected((prev) => prev.filter((item) => item.key !== key));
  };

  // Omit `handle` so the backend auto-generates a unique internal handle automatically.
  const buildInputs = (): GroupCreateMemberInput[] =>
    selected.map((item): GroupCreateMemberInput => {
      const displayName = item.displayName.trim() || item.defaultName;
      const note = item.note.trim();
      if (item.kind === "role" && item.roleSlug !== undefined) {
        return {
          kind: "role",
          roleSlug: item.roleSlug,
          displayName,
          ...(note.length > 0 ? { note } : {}),
          ...(isGitRepo && item.worktree ? { worktree: true } : {}),
        };
      }
      if (item.kind === "existing" && item.threadId !== undefined) {
        return {
          kind: "existing",
          threadId: item.threadId,
          displayName,
          ...(note.length > 0 ? { note } : {}),
        };
      }
      const trimmedModel = (item.model ?? "").trim();
      const trimmedThinking = (item.thinkingOptionId ?? "").trim();
      return {
        kind: "harness",
        harnessId: item.harnessId ?? "codex",
        displayName,
        ...(note.length > 0 ? { note } : {}),
        ...(trimmedModel.length > 0 ? { model: selectionKeyToRoleModel(trimmedModel) } : {}),
        ...(trimmedThinking.length > 0
          ? { thinkingOptionId: harnessThinkingOptionIdSchema.parse(trimmedThinking) }
          : {}),
        ...(isGitRepo && item.worktree ? { worktree: true } : {}),
      };
    });

  const handleSubmit = async (): Promise<void> => {
    if (submitting) return;
    if (selected.length === 0) {
      setError(t("editor.membersRequired"));
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const memberInputs = buildInputs();
      if (mode === "create" && onCreateRoom) {
        const trimmedTitle = title.trim();
        const trimmedCwd = defaultCwd.trim();
        await onCreateRoom({
          ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
          ...(trimmedCwd.length > 0 ? { defaultCwd: trimmedCwd } : {}),
          unmentionedPolicy,
          allowAgentMentions,
          maxAgentHops: DEFAULT_GROUP_MAX_AGENT_HOPS,
          members: memberInputs,
        });
      } else if (mode === "add-member" && onAddMembers) {
        const entries = selected.map((item, idx) => ({
          key: item.key,
          input: memberInputs[idx]!,
        }));
        await onAddMembers(entries, (addedKey) => {
          setSelected((prev) => prev.filter((item) => item.key !== addedKey));
        });
      }
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(t("editor.submitFailed", { message: msg }));
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = mode === "create" ? t("editor.createTitle") : t("editor.addTitle");
  const canSubmit = !submitting && selected.length > 0;

  return (
    <Modal
      open={open}
      headless
      onClose={() => {
        if (!submitting) onClose();
      }}
      title={modalTitle}
      className={css.modal}
    >
      <div className={css.header}>
        <div className={css.headerTitleGroup}>
          <span className={css.headerOrb} aria-hidden="true" />
          <h2 className={css.title}>{modalTitle}</h2>
        </div>
        <button
          type="button"
          className={css.closeButton}
          aria-label={t("close")}
          disabled={submitting}
          onClick={onClose}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>

      <div className={css.modalContent}>
        <div className={css.body}>
          {error !== null && (
            <div className={css.errorBanner} role="alert">
              <IconWarningOutlineRegular size={15} />
              <span>{error}</span>
            </div>
          )}

          {mode === "create" && (
            <div className={css.sectionCard}>
              <div className={css.topFields}>
                <label className={css.field}>
                  <span className={css.fieldLabel}>
                    {t("editor.name")}
                    <span className={css.optionalTag}>{t("editor.nameOptional")}</span>
                  </span>
                  <input
                    type="text"
                    className={css.textInput}
                    data-modal-autofocus
                    placeholder={t("editor.namePlaceholder")}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    disabled={submitting}
                  />
                </label>

                <div className={css.field}>
                  <span className={css.fieldLabel}>
                    {t("editor.workspace")}
                    <span className={css.optionalTag}>{t("editor.workspaceOptional")}</span>
                  </span>
                  <SelectField
                    value={defaultCwd}
                    ariaLabel={t("editor.workspace")}
                    disabled={submitting}
                    options={[
                      {
                        value: "",
                        label: t("editor.workspaceNone"),
                        description: t("editor.workspaceNoneDesc"),
                      },
                      ...localWorkspaces.map((ws) => {
                        const cwd = ws.path ?? "";
                        const label = ws.title || workspaceTitleOf(cwd) || cwd;
                        return {
                          value: cwd,
                          label,
                          ...(cwd && cwd !== label ? { description: cwd } : {}),
                        };
                      }),
                    ]}
                    onChange={(nextCwd) => {
                      userTouchedWorkspaceRef.current = true;
                      setDefaultCwd(nextCwd);
                    }}
                  />
                </div>
              </div>
            </div>
          )}

          {/* 3-in-1 Member Picker */}
          <div className={css.pickerPanel}>
            <div className={css.pickerHeader}>
              <div className={css.tabs} role="tablist">
                {(["roles", "harnesses", "existing"] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={tab === key}
                    className={clsx(css.tab, tab === key && css.tabActive)}
                    onClick={() => setTab(key)}
                  >
                    {t(`editor.tab.${key}`)}
                  </button>
                ))}
              </div>
              <div className={css.searchBox}>
                <IconSearchOutlineRegular size={13} className={css.searchIcon} />
                <input
                  type="search"
                  className={css.searchInput}
                  placeholder={t("editor.searchPlaceholder")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            </div>

            <div className={css.pickerList}>
              {tab === "roles" &&
                (filteredRoles.length === 0 ? (
                  <div className={css.pickerEmpty}>{t("editor.rolesEmpty")}</div>
                ) : (
                  filteredRoles.map((role) => {
                    const count = roleCounts.get(role.slug) ?? 0;
                    const accent = resolveAccentHex(role.accentColor);
                    return (
                      <div
                        key={role.slug}
                        style={{ ["--member-accent" as string]: accent } as CSSProperties}
                        className={clsx(css.pickerRow, count > 0 && css.pickerRowPicked)}
                        onClick={() => addRoleMember(role)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            addRoleMember(role);
                          }
                        }}
                      >
                        <RoleBezelAvatar
                          avatar={role.avatar}
                          accentColor={role.accentColor}
                          harnessId={role.harnessId}
                          size={30}
                          fallback={<RoleBadgeGlyph size={17} />}
                        />
                        <div className={css.pickerCopy}>
                          <div className={css.pickerNameLine}>
                            <span className={css.pickerName}>{role.name}</span>
                            <span className={css.harnessTag}>
                              <RoleHarnessIcon harnessId={role.harnessId} size={11} />
                              <span>{harnessDisplayName(catalogState.value, role.harnessId)}</span>
                            </span>
                          </div>
                          {role.description && (
                            <div className={css.pickerDesc}>{role.description}</div>
                          )}
                        </div>
                        <span className={clsx(css.addChip, count > 0 && css.addChipActive)}>
                          <IconPlusOutlineRegular size={12} />
                          <span>
                            {count > 0
                              ? t("editor.addedCount", { count: String(count) })
                              : t("editor.add")}
                          </span>
                        </span>
                      </div>
                    );
                  })
                ))}

              {tab === "harnesses" &&
                (filteredHarnesses.length === 0 ? (
                  <div className={css.pickerEmpty}>{t("editor.harnessesEmpty")}</div>
                ) : (
                  filteredHarnesses.map((group) => {
                    const pickedCount = selected.filter(
                      (s) => s.kind === "harness" && s.harnessId === group.id,
                    ).length;
                    const chosenModel = harnessModels[group.id] ?? "";
                    const thinkingEfforts = resolveThinkingEfforts(group, chosenModel);
                    const rawThinking = harnessThinking[group.id] ?? "";
                    const chosenThinking = thinkingEfforts.some(
                      (effort) => effort.id === rawThinking,
                    )
                      ? rawThinking
                      : "";
                    return (
                      <div
                        key={group.id}
                        style={
                          { ["--member-accent" as string]: PLAIN_HARNESS_ACCENT } as CSSProperties
                        }
                        className={clsx(css.pickerRow, pickedCount > 0 && css.pickerRowPicked)}
                      >
                        <RoleBezelAvatar harnessId={group.id} size={30} />
                        <div className={css.pickerCopy}>
                          <div className={css.pickerNameLine}>
                            <span className={css.pickerName}>{group.name}</span>
                          </div>
                          {(group.models.length > 0 || thinkingEfforts.length > 0) && (
                            <div className={css.harnessControls}>
                              {group.models.length > 0 && (
                                <SelectField
                                  size="sm"
                                  className={css.modelSelect}
                                  ariaLabel={group.name}
                                  value={chosenModel}
                                  options={[
                                    { value: "", label: t("editor.modelDefault") },
                                    ...group.models.map((m) => ({ value: m.id, label: m.name })),
                                  ]}
                                  onChange={(nextModel) => {
                                    setHarnessModels((prev) => ({
                                      ...prev,
                                      [group.id]: nextModel,
                                    }));
                                    const nextEfforts = resolveThinkingEfforts(group, nextModel);
                                    setHarnessThinking((prev) => {
                                      const currentThinking = prev[group.id] ?? "";
                                      if (
                                        currentThinking.length > 0 &&
                                        !nextEfforts.some((effort) => effort.id === currentThinking)
                                      ) {
                                        return { ...prev, [group.id]: "" };
                                      }
                                      return prev;
                                    });
                                  }}
                                />
                              )}
                              {thinkingEfforts.length > 0 && (
                                <SelectField
                                  size="sm"
                                  className={css.thinkingSelect}
                                  ariaLabel={t("editor.thinkingAria", { harness: group.name })}
                                  value={chosenThinking}
                                  options={[
                                    { value: "", label: t("editor.thinkingDefault") },
                                    ...thinkingEfforts.map((effort) => ({
                                      value: effort.id,
                                      label: effort.name,
                                    })),
                                  ]}
                                  onChange={(nextThinking) =>
                                    setHarnessThinking((prev) => ({
                                      ...prev,
                                      [group.id]: nextThinking,
                                    }))
                                  }
                                />
                              )}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          className={clsx(css.addChip, pickedCount > 0 && css.addChipActive)}
                          onClick={() => addHarnessMember(group)}
                        >
                          <IconPlusOutlineRegular size={12} />
                          <span>
                            {pickedCount > 0
                              ? t("editor.addedCount", { count: String(pickedCount) })
                              : t("editor.add")}
                          </span>
                        </button>
                      </div>
                    );
                  })
                ))}

              {tab === "existing" &&
                (existingThreads.length === 0 ? (
                  <div className={css.pickerEmpty}>
                    {remoteHits.loading
                      ? t("editor.existingSearching")
                      : query.length > 0
                        ? t("editor.existingNoMatch")
                        : t("editor.existingEmpty")}
                  </div>
                ) : (
                  <>
                    {existingThreads.map((thread) => {
                      const alreadyInRoom = existingThreadIds.has(thread.id);
                      const picked = selectedThreadIds.has(thread.id);
                      const accent = resolveAccentHex(thread.roleSnapshot?.accentColor);
                      return (
                        <div
                          key={thread.id}
                          style={{ ["--member-accent" as string]: accent } as CSSProperties}
                          className={clsx(
                            css.pickerRow,
                            picked && css.pickerRowPicked,
                            alreadyInRoom && css.pickerRowDisabled,
                          )}
                          onClick={() => toggleExistingThread(thread)}
                          role="button"
                          tabIndex={alreadyInRoom ? -1 : 0}
                          aria-disabled={alreadyInRoom}
                          onKeyDown={(e) => {
                            if (!alreadyInRoom && (e.key === "Enter" || e.key === " ")) {
                              e.preventDefault();
                              toggleExistingThread(thread);
                            }
                          }}
                        >
                          <RoleBezelAvatar
                            avatar={thread.roleSnapshot?.avatar}
                            accentColor={thread.roleSnapshot?.accentColor}
                            harnessId={thread.harnessId}
                            size={28}
                          />
                          <div className={css.pickerCopy}>
                            <div className={css.pickerNameLine}>
                              <span className={css.pickerName}>{thread.title}</span>
                            </div>
                            <div className={css.pickerDesc}>
                              {thread.harnessLabel}
                              {thread.workspaceLabel ? ` · ${thread.workspaceLabel}` : ""}
                            </div>
                            {thread.snippet && thread.snippet !== thread.title && (
                              <div className={css.pickerSnippet}>{thread.snippet}</div>
                            )}
                          </div>
                          {alreadyInRoom ? (
                            <span className={css.inRoomTag}>
                              {t("editor.existingAlreadyInRoom")}
                            </span>
                          ) : (
                            <span onClick={(e) => e.stopPropagation()}>
                              <Checkbox
                                checked={picked}
                                label=""
                                title={thread.title}
                                onChange={() => toggleExistingThread(thread)}
                              />
                            </span>
                          )}
                        </div>
                      );
                    })}
                    {remoteHits.loading && (
                      <div className={css.pickerStatus}>{t("editor.existingSearching")}</div>
                    )}
                    {hasMoreExisting && (
                      <button
                        type="button"
                        className={css.loadMoreBtn}
                        disabled={loadingMoreExisting || sessionsSnapshot.loading === true}
                        onClick={() => void handleLoadMoreExisting()}
                      >
                        {loadingMoreExisting || sessionsSnapshot.loading === true
                          ? t("editor.existingLoadingMore")
                          : t("editor.existingLoadMore")}
                      </button>
                    )}
                  </>
                ))}
            </div>
          </div>

          {/* Selected Members Section (displayName + optional note + Worktree switch, no handle/ID) */}
          <div className={css.selectedSection}>
            <div className={css.selectedTitle}>
              {t("editor.selectedTitle", { count: String(selected.length) })}
            </div>
            {selected.length === 0 ? (
              <div className={css.selectedEmpty}>{t("editor.selectedEmpty")}</div>
            ) : (
              <div className={css.selectedList}>
                {selected.map((item) => {
                  const accent = resolveAccentHex(item.roleAccent);
                  const configSummary =
                    item.kind === "harness"
                      ? [item.modelLabel, item.thinkingLabel].filter(Boolean).join(" · ")
                      : "";
                  return (
                    <div
                      key={item.key}
                      className={css.selectedRow}
                      style={{ ["--member-accent" as string]: accent } as CSSProperties}
                    >
                      <div className={css.selectedMain}>
                        <RoleBezelAvatar
                          avatar={item.roleAvatar}
                          accentColor={item.roleAccent}
                          harnessId={item.harnessId}
                          size={24}
                        />
                        <span className={css.selectedAccentDot} aria-hidden="true" />
                        <input
                          type="text"
                          className={css.selectedNameInput}
                          aria-label={t("member.displayNameLabel")}
                          placeholder={t("member.displayNamePlaceholder")}
                          value={item.displayName}
                          onChange={(e) => updateDraft(item.key, { displayName: e.target.value })}
                        />
                        <button
                          type="button"
                          className={css.removeBtn}
                          aria-label={t("editor.removeSelected", {
                            name: item.displayName || item.defaultName,
                          })}
                          onClick={() => removeDraft(item.key)}
                        >
                          <IconCloseOutlineRegular size={12} />
                        </button>
                      </div>
                      {configSummary.length > 0 && (
                        <span className={css.selectedConfigTag} title={configSummary}>
                          {configSummary}
                        </span>
                      )}
                      <div className={css.selectedExtras}>
                        <input
                          type="text"
                          className={css.noteInput}
                          placeholder={t("member.notePlaceholder")}
                          value={item.note}
                          onChange={(e) => updateDraft(item.key, { note: e.target.value })}
                        />
                        {item.kind !== "existing" && isGitRepo && (
                          <div className={css.worktreePill}>
                            <span>{t("editor.worktree")}</span>
                            <Switch
                              checked={item.worktree}
                              label={t("editor.worktree")}
                              onChange={(checked) => updateDraft(item.key, { worktree: checked })}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Collapsible Collaboration Settings (Create mode only) */}
          {mode === "create" && (
            <div className={css.collabSection}>
              <button
                type="button"
                className={css.collabHeader}
                aria-expanded={collabOpen}
                onClick={() => setCollabOpen((v) => !v)}
              >
                <span>{t("editor.collabToggle")}</span>
                <IconChevronDownOutlineRegular
                  size={13}
                  className={clsx(css.collabChevron, collabOpen && css.collabChevronOpen)}
                />
              </button>
              {collabOpen && (
                <div className={css.collabBody}>
                  <div className={css.collabGroup}>
                    <span className={css.fieldLabel}>{t("settings.unmentioned")}</span>
                    <div className={css.policyGrid}>
                      {(["none", "last_speaker", "all"] as const).map((policy) => (
                        <button
                          key={policy}
                          type="button"
                          className={clsx(
                            css.policyOption,
                            unmentionedPolicy === policy && css.policyOptionActive,
                          )}
                          onClick={() => setUnmentionedPolicy(policy)}
                        >
                          <span className={css.policyTitle}>
                            {t(`settings.unmentioned.${policy}`)}
                          </span>
                          <span className={css.policyDesc}>
                            {t(`settings.unmentioned.${policy}.desc`)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className={css.relayRow}>
                    <div className={css.relayCopy}>
                      <span className={css.relayTitle}>{t("editor.allowRelayShort")}</span>
                      <span className={css.relayHint}>{t("settings.allowAgentMentions.desc")}</span>
                    </div>
                    <Switch
                      checked={allowAgentMentions}
                      label={t("editor.allowRelayShort")}
                      onChange={setAllowAgentMentions}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className={css.footer}>
        <button type="button" className={css.cancelButton} disabled={submitting} onClick={onClose}>
          {t("cancel")}
        </button>
        <button
          type="button"
          className={css.submitButton}
          disabled={!canSubmit}
          onClick={() => void handleSubmit()}
        >
          {mode === "create"
            ? submitting
              ? t("editor.creatingButton")
              : t("editor.createButton")
            : submitting
              ? t("editor.addingButton")
              : t("editor.addButton", { count: String(selected.length) })}
        </button>
      </div>
    </Modal>
  );
}
