/** Native Harness identity picker beside the independent model/effort control, with Roles as peers. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { SettingsIcon } from "@solar-icons/react/linear";
import {
  harnessIconSources,
  IconCheckOutlineRegular,
  IconDataOutlineRegular,
  RemotePluginIcon,
  RoleAvatar,
  IconWarningOutlineRegular,
  Menu,
  type MenuEntry,
  SlidingListHighlight,
  StateDot,
  Toast,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import { buildHarnessMenuLayout, type HarnessMenuEntry } from "./harness-menu.ts";
import { roleModelSelection, type AgentRole, type AgentRoleState } from "./roles.ts";
import type { HarnessHandoffStatus, ModelSelectInjected } from "./slots.ts";
import css from "./HarnessSelect.module.css";

const noopSubscribe = () => () => {};
const noopHostId = () => undefined;
const noopHostOnline = () => true;
const noopHandoffStatus = (): HarnessHandoffStatus => "unsupported";
const noopNull = () => null;
const EMPTY_ROLES: AgentRoleState = { roles: [], status: "idle", error: null };
const emptyRoles = () => EMPTY_ROLES;
const COLUMN_SLIDE_ITEM_SELECTOR = 'button[role="menuitem"]';

function HandoffSwapIcon({ className }: { className?: string }) {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.5 5.25H13.25" />
      <path d="M10.5 2.75L13.25 5.25L10.5 7.75" />
      <path d="M13.5 10.75H2.75" />
      <path d="M5.5 8.25L2.75 10.75L5.5 13.25" />
    </svg>
  );
}

/** Show the plugin's own brand asset, with a generic glyph when it has no icon or remote host is unresolved. */
function HarnessIcon({
  id,
  hostId,
  hostOnline,
  deferRemote = false,
  size = 20,
}: {
  id: string;
  hostId?: string | undefined;
  hostOnline?: boolean | undefined;
  deferRemote?: boolean;
  size?: number;
}) {
  if (deferRemote && id !== "codex") {
    return <IconDataOutlineRegular size={size} />;
  }
  const icon = harnessIconSources(id, hostId);
  return (
    <RemotePluginIcon
      id={id}
      src={icon.src}
      presentationUrl={icon.presentationUrl}
      hostOnline={hostOnline}
      size={size}
      className={css.icon}
      fallback={<IconDataOutlineRegular size={size} />}
    />
  );
}

/** Select through the same per-session directory and confirmed projection as the model menu. */
export function HarnessSelect({
  available,
  directory,
  load,
  select,
  iconHost,
  handoff,
  openConnections,
  roles,
  roleSnapshot: threadRole,
  locked,
  t,
}: ModelSelectInjected & { locked: boolean } & PropsLocale<"model">) {
  const state = useSyncExternalStore(
    (fn) => directory.subscribe(fn),
    () => directory.getSnapshot(),
  );
  const iconHostId = useSyncExternalStore(
    iconHost?.subscribe ?? noopSubscribe,
    iconHost?.getHostId ?? noopHostId,
  );
  const iconHostOnline = useSyncExternalStore(
    iconHost?.subscribe ?? noopSubscribe,
    iconHost?.getHostOnline ?? noopHostOnline,
  );
  const handoffStatus = useSyncExternalStore(
    handoff?.subscribe ?? noopSubscribe,
    handoff?.getStatus ?? noopHandoffStatus,
  );
  const roleState = useSyncExternalStore(
    roles === undefined ? noopSubscribe : (fn) => roles.store.subscribe(fn),
    roles === undefined ? emptyRoles : () => roles.store.getSnapshot(),
  );
  const draftRoleSlug = useSyncExternalStore(
    roles?.subscribe ?? noopSubscribe,
    roles?.getDraftRoleSlug ?? noopNull,
  );
  const roleSnapshot = useSyncExternalStore(
    threadRole?.subscribe ?? noopSubscribe,
    threadRole?.getRoleSnapshot ?? noopNull,
  );
  const deferRemoteIcon = iconHost?.isRemoteSession === true && iconHostId === undefined;
  const [open, setOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [rolePending, setRolePending] = useState(false);
  const [toast, setToast] = useState<{ text: string; seq: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const currentId = state.current?.provider;
  const harnessName = (id: string | undefined) =>
    state.harnesses.find((group) => group.id === id)?.name ??
    state.failures.find((failure) => failure.id === id)?.name ??
    state.notInstalled.find((missing) => missing.id === id)?.name ??
    id;
  const currentName = harnessName(currentId);
  const boundHarnessId = state.boundHarnessId;
  const boundHandoffEnabled = boundHarnessId !== null && handoffStatus !== "unsupported";
  const draftMode = state.isBlank && boundHarnessId === null && roleSnapshot === null;
  const canSwitchSessionRole =
    !draftMode &&
    roles?.setThreadRole !== undefined &&
    (iconHost?.isRemoteSession !== true ||
      (iconHostId?.startsWith("remote-peer:") === true && iconHostOnline));
  const optimisticDraft = draftMode && state.optimistic === true;
  const busy = (state.pending !== null && !optimisticDraft) || rolePending;
  const showSpinner = (busy && state.pendingSource === "harness") || rolePending;
  const draftRole: AgentRole | undefined =
    draftMode && draftRoleSlug !== null
      ? roleState.roles.find((role) => role.slug === draftRoleSlug)
      : undefined;
  const liveSnapshotRole: AgentRole | undefined =
    !draftMode && roleSnapshot !== null
      ? roleState.roles.find((role) => role.slug === roleSnapshot.slug)
      : undefined;
  const shownRole: Pick<ThreadRoleSnapshot, "name" | "avatar" | "accentColor"> | undefined =
    draftMode ? draftRole : (liveSnapshotRole ?? roleSnapshot ?? undefined);
  const roleRows =
    (draftMode || canSwitchSessionRole) && roles !== undefined ? roleState.roles : [];

  useEffect(() => {
    if (draftMode || roleSnapshot !== null || canSwitchSessionRole) roles?.load();
  }, [draftMode, roleSnapshot, canSwitchSessionRole, roles, iconHostId, iconHostOnline]);

  const layout = useMemo(
    () =>
      buildHarnessMenuLayout({
        harnesses: state.harnesses,
        failures: state.failures,
        notInstalled: iconHost?.isRemoteSession === true ? [] : state.notInstalled,
        harnessOrder: state.harnessOrder,
        moreHarnesses: iconHost?.isRemoteSession === true ? [] : state.moreHarnesses,
        boundHarnessId,
        boundHandoffEnabled,
      }),
    [
      boundHandoffEnabled,
      boundHarnessId,
      iconHost?.isRemoteSession,
      state.failures,
      state.harnessOrder,
      state.harnesses,
      state.moreHarnesses,
      state.notInstalled,
    ],
  );

  const showRoleGroup = roleRows.length > 0 || (canSwitchSessionRole && roleSnapshot !== null);
  const hasSecondaryContent =
    layout.showSameHarnessHandoff || layout.main.length > 0 || layout.more.length > 0;
  const hasHarnessColumnContent =
    layout.main.length > 0 ||
    layout.more.length > 0 ||
    (boundHandoffEnabled && (layout.boundEntry !== undefined || layout.showSameHarnessHandoff));
  const twoColumn = showRoleGroup && hasHarnessColumnContent;

  const boundHint: Extract<MenuEntry, { type: "label" }> | null =
    boundHarnessId === null
      ? null
      : boundHandoffEnabled
        ? {
            type: "label",
            id:
              handoffStatus === "ready"
                ? "bound-handoff"
                : handoffStatus === "pending"
                  ? "bound-pending"
                  : "bound-unavailable",
            text:
              handoffStatus === "ready"
                ? t("harness.handoffHint")
                : handoffStatus === "pending"
                  ? t("harness.handoffWaitTurn")
                  : t("harness.handoffNoContext"),
          }
        : iconHost?.isRemoteSession === true
          ? { type: "label", id: "bound-remote", text: t("harness.boundRemote") }
          : { type: "label", id: "bound", text: t("harness.bound") };

  const footer: MenuEntry[] = [];
  if (boundHint !== null && !twoColumn) footer.push(boundHint);
  if (state.status === "loading")
    footer.push({ type: "label", id: "loading", text: t("trigger.loading") });
  if (state.error !== null) footer.push({ type: "label", id: "error", text: state.error });
  if (state.harnesses.length === 0 && state.status !== "loading")
    footer.push({ type: "label", id: "empty", text: t("harness.empty") });

  const close = () => {
    setOpen(false);
    setMoreOpen(false);
  };
  const report = (text: string) =>
    setToast((previous) => ({ text, seq: (previous?.seq ?? 0) + 1 }));

  if (!available) return null;

  const submit = async (
    selection: Parameters<typeof select>[0],
    roleSlug?: string | null,
  ): Promise<void> => {
    close();
    try {
      const result = await select(selection, roleSlug);
      if (result !== undefined && !result.ok)
        report(t("error.action", { message: result.error.message }));
    } catch (error) {
      report(
        t("error.action", { message: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const switchSessionRole = async (roleSlug: string | null): Promise<void> => {
    if (locked || busy || !canSwitchSessionRole || roles?.setThreadRole === undefined) return;
    if (roleSlug === (roleSnapshot?.slug ?? null)) {
      close();
      return;
    }
    close();
    setRolePending(true);
    try {
      await roles.setThreadRole(roleSlug);
    } catch (error) {
      report(
        t("roles.switchError", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setRolePending(false);
    }
  };

  const chooseRole = async (role: AgentRole): Promise<void> => {
    if (locked || busy) return;
    if (!draftMode) {
      await switchSessionRole(role.slug);
      return;
    }
    if (role.slug === draftRoleSlug) {
      close();
      return;
    }
    const group = state.harnesses.find((candidate) => candidate.id === role.harnessId);
    const selection = roleModelSelection(role, group, state.rememberedSelections?.[role.harnessId]);
    if (group === undefined || selection === undefined) {
      report(t("roles.harnessUnavailable", { harness: harnessName(role.harnessId) ?? "" }));
      return;
    }
    await submit(selection, role.slug);
  };

  const chooseDraft = async (id: string): Promise<void> => {
    if (locked || busy || (boundHarnessId !== null && id !== boundHarnessId)) return;
    // A plain Harness row always unbinds a draft Role, even on the same Harness.
    if (id === currentId && draftRoleSlug === null) {
      close();
      return;
    }
    if (id === currentId && state.current !== null) {
      await submit(state.current, null);
      return;
    }
    const group = state.harnesses.find((candidate) => candidate.id === id);
    const remembered = state.rememberedSelections?.[id];
    const model =
      group?.models.find((candidate) => candidate.id === remembered?.model) ?? group?.models[0];
    if (model === undefined) return;
    const rememberedEffort = model.reasoning?.efforts.some(
      (option) => option.id === remembered?.reasoningEffort,
    )
      ? remembered?.reasoningEffort
      : undefined;
    const reasoningEffort = rememberedEffort ?? model.reasoning?.defaultEffort;
    await submit(
      {
        provider: id,
        model: model.id,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      },
      draftRoleSlug === null ? undefined : null,
    );
  };

  const triggerHandoff = (targetHarnessId: string): void => {
    if (locked || busy || handoffStatus !== "ready" || handoff === undefined) return;
    close();
    handoff.open(targetHarnessId);
  };

  const handleInstall = (entry: Extract<HarnessMenuEntry, { kind: "notInstalled" }>): void => {
    close();
    if (entry.installUrl !== undefined) {
      window.open(entry.installUrl, "_blank", "noopener,noreferrer");
      return;
    }
    openConnections?.(entry.id);
  };

  const handleOpenConnections = (agentId: string): void => {
    close();
    openConnections?.(agentId);
  };

  const setupActionLabel = (entry: Extract<HarnessMenuEntry, { kind: "setup" }>): string => {
    if (entry.setupReason === "authenticationRequired") {
      return t("harness.setupAuthAction");
    }
    if (entry.setupReason === "configurationRequired") {
      return t("harness.setupConfigAction");
    }
    return t("harness.setupAccessAction");
  };

  const setupAriaLabel = (entry: Extract<HarnessMenuEntry, { kind: "setup" }>): string => {
    if (entry.setupReason === "authenticationRequired") {
      return t("harness.setupAuthAria", { name: entry.name });
    }
    if (entry.setupReason === "configurationRequired") {
      return t("harness.setupConfigAria", { name: entry.name });
    }
    return t("harness.setupAccessAria", { name: entry.name });
  };

  const renderEntryRow = (
    entry: HarnessMenuEntry,
    mode: "current" | "draft" | "handoff",
    labelOverride?: string,
  ) => {
    const isCurrent =
      mode === "current" || (mode === "draft" && entry.id === currentId && draftRoleSlug === null);
    const rowDisabled =
      locked ||
      busy ||
      (entry.kind !== "ready" && !isCurrent) ||
      (entry.kind === "ready" && !entry.hasModels && !isCurrent) ||
      (mode === "draft" && boundHarnessId !== null && entry.id !== boundHarnessId) ||
      (mode === "handoff" && handoffStatus !== "ready");
    const showSwap = mode === "handoff" && entry.kind === "ready" && entry.hasModels;
    const showInstall =
      entry.kind === "notInstalled" &&
      (entry.installUrl !== undefined || openConnections !== undefined);
    const showSetup = entry.kind === "setup" && openConnections !== undefined;
    const showError = entry.kind === "error" && openConnections !== undefined;
    const displayLabel = labelOverride ?? entry.name;
    const setupLabel = entry.kind === "setup" ? setupAriaLabel(entry) : undefined;
    const title =
      entry.kind === "setup" ? setupLabel : entry.kind === "error" ? entry.message : displayLabel;

    return (
      <div
        key={`${mode}:${entry.id}`}
        className={showSetup ? `${css.row} ${css.rowSetup}` : css.row}
      >
        <button
          type="button"
          role="menuitem"
          className={css.rowButton}
          data-current={isCurrent ? "" : undefined}
          disabled={rowDisabled}
          title={title}
          onClick={() => {
            if (mode === "handoff") {
              triggerHandoff(entry.id);
              return;
            }
            if (isCurrent) {
              close();
              return;
            }
            void chooseDraft(entry.id);
          }}
        >
          <span className={css.rowIcon}>
            <HarnessIcon
              id={entry.id}
              hostId={iconHostId}
              hostOnline={iconHostOnline}
              deferRemote={deferRemoteIcon}
              size={16}
            />
          </span>
          <span className={css.harnessName}>{displayLabel}</span>
        </button>
        <span className={css.actionSlot}>
          {isCurrent ? (
            <span className={css.checkBadge} aria-hidden="true">
              <IconCheckOutlineRegular className={css.checkIcon} />
            </span>
          ) : showSwap ? (
            <HandoffSwapIcon className={css.handoffIcon} />
          ) : showInstall ? (
            <button
              type="button"
              className={`${css.rowActionButton} ${css.installButton}`}
              aria-label={t("harness.installAria", { name: entry.name })}
              title={t("harness.installAria", { name: entry.name })}
              onClick={(event) => {
                event.stopPropagation();
                handleInstall(entry);
              }}
            >
              +
            </button>
          ) : showSetup ? (
            <button
              type="button"
              className={css.setupButton}
              data-harness-setup={entry.setupReason}
              aria-label={setupLabel}
              title={setupLabel}
              onClick={(event) => {
                event.stopPropagation();
                handleOpenConnections(entry.id);
              }}
            >
              {setupActionLabel(entry)}
            </button>
          ) : showError ? (
            <button
              type="button"
              className={`${css.rowActionButton} ${css.errorButton}`}
              aria-label={t("harness.errorAria", { name: entry.name })}
              title={t("harness.errorAria", { name: entry.name })}
              onClick={(event) => {
                event.stopPropagation();
                handleOpenConnections(entry.id);
              }}
            >
              !
            </button>
          ) : null}
        </span>
      </div>
    );
  };

  const renderManageButton = () =>
    openConnections === undefined ? null : (
      <button
        type="button"
        className={css.headerManageButton}
        data-harness-manage=""
        onClick={() => {
          close();
          openConnections();
        }}
      >
        <UiIcon icon={SettingsIcon} size={12} aria-hidden="true" />
        <span>{t("harness.manage")}</span>
      </button>
    );

  const rowMode: "draft" | "handoff" = boundHandoffEnabled ? "handoff" : "draft";
  const hasHandoffTarget =
    layout.showSameHarnessHandoff ||
    layout.main.some((entry) => entry.kind === "ready" && entry.hasModels) ||
    layout.more.some((entry) => entry.kind === "ready" && entry.hasModels);

  const harnessListContent = (
    <>
      {(layout.showSameHarnessHandoff || layout.main.length > 0) && (
        <div className={css.group}>
          {layout.showSameHarnessHandoff &&
            layout.boundEntry !== undefined &&
            renderEntryRow(
              layout.boundEntry,
              "handoff",
              t("harness.handoffSame", { name: layout.boundEntry.name }),
            )}
          {layout.main.map((entry) => renderEntryRow(entry, rowMode))}
        </div>
      )}
      {layout.more.length > 0 && (
        <>
          <button
            type="button"
            className={css.moreToggle}
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((prev) => !prev)}
          >
            <span className={css.moreArrow} aria-hidden="true">
              {moreOpen ? "▾" : "▸"}
            </span>
            <span>{t("harness.moreAgents", { count: layout.more.length })}</span>
          </button>
          {moreOpen && (
            <div className={css.morePanel}>
              <div className={css.group}>
                {layout.more.map((entry) => renderEntryRow(entry, rowMode))}
              </div>
            </div>
          )}
        </>
      )}
    </>
  );

  const renderClearRoleRow = () => {
    const isCurrent = roleSnapshot === null;
    return (
      <div key="role:__none__" className={css.row}>
        <button
          type="button"
          role="menuitem"
          className={`${css.rowButton} ${css.roleRowButton}`}
          data-current={isCurrent ? "" : undefined}
          data-role-clear=""
          disabled={locked || busy}
          title={t("roles.clearTitle")}
          onClick={() => {
            void switchSessionRole(null);
          }}
        >
          <span className={css.roleIcon}>
            {currentId === undefined ? (
              <IconDataOutlineRegular size={16} />
            ) : (
              <HarnessIcon
                id={currentId}
                hostId={iconHostId}
                hostOnline={iconHostOnline}
                deferRemote={deferRemoteIcon}
                size={16}
              />
            )}
          </span>
          <span className={css.roleName}>{t("roles.clear")}</span>
        </button>
        <span className={css.actionSlot}>
          {isCurrent ? (
            <span className={css.checkBadge} aria-hidden="true">
              <IconCheckOutlineRegular className={css.checkIcon} />
            </span>
          ) : null}
        </span>
      </div>
    );
  };

  const renderRoleRow = (role: AgentRole) => {
    const isCurrent = draftMode ? role.slug === draftRoleSlug : role.slug === roleSnapshot?.slug;
    const harness = harnessName(role.harnessId) ?? role.harnessId;
    const harnessGroup = state.harnesses.find((group) => group.id === role.harnessId);
    const ready = !draftMode || (harnessGroup !== undefined && harnessGroup.models.length > 0);
    return (
      <div key={`role:${role.slug}`} className={css.row}>
        <button
          type="button"
          role="menuitem"
          className={`${css.rowButton} ${css.roleRowButton}`}
          data-current={isCurrent ? "" : undefined}
          disabled={locked || busy || (!ready && !isCurrent)}
          title={
            !draftMode
              ? t("roles.switchTitle", { name: role.name })
              : ready
                ? t("roles.title", { name: role.name, harness })
                : t("roles.harnessUnavailable", { harness })
          }
          onClick={() => {
            void chooseRole(role);
          }}
        >
          <span className={css.roleIcon}>
            <RoleAvatar
              avatar={role.avatar}
              hostId={iconHostId}
              hostOnline={iconHostOnline}
              accentColor={role.accentColor}
              size={24}
              fallback={
                <HarnessIcon
                  id={role.harnessId}
                  hostId={iconHostId}
                  hostOnline={iconHostOnline}
                  deferRemote={deferRemoteIcon}
                  size={16}
                />
              }
            />
          </span>
          <span className={css.roleName}>{role.name}</span>
          {draftMode && !isCurrent && <span className={css.roleHarness}>{harness}</span>}
        </button>
        <span className={css.actionSlot}>
          {isCurrent ? (
            <span className={css.checkBadge} aria-hidden="true">
              <IconCheckOutlineRegular className={css.checkIcon} />
            </span>
          ) : null}
        </span>
      </div>
    );
  };

  const roleListContent = (
    <div className={css.group}>
      {canSwitchSessionRole && renderClearRoleRow()}
      {roleRows.map(renderRoleRow)}
    </div>
  );

  const boundHarnessBody = (
    <>
      {boundHandoffEnabled && layout.boundEntry !== undefined && (
        <div className={css.group}>{renderEntryRow(layout.boundEntry, "current")}</div>
      )}
      {boundHandoffEnabled && hasSecondaryContent && layout.boundEntry !== undefined && (
        <div className={css.separator} role="separator" />
      )}
      {harnessListContent}
    </>
  );

  const triggerTitle =
    shownRole === undefined
      ? (currentName ?? t("harness.select"))
      : t("roles.title", { name: shownRole.name, harness: currentName ?? "" });
  const triggerAria =
    shownRole !== undefined
      ? t("roles.aria", { name: shownRole.name, harness: currentName ?? "" })
      : currentName === undefined
        ? t("harness.select")
        : t("harness.aria", { name: currentName });

  return (
    <>
      <Menu
        open={open}
        className={css.harnessSeat}
        portal
        side="top"
        align="end"
        slidingHighlight={!twoColumn}
        listClassName={
          twoColumn
            ? `${css.menu} ${css.menuTwoCol}`
            : showRoleGroup
              ? `${css.menu} ${css.menuWide}`
              : css.menu
        }
        onClose={close}
        footer={footer}
        anchor={
          <button
            ref={trigger}
            data-harness-trigger=""
            type="button"
            className={shownRole === undefined ? css.trigger : `${css.trigger} ${css.roleTrigger}`}
            title={triggerTitle}
            aria-label={triggerAria}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-busy={showSpinner}
            disabled={locked || busy}
            onClick={() => {
              if (open) close();
              else {
                setOpen(true);
                load();
                if (draftMode || canSwitchSessionRole) roles?.load(true);
              }
            }}
          >
            {showSpinner ? (
              <StateDot state="ongoing" />
            ) : shownRole !== undefined ? (
              <>
                <RoleAvatar
                  avatar={shownRole.avatar}
                  hostId={iconHostId}
                  hostOnline={iconHostOnline}
                  accentColor={shownRole.accentColor}
                  size={24}
                  fallback={
                    currentId === undefined ? undefined : (
                      <HarnessIcon
                        id={currentId}
                        hostId={iconHostId}
                        hostOnline={iconHostOnline}
                        deferRemote={deferRemoteIcon}
                        size={16}
                      />
                    )
                  }
                />
                <span className={css.roleTriggerName}>{shownRole.name}</span>
              </>
            ) : currentId === undefined ? (
              <IconDataOutlineRegular size={16} />
            ) : (
              <HarnessIcon
                key={currentId}
                id={currentId}
                hostId={iconHostId}
                hostOnline={iconHostOnline}
                deferRemote={deferRemoteIcon}
                size={16}
              />
            )}
          </button>
        }
      >
        {twoColumn ? (
          <div className={css.columns}>
            <div className={css.column}>
              <div className={`${css.sectionLabel} ${css.columnTitle}`} role="presentation">
                {t("roles.section")}
              </div>
              <div className={css.columnScroll}>
                <SlidingListHighlight
                  className={css.columnHighlight}
                  itemSelector={COLUMN_SLIDE_ITEM_SELECTOR}
                  indicatorClassName={css.slideIndicator}
                  disabled={!open || locked || busy}
                >
                  {roleListContent}
                </SlidingListHighlight>
              </div>
              {canSwitchSessionRole && (
                <div
                  className={`${css.sectionLabel} ${css.columnFooter}`}
                  role="presentation"
                  data-role-hint=""
                >
                  {t("roles.inSessionHint")}
                </div>
              )}
            </div>
            <div className={`${css.column} ${css.harnessColumn}`}>
              <div
                className={`${css.sectionLabel} ${css.columnTitle} ${css.sectionHeader}`}
                role="presentation"
              >
                <span>
                  {boundHandoffEnabled && hasHandoffTarget
                    ? t("harness.handoffSection")
                    : t("roles.harnessSection")}
                </span>
                {renderManageButton()}
              </div>
              <div className={css.columnScroll}>
                <SlidingListHighlight
                  className={css.columnHighlight}
                  itemSelector={COLUMN_SLIDE_ITEM_SELECTOR}
                  indicatorClassName={css.slideIndicator}
                  disabled={!open || locked || busy}
                >
                  {boundHandoffEnabled ? boundHarnessBody : harnessListContent}
                </SlidingListHighlight>
              </div>
              {boundHint !== null && (
                <div
                  className={`${css.sectionLabel} ${css.columnFooter}`}
                  role="presentation"
                  data-harness-hint={boundHint.id}
                >
                  {boundHint.text}
                </div>
              )}
            </div>
          </div>
        ) : (
          <>
            {showRoleGroup && (
              <>
                <div className={css.sectionLabel} role="presentation">
                  {t("roles.section")}
                </div>
                {roleListContent}
                {canSwitchSessionRole && (
                  <div className={css.sectionLabel} role="presentation">
                    {t("roles.inSessionHint")}
                  </div>
                )}
                {(hasHarnessColumnContent || openConnections !== undefined) && (
                  <div className={css.separator} role="separator" />
                )}
              </>
            )}
            {boundHandoffEnabled && layout.boundEntry !== undefined && (
              <div className={css.group}>{renderEntryRow(layout.boundEntry, "current")}</div>
            )}
            {boundHandoffEnabled
              ? hasSecondaryContent && (
                  <>
                    {layout.boundEntry !== undefined && (
                      <div className={css.separator} role="separator" />
                    )}
                    {(hasHandoffTarget || openConnections !== undefined) && (
                      <div
                        className={`${css.sectionLabel} ${css.sectionHeader}`}
                        role="presentation"
                      >
                        <span>
                          {hasHandoffTarget
                            ? t("harness.handoffSection")
                            : t("roles.harnessSection")}
                        </span>
                        {renderManageButton()}
                      </div>
                    )}
                  </>
                )
              : openConnections !== undefined && (
                  <div className={`${css.sectionLabel} ${css.sectionHeader}`} role="presentation">
                    <span>{t("roles.harnessSection")}</span>
                    {renderManageButton()}
                  </div>
                )}
            {harnessListContent}
          </>
        )}
      </Menu>
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutlineRegular />}
          anchor={trigger.current?.closest<HTMLElement>("[data-composer-card]") ?? null}
          onDone={() => setToast(null)}
        />
      )}
    </>
  );
}
