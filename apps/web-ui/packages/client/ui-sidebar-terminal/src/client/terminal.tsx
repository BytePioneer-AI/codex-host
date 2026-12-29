/** Sidebar terminal screen and connection recovery. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import {
  Button,
  createShellResizeDeferrer,
  IconPlusOutlineRegular,
  isMobileDevice,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  TerminalViewState,
  TerminalView,
} from "@deepseek-ai/dsh-api-terminal-controller/client";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { ThemeSnapshot } from "@deepseek-ai/dsh-client-ui-theme/client";
import type { TerminalBodyInjected } from "./face.ts";
import type {} from "./locales.ts";
import "@xterm/xterm/css/xterm.css";
import css from "./terminal.module.css";
import { TerminalTheme } from "./terminal-theme.ts";
import { observeTerminalCursor } from "./terminal-cursor.ts";
import { MobileTerminalComposer } from "./MobileTerminalComposer.tsx";
import type { MobileTerminalDraft } from "./mobile-terminal-draft.ts";
import { observeMobileTerminalViewport } from "./mobile-terminal-viewport.ts";

/** Standard sidebar owner share plus terminal model and localized copy. */
export type TerminalBodyProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsLocale<"sidebarTerminal"> &
  InjectFace<TerminalBodyInjected>;

/**
 * Render the retained terminal with the application theme.
 * @param props - sidebar occurrence, model lookup and translated copy.
 * @returns the terminal screen and any pending or exceptional state.
 */
export function TerminalBody({
  useTabInfo,
  useTerminal,
  useTheme,
  view,
  draft,
  t,
}: TerminalBodyProps): ReactNode {
  const { tab } = useTabInfo();
  const theme = useTheme((value) => value);
  const model = view(tab.id);
  const state = useTerminal(tab.id);
  useEffect(() => model.mount(), [model]);
  if (state === undefined) return null;
  const newTerminal = (
    <Button
      variant="primary"
      size={state.issue === "missingTerminal" ? "md" : "sm"}
      icon={
        <span className={css.actionIcon} aria-hidden="true">
          <IconPlusOutlineRegular />
        </span>
      }
      onClick={() => {
        tab.actions.openTab("terminal", { replaceTab: true });
      }}
    >
      {t("new")}
    </Button>
  );
  if (state.issue === "missingTerminal")
    return (
      <section className={css.root} data-sidebar-terminal>
        <div className={css.empty}>
          <svg width="36" height="36" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <rect x="3" y="5" width="22" height="19" rx="3" fill="#17191d" />
            <path
              d="m8 10 4 4-4 4M15 18h5"
              stroke="#fff"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <p className={css.emptyMessage} role="alert">
            {t("missingTerminal")}
          </p>
          {newTerminal}
        </div>
      </section>
    );
  const error =
    state.phase === "disconnected"
      ? undefined
      : state.issue === undefined
        ? (state.error ?? state.info?.error)
        : t(state.issue);
  let status: string | undefined;
  if (state.phase === "idle" || state.phase === "loading") status = t("loading");
  else if (
    state.phase === "creating" ||
    state.phase === "connecting" ||
    state.phase === "disconnected"
  )
    status = t(state.phase);
  else if (state.info?.state === "exited")
    status = t("exited", { code: String(state.info.exitCode ?? "—") });
  else if (state.info?.state === "failed") status = t("unavailable");
  else if (state.phase === "closed") status = t("closed");
  const ended = state.info?.state === "exited" || state.phase === "closed";
  const retry = !ended && (state.phase === "failed" || state.phase === "disconnected");
  const readOnly =
    state.phase === "connected" && state.info?.state === "running" && !state.writable;
  return (
    <section className={css.root} data-sidebar-terminal>
      {(status !== undefined || retry || readOnly) && (
        <div className={css.status} role="status">
          {status}
          {readOnly && (
            <>
              {t("readonly")}{" "}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  model.connect();
                }}
              >
                {t("control")}
              </Button>
            </>
          )}
          {retry &&
            (state.info === undefined ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  void model.refresh();
                }}
              >
                {t(state.phase === "disconnected" ? "reconnect" : "retry")}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  model.connect();
                }}
              >
                {t("reconnect")}
              </Button>
            ))}
          {ended && newTerminal}
        </div>
      )}
      {state.info !== undefined && (
        <TerminalScreen
          state={state}
          model={model}
          visible={tab.visible}
          label={t("title")}
          theme={theme}
          draft={draft(tab.id)}
          t={t}
        />
      )}
      {error !== undefined && (
        <p className={css.error} role="alert">
          {t("failed", { message: error })}
        </p>
      )}
    </section>
  );
}

function shouldBlinkCursor(visible: boolean, writable: boolean): boolean {
  if (!visible || !writable) return false;
  if (typeof document === "undefined") return true;
  if (document.hidden) return false;
  if (document.documentElement?.hasAttribute("data-codexhost-window-hidden")) return false;
  if (typeof document.hasFocus === "function" && !document.hasFocus()) return false;
  return true;
}

/* oxlint-disable typescript/no-non-null-assertion -- React sets the DOM ref, then these effects initialize and use the emulator. */
function TerminalScreen({
  state,
  model,
  visible,
  label,
  theme,
  draft,
  t,
}: {
  state: TerminalViewState;
  model: TerminalView;
  visible: boolean;
  label: string;
  theme: ThemeSnapshot;
  draft: MobileTerminalDraft;
  t: TerminalBodyProps["t"];
}): ReactNode {
  const [mobile] = useState(isMobileDevice);
  const element = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | undefined>(undefined);
  const submission = useRef<AbortController | undefined>(undefined);
  const fit = useRef<FitAddon | undefined>(undefined);
  const colors = useRef<TerminalTheme | undefined>(undefined);
  const lastRevision = useRef(0);
  const current = useRef({ state, visible });
  current.current = { state, visible };

  useLayoutEffect(() => {
    const node = element.current!;
    const xterm = new Terminal({
      minimumContrastRatio: 4.5,
      cursorBlink: shouldBlinkCursor(current.current.visible, current.current.state.writable),
      fontSize: 13,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      scrollback: current.current.state.environment?.scrollback ?? 0,
    });
    const addon = new FitAddon();
    xterm.loadAddon(addon);
    xterm.open(node);
    const palette = new TerminalTheme(xterm);
    colors.current = palette;
    const cursor = observeTerminalCursor(xterm, node, () => palette.cursor);
    const viewport =
      mobile && node.parentElement ? observeMobileTerminalViewport(node.parentElement) : undefined;
    if (mobile) {
      xterm.attachCustomKeyEventHandler(() => false);
      if (xterm.textarea) {
        xterm.textarea.readOnly = true;
        xterm.textarea.tabIndex = -1;
        xterm.textarea.setAttribute("inputmode", "none");
        xterm.textarea.setAttribute("aria-hidden", "true");
      }
    }
    xterm.textarea?.setAttribute("aria-label", label);
    terminal.current = xterm;
    fit.current = addon;
    lastRevision.current = 0;
    const input = xterm.onData((data) => {
      model.write(data);
    });
    const measure = (): void => {
      if (
        !current.current.visible ||
        !current.current.state.writable ||
        node.clientWidth === 0 ||
        node.clientHeight === 0
      )
        return;
      fitScreen(xterm, addon, current.current.state, model);
    };
    const deferrer = createShellResizeDeferrer(node, measure);
    const observer = new ResizeObserver(() => {
      if (deferrer.defer()) return;
      measure();
    });
    observer.observe(node);
    const syncBlink = (event?: Event): void => {
      xterm.options.cursorBlink =
        event?.type === "blur"
          ? false
          : shouldBlinkCursor(current.current.visible, current.current.state.writable);
    };
    const doc = node.ownerDocument;
    const win = doc.defaultView;
    doc.addEventListener("visibilitychange", syncBlink);
    win?.addEventListener("focus", syncBlink);
    win?.addEventListener("blur", syncBlink);
    win?.addEventListener("codexhost:window-hidden-change", syncBlink);
    return () => {
      doc.removeEventListener("visibilitychange", syncBlink);
      win?.removeEventListener("focus", syncBlink);
      win?.removeEventListener("blur", syncBlink);
      win?.removeEventListener("codexhost:window-hidden-change", syncBlink);
      deferrer.dispose();
      observer.disconnect();
      submission.current?.abort();
      input.dispose();
      cursor.dispose();
      viewport?.();
      palette.dispose();
      xterm.dispose();
      terminal.current = undefined;
      fit.current = undefined;
    };
  }, [model, mobile]);

  useLayoutEffect(() => {
    const style = getComputedStyle(element.current!);
    colors.current!.update(style.backgroundColor, style.color);
  }, [theme, model]);

  useLayoutEffect(() => {
    const xterm = terminal.current!;
    const render = state.render;
    if (render === undefined || render.revision <= lastRevision.current) return;
    lastRevision.current = render.revision;
    if (render.frame.type === "snapshot") {
      xterm.reset();
      xterm.resize(render.frame.info.cols, render.frame.info.rows);
    }
    xterm.write(render.frame.type === "snapshot" ? render.frame.screen : render.frame.data, () => {
      model.acknowledge(render.revision);
    });
  }, [state.render, model]);

  useLayoutEffect(() => {
    const xterm = terminal.current!;
    xterm.options.disableStdin = !state.writable;
    xterm.options.cursorBlink = shouldBlinkCursor(visible, state.writable);
    if (mobile && xterm.textarea) xterm.textarea.readOnly = true;
    if (visible && state.writable && element.current?.clientWidth && element.current.clientHeight) {
      fitScreen(xterm, fit.current!, state, model);
    } else if (state.info !== undefined && !state.writable)
      xterm.resize(state.info.cols, state.info.rows);
  }, [visible, state.writable, state.info?.cols, state.info?.rows, model, mobile]);
  useEffect(() => {
    terminal.current!.textarea?.setAttribute("aria-label", label);
  }, [label]);
  useEffect(() => {
    if (!mobile && visible && state.writable) terminal.current!.focus();
  }, [visible, state.writable, mobile]);
  const send = async (text: string, key?: string): Promise<void> => {
    const xterm = terminal.current;
    if (!xterm || !current.current.visible || !model.state.getSnapshot().writable)
      throw new Error("Terminal is not writable");
    const controller = new AbortController();
    submission.current = controller;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      if (text) {
        xterm.paste(text);
        await model.whenInputAcknowledged(controller.signal);
      }
      if (key) {
        controller.signal.throwIfAborted();
        if (
          terminal.current !== xterm ||
          !current.current.visible ||
          !model.state.getSnapshot().writable
        )
          throw new Error("Terminal is not writable");
        xterm.input(key, true);
        await model.whenInputAcknowledged(controller.signal);
      }
    } finally {
      clearTimeout(timeout);
      if (submission.current === controller) submission.current = undefined;
    }
  };
  const control = (key: string): void => {
    const xterm = terminal.current;
    if (!xterm || !current.current.visible || !model.state.getSnapshot().writable) return;
    if (key === "\u0003") submission.current?.abort();
    const arrows: Readonly<Record<string, string | undefined>> = {
      up: "A",
      down: "B",
      right: "C",
      left: "D",
    };
    const arrow = arrows[key];
    xterm.input(
      arrow ? `\x1b${xterm.modes.applicationCursorKeysMode ? "O" : "["}${arrow}` : key,
      true,
    );
  };
  return (
    <>
      <div
        className={css.screen}
        ref={element}
        data-terminal-mobile={mobile || undefined}
        onPasteCapture={(event) => {
          if (!mobile) return;
          event.preventDefault();
          event.stopPropagation();
          draft.edit(draft.state.getSnapshot().text + event.clipboardData.getData("text/plain"));
        }}
      />
      {mobile && (
        <MobileTerminalComposer
          draft={draft}
          writable={visible && state.writable}
          bracketedPaste={() => terminal.current?.modes.bracketedPasteMode ?? false}
          send={send}
          control={control}
          t={t}
        />
      )}
    </>
  );
}
/* oxlint-enable typescript/no-non-null-assertion */

function fitScreen(
  xterm: Terminal,
  fit: FitAddon,
  state: TerminalViewState,
  model: TerminalView,
): void {
  const dimensions = fit.proposeDimensions();
  const environment = state.environment;
  if (dimensions === undefined || environment === undefined) return;
  const cols = Math.min(dimensions.cols, environment.maxCols);
  const rows = Math.min(dimensions.rows, environment.maxRows);
  if (cols < 2 || rows < 1) return;
  xterm.resize(cols, rows);
  model.resize(cols, rows);
}
