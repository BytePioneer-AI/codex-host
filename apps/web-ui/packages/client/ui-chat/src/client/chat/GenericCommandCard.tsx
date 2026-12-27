import { memo, useCallback, useMemo, useState } from "react";
import type { ChatViewSlotProps, CommandRowOwnerProps } from "../contract/slots.ts";
import {
  DisclosureRow,
  IconApiOutlineRegular,
  StateDot,
  TextShimmer,
  useRowRunningFocus,
} from "@deepseek-ai/dsh-client-ui-primitives";
import a11yCss from "./accessibility.module.css";
import css from "./GenericCommandCard.module.css";

type CommandRowState = "running" | "ok" | "error";

const COMMAND_ICON = <IconApiOutlineRegular size={14} />;

/** Node state → row state semantic (running while unsettled; outcome kind after). */
function stateOf(outcome: CommandRowOwnerProps["node"]["outcome"]): CommandRowState {
  if (outcome === null) return "running";
  return outcome.kind === "error" ? "error" : "ok";
}

/** Card props: the owner payload plus the render site's locale seat (plain prop). */
export interface GenericCommandCardProps extends CommandRowOwnerProps {
  t: ChatViewSlotProps["t"];
  /** Command-specific running copy; absent uses the generic command label. */
  runningSummary?: string | undefined;
  /** Localized success copy when the command returned no settlement text. */
  successSummary?: string | undefined;
}

/**
 * Render a command summary and its lazily mounted details.
 * @param props - command, locale, and optional running label.
 * @returns the command disclosure.
 */
export const GenericCommandCard = memo(function GenericCommandCard({
  node,
  t,
  runningSummary,
  successSummary,
}: GenericCommandCardProps) {
  const [expanded, setExpanded] = useState(false);
  const text = node.outcome?.text;
  const result = node.outcome?.compactionResult;
  const summary = result
    ? t(`message.compaction.${result}`)
    : node.outcome === null
      ? (runningSummary ?? t("command.running"))
      : (text ??
        (node.outcome.kind === "error"
          ? t("command.failed")
          : (successSummary ?? t("command.done"))));
  const title = node.name ?? t("command.title");
  const state = stateOf(node.outcome);
  const running = state === "running";
  const focus = useRowRunningFocus();
  const shimmer = running && (focus === null ? true : focus.shimmer);
  const trailingMeta = shimmer ? focus?.trailingMeta : undefined;
  const icon = running && !shimmer ? <StateDot state="ongoing" size={12} /> : COMMAND_ICON;
  // A structured result owns the summary, so even a single detail line needs disclosure.
  const body =
    text !== undefined && text.length > 0 && (result !== undefined || text.includes("\n"))
      ? text
      : null;
  const open = expanded && body !== null;
  const toggle = useCallback(() => {
    setExpanded((value) => !value);
  }, []);
  const collapsedContent = useMemo(
    () => (
      <>
        <span className={css.separator} data-shimmer-decoration aria-hidden />
        <span className={css.summary} data-error={state === "error" || undefined}>
          <TextShimmer>{summary}</TextShimmer>
        </span>
      </>
    ),
    [running, state, summary],
  );
  const content = useMemo(
    () =>
      open ? (
        <pre className={css.body} data-error={state === "error" || undefined}>
          {body}
        </pre>
      ) : undefined,
    [body, open, state],
  );
  return (
    <div
      className={css.root}
      data-variant="others"
      data-command={node.name ?? undefined}
      data-state={state}
    >
      {state === "running" && <span className={a11yCss.visuallyHidden}>{t("row.running")}</span>}
      {state === "error" && <span className={a11yCss.visuallyHidden}>{t("row.failed")}</span>}
      <DisclosureRow
        leadingClassName={css.leading}
        titleClassName={css.title}
        icon={icon}
        title={title}
        running={running}
        shimmer={shimmer}
        trailingMeta={trailingMeta}
        open={open}
        expandable={body !== null}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={toggle}
        collapsedContent={collapsedContent}
      >
        {content}
      </DisclosureRow>
    </div>
  );
});
