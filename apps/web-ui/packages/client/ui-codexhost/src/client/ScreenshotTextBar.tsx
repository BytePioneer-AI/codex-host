import { useEffect, useRef } from "react";
import css from "./ScreenshotTextBar.module.css";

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

  useEffect(() => {
    inputRef.current?.focus();
    return () => onFocusChange(false);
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
        onFocus={() => onFocusChange(true)}
        onBlur={() => onFocusChange(false)}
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
