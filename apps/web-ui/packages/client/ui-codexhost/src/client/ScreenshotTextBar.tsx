import { useEffect, useRef } from "react";
import css from "./ScreenshotTextBar.module.css";

/** Matches the viewer message input: long enough for the tap that caused the blur to land. */
const TYPING_END_DELAY_MS = 400;

export function ScreenshotTextBar({
  value,
  placeholder,
  cancelLabel,
  confirmLabel,
  onChange,
  onConfirm,
  onCancel,
  onFocusChange,
}: {
  value: string;
  placeholder: string;
  cancelLabel: string;
  confirmLabel: string;
  onChange: (next: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
  onFocusChange: (focused: boolean) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      clearTimeout(blurTimer.current);
      onFocusChange(false);
    };
  }, [onFocusChange]);

  return (
    <div className={css.row}>
      <input
        ref={inputRef}
        className={css.input}
        type="text"
        value={value}
        enterKeyHint="done"
        placeholder={placeholder}
        aria-label={placeholder}
        onFocus={() => {
          clearTimeout(blurTimer.current);
          onFocusChange(true);
        }}
        onBlur={() => {
          // Same timing as the viewer's message input: blur fires on the press of Add or Cancel,
          // and resizing right away would move that button out from under the finger.
          clearTimeout(blurTimer.current);
          blurTimer.current = setTimeout(() => onFocusChange(false), TYPING_END_DELAY_MS);
        }}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
          } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onConfirm();
          }
        }}
      />
      <button type="button" className={css.button} onClick={onCancel}>
        {cancelLabel}
      </button>
      <button
        type="button"
        className={css.primary}
        disabled={value.trim() === ""}
        onClick={onConfirm}
      >
        {confirmLabel}
      </button>
    </div>
  );
}
