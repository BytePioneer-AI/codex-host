/**
 * Zero-dependency ISO date field (`YYYY-MM-DD`) with a portaled monthly calendar
 * popover, keyboard grid navigation, min/max bounds, and Light/Dark token parity.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Calendar03Icon } from "@hugeicons/core-free-icons";
import clsx from "clsx";
import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
} from "./icons/index.tsx";
import { MenuSurface } from "./MenuSurface.tsx";
import { usePortalContainer } from "./PortalContainer.tsx";
import { UiIcon } from "./UiIcon.tsx";
import { focusWithoutRing } from "./focus.ts";
import { useAnchoredPosition } from "./useAnchoredPosition.ts";
import { useDismissOnOutsidePointer } from "./useDismissOnOutsidePointer.ts";
import { usePresenceExit } from "./usePresenceExit.ts";
import css from "./DateField.module.css";

const POPOVER_EXIT_MS = 140;
const POPOVER_ESTIMATED_HEIGHT = 316;
const DEFAULT_WEEKDAYS: readonly string[] = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface DateFieldProps {
  readonly value: string;
  readonly min?: string;
  readonly max?: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly id?: string;
  readonly ariaLabel?: string;
  readonly clearLabel?: string;
  readonly todayLabel?: string;
  /** Seven weekday headers starting on Sunday (index 0 = Sunday). */
  readonly weekdays?: readonly string[];
  readonly monthFormat?: (year: number, monthIndex0: number) => string;
  readonly onChange: (nextIsoDate: string) => void;
  readonly className?: string;
}

interface CalendarParts {
  readonly year: number;
  readonly monthIndex0: number;
  readonly day: number;
}

interface CalendarCell {
  readonly iso: string;
  readonly day: number;
  readonly inMonth: boolean;
  readonly disabled: boolean;
  readonly isToday: boolean;
  readonly isSelected: boolean;
}

function parseIsoDate(iso: string | undefined): CalendarParts | null {
  if (!iso) return null;
  const match = ISO_DATE_RE.exec(iso.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(year, month - 1, day);
  if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) {
    return null;
  }
  return { year, monthIndex0: month - 1, day };
}

function formatIsoDate(year: number, monthIndex0: number, day: number): string {
  const y = String(year).padStart(4, "0");
  const m = String(monthIndex0 + 1).padStart(2, "0");
  const d = String(day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function todayParts(): CalendarParts {
  const now = new Date();
  return {
    year: now.getFullYear(),
    monthIndex0: now.getMonth(),
    day: now.getDate(),
  };
}

function addDays(parts: CalendarParts, delta: number): CalendarParts {
  const next = new Date(parts.year, parts.monthIndex0, parts.day + delta);
  return {
    year: next.getFullYear(),
    monthIndex0: next.getMonth(),
    day: next.getDate(),
  };
}

function addMonthsClamped(parts: CalendarParts, deltaMonths: number): CalendarParts {
  const target = new Date(parts.year, parts.monthIndex0 + deltaMonths, 1);
  const maxDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return {
    year: target.getFullYear(),
    monthIndex0: target.getMonth(),
    day: Math.min(parts.day, maxDay),
  };
}

function isOutOfBounds(iso: string, minIso: string | null, maxIso: string | null): boolean {
  if (minIso !== null && iso < minIso) return true;
  if (maxIso !== null && iso > maxIso) return true;
  return false;
}

function clampIso(iso: string, minIso: string | null, maxIso: string | null): string {
  if (minIso !== null && iso < minIso) return minIso;
  if (maxIso !== null && iso > maxIso) return maxIso;
  return iso;
}

function defaultMonthFormat(year: number, monthIndex0: number): string {
  return `${year}-${String(monthIndex0 + 1).padStart(2, "0")}`;
}

function buildMonthGrid(
  viewYear: number,
  viewMonthIndex0: number,
  selectedIso: string | null,
  todayIso: string,
  minIso: string | null,
  maxIso: string | null,
): readonly CalendarCell[] {
  const firstWeekday = new Date(viewYear, viewMonthIndex0, 1).getDay();
  const cells: CalendarCell[] = [];
  for (let index = 0; index < 42; index += 1) {
    const date = new Date(viewYear, viewMonthIndex0, index - firstWeekday + 1);
    const year = date.getFullYear();
    const monthIndex0 = date.getMonth();
    const day = date.getDate();
    const iso = formatIsoDate(year, monthIndex0, day);
    cells.push({
      iso,
      day,
      inMonth: year === viewYear && monthIndex0 === viewMonthIndex0,
      disabled: isOutOfBounds(iso, minIso, maxIso),
      isToday: iso === todayIso,
      isSelected: selectedIso !== null && iso === selectedIso,
    });
  }
  return cells;
}

export function DateField({
  value,
  min,
  max,
  placeholder = "YYYY-MM-DD",
  disabled = false,
  readOnly = false,
  id,
  ariaLabel,
  clearLabel = "Clear",
  todayLabel = "Today",
  weekdays,
  monthFormat = defaultMonthFormat,
  onChange,
  className,
}: DateFieldProps): ReactNode {
  const autoId = useId();
  const triggerId = id ?? `${autoId}-date`;
  const popoverId = `${autoId}-calendar`;
  const portalContainer = usePortalContainer();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);

  const parsedValue = useMemo(() => parseIsoDate(value), [value]);
  const selectedIso = parsedValue
    ? formatIsoDate(parsedValue.year, parsedValue.monthIndex0, parsedValue.day)
    : null;
  const minParts = useMemo(() => parseIsoDate(min), [min]);
  const maxParts = useMemo(() => parseIsoDate(max), [max]);
  const minIso = minParts ? formatIsoDate(minParts.year, minParts.monthIndex0, minParts.day) : null;
  const maxIso = maxParts ? formatIsoDate(maxParts.year, maxParts.monthIndex0, maxParts.day) : null;

  const today = todayParts();
  const todayIso = formatIsoDate(today.year, today.monthIndex0, today.day);
  const todayDisabled = isOutOfBounds(todayIso, minIso, maxIso);

  const locked = disabled || readOnly;
  const [open, setOpen] = useState(false);
  const isOpen = open && !locked;
  const [side, setSide] = useState<"bottom" | "top">("bottom");

  const initialParts = parsedValue ?? parseIsoDate(clampIso(todayIso, minIso, maxIso)) ?? today;
  const [viewYear, setViewYear] = useState(initialParts.year);
  const [viewMonthIndex0, setViewMonthIndex0] = useState(initialParts.monthIndex0);
  const [focusedIso, setFocusedIso] = useState<string>(
    formatIsoDate(initialParts.year, initialParts.monthIndex0, initialParts.day),
  );
  const pendingFocusIsoRef = useRef<string | null>(null);

  const { mounted, leaving } = usePresenceExit(isOpen, POPOVER_EXIT_MS);

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus && triggerRef.current) {
      focusWithoutRing(triggerRef.current);
    }
  }, []);

  useDismissOnOutsidePointer(
    rootRef,
    isOpen,
    useCallback((next: boolean) => {
      if (!next) setOpen(false);
    }, []),
    panelRef,
  );

  const position = useAnchoredPosition({
    open: mounted,
    anchorRef: rootRef,
    panelRef,
    side,
    align: "start",
    gap: 6,
    margin: 12,
  });

  const openPopover = (): void => {
    if (locked) return;
    const anchorRect = rootRef.current?.getBoundingClientRect();
    if (anchorRect) {
      const spaceBelow = window.innerHeight - anchorRect.bottom;
      const spaceAbove = anchorRect.top;
      setSide(spaceBelow < POPOVER_ESTIMATED_HEIGHT && spaceAbove > spaceBelow ? "top" : "bottom");
    } else {
      setSide("bottom");
    }
    const anchorParts = parsedValue ?? parseIsoDate(clampIso(todayIso, minIso, maxIso)) ?? today;
    const anchorIso = formatIsoDate(anchorParts.year, anchorParts.monthIndex0, anchorParts.day);
    setViewYear(anchorParts.year);
    setViewMonthIndex0(anchorParts.monthIndex0);
    setFocusedIso(anchorIso);
    pendingFocusIsoRef.current = anchorIso;
    setOpen(true);
  };

  useEffect(() => {
    if (!isOpen || pendingFocusIsoRef.current === null) return;
    const targetIso = pendingFocusIsoRef.current;
    pendingFocusIsoRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      const button = gridRef.current?.querySelector<HTMLButtonElement>(
        `button[data-iso="${targetIso}"]`,
      );
      if (button) focusWithoutRing(button);
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [isOpen, viewYear, viewMonthIndex0, focusedIso]);

  useEffect(() => {
    if (!isOpen) return;
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
      }
    };
    document.addEventListener("keydown", handleDocumentKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleDocumentKeyDown, true);
    };
  }, [isOpen, closePopover]);

  const weekdayHeaders = weekdays && weekdays.length === 7 ? weekdays : DEFAULT_WEEKDAYS;

  const cells = useMemo(
    () => buildMonthGrid(viewYear, viewMonthIndex0, selectedIso, todayIso, minIso, maxIso),
    [viewYear, viewMonthIndex0, selectedIso, todayIso, minIso, maxIso],
  );

  const weeks = useMemo(() => {
    const rows: (readonly CalendarCell[])[] = [];
    for (let offset = 0; offset < cells.length; offset += 7) {
      rows.push(cells.slice(offset, offset + 7));
    }
    return rows;
  }, [cells]);

  const selectDate = (iso: string): void => {
    if (locked || isOutOfBounds(iso, minIso, maxIso)) return;
    if (iso !== value) onChange(iso);
    closePopover(true);
  };

  const stepMonth = (delta: -1 | 1): void => {
    const nextDate = new Date(viewYear, viewMonthIndex0 + delta, 1);
    setViewYear(nextDate.getFullYear());
    setViewMonthIndex0(nextDate.getMonth());
    const focusedParts = parseIsoDate(focusedIso);
    if (focusedParts) {
      const moved = addMonthsClamped(focusedParts, delta);
      setFocusedIso(formatIsoDate(moved.year, moved.monthIndex0, moved.day));
    }
  };

  const moveFocusedDay = (nextParts: CalendarParts): void => {
    const nextIso = formatIsoDate(nextParts.year, nextParts.monthIndex0, nextParts.day);
    setViewYear(nextParts.year);
    setViewMonthIndex0(nextParts.monthIndex0);
    setFocusedIso(nextIso);
    pendingFocusIsoRef.current = nextIso;
  };

  const handleGridKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = parseIsoDate(focusedIso) ?? {
      year: viewYear,
      monthIndex0: viewMonthIndex0,
      day: 1,
    };
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        moveFocusedDay(addDays(current, -1));
        break;
      case "ArrowRight":
        event.preventDefault();
        moveFocusedDay(addDays(current, 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        moveFocusedDay(addDays(current, -7));
        break;
      case "ArrowDown":
        event.preventDefault();
        moveFocusedDay(addDays(current, 7));
        break;
      case "Home": {
        event.preventDefault();
        const weekday = new Date(current.year, current.monthIndex0, current.day).getDay();
        moveFocusedDay(addDays(current, -weekday));
        break;
      }
      case "End": {
        event.preventDefault();
        const weekday = new Date(current.year, current.monthIndex0, current.day).getDay();
        moveFocusedDay(addDays(current, 6 - weekday));
        break;
      }
      case "PageUp":
        event.preventDefault();
        moveFocusedDay(addMonthsClamped(current, -1));
        break;
      case "PageDown":
        event.preventDefault();
        moveFocusedDay(addMonthsClamped(current, 1));
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        selectDate(focusedIso);
        break;
      default:
        break;
    }
  };

  const showClear = value !== "" && !locked;
  const displayText = selectedIso ?? (value !== "" ? value : placeholder);
  const isPlaceholder = selectedIso === null && value === "";
  const monthTitle = monthFormat(viewYear, viewMonthIndex0);

  return (
    <div
      ref={rootRef}
      className={clsx(css.root, className)}
      data-open={isOpen ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      data-readonly={readOnly ? "true" : undefined}
    >
      <div className={css.control}>
        <button
          ref={triggerRef}
          id={triggerId}
          type="button"
          className={css.trigger}
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={isOpen}
          aria-controls={mounted ? popoverId : undefined}
          aria-readonly={readOnly || undefined}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation();
            if (locked) return;
            if (isOpen) {
              closePopover(false);
            } else {
              openPopover();
            }
          }}
        >
          <span className={css.leadingIcon} aria-hidden="true">
            <UiIcon icon={Calendar03Icon} size={15} />
          </span>
          <span className={clsx(css.value, isPlaceholder && css.placeholder)}>{displayText}</span>
        </button>

        {showClear && (
          <button
            type="button"
            className={css.clearButton}
            aria-label={clearLabel}
            title={clearLabel}
            onClick={(event) => {
              event.stopPropagation();
              onChange("");
              if (isOpen) closePopover(false);
            }}
          >
            <IconCloseOutlineRegular size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      {mounted &&
        createPortal(
          <MenuSurface
            ref={panelRef}
            id={popoverId}
            role="dialog"
            aria-label={ariaLabel ?? monthTitle}
            animateSide={side}
            animateAlign="start"
            leaving={leaving}
            className={css.popover}
            style={{
              left: position?.left ?? 0,
              top: position?.top ?? 0,
              visibility: position === null ? "hidden" : "visible",
            }}
          >
            <div className={css.header}>
              <button
                type="button"
                className={css.navButton}
                aria-label="Previous month"
                onClick={() => stepMonth(-1)}
              >
                <IconChevronLeftOutlineRegular size={14} aria-hidden="true" />
              </button>
              <span className={css.monthLabel} aria-live="polite">
                {monthTitle}
              </span>
              <button
                type="button"
                className={css.navButton}
                aria-label="Next month"
                onClick={() => stepMonth(1)}
              >
                <IconChevronRightOutlineRegular size={14} aria-hidden="true" />
              </button>
            </div>

            <div className={css.weekdays} aria-hidden="true">
              {weekdayHeaders.map((dayLabel, index) => (
                <span key={`${dayLabel}-${index}`} className={css.weekday}>
                  {dayLabel}
                </span>
              ))}
            </div>

            <div
              ref={gridRef}
              role="grid"
              aria-label={monthTitle}
              className={css.grid}
              onKeyDown={handleGridKeyDown}
            >
              {weeks.map((week, weekIndex) => (
                <div key={week[0]?.iso ?? weekIndex} role="row" className={css.weekRow}>
                  {week.map((cell) => {
                    const isFocusable = cell.iso === focusedIso;
                    return (
                      <button
                        key={cell.iso}
                        type="button"
                        role="gridcell"
                        data-iso={cell.iso}
                        data-outside={!cell.inMonth ? "true" : undefined}
                        data-today={cell.isToday ? "true" : undefined}
                        data-selected={cell.isSelected ? "true" : undefined}
                        aria-selected={cell.isSelected}
                        aria-current={cell.isToday ? "date" : undefined}
                        aria-disabled={cell.disabled || undefined}
                        aria-label={cell.iso}
                        tabIndex={isFocusable ? 0 : -1}
                        className={css.day}
                        onFocus={() => setFocusedIso(cell.iso)}
                        onClick={() => {
                          if (!cell.disabled) selectDate(cell.iso);
                        }}
                      >
                        {cell.day}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>

            <div className={css.footer}>
              <button
                type="button"
                className={css.footerButton}
                disabled={todayDisabled}
                onClick={() => selectDate(todayIso)}
              >
                {todayLabel}
              </button>
              <button
                type="button"
                className={css.footerButton}
                disabled={value === ""}
                onClick={() => {
                  onChange("");
                  closePopover(true);
                }}
              >
                {clearLabel}
              </button>
            </div>
          </MenuSurface>,
          portalContainer,
        )}
    </div>
  );
}
