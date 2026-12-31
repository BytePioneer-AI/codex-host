import { hasCoarsePrimaryPointer } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  ArbitrateKey,
  ArbitrateOutcome,
  DraftEditorHandle,
} from "../../contract/draft-editor.ts";
import type { DroppedDirectories } from "../../contract/slots.ts";
import { clipboardFiles } from "../file-intake.ts";

export interface ComposerKeymapHandlers {
  arbitrate(key: ArbitrateKey, composing: boolean): ArbitrateOutcome;
  /** Inline suggestion gesture; true = the keystroke was consumed. */
  suggestionKey?(key: "Tab" | "Escape"): boolean;
  space(): boolean;
  dismissPopup(): void;
  recallHistory(direction: "older" | "newer"): boolean;
  canSubmit(): boolean;
  submit(accelerated: boolean): void;
  intakeFiles(files: readonly File[], directories?: DroppedDirectories): void;
  pasteText(text: string): void;
}

/** A handled DOM event bypasses the editor defaults. Prevent browser defaults
 * separately: application shortcuts and IME confirmation must still propagate. */
export function registerComposerKeymap(
  editor: DraftEditorHandle,
  handlers: ComposerKeymapHandlers,
): () => void {
  return editor.bindGestures({
    keydown(event, composing, atEnd, nextChar) {
      const { key, shiftKey, altKey, ctrlKey, metaKey } = event;
      const consume = (handled: boolean) => {
        if (handled) event.preventDefault();
        return handled;
      };
      const pick = (key: ArbitrateKey) => handlers.arbitrate(key, composing) !== "pass";
      const suggestionKey = (key: "Tab" | "Escape") =>
        !event.defaultPrevented &&
        !altKey &&
        !ctrlKey &&
        !metaKey &&
        !shiftKey &&
        !composing &&
        (handlers.suggestionKey?.(key) ?? false);
      switch (key) {
        case "Home":
        case "End": {
          if (
            composing ||
            ctrlKey ||
            metaKey ||
            altKey ||
            !/Mac|iPod|iPhone|iPad/u.test(navigator.platform)
          )
            return false;
          const selection = editor.getRootElement()?.ownerDocument.getSelection();
          if (!selection) return false;
          selection.modify(
            shiftKey ? "extend" : "move",
            key === "Home" ? "backward" : "forward",
            "lineboundary",
          );
          return consume(true);
        }
        case "ArrowUp":
        case "ArrowDown":
          return consume(
            pick(key === "ArrowUp" ? "up" : "down") ||
              (atEnd &&
                !composing &&
                !shiftKey &&
                !altKey &&
                !ctrlKey &&
                !metaKey &&
                handlers.recallHistory(key === "ArrowUp" ? "older" : "newer")),
          );
        case "ArrowLeft":
          return consume(nextChar !== null && pick("left"));
        case "ArrowRight":
          return consume(
            nextChar !== null && (nextChar === "" || /\s/u.test(nextChar)) && pick("right"),
          );
        case "Tab":
          return consume(pick(shiftKey ? "tabBack" : "tab") || suggestionKey("Tab"));
        case "Escape":
          handlers.dismissPopup();
          // Skip the view's unconditional Escape prevention when the menu passes.
          return consume(
            handlers.arbitrate("escape", composing) === "consumed" || suggestionKey("Escape"),
          );
        case " ":
          return consume(!composing && handlers.space());
        case "Enter": {
          const accelerated = ctrlKey || metaKey;
          if (
            composing ||
            altKey ||
            event.getModifierState("AltGraph") ||
            (ctrlKey && metaKey) ||
            (shiftKey && accelerated)
          )
            return true;
          if (shiftKey) return false;
          if (pick("enter")) return consume(true);
          if (!accelerated && hasCoarsePrimaryPointer()) return false;
          if (!event.repeat && handlers.canSubmit()) handlers.submit(accelerated);
          return consume(true);
        }
        default:
          return false;
      }
    },
    paste(event) {
      const data = event.clipboardData;
      if (!data) return false;
      event.preventDefault();
      const { files, directories } = clipboardFiles(data);
      if (files.length) handlers.intakeFiles(files, directories.size ? directories : undefined);
      const text = data.getData("text/plain");
      if (text) handlers.pasteText(text);
      return true;
    },
  });
}
