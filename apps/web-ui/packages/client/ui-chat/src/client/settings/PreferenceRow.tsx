/** Localized two-column selector shared by Chat preference rows. */
import { useRef, useState } from "react";
import {
  IconChevronDownOutlineRegular,
  Menu,
  SettingsRow,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";

/**
 * Render a preference label and its menu; selection restores focus before publishing the new value.
 * @param props - localized copy, selected value, choices, and mutation callback.
 * @returns the settings row.
 */
export function PreferenceRow({
  title,
  description,
  value,
  selectedLabel,
  options,
  onSelect,
}: {
  title: string;
  description: string;
  value: string;
  selectedLabel: string;
  options: readonly { id: string; label: string }[];
  onSelect: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const selectorRef = useRef<HTMLButtonElement>(null);
  const closeMenu = () => {
    setOpen(false);
  };
  const selectMode = (id: string) => {
    selectorRef.current?.focus({ preventScroll: true });
    closeMenu();
    onSelect(id);
  };
  const selector = (
    <button
      ref={selectorRef}
      type="button"
      className={settingsControlStyles.trigger}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => {
        setOpen((current) => !current);
      }}
    >
      <span className={settingsControlStyles.triggerLabel}>{selectedLabel}</span>
      <IconChevronDownOutlineRegular
        size={14}
        className={open ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron}
      />
    </button>
  );

  return (
    <SettingsRow
      title={title}
      description={description}
      control={
        <Menu
          open={open}
          onClose={closeMenu}
          items={options}
          selectedId={value}
          onSelect={selectMode}
          align="end"
          portal
          anchor={selector}
        />
      }
    />
  );
}
