/** Strict per-session header/body content inserted into the resident conversation layout. */

import { useSyncExternalStore } from "react";
import clsx from "clsx";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  Button,
  harnessIconSources,
  IconCloseOutlineRegular,
  IconDataOutlineRegular,
  RemotePluginIcon,
  RoleAvatar,
  roleAvatarsVersion,
  sessionRoleAvatar,
  subscribeRoleAvatars,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  ConversationSessionHeaderSlotProps,
  ConversationSessionSlotProps,
} from "../contract/slots.ts";
import { useSplitPaneContext } from "../split/context.ts";
import { resolveActiveView } from "../view-selection.ts";
import { DefaultConversationViews } from "./DefaultConversationViews.tsx";
import css from "./ConversationRoot.module.css";

/** Full props composed from the strict session body contract. */
export type ConversationSessionProps = ConversationSessionSlotProps;

/** Full props composed from the strict session header contract. */
export type ConversationSessionHeaderProps = ConversationSessionHeaderSlotProps;

interface Breadcrumb {
  readonly id: SessionId;
  readonly displayTitle: string;
  readonly subagent: boolean;
  readonly roleSnapshot?: NonNullable<SessionSummary["projectionValues"]>["roleSnapshot"];
  readonly harness?: { readonly id: string; readonly name: string } | null | undefined;
  readonly hostId?: string | undefined;
  readonly hostOnline?: boolean | undefined;
}

function deriveAncestry(list: SessionListState, id: SessionId): readonly Breadcrumb[] {
  const chain: Breadcrumb[] = [];
  const seen = new Set<SessionId>();
  let cursor: SessionId | undefined = id;
  while (cursor !== undefined) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const summary: SessionSummary | undefined = list.byId[cursor];
    if (summary === undefined) break;
    chain.unshift({
      id: summary.id,
      displayTitle: summary.displayTitle,
      subagent: summary.origin === "subagent",
      roleSnapshot: summary.projectionValues?.roleSnapshot,
      harness: summary.projectionValues?.harnessIdentity,
      hostId: summary.projectionValues?.remoteHost?.hostId,
      hostOnline: summary.projectionValues?.remoteHost?.state !== "disconnected",
    });
    if (summary.origin !== "subagent") break;
    cursor = summary.parentId;
  }
  return chain;
}

function equalBreadcrumbs(left: readonly Breadcrumb[], right: readonly Breadcrumb[]): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const other = right.at(index);
      return (
        other !== undefined &&
        item.id === other.id &&
        item.displayTitle === other.displayTitle &&
        item.hostId === other.hostId &&
        item.hostOnline === other.hostOnline &&
        item.harness?.name === other.harness?.name &&
        item.harness?.id === other.harness?.id &&
        item.roleSnapshot?.slug === other.roleSnapshot?.slug &&
        item.roleSnapshot?.avatar === other.roleSnapshot?.avatar &&
        item.roleSnapshot?.accentColor === other.roleSnapshot?.accentColor &&
        item.roleSnapshot?.name === other.roleSnapshot?.name
      );
    })
  );
}

/**
 * Renders Session header chrome above the resident conversation scrollport.
 * @param props - Strict Session store, view ledger, navigation, render, and locale shares.
 * @returns Session navigation controls, with title and tabs after conversation starts.
 */
export function ConversationSessionHeader({
  sessionId,
  hideChrome,
  titleNavigation,
  trailingAction,
  useSessions,
  useConversationViews,
  useStore,
  renderSlot,
  open,
  selectView,
  t,
}: ConversationSessionHeaderProps) {
  const tabs = useConversationViews((value) => value);
  const selectedId = useStore((s) => s.view);
  const active = resolveActiveView(tabs, selectedId);
  const ancestry = useSessions((s) => deriveAncestry(s, sessionId), equalBreadcrumbs);
  const split = useSplitPaneContext();
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion);
  const showTabs = !hideChrome && tabs.length > 1;
  return (
    <>
      <div className={css.titleRow}>
        {!hideChrome && (
          <>
            <div className={css.titleCluster}>
              <div
                className={css.titleCenter}
                onClick={(event) => {
                  const target = event.target as HTMLElement | null;
                  if (target?.closest("button, a, input, [role='button']")) return;
                  const trigger = event.currentTarget.querySelector<HTMLButtonElement>(
                    "[data-navigation-focus-return]",
                  );
                  if (trigger !== null && trigger.getClientRects().length > 0) {
                    trigger.click();
                  }
                }}
              >
                {renderSlot("conversation.session.header.titleMenu", {})}
                <nav className={css.crumbs} aria-label={t("session.hierarchy")}>
                  {ancestry.map((summary, index) => {
                    const last = index === ancestry.length - 1;
                    // The current crumb has no navigation, so it is plain text
                    // rather than a disabled button: on darwin desktop a button
                    // would subtract itself from the header's drag row (ui-web
                    // base.css) and leave the title inert for dragging too.
                    const liveRole = sessionRoleAvatar(summary.id, summary.roleSnapshot);
                    const harness = summary.harness;
                    const icon = harness
                      ? harnessIconSources(harness.id, summary.hostId)
                      : undefined;
                    const fallback =
                      harness && icon ? (
                        <RemotePluginIcon
                          id={harness.id}
                          src={icon.src}
                          presentationUrl={icon.presentationUrl}
                          size={16}
                          fallback={<IconDataOutlineRegular size={16} />}
                        />
                      ) : undefined;
                    const roleTooltip =
                      liveRole === undefined
                        ? undefined
                        : harness?.name
                          ? `${liveRole.name} · ${harness.name}`
                          : liveRole.name;
                    const roleBadge =
                      liveRole === undefined ? null : (
                        <RoleAvatar
                          avatar={liveRole.avatar}
                          hostId={summary.hostId}
                          hostOnline={summary.hostOnline}
                          fallback={fallback}
                          accentColor={liveRole.accentColor}
                          size={24}
                          title={roleTooltip}
                          label={roleTooltip}
                          className={css.crumbRoleAvatar}
                        />
                      );
                    const title = last ? (
                      <span
                        className={clsx(
                          css.crumb,
                          summary.subagent && css.crumbSubagent,
                          css.crumbCurrent,
                        )}
                      >
                        {summary.displayTitle}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className={clsx(css.crumb, summary.subagent && css.crumbSubagent)}
                        onClick={() => {
                          open(summary.id);
                        }}
                      >
                        {summary.displayTitle}
                      </button>
                    );
                    const lineage = last || summary.subagent;
                    const lineageOwner = {
                      lineageSessionId: summary.id,
                      displayTitle: summary.displayTitle,
                      ...(last
                        ? {}
                        : {
                            openTitle: () => {
                              open(summary.id);
                            },
                          }),
                    };
                    return (
                      <span key={summary.id} className={css.crumbSeg}>
                        {index > 0 && <span className={css.crumbSep}>/</span>}
                        {roleBadge}
                        {lineage ? (
                          summary.subagent ? (
                            renderSlot("conversation.session.header.lineage", lineageOwner, {
                              fallback: title,
                            })
                          ) : (
                            <>
                              {title}
                              {renderSlot("conversation.session.header.lineage", lineageOwner, {
                                fallback: null,
                              })}
                            </>
                          )
                        ) : (
                          title
                        )}
                      </span>
                    );
                  })}
                  {ancestry.length === 0 && <span className={css.crumbCurrent}>{sessionId}</span>}
                </nav>
                {titleNavigation}
              </div>
              <div className={css.headerActions}>
                {renderSlot("conversation.session.header.actions", {})}
              </div>
            </div>
            <div className={css.headerUtilities}>
              {renderSlot("conversation.session.header.utilities", {})}
            </div>
          </>
        )}
        {hideChrome && <div className={css.titleCenter}>{titleNavigation}</div>}
        <div className={css.headerCorner} data-conversation-header-corner="">
          <span className={css.phoneTrailingAction}>{trailingAction}</span>
          {renderSlot("conversation.session.header.corner", {})}
          {split.isSplit && split.onClosePane !== undefined && (
            <Tooltip label={t("split.closePane")} side="bottom" delayMs={400}>
              <Button
                size="sm"
                className={css.splitCloseButton}
                aria-label={t("split.closePane")}
                data-split-pane-close=""
                onClick={(event) => {
                  event.stopPropagation();
                  split.onClosePane?.();
                }}
              >
                <IconCloseOutlineRegular className={css.splitCloseIcon} />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
      {showTabs && (
        // data-conversation-tabs: marks the tab strip, which the window-chrome
        // geometry and the browser coverage lane anchor on.
        <div className={css.tabs} role="tablist" data-conversation-tabs="">
          {tabs.map((viewTab) => (
            <button
              key={viewTab.id}
              type="button"
              role="tab"
              aria-selected={viewTab.id === active?.id}
              className={clsx(css.tab, viewTab.id === active?.id && css.tabActive)}
              onClick={() => {
                selectView(viewTab.id);
              }}
            >
              {viewTab.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Renders the active Session view inside the resident scrollport and keeps
 * the input draft mirrored while blank Hero chrome is visible.
 * @param props - Strict Session input/store, view ledger, and render shares.
 * @returns the active view area, or null while the Session remains blank.
 */
export function ConversationSession(props: ConversationSessionProps) {
  return <DefaultConversationViews {...props} />;
}
