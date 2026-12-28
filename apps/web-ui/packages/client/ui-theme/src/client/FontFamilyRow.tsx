/**
 * Single-row dual font-family preference registered into the General section
 * item slot. Combines interface font and code font searchable dropdown pickers
 * with an on-demand local font scan trigger that shares one in-memory session
 * cache and never scans on mount or page boot.
 */
import { useMemo, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import {
  IconChevronDownOutlineRegular,
  IconRefreshOutlineRegular,
  Menu,
  SettingsRow,
  Tooltip,
  settingsControlStyles,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { parseFontNameInput } from "../theme-settings.ts";
import {
  buildFontPreviewFamily,
  DEFAULT_FONT_VISIBLE_LIMIT,
  filterFontFamilies,
  findMatchingFamily,
  sharedLocalFontsCache,
  type LocalFontsCacheSnapshot,
} from "./local-fonts.ts";
import type { createFontFamilyRowStore } from "./settings-store.ts";
import css from "./FontFamilyRow.module.css";

const RESTORE_DEFAULT_ID = "\0__dsh_font_default__";
const RESTORE_SEPARATOR_ID = "\0__dsh_font_default_sep__";
const LOCAL_HEADING_ID = "\0__dsh_font_local_heading__";
const CUSTOM_SEPARATOR_ID = "\0__dsh_font_custom_sep__";
const TRUNCATED_LABEL_ID = "\0__dsh_font_truncated__";
const SCAN_ACTION_ID = "\0__dsh_font_scan__";
const UNSUPPORTED_FOOTER_ID = "\0__dsh_font_unsupported_footer__";
const FONT_ITEM_PREFIX = "font:";
const CUSTOM_ITEM_PREFIX = "custom:";

/** Injected business face: persisted writers for interface and code fonts. */
export interface FontFamilyRowInjected {
  /** Persist a normalized local interface font name (or `""` to restore default). */
  setUiFont: (font: string) => void;
  /** Persist a normalized local code font name (or `""` to restore default). */
  setCodeFont: (font: string) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type FontFamilyRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createFontFamilyRowStore>> &
  PropsLocale<"settings.theme"> &
  FontFamilyRowInjected;

type TranslateFn = FontFamilyRowComponentProps["t"];

interface FontPickerProps {
  readonly kind: "ui" | "code";
  readonly roleLabel: string;
  readonly ariaLabel: string;
  readonly value: string;
  readonly onChange: (font: string) => void;
  readonly scanState: LocalFontsCacheSnapshot;
  readonly onScan: () => void;
  readonly t: TranslateFn;
}

function resolveScanStatusText(scanState: LocalFontsCacheSnapshot, t: TranslateFn): string {
  switch (scanState.status) {
    case "loading":
      return t("fonts.scanning");
    case "unsupported":
      return t("fonts.unsupported");
    case "error":
      return scanState.errorReason === "denied" ? t("fonts.denied") : t("fonts.scanFailed");
    case "loaded":
      return t("fonts.emptyLocal");
    case "idle":
    default:
      return t("fonts.idleHint");
  }
}

function FontPicker({
  kind,
  roleLabel,
  ariaLabel,
  value,
  onChange,
  scanState,
  onScan,
  t,
}: FontPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const closeMenu = () => {
    setOpen(false);
    setQuery("");
  };

  const trimmedQuery = query.trim();
  const filtered = useMemo(
    () =>
      filterFontFamilies({
        families: scanState.families,
        query,
        limit: DEFAULT_FONT_VISIBLE_LIMIT,
        selectedFont: value,
      }),
    [scanState.families, query, value],
  );

  const selectedFamily = useMemo(
    () => (value === "" ? undefined : findMatchingFamily(scanState.families, value)),
    [scanState.families, value],
  );

  const items = useMemo<MenuEntry[]>(() => {
    if (filtered.queryInvalid) return [];

    const entries: MenuEntry[] = [];
    const hasQuery = trimmedQuery !== "";

    if (!hasQuery && value !== "") {
      entries.push({
        id: RESTORE_DEFAULT_ID,
        label: t("fonts.restoreDefault"),
      });
      if (filtered.items.length > 0) {
        entries.push({ type: "separator", id: RESTORE_SEPARATOR_ID });
      }
    }

    if (!hasQuery && scanState.status === "loaded" && filtered.items.length > 0) {
      entries.push({
        type: "label",
        id: LOCAL_HEADING_ID,
        text: t("fonts.localHeading", { count: String(scanState.families.length) }),
      });
    }

    for (const family of filtered.items) {
      const previewFamily = buildFontPreviewFamily(family, kind);
      entries.push({
        id: `${FONT_ITEM_PREFIX}${family}`,
        label: (
          <span
            className={clsx(css.fontOptionLabel, kind === "code" && css.codeValue)}
            style={previewFamily === undefined ? undefined : { fontFamily: previewFamily }}
            title={family}
          >
            {family}
          </span>
        ),
      });
    }

    if (hasQuery && filtered.customOption !== null) {
      if (filtered.items.length > 0) {
        entries.push({ type: "separator", id: CUSTOM_SEPARATOR_ID });
      }
      entries.push({
        id: `${CUSTOM_ITEM_PREFIX}${filtered.customOption}`,
        label: t("fonts.useCustom", { font: filtered.customOption }),
      });
    }

    if (filtered.truncated) {
      entries.push({
        type: "label",
        id: TRUNCATED_LABEL_ID,
        text: t("fonts.truncated", {
          shown: String(filtered.items.length),
          total: String(filtered.totalMatches),
        }),
      });
    }

    return entries;
  }, [filtered, kind, scanState.families.length, scanState.status, t, trimmedQuery, value]);

  const footer = useMemo<MenuEntry[] | undefined>(() => {
    if (scanState.status === "loading") {
      return [
        {
          id: SCAN_ACTION_ID,
          label: t("fonts.scanning"),
          icon: <IconRefreshOutlineRegular size={14} className={css.scanIconSpin} />,
          disabled: true,
        },
      ];
    }
    if (scanState.status === "loaded") {
      return [
        {
          id: SCAN_ACTION_ID,
          label: t("fonts.rescan"),
          icon: <IconRefreshOutlineRegular size={14} />,
        },
      ];
    }
    if (scanState.status === "unsupported") {
      return trimmedQuery === ""
        ? undefined
        : [{ type: "label", id: UNSUPPORTED_FOOTER_ID, text: t("fonts.unsupported") }];
    }
    return [
      {
        id: SCAN_ACTION_ID,
        label: t("fonts.scan"),
        icon: <IconRefreshOutlineRegular size={14} />,
      },
    ];
  }, [scanState.status, t, trimmedQuery]);

  const handleSelect = (selectedId: string) => {
    if (selectedId === SCAN_ACTION_ID) {
      onScan();
      return;
    }
    if (selectedId === RESTORE_DEFAULT_ID) {
      if (value !== "") onChange("");
      closeMenu();
      return;
    }
    if (selectedId.startsWith(CUSTOM_ITEM_PREFIX)) {
      const parsed = parseFontNameInput(selectedId.slice(CUSTOM_ITEM_PREFIX.length));
      if (!parsed.ok) return;
      if (parsed.value !== value) onChange(parsed.value);
      closeMenu();
      return;
    }
    if (selectedId.startsWith(FONT_ITEM_PREFIX)) {
      const next = selectedId.slice(FONT_ITEM_PREFIX.length);
      if (next !== value) onChange(next);
      closeMenu();
    }
  };

  const triggerPreviewFamily = value === "" ? undefined : buildFontPreviewFamily(value, kind);
  const displayValue = value === "" ? t("fonts.default") : value;
  const showEmptyStatus =
    !filtered.queryInvalid && trimmedQuery === "" && filtered.items.length === 0;

  return (
    <Menu
      open={open}
      onClose={closeMenu}
      items={items}
      footer={footer}
      selectedId={selectedFamily === undefined ? undefined : `${FONT_ITEM_PREFIX}${selectedFamily}`}
      onSelect={handleSelect}
      align="end"
      side="bottom"
      portal
      dense
      className={css.pickerMenu}
      listClassName={css.menuList}
      search={{
        label: t("fonts.searchPlaceholder"),
        value: query,
        onChange: setQuery,
        clearLabel: t("fonts.clearSearch"),
        skipAutoFocusOnTouch: true,
      }}
      anchor={
        <button
          type="button"
          className={clsx(settingsControlStyles.trigger, css.trigger, open && css.triggerOpen)}
          data-font-picker={kind}
          aria-label={`${ariaLabel}: ${displayValue}`}
          aria-haspopup="menu"
          aria-expanded={open}
          title={`${ariaLabel}: ${displayValue}`}
          onClick={() => {
            setOpen((current) => {
              if (current) setQuery("");
              return !current;
            });
          }}
        >
          <span className={css.triggerRole}>{roleLabel}</span>
          <span
            className={clsx(
              css.triggerValue,
              value === "" && css.triggerPlaceholder,
              kind === "code" && css.codeValue,
            )}
            style={
              triggerPreviewFamily === undefined ? undefined : { fontFamily: triggerPreviewFamily }
            }
          >
            {displayValue}
          </span>
          <IconChevronDownOutlineRegular
            size={13}
            className={open ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron}
            aria-hidden="true"
          />
        </button>
      }
    >
      {filtered.queryInvalid && (
        <div className={css.menuError} role="alert">
          {t("fonts.invalid")}
        </div>
      )}
      {showEmptyStatus && (
        <div
          className={clsx(css.menuHint, scanState.status === "error" && css.menuError)}
          role={scanState.status === "error" ? "alert" : "status"}
        >
          {resolveScanStatusText(scanState, t)}
        </div>
      )}
    </Menu>
  );
}

/**
 * Render the merged single-row dual font-family preference.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function FontFamilyRow({
  t,
  setUiFont,
  setCodeFont,
  useStore,
}: FontFamilyRowComponentProps) {
  const uiFont = useStore((s) => s.uiFont);
  const codeFont = useStore((s) => s.codeFont);
  const scanState = useSyncExternalStore(
    sharedLocalFontsCache.subscribe,
    sharedLocalFontsCache.getSnapshot,
  );
  const isScanning = scanState.status === "loading";

  const handleScan = () => {
    void sharedLocalFontsCache.scan();
  };

  const scanLabel = isScanning
    ? t("fonts.scanning")
    : scanState.status === "loaded"
      ? t("fonts.rescanCount", { count: String(scanState.families.length) })
      : scanState.status === "unsupported"
        ? t("fonts.unsupported")
        : t("fonts.scan");

  const showRowNotice = scanState.status === "unsupported" || scanState.status === "error";

  return (
    <SettingsRow
      title={t("fonts.title")}
      description={t("fonts.description")}
      data-fonts-settings
      controlClassName={css.controlSlot}
      control={
        <div className={css.controls}>
          <div className={css.pickers}>
            <FontPicker
              kind="ui"
              roleLabel={t("fonts.uiLabel")}
              ariaLabel={t("fonts.uiAriaLabel")}
              value={uiFont}
              onChange={setUiFont}
              scanState={scanState}
              onScan={handleScan}
              t={t}
            />
            <FontPicker
              kind="code"
              roleLabel={t("fonts.codeLabel")}
              ariaLabel={t("fonts.codeAriaLabel")}
              value={codeFont}
              onChange={setCodeFont}
              scanState={scanState}
              onScan={handleScan}
              t={t}
            />
          </div>
          <Tooltip label={scanLabel} side="top" align="end" portal>
            <button
              type="button"
              className={clsx(settingsControlStyles.iconButton, isScanning && css.scanButtonBusy)}
              data-font-scan-trigger=""
              aria-label={scanLabel}
              aria-busy={isScanning || undefined}
              disabled={isScanning}
              onClick={handleScan}
            >
              <IconRefreshOutlineRegular
                size={14}
                className={clsx(css.scanIcon, isScanning && css.scanIconSpin)}
              />
            </button>
          </Tooltip>
        </div>
      }
    >
      {showRowNotice && (
        <div
          className={clsx(css.rowNotice, scanState.status === "error" && css.rowNoticeError)}
          role={scanState.status === "error" ? "alert" : "status"}
        >
          {resolveScanStatusText(scanState, t)}
        </div>
      )}
    </SettingsRow>
  );
}
