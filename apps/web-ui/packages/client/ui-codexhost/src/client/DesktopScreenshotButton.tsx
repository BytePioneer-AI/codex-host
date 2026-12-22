/** Minimal eager composer toolbar trigger for Desktop Screenshot (heavy viewer/picker stay lazy). */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  IconLoadingOutlineRegular,
  rankByName,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  InputTriggerCandidate,
  InputTriggerServiceContract,
} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import type { DesktopScreenshot } from "./desktop-screenshot.ts";
import css from "./DesktopScreenshot.module.css";

export interface DesktopScreenshotFace {
  screenshot: DesktopScreenshot;
  /** Register a browser file as a draft attachment of one Session, or release it again. */
  drafts: {
    create(sessionId: string, file: File): readonly { readonly id: string }[];
    release(drafts: readonly { readonly id: string }[]): void;
  };
}
type Locale = PropsLocale<"codexhostImport">;

export interface DesktopScreenshotButtonFace extends DesktopScreenshotFace {
  registerSource: InputTriggerServiceContract["registerSource"];
}

export function DesktopScreenshotButton({
  screenshot,
  registerSource,
  sessionId,
  overflowActions = false,
  draftCollapsed = false,
  t,
}: PropsRuntime<"conversation.input.right"> & DesktopScreenshotButtonFace & Locale) {
  const state = useSyncExternalStore(screenshot.subscribe, screenshot.getSnapshot);
  const sourceId = useId();
  const capture = useCallback(() => {
    if (sessionId !== undefined && !draftCollapsed) void screenshot.requestCapture(sessionId);
  }, [screenshot, sessionId, draftCollapsed]);
  const live = useRef({ sessionId, overflowActions, draftCollapsed, t, capture });
  live.current = { sessionId, overflowActions, draftCollapsed, t, capture };
  useLayoutEffect(() => {
    if (!overflowActions || draftCollapsed) return;
    return registerSource({
      trigger: "/",
      name: `desktop-screenshot:${sourceId}`,
      launcher: "command",
      // Launcher groups start with interface actions at 0, then native commands/Skills.
      launcherOrder: -10,
      showGroupTitle: false,
      candidates: async (session, request) => {
        const current = live.current;
        if (
          request.launcher !== "command" ||
          !current.overflowActions ||
          session.sessionId !== current.sessionId
        )
          return [];
        const pending = screenshot.getSnapshot().pending;
        const items: InputTriggerCandidate[] = [
          {
            name: "desktop-screenshot",
            label: current.t("desktop.label"),
            showAlias: false,
            description: pending ? current.t("desktop.pending") : undefined,
            busy: pending,
            icon: DesktopScreenshotIcon,
          },
        ];
        return rankByName(items, request.query);
      },
      subscribeCandidates: (_session, listener) => {
        let pending = screenshot.getSnapshot().pending;
        return screenshot.subscribe(() => {
          const next = screenshot.getSnapshot().pending;
          if (pending === next) return;
          pending = next;
          listener();
        });
      },
      onPick: (pick) => {
        const current = live.current;
        if (
          current.overflowActions &&
          !current.draftCollapsed &&
          pick.session.sessionId === current.sessionId
        )
          current.capture();
        return "handled";
      },
    });
  }, [registerSource, screenshot, sourceId, overflowActions, draftCollapsed]);
  // A late capture from the previous conversation must not enter the new one.
  useLayoutEffect(
    () => () => {
      if (sessionId !== undefined) screenshot.close(sessionId);
    },
    [screenshot, sessionId],
  );
  const seconds = useElapsedSeconds(state.startedAt);
  if (sessionId === undefined) return null;
  return (
    <Tooltip
      portal
      disabled={overflowActions}
      side="top"
      label={t(state.pending ? "desktop.pending" : "desktop.label")}
    >
      <button
        type="button"
        className={state.pending ? `${css.entry} ${css.entryBusy}` : css.entry}
        aria-label={t("desktop.label")}
        aria-busy={state.pending}
        disabled={draftCollapsed}
        data-composer-overflow-action
        onMouseDown={(event) => event.preventDefault()}
        onClick={capture}
      >
        {state.pending ? (
          <>
            <span className={css.spinner} aria-hidden="true">
              <IconLoadingOutlineRegular size={16} />
            </span>
            <span className={css.elapsed}>{seconds}s</span>
          </>
        ) : (
          <DesktopScreenshotIcon size={16} />
        )}
      </button>
    </Tooltip>
  );
}

function DesktopScreenshotIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <rect x="2" y="3" width="16" height="11" rx="2" />
      <path d="M10 14v3M6 17h8" />
    </svg>
  );
}

/** Whole seconds since `startedAt`, ticking once a second while it is set. */
export function useElapsedSeconds(startedAt: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return startedAt === undefined ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
}
