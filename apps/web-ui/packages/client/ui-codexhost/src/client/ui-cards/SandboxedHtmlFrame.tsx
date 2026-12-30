/**
 * Strictly offline sandboxed HTML micro-app frame (`sandbox="allow-scripts"`, no `allow-same-origin`).
 * - Static first-paint `--dsw-*` theme snapshot in `<head>` (zero white flash)
 * - Live `postMessage` theme/accent hot-sync without reloading iframe state
 * - `ResizeObserver` + `rAF` + `±2px` dead-band height adaptation clamped to [80, 640] (or 55dvh on narrow viewports)
 * - Per-mount nonce validation and `window.codexhostUi` bridge with readonly state restoration
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  UI_CARD_HTML_MAX_HEIGHT,
  UI_CARD_HTML_MIN_HEIGHT,
  UI_CARD_SPEC_LIMITS,
  type UiCardInteractionMode,
} from "@codexhost/shared-contracts";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { useHtmlFrameLru } from "./html-frame-lru.ts";
import { useUiCardsTranslate } from "./ui-card-labels.ts";
import { subscribeUiCardThemeChange } from "./theme-sync.ts";
import css from "./SandboxedHtmlFrame.module.css";
import {
  BRIDGE_VERSION,
  FRAME_CHANNEL,
  HOST_CHANNEL,
  buildSandboxedSrcDoc,
  readHostThemeSnapshot,
} from "./sandboxed-html-doc.ts";

export { buildSandboxedSrcDoc };

const RESIZE_DEADBAND_PX = 2;
const READY_FALLBACK_MS = 900;
const NARROW_VIEWPORT_BREAKPOINT_PX = 640;
const STATE_CHANGE_THROTTLE_MS = 100;
const MAX_STATE_CHANGE_BYTES = UI_CARD_SPEC_LIMITS.maxPayloadBytes;

export interface SandboxedHtmlSubmitPayload {
  readonly value: unknown;
  readonly summary?: string | undefined;
  readonly state?: unknown;
}

export interface SandboxedHtmlFrameProps {
  readonly html: string;
  readonly title: string;
  readonly interactionMode: UiCardInteractionMode;
  readonly initialHeight?: number | undefined;
  readonly minHeight?: number | undefined;
  readonly maxHeight?: number | undefined;
  readonly initialState?: unknown;
  readonly readonly?: boolean | undefined;
  readonly fillContainer?: boolean | undefined;
  readonly resetKey?: number | undefined;
  readonly onSubmit?: ((payload: SandboxedHtmlSubmitPayload) => void) | undefined;
  readonly onDismiss?: ((reason?: string) => void) | undefined;
  readonly onStateChange?:
    ((state: unknown, options?: { readonly notify?: boolean }) => void) | undefined;
  readonly onOverflowChange?: ((overflowing: boolean) => void) | undefined;
  readonly onMeasuredHeight?: ((height: number) => void) | undefined;
  readonly className?: string | undefined;
}

function computeMaxFrameHeight(): number {
  if (typeof window === "undefined") return UI_CARD_HTML_MAX_HEIGHT;
  if (window.innerWidth <= NARROW_VIEWPORT_BREAKPOINT_PX) {
    return Math.max(
      UI_CARD_HTML_MIN_HEIGHT,
      Math.min(UI_CARD_HTML_MAX_HEIGHT, Math.round(window.innerHeight * 0.55)),
    );
  }
  return UI_CARD_HTML_MAX_HEIGHT;
}

function clampHeight(height: number, maxHeight: number): number {
  if (!Number.isFinite(height)) return UI_CARD_HTML_MIN_HEIGHT;
  return Math.max(UI_CARD_HTML_MIN_HEIGHT, Math.min(maxHeight, Math.ceil(height)));
}

function isStateWithinByteLimit(value: unknown, maxBytes: number): boolean {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (serialized === undefined) return true;
  if (serialized.length > maxBytes) return false;
  if (serialized.length * 3 <= maxBytes) return true;
  return new TextEncoder().encode(serialized).byteLength <= maxBytes;
}

function canUseBlobUrl(): boolean {
  return (
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof URL.revokeObjectURL === "function"
  );
}

const iframeIsolation = {
  credentialless: true,
  allow: "",
  sandbox: "allow-scripts",
  referrerPolicy: "no-referrer",
} as const;

function SuspendedPreview({
  title,
  className,
  reload,
}: Pick<SandboxedHtmlFrameProps, "title" | "className"> & { reload: () => void }): ReactNode {
  const t = useUiCardsTranslate();
  return (
    <div className={clsx(css.root, css.placeholder, className)}>
      <span title={title}>{title}</span>
      <Button variant="outline" size="sm" onClick={reload} onFocus={reload}>
        {t("uiCards.html.reloadPreview")}
      </Button>
    </div>
  );
}

export function SandboxedHtmlFrame(props: SandboxedHtmlFrameProps): ReactNode {
  const { active, reload, touch } = useHtmlFrameLru(props);
  // The parent draft notification can still be throttled when a frame is evicted.
  const { html, resetKey, initialState } = props;
  const draft = useRef({ html, resetKey, initialState, state: initialState });
  const previous = draft.current;
  if (
    previous.html !== html ||
    previous.resetKey !== resetKey ||
    previous.initialState !== initialState ||
    props.readonly
  ) {
    draft.current = { html, resetKey, initialState, state: initialState };
  }
  if (!active)
    return <SuspendedPreview title={props.title} className={props.className} reload={reload} />;
  return (
    <ActiveFrame
      {...props}
      initialState={draft.current.state}
      onAccess={touch}
      onStateChange={(state, options) => {
        draft.current.state = state;
        props.onStateChange?.(state, options);
      }}
    />
  );
}

function ActiveFrame({
  onAccess,
  html,
  title,
  interactionMode,
  initialHeight,
  minHeight,
  maxHeight: maxHeightProp,
  initialState,
  readonly = false,
  fillContainer = false,
  resetKey = 0,
  onSubmit,
  onDismiss,
  onStateChange,
  onOverflowChange,
  onMeasuredHeight,
  className,
}: SandboxedHtmlFrameProps & { onAccess: () => void }): ReactNode {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const initialStateRef = useRef<unknown>(initialState);
  initialStateRef.current = initialState;

  const callbacksRef = useRef({
    onSubmit,
    onDismiss,
    onStateChange,
    onOverflowChange,
    onMeasuredHeight,
  });
  callbacksRef.current = {
    onSubmit,
    onDismiss,
    onStateChange,
    onOverflowChange,
    onMeasuredHeight,
  };

  // Token and srcDoc regenerate only when content, readonly mode, fill mode, or explicit reset changes.
  // Theme switches flow strictly through postMessage so form inputs never reset.
  const { token, srcDoc, initialThemeSignature } = useMemo(() => {
    const nextToken = randomUUID();
    const initialTheme = readHostThemeSnapshot();
    const doc = buildSandboxedSrcDoc({
      html,
      token: nextToken,
      initialTheme,
      initialState: initialStateRef.current,
      viewportHeight: clampHeight(initialHeight ?? 240, maxHeightProp ?? computeMaxFrameHeight()),
      readonly,
      fillContainer,
    });
    return {
      token: nextToken,
      srcDoc: doc,
      initialThemeSignature: JSON.stringify(initialTheme),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, readonly, fillContainer, resetKey]);

  const useBlobUrl = canUseBlobUrl();
  const [blobFrame, setBlobFrame] = useState<{
    readonly token: string;
    readonly url: string;
  } | null>(null);
  const [ready, setReady] = useState(false);
  const lastThemeSignatureRef = useRef(initialThemeSignature);
  const [height, setHeight] = useState<number>(() => {
    const maxH = computeMaxFrameHeight();
    return clampHeight(initialHeight ?? 240, maxH);
  });
  const heightRef = useRef(height);
  heightRef.current = height;
  const overflowingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const pendingRawHeightRef = useRef<number | null>(null);
  const stateTimerRef = useRef<number | null>(null);
  const pendingStateRef = useRef<unknown>(undefined);
  const hasPendingStateRef = useRef(false);

  // Serve sandboxed HTML through a same-origin blob: URL so native mobile WebView navigation
  // guards (which allow same-origin http(s) and local sub-frame blob: URLs, not about:srcdoc)
  // render the card while `sandbox="allow-scripts"` keeps the iframe in an opaque null origin.
  useEffect(() => {
    if (!useBlobUrl) {
      setBlobFrame(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([srcDoc], { type: "text/html;charset=utf-8" }));
    setBlobFrame({ token, url });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [srcDoc, token, useBlobUrl]);

  useEffect(() => {
    setReady(false);
    overflowingRef.current = false;
    callbacksRef.current.onOverflowChange?.(false);
    const timer = window.setTimeout(() => {
      setReady(true);
    }, READY_FALLBACK_MS);
    return () => {
      window.clearTimeout(timer);
      if (stateTimerRef.current !== null) {
        window.clearTimeout(stateTimerRef.current);
        stateTimerRef.current = null;
      }
      pendingStateRef.current = undefined;
      hasPendingStateRef.current = false;
      if (overflowingRef.current) callbacksRef.current.onOverflowChange?.(false);
    };
  }, [token]);

  const pushTheme = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const snapshot = readHostThemeSnapshot();
    const signature = JSON.stringify(snapshot);
    if (signature === lastThemeSignatureRef.current) return;
    lastThemeSignatureRef.current = signature;
    win.postMessage(
      { v: BRIDGE_VERSION, channel: HOST_CHANNEL, token, type: "theme", ...snapshot },
      "*",
    );
  }, [token]);

  // Message channel: strict source + per-mount nonce verification and type allowlist.
  useEffect(() => {
    const applyMeasuredHeight = (rawHeight: number): void => {
      if (fillContainer) return;
      callbacksRef.current.onMeasuredHeight?.(rawHeight);
      const maxHeight = maxHeightProp ?? computeMaxFrameHeight();
      const clamped = clampHeight(rawHeight, maxHeight);
      const nextOverflowing = rawHeight > maxHeight + RESIZE_DEADBAND_PX;
      if (nextOverflowing !== overflowingRef.current) {
        overflowingRef.current = nextOverflowing;
        callbacksRef.current.onOverflowChange?.(nextOverflowing);
        const win = iframeRef.current?.contentWindow;
        if (win) {
          win.postMessage(
            {
              v: BRIDGE_VERSION,
              channel: HOST_CHANNEL,
              token,
              type: "overflow",
              scrollable: nextOverflowing,
            },
            "*",
          );
        }
      }
      if (Math.abs(clamped - heightRef.current) > RESIZE_DEADBAND_PX) {
        heightRef.current = clamped;
        setHeight(clamped);
      }
    };

    const scheduleHeight = (rawHeight: number): void => {
      pendingRawHeightRef.current = rawHeight;
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        const measured = pendingRawHeightRef.current;
        pendingRawHeightRef.current = null;
        if (measured !== null) applyMeasuredHeight(measured);
      });
    };

    const scheduleStateChange = (nextState: unknown): void => {
      if (!isStateWithinByteLimit(nextState, MAX_STATE_CHANGE_BYTES)) return;
      // Persist immediately to the shared draft store without triggering a React re-render so
      // inline <-> stage switches within the throttle window always mount with the latest state.
      callbacksRef.current.onStateChange?.(nextState, { notify: false });
      pendingStateRef.current = nextState;
      hasPendingStateRef.current = true;
      if (stateTimerRef.current !== null) return;
      stateTimerRef.current = window.setTimeout(() => {
        stateTimerRef.current = null;
        if (!hasPendingStateRef.current) return;
        const latest = pendingStateRef.current;
        pendingStateRef.current = undefined;
        hasPendingStateRef.current = false;
        callbacksRef.current.onStateChange?.(latest);
      }, STATE_CHANGE_THROTTLE_MS);
    };

    const onMessage = (event: MessageEvent): void => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg: unknown = event.data;
      if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return;
      const record = msg as Record<string, unknown>;
      if (record.v !== BRIDGE_VERSION || record.channel !== FRAME_CHANNEL || record.token !== token)
        return;

      switch (record.type) {
        case "access":
          onAccess();
          break;
        case "ready":
        case "resize": {
          if (record.type === "ready") {
            setReady(true);
            pushTheme();
          }
          if (
            typeof record.height === "number" &&
            Number.isFinite(record.height) &&
            record.height > 0
          ) {
            scheduleHeight(record.height);
          }
          break;
        }
        case "state": {
          if (!readonly) {
            scheduleStateChange(record.state);
          }
          break;
        }
        case "submit": {
          if (!readonly && interactionMode === "blocking") {
            callbacksRef.current.onSubmit?.({
              value: record.value,
              ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
              ...(Object.prototype.hasOwnProperty.call(record, "state")
                ? { state: record.state }
                : {}),
            });
          }
          break;
        }
        case "dismiss": {
          if (!readonly && interactionMode === "blocking") {
            callbacksRef.current.onDismiss?.(
              typeof record.reason === "string" ? record.reason : undefined,
            );
          }
          break;
        }
        default:
          break;
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [fillContainer, interactionMode, maxHeightProp, onAccess, pushTheme, readonly, token]);

  // Live theme hot-sync via postMessage (never reloads the iframe).
  useEffect(() => {
    let themeRafId: number | null = null;
    lastThemeSignatureRef.current = initialThemeSignature;

    const scheduleThemePush = (): void => {
      if (themeRafId !== null) return;
      themeRafId = window.requestAnimationFrame(() => {
        themeRafId = null;
        pushTheme();
      });
    };

    const unsubBridge = subscribeUiCardThemeChange(scheduleThemePush);

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      observer = new MutationObserver(scheduleThemePush);
      if (document.body) {
        observer.observe(document.body, {
          attributes: true,
          attributeFilter: ["data-ds-dark-theme", "style", "class"],
        });
      }
      if (document.documentElement) {
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["class", "style", "data-dsh-accent-color"],
        });
      }
    }

    return () => {
      unsubBridge();
      observer?.disconnect();
      if (themeRafId !== null) {
        window.cancelAnimationFrame(themeRafId);
        themeRafId = null;
      }
    };
  }, [initialThemeSignature, pushTheme]);

  const effectiveMaxHeight = maxHeightProp ?? computeMaxFrameHeight();
  const displayHeight =
    minHeight !== undefined
      ? clampHeight(Math.max(height, minHeight), effectiveMaxHeight)
      : Math.min(height, effectiveMaxHeight);

  const containerStyle: CSSProperties | undefined = fillContainer
    ? undefined
    : { height: `${String(displayHeight)}px` };

  const activeBlobUrl = useBlobUrl && blobFrame?.token === token ? blobFrame.url : undefined;

  return (
    <div
      className={clsx(css.root, fillContainer && css.fill, className)}
      style={containerStyle}
      data-sandbox-ready={ready ? "true" : "false"}
      data-sandbox-readonly={readonly ? "true" : undefined}
    >
      {(!useBlobUrl || activeBlobUrl) && (
        <iframe
          key={activeBlobUrl ?? token}
          ref={iframeRef}
          className={css.iframe}
          title={title}
          {...iframeIsolation}
          onFocus={onAccess}
          onPointerEnter={onAccess}
          src={activeBlobUrl}
          srcDoc={useBlobUrl ? undefined : srcDoc}
        />
      )}
    </div>
  );
}
