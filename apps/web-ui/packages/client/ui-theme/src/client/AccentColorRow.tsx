/**
 * Accent-color preference row registered into the General section item slot:
 * title on the left, compact swatch trigger on the right, opening an anchored
 * floating ColorPickerPanel popover (8 named presets + spectrum + hex input).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  ColorPickerPanel,
  IconChevronDownOutlineRegular,
  MenuSurface,
  SettingsRow,
  settingsControlStyles,
  useDismissOnOutsidePointer,
  usePortalContainer,
  usePresenceExit,
  type ColorPreset,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  ACCENT_COLOR_PRESETS,
  getAccentSwatchColor,
  isAccentColorPreset,
  type AccentColorPreference,
  type AccentColorPreset,
} from "../theme-settings.ts";
import type { ThemeKey } from "./locales.ts";
import type { createAccentColorRowStore } from "./settings-store.ts";
import css from "./AccentColorRow.module.css";

const POPOVER_EXIT_MS = 140;
const POPOVER_GAP = 6;
const VIEWPORT_MARGIN = 12;
const MEASURE_STYLE: CSSProperties = { visibility: "hidden", left: 0, top: 0 };

const PRESET_LABEL_KEYS: Readonly<Record<AccentColorPreset, ThemeKey>> = {
  default: "accentColor.default",
  blue: "accentColor.blue",
  green: "accentColor.green",
  yellow: "accentColor.yellow",
  pink: "accentColor.pink",
  orange: "accentColor.orange",
  purple: "accentColor.purple",
  black: "accentColor.black",
};

/** Injected business face: persisted writer for the accent color. */
export interface AccentColorRowInjected {
  /** Persist a built-in preset id or custom `#rrggbb` hex color. */
  setAccentColor: (value: AccentColorPreference) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type AccentColorRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createAccentColorRowStore>> &
  PropsLocale<"settings.theme"> &
  AccentColorRowInjected;

interface PopoverPlacement {
  readonly left: number;
  readonly top: number;
  readonly side: "bottom" | "top";
}

/**
 * Render the accent color row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function AccentColorRow({ t, setAccentColor, useStore }: AccentColorRowComponentProps) {
  const accentColor = useStore((s) => s.accentColor);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const portalContainer = usePortalContainer();
  const { mounted, leaving } = usePresenceExit(open, POPOVER_EXIT_MS);
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null);
  const lastPlacementRef = useRef<PopoverPlacement | null>(null);
  if (placement !== null) lastPlacementRef.current = placement;

  useEffect(() => {
    if (!mounted) lastPlacementRef.current = null;
  }, [mounted]);

  useDismissOnOutsidePointer(triggerRef, open, setOpen, popoverRef);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    const place = () => {
      const anchorRect = triggerRef.current?.getBoundingClientRect();
      const panelEl = popoverRef.current;
      if (anchorRect === undefined || panelEl === null) return;
      if (anchorRect.width === 0 && anchorRect.height === 0) {
        setOpen(false);
        return;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const panelW = panelEl.offsetWidth;
      const panelH = panelEl.offsetHeight;
      const fitsBelow =
        panelH <= 0 || anchorRect.bottom + POPOVER_GAP + panelH <= vh - VIEWPORT_MARGIN;
      const fitsAbove = panelH > 0 && anchorRect.top - POPOVER_GAP - panelH >= VIEWPORT_MARGIN;
      const side: "bottom" | "top" = !fitsBelow && fitsAbove ? "top" : "bottom";
      let top =
        side === "top" ? anchorRect.top - POPOVER_GAP - panelH : anchorRect.bottom + POPOVER_GAP;
      let left = anchorRect.right - panelW;
      if (panelW > 0) {
        left = Math.min(Math.max(left, VIEWPORT_MARGIN), vw - panelW - VIEWPORT_MARGIN);
      }
      if (panelH > 0) {
        top = Math.min(Math.max(top, VIEWPORT_MARGIN), vh - panelH - VIEWPORT_MARGIN);
      }
      if (!Number.isFinite(left) || !Number.isFinite(top)) return;
      setPlacement((current) =>
        current?.left === left && current.top === top && current.side === side
          ? current
          : { left, top, side },
      );
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    const panelEl = popoverRef.current;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && panelEl !== null) {
      observer = new ResizeObserver(place);
      observer.observe(panelEl);
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  const isCustom = !isAccentColorPreset(accentColor);
  const currentSwatch = getAccentSwatchColor(accentColor);
  const displayLabel = isCustom ? accentColor.toUpperCase() : t(PRESET_LABEL_KEYS[accentColor]);

  const presets = useMemo<readonly ColorPreset[]>(
    () =>
      ACCENT_COLOR_PRESETS.map((preset) => ({
        value: getAccentSwatchColor(preset),
        label: t(PRESET_LABEL_KEYS[preset]),
        active: accentColor === preset,
        separatorAfter: preset === "default",
      })),
    [accentColor, t],
  );

  const activePlacement = placement ?? lastPlacementRef.current;
  const popoverStyle: CSSProperties =
    activePlacement !== null
      ? { left: activePlacement.left, top: activePlacement.top }
      : MEASURE_STYLE;

  return (
    <>
      <SettingsRow
        title={t("accentColor.title")}
        description={t("accentColor.description")}
        control={
          <button
            ref={triggerRef}
            type="button"
            className={clsx(settingsControlStyles.trigger, css.trigger, open && css.triggerOpen)}
            aria-label={t("accentColor.ariaLabel")}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => {
              setOpen((value) => !value);
            }}
          >
            <span
              className={css.swatch}
              style={{ backgroundColor: currentSwatch }}
              aria-hidden="true"
            />
            <span className={clsx(settingsControlStyles.triggerLabel, isCustom && css.triggerLabelHex)}>
              {displayLabel}
            </span>
            <IconChevronDownOutlineRegular
              size={12}
              className={open ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron}
            />
          </button>
        }
      />
      {mounted &&
        createPortal(
          <MenuSurface
            ref={popoverRef}
            role="dialog"
            aria-label={t("accentColor.ariaLabel")}
            animateSide={activePlacement?.side ?? "bottom"}
            animateAlign="end"
            leaving={leaving}
            className={css.popover}
            style={popoverStyle}
          >
            <ColorPickerPanel
              variant="compact"
              value={currentSwatch}
              presets={presets}
              presetsLabel={t("accentColor.ariaLabel")}
              hexLabel={t("accentColor.customAriaLabel")}
              onPresetSelect={(_preset, index) => {
                const presetId = ACCENT_COLOR_PRESETS[index];
                if (presetId !== undefined) setAccentColor(presetId);
              }}
              onValueChange={(hex) => {
                const matchedPreset = ACCENT_COLOR_PRESETS.find(
                  (preset) => getAccentSwatchColor(preset).toLowerCase() === hex.toLowerCase(),
                );
                setAccentColor(matchedPreset ?? (hex as AccentColorPreference));
              }}
            />
          </MenuSurface>,
          portalContainer,
        )}
    </>
  );
}
