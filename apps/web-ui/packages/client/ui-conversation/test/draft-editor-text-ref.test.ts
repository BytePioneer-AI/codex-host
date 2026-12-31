// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { scanTextRefs } from "../src/client/input/decorations.ts";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import type { Lexicon } from "../src/client/input/editor/decorations-plugin.ts";

describe("composer decorations", () => {
  it("recognizes a workspace file next to an @-prefixed URL", () => {
    const draft = "@https://example.com/app.ts @./~/app.ts";
    const refs = scanTextRefs(draft, new Map());
    expect(refs.map(({ start, end }) => draft.slice(start, end))).toEqual(["@./~/app.ts"]);
  });

  it("keeps plain Chinese text intact and refreshes editable tokens and claims without changing the draft", () => {
    const lexicon = createSnapshotStore<Lexicon>(new Map());
    let claim: string | null = null;
    const opened: string[] = [];
    const runtime = new DraftEditorRuntime({
      onUpdate: () => {},
      openReference: (_, { ref }) => Boolean(opened.push(ref)),
      activeClaimToken: () => claim,
      lexicon: lexicon.getSnapshot,
      resolveLexicon: () => lexicon,
    });
    const root = document.createElement("div");
    runtime.setRootElement(root);
    try {
      runtime.setDraft("这是一段普通的中文文本");
      const observer = new MutationObserver(() => {});
      observer.observe(root, { childList: true, subtree: true, characterData: true });
      runtime.refreshLexiconSubscription();
      expect(observer.takeRecords()).toEqual([]);
      observer.disconnect();
      runtime.setDraft("/plan now");
      const draft = runtime.projection;
      const token = () => root.querySelector<HTMLElement>("[data-composer-text-ref]");
      expect(token()).toBeNull();
      lexicon.set(new Map([["/", ["plan"]]]));
      expect(token()?.textContent).toBe("/plan");
      token()?.click();
      expect(opened).toEqual(["/plan"]);
      claim = "/plan ";
      runtime.rescanTextRefs();
      expect(token()).toBeNull();
      expect(root.querySelector("[data-composer-claim]")?.textContent).toBe("/plan ");
      claim = null;
      runtime.rescanTextRefs();
      expect(token()?.textContent).toBe("/plan");
      lexicon.set(new Map());
      expect(token()).toBeNull();
      expect(runtime.projection).toEqual(draft);
      expect(runtime.undo()).toBe(false);
    } finally {
      runtime.dispose();
    }
  });
});
