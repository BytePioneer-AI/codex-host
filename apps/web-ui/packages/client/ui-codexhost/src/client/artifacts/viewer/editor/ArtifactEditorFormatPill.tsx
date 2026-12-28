/** Bottom-centered floating formatting pill for rich WYSIWYG and Markdown source editors. */
import type { ComponentProps, MouseEvent, ReactNode } from "react";
import clsx from "clsx";
import {
  CodeIcon,
  GridTableIcon,
  Heading01Icon,
  Heading02Icon,
  Heading03Icon,
  LeftToRightBlockQuoteIcon,
  LeftToRightListBulletIcon,
  LeftToRightListNumberIcon,
  Redo02Icon,
  SeparatorHorizontalIcon,
  SourceCodeSquareIcon,
  TextBoldIcon,
  TextItalicIcon,
  TextStrikethroughIcon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../../locales.ts";
import css from "./ArtifactEditorFormatPill.module.css";

export type EditorFormatCommand =
  | "undo"
  | "redo"
  | "heading1"
  | "heading2"
  | "heading3"
  | "bold"
  | "italic"
  | "strike"
  | "inlineCode"
  | "bulletList"
  | "orderedList"
  | "blockquote"
  | "codeBlock"
  | "table"
  | "divider";

export interface EditorFormatState {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly headingLevel: 1 | 2 | 3 | null;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly inlineCode: boolean;
  readonly bulletList: boolean;
  readonly orderedList: boolean;
  readonly blockquote: boolean;
  readonly codeBlock: boolean;
  readonly inTable: boolean;
}

export const EMPTY_FORMAT_STATE: EditorFormatState = {
  canUndo: false,
  canRedo: false,
  headingLevel: null,
  bold: false,
  italic: false,
  strike: false,
  inlineCode: false,
  bulletList: false,
  orderedList: false,
  blockquote: false,
  codeBlock: false,
  inTable: false,
};

export interface ArtifactEditorFormatPillProps {
  readonly mode: "rich" | "source";
  readonly formatState: EditorFormatState;
  readonly disabled?: boolean | undefined;
  readonly onCommand: (command: EditorFormatCommand) => void;
  readonly t: ArtifactsTranslate;
}

interface PillButtonDef {
  readonly command: EditorFormatCommand;
  readonly icon: ComponentProps<typeof UiIcon>["icon"];
  readonly label: string;
  readonly active?: boolean | undefined;
  readonly toggleable?: boolean | undefined;
  readonly disabled?: boolean | undefined;
}

function preventFocusSteal(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault();
}

export function ArtifactEditorFormatPill({
  mode,
  formatState,
  disabled = false,
  onCommand,
  t,
}: ArtifactEditorFormatPillProps): ReactNode {
  const isRich = mode === "rich";

  const groups: readonly (readonly PillButtonDef[])[] = [
    [
      {
        command: "undo",
        icon: Undo02Icon,
        label: t("editor.toolbar.undo"),
        disabled: disabled || !isRich || !formatState.canUndo,
      },
      {
        command: "redo",
        icon: Redo02Icon,
        label: t("editor.toolbar.redo"),
        disabled: disabled || !isRich || !formatState.canRedo,
      },
    ],
    [
      {
        command: "heading1",
        icon: Heading01Icon,
        label: t("editor.toolbar.heading1"),
        toggleable: isRich,
        active: isRich && formatState.headingLevel === 1,
        disabled: disabled || (isRich && formatState.inTable),
      },
      {
        command: "heading2",
        icon: Heading02Icon,
        label: t("editor.toolbar.heading2"),
        toggleable: isRich,
        active: isRich && formatState.headingLevel === 2,
        disabled: disabled || (isRich && formatState.inTable),
      },
      {
        command: "heading3",
        icon: Heading03Icon,
        label: t("editor.toolbar.heading3"),
        toggleable: isRich,
        active: isRich && formatState.headingLevel === 3,
        disabled: disabled || (isRich && formatState.inTable),
      },
    ],
    [
      {
        command: "bold",
        icon: TextBoldIcon,
        label: t("editor.toolbar.bold"),
        toggleable: isRich,
        active: isRich && formatState.bold,
        disabled: disabled || (isRich && formatState.codeBlock),
      },
      {
        command: "italic",
        icon: TextItalicIcon,
        label: t("editor.toolbar.italic"),
        toggleable: isRich,
        active: isRich && formatState.italic,
        disabled: disabled || (isRich && formatState.codeBlock),
      },
      {
        command: "strike",
        icon: TextStrikethroughIcon,
        label: t("editor.toolbar.strike"),
        toggleable: isRich,
        active: isRich && formatState.strike,
        disabled: disabled || (isRich && formatState.codeBlock),
      },
      {
        command: "inlineCode",
        icon: CodeIcon,
        label: t("editor.toolbar.inlineCode"),
        toggleable: isRich,
        active: isRich && formatState.inlineCode,
        disabled: disabled || (isRich && formatState.codeBlock),
      },
    ],
    [
      {
        command: "bulletList",
        icon: LeftToRightListBulletIcon,
        label: t("editor.toolbar.bulletList"),
        toggleable: isRich,
        active: isRich && formatState.bulletList,
        disabled: disabled || (isRich && formatState.inTable),
      },
      {
        command: "orderedList",
        icon: LeftToRightListNumberIcon,
        label: t("editor.toolbar.orderedList"),
        toggleable: isRich,
        active: isRich && formatState.orderedList,
        disabled: disabled || (isRich && formatState.inTable),
      },
      {
        command: "blockquote",
        icon: LeftToRightBlockQuoteIcon,
        label: t("editor.toolbar.blockquote"),
        toggleable: isRich,
        active: isRich && formatState.blockquote,
        disabled: disabled || (isRich && formatState.inTable),
      },
      {
        command: "codeBlock",
        icon: SourceCodeSquareIcon,
        label: t("editor.toolbar.codeBlock"),
        toggleable: isRich,
        active: isRich && formatState.codeBlock,
        disabled: disabled || (isRich && formatState.inTable),
      },
      {
        command: "table",
        icon: GridTableIcon,
        label: t("editor.toolbar.table"),
        disabled: disabled || (isRich && formatState.inTable),
      },
      {
        command: "divider",
        icon: SeparatorHorizontalIcon,
        label: t("editor.toolbar.divider"),
        disabled: disabled || (isRich && formatState.inTable),
      },
    ],
  ];

  return (
    <div className={css.pillWrap} data-artifact-editor-format-pill="">
      <div className={css.pill} role="toolbar" aria-label={t("editor.toolbar.aria")}>
        {groups.map((group, groupIdx) => (
          <div key={groupIdx} className={css.group}>
            {groupIdx > 0 && <span className={css.divider} aria-hidden="true" />}
            {group.map((btn) => (
              <button
                key={btn.command}
                type="button"
                className={clsx(css.btn, btn.active && css.btnActive)}
                aria-label={btn.label}
                title={btn.label}
                aria-pressed={btn.toggleable ? Boolean(btn.active) : undefined}
                disabled={btn.disabled}
                data-format-cmd={btn.command}
                onMouseDown={preventFocusSteal}
                onClick={() => onCommand(btn.command)}
              >
                <UiIcon icon={btn.icon} size={15} />
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
