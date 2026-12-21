import {
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_LOW,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  type LexicalEditor,
} from "lexical";
import { mergeRegister } from "@lexical/utils";

import { observeCapsLockComposition } from "@deepseek-ai/dsh-client-ui-primitives";

/** Let Lexical own the composition range, undo history and cleanup. */
export function registerCapsLockComposition(editor: LexicalEditor): () => void {
  let composition: ReturnType<typeof observeCapsLockComposition>;
  return mergeRegister(
    editor.registerRootListener((root) => {
      if (!root) return;
      composition = observeCapsLockComposition(root);
      return () => {
        composition?.dispose();
        composition = undefined;
      };
    }),
    editor.registerCommand(
      CONTROLLED_TEXT_INSERTION_COMMAND,
      (event) => {
        if (typeof event === "string") return false;
        const text = composition?.take(event);
        if (!text) return false;
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
        selection.insertText(text);
        return true;
      },
      COMMAND_PRIORITY_LOW,
    ),
  );
}
