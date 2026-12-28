import { memo, useCallback, useLayoutEffect, useRef, useMemo, type KeyboardEvent } from "react";
import {
  shellActions,
  commandBody,
  commandFailed,
  shellCategory,
} from "@deepseek-ai/dsh-client-ui-conversation/shell-actions";
import type { Context } from "@deepseek-ai/cordis";
import clsx from "clsx";
import {
  IconApiOutlineRegular,
  IconBrowseOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconSearchOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconInspectOutlineRegular,
  StateDot,
  TerminalBlock,
  TextShimmer,
  useRowRunningFocus,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { ToolCallViewProps } from "../../contract/slots.ts";
import {
  isSettledPersistentShellCall,
  isSpilledShellCall,
  localizeTerminalCardModel,
  terminalBlockLabels,
  terminalCardModel,
  terminalFailed,
} from "../models/terminal-card-model.ts";
import { formatToolBody, toolRowModel, type ToolRowState } from "../models/tool-call-model.ts";
import { CONVERSATION_NS as NS } from "../../locale.ts";
import css from "./bash-sample.module.css";
import { ToolOutputCopyButton } from "../components/ToolOutputCopyButton.tsx";

// A capped process group uses column-reverse. Hold the clicked header in place
// across this disclosure only, leaving streaming output and user scrolling alone.
function useAnchoredToggle(open: boolean, toggle: () => void) {
  const anchor = useRef<{ row: HTMLElement; body: HTMLElement; offset: number } | null>(null);
  useLayoutEffect(() => {
    if (!anchor.current) return;
    const { row, body, offset } = anchor.current;
    anchor.current = null;
    body.scrollTop += row.getBoundingClientRect().top - body.getBoundingClientRect().top - offset;
  }, [open]);
  return useCallback(
    (row: HTMLElement) => {
      const body = row.closest<HTMLElement>("[data-process-scroll-reversed]");
      if (body)
        anchor.current = {
          row,
          body,
          offset: row.getBoundingClientRect().top - body.getBoundingClientRect().top,
        };
      toggle();
    },
    [toggle],
  );
}

type BashRowProps = ToolCallViewProps & PropsLocale<"conversation">;

const BASH_ICON = <IconApiOutlineRegular size={14} />;

/** Visually hidden status for the color-only running sweep and error tone. */
function stateStatus(state: ToolRowState, t: BashRowProps["t"]): string | null {
  switch (state) {
    case "preparing":
      return t("row.preparing");
    case "running":
      return t("bash.running");
    case "error":
      return t("bash.failed");
    case "stopped":
      return t("bash.stopped");
    default:
      return null;
  }
}

/**
 * Render expandable Bash output with an accessible lifecycle label. While the
 * call is preparing the row shows the description streamed so far and cannot expand.
 * @param props - tool call, Session sources, locale, and inspection callback.
 * @returns the Bash output row.
 */
export const BashRow = memo(function BashRow({
  callId,
  toolName,
  block,
  sessionId,
  useSessions,
  useProjection,
  inspect,
  useDisclosure,
  copyOutput,
  t,
}: BashRowProps) {
  const model = useMemo(() => toolRowModel(toolName, block), [toolName, block]);
  // An omitted shell workdir is the session workspace; relative values resolve
  // against it before reaching the terminal primitive.
  const cwd = useSessions((list) => list.byId[sessionId]?.cwd);
  const terminalModel = useMemo(() => terminalCardModel(block, cwd), [block, cwd]);
  const terminal = useMemo(
    () => (terminalModel === null ? null : localizeTerminalCardModel(terminalModel, t)),
    [terminalModel, t],
  );
  const labels = useMemo(() => terminalBlockLabels(t), [t]);
  // A failing exit status is the terminal card's own error signal (the call
  // itself settles isError:false), surfaced through the row's error summary.
  const state =
    model.state === "ok" &&
    (commandFailed(block) || (terminalModel !== null && terminalFailed(terminalModel)))
      ? "error"
      : model.state;
  const status = stateStatus(state, t);
  const { expanded, toggle: toggleExpand } = useDisclosure();
  // Failures, persistent-shell results, and spill previews use a generic body;
  // background acknowledgements and malformed calls remain collapsed.
  const genericBody =
    terminal === null &&
    (model.state === "error" || isSettledPersistentShellCall(block) || isSpilledShellCall(block)) &&
    (model.bodyRaw !== null || model.output !== null);
  const expandable = terminal !== null || genericBody;
  const open = expanded && expandable;
  const body = useMemo(
    () =>
      open && genericBody && model.bodyRaw !== null
        ? formatToolBody(model.variant, model.bodyRaw)
        : null,
    [genericBody, model.bodyRaw, model.variant, open],
  );
  const actions = useMemo(
    () => (state === "ok" ? shellActions(toolName, block) : undefined),
    [state, toolName, block],
  );
  const kind = actions?.[0] && shellCategory(actions[0]);
  const icon =
    kind === "read" ? (
      <IconBrowseOutlineRegular size={14} />
    ) : kind === "directory" ? (
      <IconFolderOpenOutlineRegular size={14} />
    ) : kind === "search" ? (
      <IconSearchOutlineRegular size={14} />
    ) : (
      BASH_ICON
    );
  const summary = actions
    ? actions.map(({ kind, target }) => t(`shell.${kind}`, { target })).join(t("shell.join")) +
      (actions[0]?.partial ? t("shell.more") : "")
    : undefined;
  const command = block.args.text?.("command");
  const displayCommand = command && commandBody(command);
  const normalSummary =
    terminal?.description ??
    (block.args.text?.("description") ? model.summary : undefined) ??
    summary ??
    (displayCommand && displayCommand !== command ? displayCommand : model.summary);
  const failedCommand = state === "error" ? command : undefined;
  const settlementLine =
    state === "error"
      ? failedCommand
        ? displayCommand
        : (model.errorSummary ?? normalSummary)
      : state === "stopped"
        ? t("bash.stopped")
        : null;
  const running = state === "running" || state === "preparing";
  const focus = useRowRunningFocus();
  const shimmer = running && (focus === null ? true : focus.shimmer);
  const trailingMeta = shimmer ? focus?.trailingMeta : undefined;
  const effectiveIcon = running && !shimmer ? <StateDot state="ongoing" size={12} /> : icon;
  // CodexHost: running commands stream their output tail through a projection.
  const liveOutputs = (useProjection as unknown as (key: string) => unknown)(
    "codexhostToolOutput",
  ) as Readonly<Record<string, string>> | undefined;
  const liveOutput = running ? liveOutputs?.[callId] : undefined;
  const toggleRow = useAnchoredToggle(open, toggleExpand);
  const toggleFromKeyboard = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!expandable || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      toggleRow(event.currentTarget);
    },
    [expandable, toggleRow],
  );
  const leading = open ? (
    <IconChevronUpOutlineRegular className={css.chevron} />
  ) : expandable ? (
    <>
      <span className={css.iconIdle}>{effectiveIcon}</span>
      <IconChevronDownOutlineRegular className={clsx(css.chevron, css.chevronHover)} />
    </>
  ) : (
    effectiveIcon
  );
  return (
    <div className={css.card}>
      <div
        className={css.root}
        data-sample="bash"
        data-wrap-summary={(open && !!summary && !settlementLine) || undefined}
        data-variant="bash"
        data-state={state}
        data-expandable={expandable || undefined}
        role={expandable ? "button" : undefined}
        tabIndex={expandable ? 0 : undefined}
        aria-expanded={expandable ? open : undefined}
        onClick={expandable ? (event) => toggleRow(event.currentTarget) : undefined}
        onKeyDown={expandable ? toggleFromKeyboard : undefined}
      >
        <span className={css.leading}>{leading}</span>
        {status !== null && <span className={css.visuallyHidden}>{status}</span>}
        <TextShimmer active={shimmer} className={css.content}>
          {!summary && (
            <>
              <TextShimmer className={clsx(css.title, failedCommand && css.errorSummary)}>
                {failedCommand ? t("shell.failure") : t(model.titleKey)}
              </TextShimmer>
              <span className={css.sep} data-shimmer-decoration aria-hidden />
            </>
          )}
          <span
            className={clsx(
              css.summary,
              state === "error" && css.errorSummary,
              state === "stopped" && css.stoppedSummary,
            )}
          >
            <TextShimmer>{settlementLine ?? normalSummary}</TextShimmer>
          </span>
        </TextShimmer>
        {trailingMeta !== undefined && trailingMeta !== null && trailingMeta !== false && (
          <span className={css.trailingMeta}>{trailingMeta}</span>
        )}
      </div>
      {open && (
        <div className={css.bodyWrap}>
          {failedCommand && terminal?.description && (
            <div className={css.ioText}>{terminal.description}</div>
          )}
          {terminal !== null ? (
            <TerminalBlock
              {...terminal.card}
              copyText={copyOutput}
              {...(liveOutput !== undefined && liveOutput !== "" ? { output: liveOutput } : {})}
              maxLines={Infinity}
              labels={labels}
              className={css.terminal}
            />
          ) : (
            <div className={css.ioCard}>
              {body !== null && (
                <div className={css.ioSection}>
                  <span className={css.ioLabel}>{t("row.input")}</span>
                  <span className={css.ioText}>{body}</span>
                </div>
              )}
              {body !== null && model.output !== null && (
                <span className={css.ioDivider} aria-hidden />
              )}
              {model.output !== null && (
                <div className={css.ioSection}>
                  <span className={css.ioLabel}>{t("row.output")}</span>
                  <span className={css.ioText} data-error={state === "error" || undefined}>
                    {model.output}
                  </span>
                </div>
              )}
            </div>
          )}
          {copyOutput && terminal === null && <ToolOutputCopyButton read={copyOutput} t={t} />}
          {inspect !== undefined && (
            <button type="button" className={css.inspectButton} onClick={inspect}>
              <IconInspectOutlineRegular />
              {t("row.inspect")}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/** Registers the standalone Bash conversation-row sample. */
export const bashToolviewSample = {
  name: "bash-toolview-sample",
  inject: ["slots"],
  apply(ctx: Context): void {
    ctx.slots.inject("tool.call.toolview", () =>
      ctx.slots.register({ name: "tool.call.toolview", key: "bash", locale: NS }, BashRow),
    );
  },
};
