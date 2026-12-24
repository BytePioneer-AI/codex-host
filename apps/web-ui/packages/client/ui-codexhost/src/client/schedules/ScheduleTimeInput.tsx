/*
 * Adapted from AffectUI Time Picker (Clean)
 * Copyright (c) 2026 Florian Höller (adfects)
 * Licensed under the MIT License
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/time-picker-clean.tsx
 *
 * Ported to CSS Modules + --dsw-* tokens + ui-primitives MenuSurface with natural
 * time parsing ("9", "930", "9:30 pm", "21:30", localized AM/PM) and a keyboard-navigable
 * 15/30-minute dropdown list.
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, ChevronDown, Clock } from "lucide-react";
import {
  MenuSurface,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { useImeGuard } from "../groups/ime-guard.ts";
import css from "./ScheduleTimeInput.module.css";

const DAY_MINUTES = 24 * 60;
const pad = (n: number): string => String(n).padStart(2, "0");

const fromValue = (value: string): number | null => {
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/u);
  if (!match) return null;
  const h = Number(match[1]);
  const mi = Number(match[2]);
  return h < 24 && mi < 60 ? h * 60 + mi : null;
};

const toValue = (minutes: number): string =>
  `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
const norm = (text: string): string => text.toLowerCase().replace(/[.\s\u00a0\u202f]/gu, "");
const ZEROS = [
  0x660, 0x6f0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xe50, 0xed0, 0xf20,
  0x1040, 0x17e0, 0x1810, 0xff10,
];

const latinDigits = (text: string): string =>
  text.replace(/\p{Nd}/gu, (char) => {
    const cp = char.codePointAt(0)!;
    const zero = ZEROS.find((z) => cp >= z && cp <= z + 9);
    return zero === undefined ? char : String(cp - zero);
  });

function parseNaturalTime(text: string, am: Set<string>, pm: Set<string>): number | null {
  const t = latinDigits(text).trim().toLowerCase();
  if (!t) return null;
  let pre = "";
  let post = "";
  let h: number;
  let mi = 0;
  const a = t.match(/^(\D*?)\s*(\d{1,2})(?:\s*[:.h]\s*(\d{2}))?\s*(\D*)$/u);
  const b = a ? null : t.match(/^(\D*?)\s*(\d{3,4})\s*(\D*)$/u);
  if (a) {
    pre = a[1] ?? "";
    post = a[4] ?? "";
    h = Number(a[2]);
    mi = a[3] ? Number(a[3]) : 0;
  } else if (b) {
    pre = b[1] ?? "";
    post = b[3] ?? "";
    const digits = b[2] ?? "";
    h = Number(digits.slice(0, -2));
    mi = Number(digits.slice(-2));
  } else {
    return null;
  }
  const before = norm(pre);
  const after = norm(post);
  if (before && after) return null;
  const word = before || after;
  const period = !word ? null : am.has(word) ? "am" : pm.has(word) ? "pm" : undefined;
  if (period === undefined || mi > 59) return null;
  if (period) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (period === "pm" ? 12 : 0);
  } else if (h === 24 && mi === 0) {
    h = 0;
  } else if (h > 23) {
    return null;
  }
  return h * 60 + mi;
}

export interface ScheduleTimeInputProps {
  /** Controlled 24h "HH:mm" value. */
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  /** Dropdown step in minutes (default 30). */
  readonly step?: number;
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly id?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly className?: string | undefined;
}

export function ScheduleTimeInput({
  value,
  onChange,
  step = 30,
  placeholder = "09:00",
  disabled = false,
  id,
  "aria-label": ariaLabel,
  className,
}: ScheduleTimeInputProps): ReactNode {
  const autoId = useId();
  const inputId = id ?? `${autoId}-input`;
  const listId = `${autoId}-list`;
  const portalContainer = usePortalContainer();
  const ime = useImeGuard(inputId);

  const { am, pm } = useMemo(() => {
    const periodOf = (hour: number): string => {
      try {
        const part = new Intl.DateTimeFormat(undefined, { hour: "numeric", hourCycle: "h12" })
          .formatToParts(new Date(2000, 0, 1, hour))
          .find((p) => p.type === "dayPeriod");
        return part ? norm(part.value) : "";
      } catch {
        return "";
      }
    };
    return {
      am: new Set(["a", "am", "上午", "凌晨", periodOf(1)].filter(Boolean)),
      pm: new Set(["p", "pm", "下午", "晚上", periodOf(13)].filter(Boolean)),
    };
  }, []);

  const times = useMemo(() => {
    const safeStep = Number.isFinite(step)
      ? Math.min(DAY_MINUTES, Math.max(5, Math.round(step)))
      : 30;
    const out: number[] = [];
    for (let t = 0; t < DAY_MINUTES; t += safeStep) out.push(t);
    return out;
  }, [step]);

  const parsedValue = fromValue(value);
  const formatted = parsedValue !== null ? toValue(parsedValue) : value;
  const [editing, setEditing] = useState(false);
  const [navigated, setNavigated] = useState(false);
  const [draft, setDraft] = useState(formatted);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const anchorRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const placement = useAnchoredPosition({
    open,
    anchorRef,
    panelRef: listRef,
    side: "bottom",
    align: "start",
    gap: 6,
    margin: 12,
  });

  useDismissOnOutsidePointer(anchorRef, open, setOpen, listRef);

  const nearestIndex = (minutes: number): number => {
    const idx = times.findIndex((item) => item >= minutes);
    return idx < 0 ? times.length - 1 : idx;
  };

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const node = listRef.current?.querySelector<HTMLElement>(
      `[data-time-option="${String(activeIndex)}"]`,
    );
    node?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const commitMinutes = (minutes: number): void => {
    const next = toValue(minutes);
    setEditing(false);
    setNavigated(false);
    setDraft(next);
    if (next !== value) onChange(next);
  };

  const settleDraft = (): void => {
    if (!editing) return;
    const parsed = parseNaturalTime(draft, am, pm);
    if (parsed !== null) {
      commitMinutes(parsed);
    } else {
      setEditing(false);
      setDraft(formatted);
    }
  };

  const openList = (): void => {
    if (disabled) return;
    const exact = parsedValue !== null ? times.indexOf(parsedValue) : -1;
    setActiveIndex(exact >= 0 ? exact : nearestIndex(parsedValue ?? 9 * 60));
    setOpen(true);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (ime.isComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openList();
      } else {
        setActiveIndex((prev) => (prev + 1) % times.length);
      }
      setNavigated(true);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openList();
      } else {
        setActiveIndex((prev) => (prev <= 0 ? times.length - 1 : prev - 1));
      }
      setNavigated(true);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const submitForm = event.metaKey || event.ctrlKey;
      if (submitForm) {
        event.stopPropagation();
      }
      if (open && navigated && activeIndex >= 0 && times[activeIndex] !== undefined) {
        commitMinutes(times[activeIndex]);
        setOpen(false);
      } else if (editing) {
        const parsed = parseNaturalTime(draft, am, pm);
        if (parsed !== null) {
          commitMinutes(parsed);
          setOpen(false);
        } else if (open && activeIndex >= 0 && times[activeIndex] !== undefined) {
          commitMinutes(times[activeIndex]);
          setOpen(false);
        } else {
          settleDraft();
        }
      } else if (open && activeIndex >= 0 && times[activeIndex] !== undefined) {
        commitMinutes(times[activeIndex]);
        setOpen(false);
      } else {
        settleDraft();
      }
      if (submitForm) {
        const form = inputRef.current?.form;
        if (form) {
          setTimeout(() => {
            form.requestSubmit();
          }, 0);
        }
      }
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setNavigated(false);
      setOpen(false);
    }
  };

  return (
    <div ref={anchorRef} className={clsx(css.root, className)}>
      <div className={clsx(css.box, open && css.boxOpen, disabled && css.boxDisabled)}>
        <Clock size={14} strokeWidth={1.7} className={css.leadingIcon} aria-hidden="true" />
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          inputMode="text"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-autocomplete="list"
          className={css.input}
          value={editing ? draft : formatted}
          placeholder={placeholder}
          disabled={disabled}
          onFocus={() => {
            setDraft(formatted);
            setEditing(true);
            setNavigated(false);
          }}
          onBlur={() => {
            ime.onBlur();
            setNavigated(false);
            settleDraft();
          }}
          onCompositionStart={() => ime.onCompositionStart()}
          onCompositionEnd={() => ime.onCompositionEnd()}
          onChange={(event) => {
            const next = event.target.value;
            setDraft(next);
            setEditing(true);
            setNavigated(false);
            const parsed = parseNaturalTime(next, am, pm);
            if (parsed !== null) {
              setActiveIndex(nearestIndex(parsed));
            }
          }}
          onKeyDown={handleKeyDown}
        />
        <button
          type="button"
          className={css.toggle}
          disabled={disabled}
          tabIndex={-1}
          aria-label={ariaLabel}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (open) setOpen(false);
            else {
              inputRef.current?.focus();
              openList();
            }
          }}
        >
          <ChevronDown
            size={14}
            strokeWidth={1.7}
            className={clsx(css.chevron, open && css.chevronOpen)}
            aria-hidden="true"
          />
        </button>
      </div>

      {open &&
        createPortal(
          <MenuSurface
            ref={listRef}
            id={listId}
            role="listbox"
            compact
            material="solid"
            animateSide="bottom"
            animateAlign="start"
            className={css.popover}
            style={{
              position: "fixed",
              ...(placement ?? {}),
              minWidth: anchorRef.current?.offsetWidth ?? 136,
              visibility: placement !== null ? "visible" : "hidden",
            }}
          >
            <div className={css.options}>
              {times.map((minutes, index) => {
                const label = toValue(minutes);
                const selected = parsedValue === minutes;
                const active = index === activeIndex;
                return (
                  <button
                    key={minutes}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-time-option={String(index)}
                    className={clsx(
                      css.option,
                      active && css.optionActive,
                      selected && css.optionSelected,
                    )}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      commitMinutes(minutes);
                      setOpen(false);
                    }}
                  >
                    <span className={css.optionText}>{label}</span>
                    {selected && (
                      <Check
                        size={14}
                        strokeWidth={1.7}
                        className={css.checkIcon}
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </MenuSurface>,
          portalContainer,
        )}
    </div>
  );
}
