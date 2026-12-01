import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { DesktopScreenshotDisplay } from "@codexhost/shared-contracts/desktop-screenshot";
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
  const firstRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel]);

  return createPortal(
    <div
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
              ref={index === 0 ? firstRef : undefined}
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
