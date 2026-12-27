import { Context } from "@deepseek-ai/cordis";
import { LocaleRuntime } from "../../locale/src/client/index.ts";
import { expect, it } from "vitest";
import { formatDiffCommentForChat } from "../src/client/git/GitWorkbench.tsx";
import { GIT_LOCALE_NS } from "../src/client/git/git-locales.ts";
import type { GitDiffLineComment } from "../src/client/git/git-workbench-types.ts";
import es from "../src/client/git/locales/es.json";

it("keeps Git comment locations before and after the Spanish dictionary loads", async () => {
  const locale = new LocaleRuntime(new Context(), undefined, {
    languages: ["es-ES"],
    preference: null,
  });
  const dispose = locale.registerLazy(GIT_LOCALE_NS, { es: async () => es });
  const t = locale.bind(GIT_LOCALE_NS);
  const comment: GitDiffLineComment = {
    path: "src/app.ts",
    lineStart: 3,
    lineEnd: 5,
    side: "new",
    codeSnippet: "",
    note: "Check this",
  };
  const single = { ...comment, lineEnd: 3 };
  expect(formatDiffCommentForChat(comment, t, "web")).toBe(
    "About `src/app.ts` in `web` lines 3-5:\nCheck this",
  );
  expect(formatDiffCommentForChat(single, t)).toBe("About `src/app.ts` line 3:\nCheck this");
  await locale.awaitReady();
  expect(formatDiffCommentForChat(comment, t, "web")).toBe(
    "Sobre `src/app.ts` en `web`, líneas 3–5:\nCheck this",
  );
  expect(formatDiffCommentForChat(single, t)).toBe("Sobre `src/app.ts`, línea 3:\nCheck this");
  dispose();
});
