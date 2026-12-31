/**
 * Compact collapsible card for `[codexhost schedule ...]` user-turn delivery envelopes in 1-on-1 chat.
 * Visual references: SmoothUI Accordion (MIT) clean collapsible header + Kanshō Citation Card (MIT)
 * hairline surface with numbered run badge `#N`. Styled solely with CSS Modules and --dsw-* tokens.
 */
import { useState, type ReactNode } from "react";
import { ClockCircleIcon } from "@solar-icons/react/linear";
import type { ParsedScheduleDeliveryMessage } from "@codexhost/shared-contracts/schedules";
import { IconChevronDownOutlineRegular, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import css from "./ScheduledRunNotice.module.css";

function summarizePrompt(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine ?? "";
}

export function ScheduledRunNotice({
  delivery,
  t,
}: {
  readonly delivery: ParsedScheduleDeliveryMessage;
  readonly t: ChatViewSlotProps["t"];
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const promptText = delivery.prompt.trim();
  const preview = summarizePrompt(promptText);
  const hasPrompt = promptText.length > 0;

  return (
    <div
      className={css.card}
      data-scheduled-run-notice=""
      data-schedule-id={delivery.id}
      data-schedule-run-number={String(delivery.runNumber)}
    >
      <button
        type="button"
        className={css.headerBtn}
        aria-expanded={expanded}
        disabled={!hasPrompt}
        onClick={() => {
          if (hasPrompt) setExpanded((prev) => !prev);
        }}
      >
        <span className={css.iconWrap} aria-hidden="true">
          <UiIcon icon={ClockCircleIcon} size={14} />
        </span>
        <span className={css.headerMain}>
          <span className={css.titleRow}>
            <span className={css.kicker}>{t("message.schedule.label")}</span>
            <span className={css.dot} aria-hidden="true">
              ·
            </span>
            <span className={css.name} title={delivery.name}>
              {delivery.name}
            </span>
            <span className={css.runBadge}>#{String(delivery.runNumber)}</span>
          </span>
          {!expanded && preview !== "" && <span className={css.preview}>{preview}</span>}
        </span>
        {hasPrompt && (
          <span className={css.chevronWrap} aria-hidden="true">
            <IconChevronDownOutlineRegular
              size={13}
              className={expanded ? `${css.chevron} ${css.chevronOpen}` : css.chevron}
            />
          </span>
        )}
      </button>

      {expanded && hasPrompt && (
        <div className={css.body}>
          <div className={css.promptText}>{promptText}</div>
        </div>
      )}
    </div>
  );
}
