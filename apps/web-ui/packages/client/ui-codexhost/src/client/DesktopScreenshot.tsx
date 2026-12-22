import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  IconCloseOutlineRegular,
  IconLoadingOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  DesktopScreenshotButton,
  useElapsedSeconds,
  type DesktopScreenshotButtonFace,
  type DesktopScreenshotFace,
} from "./DesktopScreenshotButton.tsx";
import { DesktopDisplayPicker } from "./DesktopDisplayPicker.tsx";
import { DesktopScreenshotViewer } from "./DesktopScreenshotViewer.tsx";
import css from "./DesktopScreenshot.module.css";

export { DesktopScreenshotButton, type DesktopScreenshotButtonFace, type DesktopScreenshotFace };

type Locale = PropsLocale<"codexhostImport">;

const FLOAT_SIZE = 60;
const FLOAT_MARGIN = 8;
/** Pointer travel below which a press is a tap rather than a drag. */
const DRAG_THRESHOLD = 6;

interface FloatPosition {
  readonly x: number;
  readonly y: number;
}

/** Last dragged spot, kept across screenshots and conversation switches. */
let rememberedPosition: FloatPosition | undefined;

function clampPosition(position: FloatPosition): FloatPosition {
  return {
    x: Math.min(
      Math.max(position.x, FLOAT_MARGIN),
      Math.max(FLOAT_MARGIN, window.innerWidth - FLOAT_SIZE - FLOAT_MARGIN),
    ),
    y: Math.min(
      Math.max(position.y, FLOAT_MARGIN),
      Math.max(FLOAT_MARGIN, window.innerHeight - FLOAT_SIZE - FLOAT_MARGIN),
    ),
  };
}

function defaultPosition(): FloatPosition {
  return { x: window.innerWidth - FLOAT_SIZE - 12, y: 72 };
}

/**
 * Floating bubble for the latest desktop screenshot. Tapping it enlarges the
 * image, the corner cross closes it, and dragging moves it out of the way.
 */
export function DesktopScreenshotPreview({
  screenshot,
  drafts,
  inputActions,
  useInput,
  sessionId,
  draftCollapsed,
  t,
}: PropsRuntime<"conversation.input.notice"> & DesktopScreenshotFace & Locale) {
  const state = useSyncExternalStore(screenshot.subscribe, screenshot.getSnapshot);
  const { image, displays, pending, progress, error } = state;
  const seconds = useElapsedSeconds(state.startedAt);
  const [position, setPosition] = useState<FloatPosition>(() =>
    clampPosition(rememberedPosition ?? defaultPosition()),
  );
  const [open, setOpen] = useState(false);
  const collapsedRef = useRef(draftCollapsed);
  collapsedRef.current = draftCollapsed;
  const activeSessionRef = useRef(sessionId);
  useLayoutEffect(() => {
    activeSessionRef.current = sessionId;
    return () => {
      activeSessionRef.current = undefined;
    };
  }, [sessionId]);
  const draftIsEmpty = useInput((input) => input.draft.trim() === "");
  // A freshly captured image opens at once; remounting with an old one does not.
  const shown = useRef(image?.url);
  useEffect(() => {
    if (image === undefined || image.url === shown.current) return;
    shown.current = image.url;
    if (!draftCollapsed) setOpen(true);
  }, [image, draftCollapsed]);
  useEffect(() => {
    if (draftCollapsed) setOpen(false);
  }, [draftCollapsed]);
  const drag = useRef<
    | {
        pointer: number;
        dx: number;
        dy: number;
        x: number;
        y: number;
        moved: boolean;
      }
    | undefined
  >(undefined);

  useEffect(() => {
    const keepInView = (): void => setPosition((current) => clampPosition(current));
    window.addEventListener("resize", keepInView);
    return () => window.removeEventListener("resize", keepInView);
  }, []);

  if (draftCollapsed || sessionId === undefined || state.sessionId !== sessionId) return null;
  const hasPicker = displays !== undefined && displays.length > 1;
  if (image === undefined && !pending && error === undefined && !hasPicker) return null;

  const activate = (): void => {
    if (pending) return;
    if (error !== undefined || image === undefined) void screenshot.refresh(sessionId);
    else setOpen(true);
  };
  const addToDraft = (blob: Blob): string | null => {
    if (collapsedRef.current || activeSessionRef.current !== sessionId) {
      return t("desktop.attach.blocked");
    }
    const file = new File([blob], `desktop-screenshot-${String(Date.now())}.png`, {
      type: "image/png",
    });
    const created = drafts.create(sessionId, file);
    if (inputActions.addAttachments(created.map((draft) => draft.id as never))) return null;
    drafts.release(created);
    return t("desktop.attach.blocked");
  };
  const title =
    pending && progress !== undefined
      ? t("desktop.transferring", {
          loaded: formatMegabytes(progress.loaded),
          total: progress.total === undefined ? "?" : formatMegabytes(progress.total),
        })
      : pending
        ? t("desktop.pending")
        : error !== undefined
          ? `${t(`desktop.error.${error}`)} ${t("desktop.refresh")}`
          : image === undefined
            ? t("desktop.label")
            : t("desktop.captured", { time: new Date(image.capturedAt).toLocaleString() });

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || (event.target as HTMLElement).closest("[data-float-close]")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointer: event.pointerId,
      dx: event.clientX - position.x,
      dy: event.clientY - position.y,
      x: event.clientX,
      y: event.clientY,
      moved: false,
    };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const current = drag.current;
    if (current?.pointer !== event.pointerId) return;
    if (
      !current.moved &&
      Math.hypot(event.clientX - current.x, event.clientY - current.y) < DRAG_THRESHOLD
    )
      return;
    current.moved = true;
    setPosition(clampPosition({ x: event.clientX - current.dx, y: event.clientY - current.dy }));
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    const current = drag.current;
    if (current?.pointer !== event.pointerId) return;
    drag.current = undefined;
    if (current.moved) rememberedPosition = position;
    else if (!cancelled) activate();
  };

  return createPortal(
    <>
      {(image !== undefined || pending || error !== undefined) && (
        <div
          className={css.float}
          style={{ left: position.x, top: position.y }}
          role="group"
          aria-label={t("desktop.label")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(event) => onPointerEnd(event, false)}
          onPointerCancel={(event) => onPointerEnd(event, true)}
        >
          <button
            type="button"
            className={css.bubble}
            aria-label={
              image !== undefined && !pending && error === undefined ? t("desktop.enlarge") : title
            }
            aria-busy={pending}
            title={title}
            data-error={error !== undefined || undefined}
            onClick={(event) => {
              // Keyboard activation only; pointer taps are resolved on pointerup.
              if (event.detail === 0) activate();
            }}
          >
            {image !== undefined && <img src={image.url} alt="" draggable={false} />}
            {pending && (
              <span className={css.busy}>
                <span className={css.spinner} aria-hidden="true">
                  <IconLoadingOutlineRegular size={16} />
                </span>
                <span className={css.elapsed}>{seconds}s</span>
              </span>
            )}
            {!pending && error !== undefined && <span className={css.alert}>!</span>}
          </button>
          <button
            type="button"
            className={css.dismiss}
            data-float-close
            aria-label={t("desktop.close")}
            onClick={() => screenshot.close(sessionId)}
          >
            <IconCloseOutlineRegular size={10} />
          </button>
          {error !== undefined && !pending && (
            <p role="status" className={css.caption}>
              {t(`desktop.error.${error}`)}
            </p>
          )}
        </div>
      )}
      {hasPicker && (
        <DesktopDisplayPicker
          displays={displays}
          t={t}
          onSelect={(display) => void screenshot.pickDisplay(sessionId, display)}
          onCancel={screenshot.dismissDisplayPicker}
        />
      )}
      {open && image !== undefined && (
        <DesktopScreenshotViewer
          src={image.url}
          display={image.display}
          t={t}
          onClose={() => setOpen(false)}
          onAttach={(blob) => addToDraft(blob)}
          onSend={async (blob, message) => {
            const failure = addToDraft(blob);
            if (failure !== null) return failure;
            if (message !== "") {
              // Append after whatever is already typed, then let the editor settle before submitting.
              const span = inputActions.captureInsertion("end");
              const text = draftIsEmpty ? message : `\n${message}`;
              if (!inputActions.insertText(text, span)) return t("desktop.attach.blocked");
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
            if (collapsedRef.current || activeSessionRef.current !== sessionId) {
              return t("desktop.attach.blocked");
            }
            inputActions.submit();
            return null;
          }}
        />
      )}
    </>,
    document.body,
  );
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}
