import {
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_LOW,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  type LexicalEditor,
} from "lexical";
import { mergeRegister } from "@lexical/utils";

/**
 * On macOS, switching to ABC with Caps Lock can commit the Pinyin preview
 * verbatim ("a" → "a g" → "ag y"). Only accept a sequence that grew one
 * letter per update. A typed space, selection or correction opts out.
 */
export function registerCapsLockComposition(editor: LexicalEditor): () => void {
  if (typeof navigator === "undefined" || !navigator.platform.startsWith("Mac")) return () => {};

  let letters: string | null = null;
  let preview = "";
  let switching = false;
  const reset = (): void => {
    letters = null;
    preview = "";
    switching = false;
  };
  const start = (): void => {
    reset();
    letters = "";
  };
  const update = ({ data }: CompositionEvent): void => {
    if (letters === null) return;
    const next = data.replaceAll(" ", "");
    if (
      switching ||
      !/^[a-z]+(?: [a-z]+)*$/u.test(data) ||
      next.length !== letters.length + 1 ||
      !next.startsWith(letters)
    ) {
      reset();
      return;
    }
    letters = next;
    preview = data;
  };
  const keydown = (event: KeyboardEvent): void => {
    if (event.code === "Space" || event.key === " ") reset();
    if (event.code === "CapsLock" && event.isComposing) switching = true;
  };

  return mergeRegister(
    editor.registerRootListener((root) => {
      reset();
      if (!root) return;
      root.addEventListener("compositionstart", start);
      root.addEventListener("compositionupdate", update);
      root.addEventListener("keydown", keydown);
      root.addEventListener("compositionend", reset);
      root.addEventListener("blur", reset);
      return () => {
        root.removeEventListener("compositionstart", start);
        root.removeEventListener("compositionupdate", update);
        root.removeEventListener("keydown", keydown);
        root.removeEventListener("compositionend", reset);
        root.removeEventListener("blur", reset);
        reset();
      };
    }),
    editor.registerCommand(
      CONTROLLED_TEXT_INSERTION_COMMAND,
      (event) => {
        if (typeof event === "string" || event.inputType !== "insertFromComposition") return false;
        // Let Lexical own the composition range, undo history and cleanup.
        const text = switching && event.isComposing && event.data === preview ? letters : null;
        reset();
        if (!text || text === event.data || event.dataTransfer) return false;
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
        selection.insertText(text);
        return true;
      },
      COMMAND_PRIORITY_LOW,
    ),
  );
}
