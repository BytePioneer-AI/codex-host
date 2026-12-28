/**
 * Compact single-line notice for 1:1 `[codexhost ui-card receipt]` delivery envelopes.
 * Keeps internal card IDs and raw JSON payloads hidden from the user bubble while
 * preserving the full structured receipt for the receiving Agent.
 */
import type { ReactNode } from "react";
import { MinusSignIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import type { ParsedUiCardReceiptMessage } from "@codexhost/shared-contracts/constants";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import css from "./UiCardReceiptNotice.module.css";

export function UiCardReceiptNotice({
  receipt,
  t,
}: {
  readonly receipt: ParsedUiCardReceiptMessage;
  readonly t: ChatViewSlotProps["t"];
}): ReactNode {
  const isSubmitted = receipt.status === "submitted";
  const label = isSubmitted
    ? t("message.uiCardReceipt.submitted", { title: receipt.title })
    : t("message.uiCardReceipt.dismissed", { title: receipt.title });

  return (
    <div className={css.pill} data-ui-card-receipt="" data-ui-card-receipt-status={receipt.status}>
      <span
        className={isSubmitted ? `${css.icon} ${css.iconSubmitted}` : css.icon}
        aria-hidden="true"
      >
        <UiIcon icon={isSubmitted ? Tick02Icon : MinusSignIcon} size={13} />
      </span>
      <span className={css.label}>{label}</span>
      {receipt.summary !== undefined && receipt.summary !== "" && (
        <>
          <span className={css.dot} aria-hidden="true">
            ·
          </span>
          <span className={css.summary} title={receipt.summary}>
            {receipt.summary}
          </span>
        </>
      )}
    </div>
  );
}
