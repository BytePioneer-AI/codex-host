/** Toolbar picker for logical browser viewports and saved custom templates. */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconEditOutlineRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconTrashOutlineRegular,
  Input,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  ADAPTIVE_VIEWPORT_VALUE,
  BROWSER_VIEWPORT_MAX,
  BROWSER_VIEWPORT_MIN,
  BROWSER_VIEWPORT_PRESETS,
  computeViewportPickerPlacement,
  createCustomViewportTemplate,
  customViewportSettingValue,
  decodeBrowserViewportSetting,
  parseBrowserViewportDimensionInput,
  type BrowserCustomViewportTemplate,
} from "../../browser-viewport.ts";
import css from "./BrowserViewportPicker.module.css";

type Translate = PropsLocale<"sidebarBrowser">["t"];

/** Props supplied by the browser toolbar and the settings bridge. */
export interface BrowserViewportPickerProps {
  readonly t: Translate;
  /** Effective viewport setting value for the current tab. */
  readonly value: string;
  /** Persisted default viewport setting value. */
  readonly defaultViewport: string;
  readonly customViewports: readonly BrowserCustomViewportTemplate[];
  /** Apply a viewport to the current tab. */
  readonly onSelect: (value: string) => void;
  /** Persist a default viewport for newly opened tabs; resolves false on failure. */
  readonly onSetDefault: (value: string) => Promise<boolean>;
  /** Create or update a custom template; resolves false on failure. */
  readonly onSaveTemplate: (template: BrowserCustomViewportTemplate) => Promise<boolean>;
  readonly onDeleteTemplate: (id: string) => Promise<boolean>;
}

function formatSize(width: number, height: number): string {
  return `${String(width)}×${String(height)}`;
}

/** Render the toolbar trigger and its viewport/template picker popup. */
export function BrowserViewportPicker({
  t,
  value,
  defaultViewport,
  customViewports,
  onSelect,
  onSetDefault,
  onSaveTemplate,
  onDeleteTemplate,
}: BrowserViewportPickerProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>();
  const [name, setName] = useState("");
  const [widthInput, setWidthInput] = useState("");
  const [heightInput, setHeightInput] = useState("");
  const [error, setError] = useState<"name" | "dimensions" | "write" | undefined>();
  const [popupStyle, setPopupStyle] = useState<CSSProperties>({});
  const portalContainer = usePortalContainer();
  const titleId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const selection = decodeBrowserViewportSetting(value, customViewports);
  const triggerLabel =
    selection.kind === "adaptive"
      ? t("viewport.adaptive")
      : formatSize(selection.width, selection.height);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const updatePlacement = (): void => {
      const anchor = triggerRef.current?.getBoundingClientRect();
      if (anchor === undefined) return;
      const placement = computeViewportPickerPlacement(
        anchor,
        window.innerWidth,
        window.innerHeight,
      );
      setPopupStyle({
        left: `${String(placement.left)}px`,
        top: `${String(placement.top)}px`,
        width: `${String(placement.width)}px`,
        maxHeight: `${String(placement.maxHeight)}px`,
      });
    };
    updatePlacement();
    window.addEventListener("resize", updatePlacement);
    window.addEventListener("scroll", updatePlacement, true);
    return () => {
      window.removeEventListener("resize", updatePlacement);
      window.removeEventListener("scroll", updatePlacement, true);
    };
  }, [open]);

  const resetForm = (): void => {
    setEditingId(undefined);
    setName("");
    setWidthInput("");
    setHeightInput("");
    setError(undefined);
  };

  const saveTemplate = async (): Promise<void> => {
    const width = parseBrowserViewportDimensionInput(widthInput);
    const height = parseBrowserViewportDimensionInput(heightInput);
    if (width === undefined || height === undefined) {
      setError("dimensions");
      return;
    }
    const trimmedName = name.trim();
    const result = createCustomViewportTemplate(customViewports, {
      ...(editingId === undefined ? {} : { id: editingId }),
      name: trimmedName === "" ? formatSize(width, height) : trimmedName,
      width,
      height,
    });
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    const accepted = await onSaveTemplate(result.template);
    if (!accepted) {
      setError("write");
      return;
    }
    resetForm();
    setOpen(false);
  };

  const onFormKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    void saveTemplate();
  };

  const startEdit = (template: BrowserCustomViewportTemplate): void => {
    setEditingId(template.id);
    setName(template.name);
    setWidthInput(String(template.width));
    setHeightInput(String(template.height));
    setError(undefined);
  };

  const renderRow = (options: {
    readonly key: string;
    readonly settingValue: string;
    readonly label: string;
    readonly detail?: string;
    readonly template?: BrowserCustomViewportTemplate;
  }): ReactNode => {
    const selected = value === options.settingValue;
    const isDefault = defaultViewport === options.settingValue;
    return (
      <div key={options.key} className={css.row} data-viewport-row={options.settingValue}>
        <button
          type="button"
          className={[css.rowMain, selected ? css.rowMainSelected : ""].join(" ")}
          aria-pressed={selected}
          onClick={() => {
            onSelect(options.settingValue);
            setOpen(false);
          }}
        >
          <span className={css.rowCheck} aria-hidden="true">
            {selected && <IconCheckOutlineRegular size={13} />}
          </span>
          <span className={css.rowText}>
            <span className={css.rowLabel}>{options.label}</span>
            {options.detail !== undefined && (
              <span className={css.rowDetail}>{options.detail}</span>
            )}
          </span>
          {isDefault && <span className={css.defaultTag}>{t("viewport.default")}</span>}
        </button>
        <button
          type="button"
          className={[css.iconButton, isDefault ? css.iconButtonActive : ""].join(" ")}
          aria-label={t("viewport.setDefault")}
          aria-pressed={isDefault}
          title={t("viewport.setDefault")}
          onClick={() => {
            void onSetDefault(options.settingValue).then((accepted) => {
              if (!accepted) setError("write");
            });
          }}
        >
          <IconPinOutlineRegular size={13} />
        </button>
        {options.template !== undefined && (
          <>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("viewport.custom.edit")}
              title={t("viewport.custom.edit")}
              onClick={() => {
                startEdit(options.template!);
              }}
            >
              <IconEditOutlineRegular size={13} />
            </button>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("viewport.custom.delete")}
              title={t("viewport.custom.delete")}
              onClick={() => {
                void onDeleteTemplate(options.template!.id).then((accepted) => {
                  if (!accepted) {
                    setError("write");
                    return;
                  }
                  if (editingId === options.template!.id) resetForm();
                });
              }}
            >
              <IconTrashOutlineRegular size={13} />
            </button>
          </>
        )}
      </div>
    );
  };

  return (
    <div ref={wrapRef} className={css.wrap}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-label={`${t("viewport.title")}: ${triggerLabel}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-browser-viewport-trigger=""
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        <span className={css.triggerLabel}>{triggerLabel}</span>
        <IconChevronDownOutlineRegular size={13} className={css.triggerChevron} />
      </button>
      {open &&
        createPortal(
          <>
            <div
              className={css.backdrop}
              aria-hidden="true"
              onMouseDown={() => {
                setOpen(false);
              }}
            />
            <div className={css.popup} style={popupStyle} role="dialog" aria-labelledby={titleId}>
              <div className={css.header}>
                <span id={titleId} className={css.headerTitle}>
                  {t("viewport.title")}
                </span>
                <span className={css.headerHint}>
                  {t("viewport.range", {
                    min: String(BROWSER_VIEWPORT_MIN),
                    max: String(BROWSER_VIEWPORT_MAX),
                  })}
                </span>
              </div>
              <div className={css.list}>
                {renderRow({
                  key: ADAPTIVE_VIEWPORT_VALUE,
                  settingValue: ADAPTIVE_VIEWPORT_VALUE,
                  label: t("viewport.adaptive"),
                  detail: t("viewport.adaptiveHint"),
                })}
                {BROWSER_VIEWPORT_PRESETS.map((preset) =>
                  renderRow({
                    key: preset.id,
                    settingValue: preset.id,
                    label: formatSize(preset.width, preset.height),
                  }),
                )}
                {customViewports.length > 0 && (
                  <div className={css.sectionLabel}>{t("viewport.customTemplates")}</div>
                )}
                {customViewports.map((template) =>
                  renderRow({
                    key: template.id,
                    settingValue: customViewportSettingValue(template.id),
                    label: template.name,
                    detail: formatSize(template.width, template.height),
                    template,
                  }),
                )}
              </div>
              <div className={css.form}>
                <div className={css.formTitle}>
                  {editingId === undefined
                    ? t("viewport.custom.add")
                    : t("viewport.custom.editTitle")}
                </div>
                <div className={css.sizeFields}>
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t("viewport.custom.width")}</span>
                    <Input
                      className={css.input}
                      value={widthInput}
                      inputMode="numeric"
                      placeholder="1440"
                      aria-label={t("viewport.custom.width")}
                      onChange={(event) => {
                        setWidthInput(event.currentTarget.value);
                        setError(undefined);
                      }}
                      onKeyDown={onFormKeyDown}
                    />
                  </label>
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t("viewport.custom.height")}</span>
                    <Input
                      className={css.input}
                      value={heightInput}
                      inputMode="numeric"
                      placeholder="900"
                      aria-label={t("viewport.custom.height")}
                      onChange={(event) => {
                        setHeightInput(event.currentTarget.value);
                        setError(undefined);
                      }}
                      onKeyDown={onFormKeyDown}
                    />
                  </label>
                </div>
                <label className={css.field}>
                  <span className={css.fieldLabel}>{t("viewport.custom.name")}</span>
                  <Input
                    className={css.input}
                    value={name}
                    placeholder={t("viewport.custom.namePlaceholder")}
                    aria-label={t("viewport.custom.name")}
                    onChange={(event) => {
                      setName(event.currentTarget.value);
                      setError(undefined);
                    }}
                    onKeyDown={onFormKeyDown}
                  />
                </label>
                {error !== undefined && (
                  <p className={css.error} role="alert">
                    {error === "dimensions"
                      ? t("viewport.error.dimensions", {
                          min: String(BROWSER_VIEWPORT_MIN),
                          max: String(BROWSER_VIEWPORT_MAX),
                        })
                      : error === "write"
                        ? t("viewport.error.write")
                        : t("viewport.error.name")}
                  </p>
                )}
                <div className={css.formActions}>
                  {editingId !== undefined && (
                    <Button variant="ghost" size="sm" onClick={resetForm}>
                      {t("viewport.custom.cancel")}
                    </Button>
                  )}
                  <Button
                    variant="tinted"
                    size="sm"
                    icon={
                      editingId === undefined ? (
                        <IconPlusOutlineRegular size={13} />
                      ) : (
                        <IconCheckOutlineRegular size={13} />
                      )
                    }
                    onClick={() => {
                      void saveTemplate();
                    }}
                  >
                    {editingId === undefined
                      ? t("viewport.custom.save")
                      : t("viewport.custom.update")}
                  </Button>
                </div>
              </div>
            </div>
          </>,
          portalContainer,
        )}
    </div>
  );
}
