import { useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { shouldAutoFocusTextInput } from "@deepseek-ai/dsh-client-ui-primitives";
import type { DraftEditorHandle } from "../../contract/draft-editor.ts";

export interface ComposerContentEditableProps extends HTMLAttributes<HTMLDivElement> {
  readonly editor: DraftEditorHandle | null;
  readonly editable: boolean;
  readonly preserveFocus?: boolean;
}

/** The host survives session switches. React owns the surrounding controls
 * and chip portals, while the mounted view exclusively manages its children. */
export function ComposerContentEditable({
  editor,
  editable,
  preserveFocus = false,
  className,
  ...rest
}: ComposerContentEditableProps): ReactNode {
  const ref = useRef<HTMLDivElement | null>(null);
  const [chips, setChips] = useState<ReactNode>(null);
  const preserveFocusRef = useRef(preserveFocus);
  preserveFocusRef.current = preserveFocus;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const focused = el.ownerDocument.activeElement === el;
    if (!shouldAutoFocusTextInput() && !preserveFocusRef.current && focused) el.blur();
    if (!editor) {
      el.contentEditable = "false";
      return;
    }
    editor.setRootElement(el, setChips);
    if (focused && preserveFocusRef.current) editor.focus();
    return () => editor.setRootElement(null);
  }, [editor]);
  useLayoutEffect(() => editor?.setEditable(editable), [editor, editable]);
  return (
    <>
      <div
        ref={ref}
        className={editor ? `${className ?? ""} ProseMirror` : className}
        role="textbox"
        aria-multiline="true"
        data-composer-input
        {...rest}
      />
      {chips}
    </>
  );
}
