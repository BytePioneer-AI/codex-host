/** General Settings row choosing one Sidebar Browser preference. */
import { useId, useRef, useState } from "react";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  Menu,
  SettingsRow,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarBrowserKey } from "../locales.ts";

/** Registration-side values for one preference row. */
export interface BrowserChoiceRowInjected {
  hooks: {
    /** Current choice, bound as useChoice. */
    choice: ObservableSnapshot<string>;
  };
  readonly title: SidebarBrowserKey;
  readonly description: SidebarBrowserKey;
  readonly choices: readonly { readonly id: string; readonly label: SidebarBrowserKey }[];
  /** Apply and persist one choice. */
  choose: (id: string) => void;
}

/** Full Settings-row props. */
export type BrowserChoiceRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"sidebarBrowser"> &
  InjectFace<BrowserChoiceRowInjected>;

/**
 * Render a preference label and its menu; selection restores focus before publishing the choice.
 * @param props - composed Settings slot props.
 * @returns the settings row.
 */
export function BrowserChoiceRow({
  useChoice,
  title,
  description,
  choices,
  choose,
  t,
}: BrowserChoiceRowProps) {
  const value = useChoice((current) => current);
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const descriptionId = useId();
  const selectorId = useId();
  const selectorRef = useRef<HTMLButtonElement>(null);
  const selected = choices.find((choice) => choice.id === value) ?? choices[0];
  const closeMenu = () => {
    setOpen(false);
  };
  const selector = (
    <button
      ref={selectorRef}
      id={selectorId}
      type="button"
      className={settingsControlStyles.trigger}
      // The name reads the setting and then its current choice.
      aria-labelledby={`${titleId} ${selectorId}`}
      aria-describedby={descriptionId}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => {
        setOpen((current) => !current);
      }}
    >
      <span className={settingsControlStyles.triggerLabel}>
        {selected === undefined ? "" : t(selected.label)}
      </span>
      <IconChevronDownOutlineRegular
        size={14}
        className={open ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron}
      />
    </button>
  );

  return (
    <SettingsRow
      title={t(title)}
      titleId={titleId}
      description={t(description)}
      descriptionId={descriptionId}
      control={
        <Menu
          open={open}
          onClose={closeMenu}
          items={choices.map((choice) => ({ id: choice.id, label: t(choice.label) }))}
          selectedId={value}
          onSelect={(id: string) => {
            selectorRef.current?.focus({ preventScroll: true });
            closeMenu();
            choose(id);
          }}
          align="end"
          portal
          anchor={selector}
        />
      }
    />
  );
}
