import { describe, expect, it } from "vitest";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { formatDiffCommentForChat } from "../src/client/git/GitWorkbench.tsx";
import es from "../src/client/git/locales/es.json";

const comment = {
  path: "src/app.ts",
  lineStart: 3,
  lineEnd: 5,
  codeSnippet: "",
  note: "Check this",
};

function translatorFor(dictionary: Record<string, string>): TranslateNS<"codexhostGit"> {
  return ((key: string, params?: Record<string, unknown>) =>
    (dictionary[key] ?? key).replace(/\{(\w+)\}/g, (match, name: string) =>
      params && name in params ? String(params[name]) : match,
    )) as TranslateNS<"codexhostGit">;
}

describe("formatDiffCommentForChat", () => {
  it.each([
    ["loaded Spanish dictionary", es, "Sobre `src/app.ts` en `web`, líneas 3–5:\nCheck this"],
    ["dictionary still loading", {}, "About `src/app.ts` in `web` lines 3-5:\nCheck this"],
  ])("keeps the file location with a %s", (_label, dictionary, expected) => {
    expect(formatDiffCommentForChat(comment, translatorFor(dictionary), "web")).toBe(expected);
  });
});
