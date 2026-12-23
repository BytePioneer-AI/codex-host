/** Unified custom dropdown select built on Menu so forms, modals, and drawers never fall back to OS-native <select>. */
import { useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import { IconChevronDownOutlineRegular } from "./icons/index.tsx";
import { Menu, type MenuEntry } from "./Menu.tsx";
import css from "./SelectField.module.css";

const EMPTY_VALUE_ID = "\0__codexhost_select_empty__";

const toMenuId = (value: string): string => (value === "" ? EMPTY_VALUE_ID : value);
const fromMenuId = (id: string): string => (id === EMPTY_VALUE_ID ? "" : id);

export interface SelectFieldOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
}

export interface SelectFieldProps<T extends string = string> {
  readonly id?: string;
  readonly value: T;
  readonly options: readonly SelectFieldOption<T>[];
  readonly onChange: (value: T) => void;
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly menuLabel?: string;
  readonly leadingIcon?: ReactNode;
  readonly showSelectedDescription?: boolean;
  readonly size?: "sm" | "md";
  readonly invalid?: boolean;
  readonly disabled?: boolean;
  readonly autoFocus?: boolean;
  readonly align?: "start" | "end";
  readonly side?: "bottom" | "top" | "right";
  readonly portal?: boolean;
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  readonly searchEmptyMessage?: string;
  readonly className?: string;
  readonly menuClassName?: string;
}

export function SelectField<T extends string = string>({
  id,
  value,
  options,
  onChange,
  placeholder,
  ariaLabel,
  menuLabel,
  leadingIcon,
  showSelectedDescription = true,
  size = "md",
  invalid = false,
  disabled = false,
  autoFocus = false,
  align = "start",
  side = "bottom",
  portal = true,
  searchable = false,
  searchPlaceholder,
  searchEmptyMessage,
  className,
  menuClassName,
}: SelectFieldProps<T>): ReactNode {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const handleClose = (): void => {
    setOpen(false);
    if (query !== "") setQuery("");
  };

  const selected = useMemo(
    () => options.find((option) => option.value === value),
    [options, value],
  );

  const visibleOptions = useMemo(() => {
    const trimmed = searchable ? query.trim().toLowerCase() : "";
    if (!trimmed) return options;
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(trimmed) ||
        (option.description?.toLowerCase().includes(trimmed) ?? false) ||
        option.value.toLowerCase().includes(trimmed),
    );
  }, [options, query, searchable]);

  const menuItems = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = visibleOptions.map((option) => ({
      id: toMenuId(option.value),
      label: option.description ? (
        <span className={css.optionStack} title={`${option.label} — ${option.description}`}>
          <span className={css.optionTitle}>{option.label}</span>
          <span className={css.optionDesc}>{option.description}</span>
        </span>
      ) : (
        option.label
      ),
      ...(option.icon !== undefined ? { icon: option.icon } : {}),
      ...(option.disabled ? { disabled: true } : {}),
    }));
    if (menuLabel) {
      entries.unshift({
        type: "label",
        id: "\0__codexhost_select_header__",
        text: menuLabel,
      });
    }
    return entries;
  }, [menuLabel, visibleOptions]);

  const displayLabel = selected?.label ?? placeholder ?? value;
  const displayDesc = selected?.description;
  const fullTitle = displayDesc ? `${displayLabel} — ${displayDesc}` : displayLabel;
  const triggerIcon = leadingIcon ?? selected?.icon;

  return (
    <Menu
      open={open && !disabled}
      onClose={handleClose}
      items={menuItems}
      search={
        searchable
          ? {
              label: searchPlaceholder ?? placeholder ?? ariaLabel ?? "",
              value: query,
              onChange: setQuery,
              ...(searchEmptyMessage !== undefined ? { emptyMessage: searchEmptyMessage } : {}),
              skipAutoFocusOnTouch: true,
            }
          : undefined
      }
      selectedId={toMenuId(value)}
      onSelect={(selectedId) => {
        handleClose();
        const next = fromMenuId(selectedId) as T;
        if (next !== value) onChange(next);
      }}
      align={align}
      side={side}
      portal={portal}
      dense
      className={clsx(css.anchorWrap, className)}
      listClassName={clsx(css.menuList, menuClassName)}
      anchor={
        <button
          id={id}
          type="button"
          className={clsx(
            css.trigger,
            size === "sm" && css.triggerSm,
            open && css.triggerOpen,
            invalid && css.triggerInvalid,
          )}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open && !disabled}
          aria-invalid={invalid || undefined}
          data-modal-autofocus={autoFocus ? "" : undefined}
          disabled={disabled}
          title={fullTitle}
          onClick={(event) => {
            event.stopPropagation();
            if (!disabled) setOpen((prev) => !prev);
          }}
        >
          {triggerIcon !== undefined && (
            <span className={css.leadingIcon} aria-hidden="true">
              {triggerIcon}
            </span>
          )}
          {showSelectedDescription && displayDesc ? (
            <span className={css.triggerPair}>
              <span className={css.triggerTitle}>{displayLabel}</span>
              <span className={css.triggerDesc}>{displayDesc}</span>
            </span>
          ) : (
            <span className={clsx(css.label, !selected && placeholder && css.placeholder)}>
              {displayLabel}
            </span>
          )}
          <IconChevronDownOutlineRegular
            size={size === "sm" ? 12 : 13}
            className={clsx(css.chevron, open && css.chevronOpen)}
            aria-hidden="true"
          />
        </button>
      }
    />
  );
}
