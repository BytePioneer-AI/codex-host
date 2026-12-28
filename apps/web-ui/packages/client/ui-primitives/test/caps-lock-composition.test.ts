// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { bindCapsLockTextarea } from "../src/caps-lock-composition.ts";

it("corrects only the committed Pinyin range before the draft is read, keeping the caret in place", () => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const field = document.createElement("textarea");
  const dispose = bindCapsLockTextarea(field);
  try {
    const compose = () => {
      field.dispatchEvent(new CompositionEvent("compositionstart"));
      for (const data of ["a", "a g", "ag y"]) {
        field.dispatchEvent(new CompositionEvent("compositionupdate", { data }));
      }
      field.dispatchEvent(new KeyboardEvent("keydown", { code: "CapsLock", isComposing: true }));
      field.value = "ag y 前\nag y 后";
      field.setSelectionRange(11, 11);
      field.dispatchEvent(
        new InputEvent("input", {
          inputType: "insertFromComposition",
          data: "ag y",
          isComposing: true,
        }),
      );
    };
    compose();
    expect(field.value).toBe("ag y 前\nagy 后");
    expect(field.selectionStart).toBe(10);
    dispose();
    compose();
    expect(field.value).toBe("ag y 前\nag y 后");
  } finally {
    platform.mockRestore();
  }
});
