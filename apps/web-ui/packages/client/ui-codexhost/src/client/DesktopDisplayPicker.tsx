import { useRef } from "react";
import { createPortal } from "react-dom";
import type { DesktopScreenshotDisplay } from "@codexhost/shared-contracts/desktop-screenshot";
import { useModalLayer } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./DesktopDisplayPicker.module.css";

type Locale = Pick<PropsLocale<"codexhostImport">, "t">;

export function DesktopDisplayPicker({
  displays,
  t,
  onSelect,
  onCancel,
}: {
  displays: readonly DesktopScreenshotDisplay[];
  onSelect: (display: DesktopScreenshotDisplay) => void;
  onCancel: () => void;
} & Locale) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // Shared modal layer: first display focused, Tab kept inside, Escape cancels, focus returns on close.
  useModalLayer(dialogRef, true, onCancel);

  return createPortal(
    <div
      ref={dialogRef}
      className={css.backdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t("desktop.display.pick")}
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div className={css.sheet}>
        <div className={css.header}>
          <span className={css.title}>{t("desktop.display.pick")}</span>
          <button
            type="button"
            className={css.close}
            aria-label={t("desktop.annotate.cancel")}
            onClick={onCancel}
          >
            ✕
          </button>
        </div>
        <div className={css.list}>
          {displays.map((display, index) => (
            <button
              key={display.id}
              data-modal-autofocus={index === 0 ? "" : undefined}
              type="button"
              className={css.item}
              onClick={() => onSelect(display)}
            >
              <span className={css.row}>
                <span className={css.name}>{display.name}</span>
                <span className={display.isPrimary ? `${css.badge} ${css.primary}` : css.badge}>
                  {t(display.isPrimary ? "desktop.display.primary" : "desktop.display.external")}
                </span>
              </span>
              <span className={css.meta}>
                {String(display.width)} × {String(display.height)}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
