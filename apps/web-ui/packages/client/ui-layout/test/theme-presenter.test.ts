// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { ThemeSnapshot } from "@deepseek-ai/dsh-client-ui-theme/client";
import { DARK_ATTRIBUTE, DARK_CLASS, ThemePresenter } from "../src/client/theme-presenter.ts";

function makeSnapshot(
  preference: ThemeSnapshot["preference"],
  colorScheme: "light" | "dark",
  id: string = colorScheme,
): ThemeSnapshot {
  return {
    preference,
    fontSize: 14,
    uiFont: "",
    codeFont: "",
    uiFontFamily: undefined,
    codeFontFamily: undefined,
    active: { id, colorScheme, tokens: {} },
    themes: [],
    revision: 1,
  };
}

describe("ThemePresenter", () => {
  afterEach(() => {
    document.documentElement.className = "";
    document.documentElement.removeAttribute("data-ds-theme-source");
    document.documentElement.style.removeProperty("color-scheme");
    document.body.removeAttribute(DARK_ATTRIBUTE);
    document.head.innerHTML = "";
  });

  it("synchronizes html.dark with body[data-ds-dark-theme] across light, dark, system, and custom themes", () => {
    const presenter = new ThemePresenter();

    presenter.apply(makeSnapshot("dark", "dark"));
    expect(document.documentElement.classList.contains(DARK_CLASS)).toBe(true);
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(true);

    presenter.apply(makeSnapshot("light", "light"));
    expect(document.documentElement.classList.contains(DARK_CLASS)).toBe(false);
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(false);

    presenter.apply(makeSnapshot("system", "dark"));
    expect(document.documentElement.classList.contains(DARK_CLASS)).toBe(true);
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(true);

    presenter.apply(makeSnapshot("dark", "dark", "custom-midnight"));
    expect(document.documentElement.classList.contains(DARK_CLASS)).toBe(true);
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(true);

    presenter.dispose();
    expect(document.documentElement.classList.contains(DARK_CLASS)).toBe(false);
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(false);
  });
});
