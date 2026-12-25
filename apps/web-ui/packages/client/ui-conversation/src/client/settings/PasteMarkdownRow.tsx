import { useState } from "react";
import type { SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  Menu,
  SettingsRow,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { PASTE_MARKDOWN_MODES, type PasteMarkdownMode } from "../../submission-settings.ts";
import type { ConversationKey } from "../locales.ts";

export interface PasteMarkdownRowInjected {
  hooks: { pasteMarkdownMode: SnapshotStore<PasteMarkdownMode> };
  setPasteMarkdownMode: (mode: PasteMarkdownMode) => void;
}

export type PasteMarkdownRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"conversation"> &
  InjectFace<PasteMarkdownRowInjected>;

const LABELS: Record<PasteMarkdownMode, ConversationKey> = {
  rendered: "settings.pasteMarkdown.rendered",
  plain: "settings.pasteMarkdown.plain",
};

/** General Settings selector for Markdown paste handling. */
export function PasteMarkdownRow({
  usePasteMarkdownMode,
  setPasteMarkdownMode,
  t,
}: PasteMarkdownRowProps) {
  const mode = usePasteMarkdownMode((value) => value);
  const [open, setOpen] = useState(false);

  return (
    <SettingsRow
      title={t("settings.pasteMarkdown.title")}
      description={t("settings.pasteMarkdown.description")}
      control={
        <Menu
          open={open}
          onClose={() => setOpen(false)}
          items={PASTE_MARKDOWN_MODES.map((id) => ({ id, label: t(LABELS[id]) }))}
          selectedId={mode}
          onSelect={(id) => {
            setOpen(false);
            setPasteMarkdownMode(id as PasteMarkdownMode);
          }}
          align="end"
          portal
          anchor={
            <button
              type="button"
              className={settingsControlStyles.trigger}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
            >
              <span className={settingsControlStyles.triggerLabel}>{t(LABELS[mode])}</span>
              <IconChevronDownOutlineRegular
                size={14}
                className={open ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron}
              />
            </button>
          }
        />
      }
    />
  );
}
