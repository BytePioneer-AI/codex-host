/**
 * 1-on-1 conversation header quick-entry button (`conversation.session.header.utilities`, order 75).
 * Returns `null` when the session is blank or has zero artifacts; otherwise opens an anchored
 * popover (desktop MenuSurface, <=720px mobile BottomSheet) listing this session's artifacts.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { ArrowRight01Icon, ArrowUpRight01Icon, Layers01Icon } from "@hugeicons/core-free-icons";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BottomSheet,
  Button,
  MenuSurface,
  SlidingListHighlight,
  Tooltip,
  UiIcon,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
  usePortalContainer,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import { artifactKindIcon, formatArtifactRelativeTime } from "../artifact-format.ts";
import { artifactsStore } from "../artifacts-store.ts";
import { parseArtifactSessionIdentity } from "../session-binding.ts";
import { useSessionArtifacts } from "../use-session-artifacts.ts";
import css from "./SessionArtifactsButton.module.css";

const MOBILE_QUERY = "(max-width: 720px)";
const POPOVER_EXIT_MS = 140;

function useIsMobileViewport(): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(MOBILE_QUERY).matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(MOBILE_QUERY);
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent): void => setMatches(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return matches;
}

type SessionArtifactsButtonProps = PropsRuntime<"conversation.session.header.utilities"> &
  PropsLocale<"codexhostArtifacts">;

export function SessionArtifactsButton({
  sessionId,
  useSession,
  t,
}: SessionArtifactsButtonProps): ReactNode {
  const sessionBlank = useSession((s) => s.blank);
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobileViewport();
  const portalContainer = usePortalContainer();
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const sessionIdStr = String(sessionId);
  const identity = parseArtifactSessionIdentity(sessionIdStr);
  const { items } = useSessionArtifacts({
    scope: "session",
    sessionId: sessionIdStr,
    enabled: !sessionBlank,
  });

  useEffect(() => {
    setOpen(false);
  }, [sessionIdStr]);

  useEffect(() => {
    if (items.length === 0 && open) {
      setOpen(false);
    }
  }, [items.length, open]);

  const desktopOpen = open && !isMobile;
  const { mounted: desktopMounted, leaving: desktopLeaving } = usePresenceExit(
    desktopOpen,
    POPOVER_EXIT_MS,
  );

  const placement = useAnchoredPosition({
    open: desktopOpen,
    anchorRef,
    panelRef: popoverRef,
    side: "bottom",
    align: "end",
    gap: 8,
    margin: 12,
  });

  useDismissOnOutsidePointer(anchorRef, desktopOpen, setOpen, popoverRef);

  useEffect(() => {
    if (!desktopOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [desktopOpen]);

  if (sessionBlank || items.length === 0) {
    return null;
  }

  const count = items.length;
  const tooltipLabel = t("session.buttonTooltip", { count });
  const title = t("session.popoverTitle");

  const handleSelectArtifact = (item: ArtifactSummary): void => {
    setOpen(false);
    artifactsStore.openArtifact({
      artifactId: item.id,
      hostId: identity.hostId,
      sessionId: sessionIdStr,
      mode: "read",
    });
  };

  const handleOpenLibrary = (): void => {
    setOpen(false);
    artifactsStore.openLibrary();
  };

  const renderListBody = (): ReactNode => (
    <div className={css.panel}>
      <SlidingListHighlight className={css.list} role="list">
        {items.map((item) => {
          const kindLabel = t(`kind.${item.kind}`);
          const timeText = formatArtifactRelativeTime(item.updatedAt, t);
          return (
            <button
              key={item.id}
              type="button"
              role="listitem"
              className={css.row}
              data-slide-item=""
              data-session-artifact-item={item.id}
              onClick={() => handleSelectArtifact(item)}
            >
              <span className={css.rowIcon} data-kind={item.kind} aria-hidden="true">
                {artifactKindIcon(item.kind, 14)}
              </span>
              <span className={css.rowMain}>
                <span className={css.rowTitle} title={item.title}>
                  {item.title}
                </span>
                <span className={css.rowMeta}>
                  <span className={css.rowKind}>{kindLabel}</span>
                  <span className={css.metaSep} aria-hidden="true">
                    ·
                  </span>
                  <span className={css.rowVersion}>
                    {t("version.label", { version: item.headVersion })}
                  </span>
                  {timeText.length > 0 && (
                    <>
                      <span className={css.metaSep} aria-hidden="true">
                        ·
                      </span>
                      <span className={css.rowTime}>{timeText}</span>
                    </>
                  )}
                </span>
              </span>
              <span className={css.rowChevron} aria-hidden="true">
                <UiIcon icon={ArrowRight01Icon} size={14} />
              </span>
            </button>
          );
        })}
      </SlidingListHighlight>

      <div className={css.footer}>
        <Button variant="ghost" size="sm" className={css.libraryBtn} onClick={handleOpenLibrary}>
          <span>{t("session.openLibrary")}</span>
          <UiIcon icon={ArrowUpRight01Icon} size={13} />
        </Button>
      </div>
    </div>
  );

  return (
    <>
      <Tooltip label={tooltipLabel} side="bottom" align="end" portal>
        <button
          ref={anchorRef}
          type="button"
          className={clsx(css.triggerBtn, open && css.triggerBtnActive)}
          aria-label={tooltipLabel}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-session-artifacts-trigger=""
          onClick={(event) => {
            event.stopPropagation();
            setOpen((prev) => !prev);
          }}
        >
          <UiIcon icon={Layers01Icon} size={15} />
          <span className={css.countPill} data-session-artifacts-count={String(count)}>
            {String(count)}
          </span>
        </button>
      </Tooltip>

      {desktopMounted &&
        createPortal(
          <MenuSurface
            ref={popoverRef}
            role="dialog"
            aria-label={title}
            material="solid"
            animateSide="bottom"
            animateAlign="end"
            data-leaving={desktopLeaving ? "true" : undefined}
            className={css.popover}
            style={{
              position: "fixed",
              ...(placement ?? {}),
              visibility: placement !== null ? "visible" : "hidden",
            }}
          >
            <div className={css.popoverHeader}>
              <div className={css.headerLead}>
                <span className={css.popoverTitle}>{title}</span>
                <span className={css.headerCount}>{String(count)}</span>
              </div>
            </div>
            {renderListBody()}
          </MenuSurface>,
          portalContainer,
        )}

      {isMobile && (
        <BottomSheet
          open={open}
          onClose={() => setOpen(false)}
          title={title}
          dataSheet="session-artifacts"
          header={
            <div className={css.sheetHeader}>
              <div className={css.headerLead}>
                <span className={css.popoverTitle}>{title}</span>
                <span className={css.headerCount}>{String(count)}</span>
              </div>
            </div>
          }
        >
          <div className={css.sheetBody}>{renderListBody()}</div>
        </BottomSheet>
      )}
    </>
  );
}
