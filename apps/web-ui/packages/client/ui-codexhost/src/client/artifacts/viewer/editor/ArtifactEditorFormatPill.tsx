/** Compact 5-group bottom-centered floating formatting pill for rich WYSIWYG and Markdown source editors. */
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  Add01Icon,
  ArrowDown01Icon,
  CodeIcon,
  GridTableIcon,
  Heading01Icon,
  Heading02Icon,
  Heading03Icon,
  HeadingIcon,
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
  readonly inline?: boolean | undefined;
  readonly onCommand: (command: EditorFormatCommand) => void;
  readonly t: ArtifactsTranslate;
}

type OpenMenuKind = "heading" | "insert" | null;

interface PillButtonDef {
  readonly command: EditorFormatCommand;
  readonly icon: ComponentProps<typeof UiIcon>["icon"];
  readonly label: string;
  readonly active?: boolean | undefined;
  readonly toggleable?: boolean | undefined;
  readonly disabled?: boolean | undefined;
}

function preventFocusSteal(event: MouseEvent<HTMLElement>): void {
  event.preventDefault();
}

function headingTriggerIcon(level: 1 | 2 | 3 | null): ComponentProps<typeof UiIcon>["icon"] {
  switch (level) {
    case 1:
      return Heading01Icon;
    case 2:
      return Heading02Icon;
    case 3:
      return Heading03Icon;
    default:
      return HeadingIcon;
  }
}

export function ArtifactEditorFormatPill({
  mode,
  formatState,
  disabled = false,
  inline = false,
  onCommand,
  t,
}: ArtifactEditorFormatPillProps): ReactNode {
  const isRich = mode === "rich";
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const headingBtnRef = useRef<HTMLButtonElement | null>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenuKind>(null);
  const [headingMenuLeft, setHeadingMenuLeft] = useState<number>(0);

  const headingDisabled = disabled || (isRich && formatState.inTable);
  const insertDisabled = disabled || (isRich && formatState.inTable);
  const activeHeadingLevel = isRich ? formatState.headingLevel : null;
  const insertActive = isRich && (formatState.blockquote || formatState.codeBlock);

  useEffect(() => {
    if (openMenu === null) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && wrapRef.current?.contains(target)) return;
      setOpenMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpenMenu(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openMenu]);

  useEffect(() => {
    if ((openMenu === "heading" && headingDisabled) || (openMenu === "insert" && insertDisabled)) {
      setOpenMenu(null);
    }
  }, [headingDisabled, insertDisabled, openMenu]);

  const toggleHeadingMenu = () => {
    if (headingDisabled) return;
    setOpenMenu((prev) => {
      if (prev === "heading") return null;
      const wrap = wrapRef.current;
      const trigger = headingBtnRef.current;
      if (wrap !== null && trigger !== null) {
        const wrapRect = wrap.getBoundingClientRect();
        const triggerRect = trigger.getBoundingClientRect();
        setHeadingMenuLeft(Math.max(0, Math.round(triggerRect.left - wrapRect.left)));
      }
      return "heading";
    });
  };

  const toggleInsertMenu = () => {
    if (insertDisabled) return;
    setOpenMenu((prev) => (prev === "insert" ? null : "insert"));
  };

  const runAndClose = (command: EditorFormatCommand) => {
    setOpenMenu(null);
    onCommand(command);
  };

  const historyButtons: readonly PillButtonDef[] = [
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
  ];

  const headingItems: readonly PillButtonDef[] = [
    {
      command: "heading1",
      icon: Heading01Icon,
      label: t("editor.toolbar.heading1"),
      toggleable: isRich,
      active: activeHeadingLevel === 1,
      disabled: headingDisabled,
    },
    {
      command: "heading2",
      icon: Heading02Icon,
      label: t("editor.toolbar.heading2"),
      toggleable: isRich,
      active: activeHeadingLevel === 2,
      disabled: headingDisabled,
    },
    {
      command: "heading3",
      icon: Heading03Icon,
      label: t("editor.toolbar.heading3"),
      toggleable: isRich,
      active: activeHeadingLevel === 3,
      disabled: headingDisabled,
    },
  ];

  const inlineButtons: readonly PillButtonDef[] = [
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
  ];

  const listButtons: readonly PillButtonDef[] = [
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
  ];

  const insertItems: readonly PillButtonDef[] = [
    {
      command: "blockquote",
      icon: LeftToRightBlockQuoteIcon,
      label: t("editor.toolbar.blockquote"),
      toggleable: isRich,
      active: isRich && formatState.blockquote,
      disabled: insertDisabled,
    },
    {
      command: "codeBlock",
      icon: SourceCodeSquareIcon,
      label: t("editor.toolbar.codeBlock"),
      toggleable: isRich,
      active: isRich && formatState.codeBlock,
      disabled: insertDisabled,
    },
    {
      command: "table",
      icon: GridTableIcon,
      label: t("editor.toolbar.table"),
      disabled: insertDisabled,
    },
    {
      command: "divider",
      icon: SeparatorHorizontalIcon,
      label: t("editor.toolbar.divider"),
      disabled: insertDisabled,
    },
  ];

  const headingLabel =
    activeHeadingLevel === 1
      ? t("editor.toolbar.heading1")
      : activeHeadingLevel === 2
        ? t("editor.toolbar.heading2")
        : activeHeadingLevel === 3
          ? t("editor.toolbar.heading3")
          : `${t("editor.toolbar.heading1")} / ${t("editor.toolbar.heading2")} / ${t("editor.toolbar.heading3")}`;

  return (
    <div
      ref={wrapRef}
      className={clsx(css.pillWrap, inline && css.pillWrapInline)}
      data-artifact-editor-format-pill=""
    >
      {openMenu === "heading" && (
        <div
          className={clsx(css.popoverMenu, css.popoverMenuHeading)}
          style={{ "--format-menu-left": `${headingMenuLeft}px` } as CSSProperties}
          role="menu"
          aria-label={headingLabel}
          data-format-menu="heading"
          onMouseDown={preventFocusSteal}
        >
          {headingItems.map((item) => (
            <button
              key={item.command}
              type="button"
              role="menuitemcheckbox"
              aria-checked={Boolean(item.active)}
              className={clsx(css.popoverItem, item.active && css.popoverItemActive)}
              disabled={item.disabled}
              data-format-cmd={item.command}
              onMouseDown={preventFocusSteal}
              onClick={() => runAndClose(item.command)}
            >
              <UiIcon icon={item.icon} size={15} />
              <span className={css.popoverItemLabel}>{item.label}</span>
            </button>
          ))}
        </div>
      )}

      {openMenu === "insert" && (
        <div
          className={clsx(css.popoverMenu, css.popoverMenuInsert)}
          role="menu"
          aria-label={t("action.more")}
          data-format-menu="insert"
          onMouseDown={preventFocusSteal}
        >
          {insertItems.map((item) => (
            <button
              key={item.command}
              type="button"
              role={item.toggleable ? "menuitemcheckbox" : "menuitem"}
              aria-checked={item.toggleable ? Boolean(item.active) : undefined}
              className={clsx(css.popoverItem, item.active && css.popoverItemActive)}
              disabled={item.disabled}
              data-format-cmd={item.command}
              onMouseDown={preventFocusSteal}
              onClick={() => runAndClose(item.command)}
            >
              <UiIcon icon={item.icon} size={15} />
              <span className={css.popoverItemLabel}>{item.label}</span>
            </button>
          ))}
        </div>
      )}

      <div
        className={css.pill}
        role="toolbar"
        aria-label={t("editor.toolbar.aria")}
        onMouseDown={preventFocusSteal}
      >
        <div className={css.group}>
          {historyButtons.map((btn) => (
            <button
              key={btn.command}
              type="button"
              className={css.btn}
              aria-label={btn.label}
              title={btn.label}
              disabled={btn.disabled}
              data-format-cmd={btn.command}
              onMouseDown={preventFocusSteal}
              onClick={() => runAndClose(btn.command)}
            >
              <UiIcon icon={btn.icon} size={15} />
            </button>
          ))}
        </div>

        <div className={css.group}>
          <span className={css.divider} aria-hidden="true" />
          <button
            ref={headingBtnRef}
            type="button"
            className={clsx(
              css.btn,
              css.dropdownBtn,
              (activeHeadingLevel !== null || openMenu === "heading") && css.btnActive,
            )}
            aria-label={headingLabel}
            title={headingLabel}
            aria-haspopup="menu"
            aria-expanded={openMenu === "heading"}
            disabled={headingDisabled}
            data-format-menu-trigger="heading"
            onMouseDown={preventFocusSteal}
            onClick={toggleHeadingMenu}
          >
            <UiIcon icon={headingTriggerIcon(activeHeadingLevel)} size={15} />
            <span
              className={clsx(css.chevron, openMenu === "heading" && css.chevronOpen)}
              aria-hidden="true"
            >
              <UiIcon icon={ArrowDown01Icon} size={11} />
            </span>
          </button>
        </div>

        <div className={css.group}>
          <span className={css.divider} aria-hidden="true" />
          {inlineButtons.map((btn) => (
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
              onClick={() => runAndClose(btn.command)}
            >
              <UiIcon icon={btn.icon} size={15} />
            </button>
          ))}
        </div>

        <div className={css.group}>
          <span className={css.divider} aria-hidden="true" />
          {listButtons.map((btn) => (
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
              onClick={() => runAndClose(btn.command)}
            >
              <UiIcon icon={btn.icon} size={15} />
            </button>
          ))}
        </div>

        <div className={css.group}>
          <span className={css.divider} aria-hidden="true" />
          <button
            type="button"
            className={clsx(css.btn, (insertActive || openMenu === "insert") && css.btnActive)}
            aria-label={t("action.more")}
            title={t("action.more")}
            aria-haspopup="menu"
            aria-expanded={openMenu === "insert"}
            disabled={insertDisabled}
            data-format-menu-trigger="insert"
            onMouseDown={preventFocusSteal}
            onClick={toggleInsertMenu}
          >
            <UiIcon icon={Add01Icon} size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}
