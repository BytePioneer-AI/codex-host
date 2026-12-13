import type { ChatViewSlotProps, CommandRowOwnerProps } from "../contract/slots.ts";
import { formatRunDuration } from "./message-chrome.ts";
import messageCss from "./MessageItem.module.css";
import css from "./HermesCompressionBubbles.module.css";

export function HermesCompressionBubbles({
  node,
  t,
}: CommandRowOwnerProps & { t: ChatViewSlotProps["t"] }) {
  const receipt = node.outcome?.hermesCompression;
  const status = node.outcome === null ? "running" : (receipt?.status ?? "unconfirmed");
  const durationMs = receipt?.durationMs;
  const elapsed =
    durationMs === undefined
      ? null
      : durationMs < 1000
        ? t("message.hermesCompression.subsecond")
        : formatRunDuration(durationMs, t)
            .map(({ text }) => text)
            .join("");
  const detail = node.outcome?.text?.trim();
  const result = (
    <span className={css.content}>
      <span className={css.label}>{t("message.hermesCompression.system")}</span>
      <span className={css.title} role="status">
        {t(`message.hermesCompression.${status}`)}
      </span>
      {elapsed !== null && (
        <span className={css.elapsed}>
          {t("message.hermesCompression.elapsed", { duration: elapsed })}
        </span>
      )}
    </span>
  );

  return (
    <div className={css.pair}>
      <div className={messageCss.userRow}>
        <div className={messageCss.userStack}>
          <div className={messageCss.bubble}>
            <code>/compress</code>
          </div>
        </div>
      </div>
      {detail ? (
        <details className={`${messageCss.bubble} ${css.result} ${css.disclosure}`}>
          <summary>
            {result}
            <svg
              className={css.chevron}
              width="16"
              height="16"
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path
                d="m4 6 4 4 4-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </summary>
          <div className={css.detail}>{detail}</div>
        </details>
      ) : (
        <div className={`${messageCss.bubble} ${css.result}`}>{result}</div>
      )}
    </div>
  );
}
