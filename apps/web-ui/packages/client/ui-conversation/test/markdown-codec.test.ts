// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { Context } from "@deepseek-ai/cordis";
import { Slice } from "prosemirror-model";
import { EditorState, NodeSelection } from "prosemirror-state";
import { describe, expect, it, vi } from "vitest";
import {
  CONVERSATION_SETTINGS_NAMESPACE,
  ConversationSettingsFields,
  ConversationSettingsSchema,
  DEFAULT_BUSY_ENTER_BEHAVIOR,
  DEFAULT_PASTE_MARKDOWN_MODE,
  type PasteMarkdownMode,
} from "../src/submission-settings.ts";
import { composerSchema as schema } from "../src/client/input/editor/schema.ts";
import {
  looksLikeMarkdown,
  parseMarkdownToDoc,
  serializeDocToMarkdown,
  serializeSliceToText,
} from "../src/client/input/editor/markdown-codec.ts";
import { projectComposer } from "../src/client/input/editor/projection.ts";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import { SessionInputShell } from "../src/client/input/facade.ts";
import type { InputTriggerController } from "../src/client/contract/input.ts";
import type { Lexicon } from "../src/client/input/editor/decorations-plugin.ts";

function parse(source: string) {
  const doc = parseMarkdownToDoc(schema, source);
  doc.check();
  return doc;
}

function createRuntime(
  options: {
    mode?: () => PasteMarkdownMode;
    lexicon?: ReturnType<typeof createSnapshotStore<Lexicon>>;
  } = {},
) {
  const lexicon = options.lexicon ?? createSnapshotStore<Lexicon>(new Map());
  return new DraftEditorRuntime({
    onUpdate: () => {},
    openReference: () => false,
    activeClaimToken: () => null,
    lexicon: lexicon.getSnapshot,
    resolveLexicon: () => lexicon,
    ...(options.mode === undefined ? {} : { pasteMarkdownMode: options.mode }),
  });
}

describe("Markdown paste detection", () => {
  it.each([
    "# 标题",
    "```ts\nx\n```",
    "> quote",
    "- item",
    "* item",
    "+ item",
    "1. item",
    "---",
    "**bold**",
    "`code`",
    "[link](url)",
    "~~gone~~",
  ])("recognizes %s", (source) => {
    expect(looksLikeMarkdown(source)).toBe(true);
  });
  it.each(["", "请检查下面的文件。", "/src/app.ts", "-v --flag", " + edit", "@mention", "#123"])(
    "leaves %s alone",
    (source) => {
      expect(looksLikeMarkdown(source)).toBe(false);
    },
  );
});

describe("composer Markdown codec", () => {
  it.each([
    ["### 标题", "heading"],
    ["- one\n  - nested\n- two", "bullet_list"],
    ["9. nine\n10. ten\n    - nested", "ordered_list"],
    ["> quote\n> next\n>\n> - list", "blockquote"],
    ["```ts\nconst n = 1;\n```", "code_block"],
    ["````md\n```\n````", "code_block"],
    ["---", "horizontal_rule"],
    ['**bold** *em* ~~strike~~ `code` [site](https://example.org "title")', "paragraph"],
    ["soft\nline  \nhard\n\nnext", "paragraph"],
  ])("round-trips %s", (source, kind) => {
    const doc = parse(source);
    expect(doc.firstChild?.type.name).toBe(kind);
    const { text } = serializeDocToMarkdown(doc);
    expect(text).toBe(source);
    expect(parse(text).eq(doc)).toBe(true);
  });

  it("normalizes markers and keeps nested marks editable", () => {
    const doc = parse("+ __bold and _em___\\\n  ~~gone~~");
    const paragraph = doc.child(0).child(0).child(0);
    expect(paragraph.child(1).marks.map((mark) => mark.type.name)).toEqual(["strong", "em"]);
    expect(paragraph.child(2).type.name).toBe("hard_break");
    expect(serializeDocToMarkdown(doc).text).toBe("- **bold and *em***  \n  ~~gone~~");
  });

  it("preserves user-typed globs, underscores, and flags verbatim without backslash escaping", () => {
    const doc = schema.node("doc", null, [
      schema.node("heading", { level: 2 }, [schema.text("Check")]),
      schema.node("paragraph", null, [schema.text("packages/*/src/*.ts _init -v 2 * 3")]),
    ]);
    expect(serializeDocToMarkdown(doc).text).toBe("## Check\n\npackages/*/src/*.ts _init -v 2 * 3");
  });

  it("keeps links around inline code intact and strips unsafe href protocols in DOM output", () => {
    const doc = parse("[`name`](https://example.org) and [bad](javascript:alert(1))");
    const { text } = serializeDocToMarkdown(doc);
    expect(text).toContain("(https://example.org)");

    const runtime = createRuntime({ mode: () => "rendered" });
    const root = document.createElement("div");
    runtime.setRootElement(root);
    try {
      runtime.paste("[ok](https://example.org) [bad](javascript:alert(1))");
      const anchors = [...root.querySelectorAll("a")];
      expect(anchors[0]?.getAttribute("href")).toBe("https://example.org");
      expect(anchors[1]?.getAttribute("href")).toBeNull();
    } finally {
      runtime.dispose();
    }
  });

  it("keeps one empty paragraph after cleaning editor placeholders", () => {
    for (const input of ["", "\uE100\uE11D\uFFFC", "&#xFFFC;"]) {
      expect(parse(input).toJSON()).toEqual({ type: "doc", content: [{ type: "paragraph" }] });
    }
  });

  it.each([
    "| a | b |\n| - | - |\n| 中文 | 2 |",
    "<div>raw</div>",
    "see ![图](image.png) here",
    '[ref]: /path "title"',
  ])("preserves unsupported syntax as text: %s", (source) => {
    const doc = parse(source);
    expect(doc.child(0).type.name).toBe("paragraph");
    expect(doc.textContent).toBe(source);
    expect(serializeDocToMarkdown(doc).text).toBe(source);
  });

  it("measures repeated chip text after Markdown delimiters, indentation and quote prefixes", () => {
    const chip = (occurrenceId: number | null) =>
      schema.node("reference_chip", {
        occurrenceId,
        source: "file",
        ref: "src/a",
        label: "a",
        appearance: "file",
        clipboardText: "@a",
        invalid: true,
      });
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("🌏", [schema.mark("strong")]), chip(7)]),
      schema.node("ordered_list", { order: 12 }, [
        schema.node("list_item", null, [
          schema.node("paragraph", null, [chip(8)]),
          schema.node("blockquote", null, [
            schema.node("paragraph", null, [schema.text("line\n"), chip(null)]),
          ]),
        ]),
      ]),
    ]);
    doc.check();
    const { text, occurrences } = serializeDocToMarkdown(doc);
    expect(text).toBe("**🌏**@a\n\n12. @a\n\n    > line\n    > @a");
    expect(occurrences.map((o) => o.offset)).toEqual(
      [...text.matchAll(/@a/gu)].map((m) => m.index),
    );
    expect(occurrences.slice(0, 2).map((o) => o.occurrenceId)).toEqual([7, 8]);
    for (const o of occurrences) {
      expect(text.slice(o.offset, o.offset + o.length)).toBe(o.clipboardText);
      expect(o).toMatchObject({ ref: "src/a", appearance: "file", invalid: true });
    }
  });
});

describe("composer Markdown runtime integration", () => {
  it("renders pasted Markdown in rendered mode, keeps plain text in plain mode, and undoes in one step", () => {
    let mode: PasteMarkdownMode = "rendered";
    const runtime = createRuntime({ mode: () => mode });
    const root = document.createElement("div");
    runtime.setRootElement(root);
    try {
      runtime.paste("# Plan\n\n- **Step 1**\n- `code`");
      expect(root.hasAttribute("data-composer-markdown")).toBe(true);
      expect(root.querySelector("h1")?.textContent).toBe("Plan");
      expect(root.querySelectorAll("li").length).toBe(2);
      expect(root.querySelector("strong")?.textContent).toBe("Step 1");
      expect(root.querySelector("code")?.textContent).toBe("code");
      expect(runtime.projection.clipboardText).toBe("# Plan\n\n- **Step 1**\n- `code`\n\n");

      expect(runtime.undo()).toBe(true);
      expect(runtime.projection.clipboardText).toBe("");
      expect(root.hasAttribute("data-composer-markdown")).toBe(false);

      // Plain mode pastes Markdown literally without formatting or escaping.
      mode = "plain";
      runtime.paste("# Plan\n- **Step 1**");
      expect(root.hasAttribute("data-composer-markdown")).toBe(false);
      expect(root.querySelector("h1")).toBeNull();
      expect(runtime.projection.clipboardText).toBe("# Plan\n- **Step 1**");

      // Shift+Mod+V bypasses rendering even in rendered mode.
      runtime.setDraft("");
      mode = "rendered";
      root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "V", shiftKey: true, metaKey: true, bubbles: true }),
      );
      runtime.paste("# Literal");
      expect(root.querySelector("h1")).toBeNull();
      expect(runtime.projection.clipboardText).toBe("# Literal");
    } finally {
      runtime.dispose();
    }
  });

  it("maps reference chips inside nested Markdown lists to exact serialized offsets", () => {
    const runtime = createRuntime({ mode: () => "rendered" });
    const root = document.createElement("div");
    runtime.setRootElement(root);
    try {
      runtime.paste("- first\n- inspect");
      const end = runtime.detectText.length;
      runtime.replaceText({ start: end - 1, end: end - 1 }, " @");
      const triggerStart = runtime.detectText.indexOf("@");
      const inserted = runtime.insertReference(
        { start: triggerStart, end: triggerStart + 1 },
        {
          source: "file",
          ref: "src/app.ts",
          label: "app.ts",
          appearance: "file",
          clipboardText: "@src/app.ts",
        },
        "",
      );
      expect(inserted).toBe(true);
      const { clipboardText, occurrences } = runtime.projection;
      expect(clipboardText).toBe("- first\n- inspect @src/app.ts \n\n");
      expect(occurrences).toHaveLength(1);
      const chip = occurrences[0]!;
      expect(clipboardText.slice(chip.offset, chip.offset + chip.length)).toBe("@src/app.ts");
      expect(root.querySelector("[data-composer-chip=file]")).not.toBeNull();

      // Clearing committed rich draft resets cleanly back to an empty plain paragraph.
      runtime.clearCommittedDraft(() => null);
      expect(runtime.projection.clipboardText).toBe("");
      expect(root.hasAttribute("data-composer-markdown")).toBe(false);
      expect(root.querySelector("ul")).toBeNull();
    } finally {
      runtime.dispose();
    }
  });

  it("converts pasted [$skill](...) inside Markdown into skill chips instead of hyperlinks", () => {
    const runtime = createRuntime({ mode: () => "rendered" });
    const root = document.createElement("div");
    runtime.setRootElement(root);
    try {
      runtime.paste("- Use [$demo-skill](/skills/demo/SKILL.md) and [docs](https://example.org)");
      expect(root.querySelector("[data-composer-chip=codexhost-skill]")).not.toBeNull();
      const anchors = [...root.querySelectorAll("a")];
      expect(anchors.map((a) => a.getAttribute("href"))).toEqual(["https://example.org"]);
      expect(runtime.projection.clipboardText).toBe(
        "- Use [$demo-skill](/skills/demo/SKILL.md) and [docs](https://example.org)\n\n",
      );
      expect(runtime.projection.occurrences).toHaveLength(1);
    } finally {
      runtime.dispose();
    }
  });

  it("skips text-ref decorations and skill-chip conversion inside code blocks and inline code", () => {
    const lexicon = createSnapshotStore<Lexicon>(new Map([["/", ["plan"]]]));
    const runtime = createRuntime({ mode: () => "rendered", lexicon });
    const root = document.createElement("div");
    runtime.setRootElement(root);
    try {
      runtime.paste(
        "```md\n@src/a.ts /plan [$skill](/SKILL.md)\n```\n\nUse `@src/b.ts` and @src/c.ts",
      );
      expect(root.querySelector("pre")).not.toBeNull();
      expect(root.querySelector("pre [data-composer-text-ref]")).toBeNull();
      expect(root.querySelector("pre [data-composer-chip]")).toBeNull();
      const refs = [...root.querySelectorAll("[data-composer-text-ref]")].map(
        (el) => el.textContent,
      );
      expect(refs).toEqual(["@src/c.ts"]);
    } finally {
      runtime.dispose();
    }
  });

  it("moves leading and trailing whitespace outside strong/em delimiters while keeping chip offsets", () => {
    const chip = schema.node(
      "reference_chip",
      {
        occurrenceId: 1,
        source: "file",
        ref: "src/a.ts",
        label: "a.ts",
        appearance: "file",
        clipboardText: "@a",
      },
      undefined,
      [schema.mark("strong")],
    );
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("hello ", [schema.mark("strong")]),
        schema.text(" world", [schema.mark("em")]),
        schema.text(" ", [schema.mark("strong")]),
        schema.text("lead ", [schema.mark("strong")]),
        chip,
        schema.text(" ", [schema.mark("strong")]),
      ]),
    ]);
    const { text, occurrences } = serializeDocToMarkdown(doc);
    expect(text).toBe("**hello**  *world* **lead @a** ");
    expect(occurrences).toHaveLength(1);
    expect(
      text.slice(occurrences[0]!.offset, occurrences[0]!.offset + occurrences[0]!.length),
    ).toBe("@a");
    expect(serializeSliceToText(schema, new Slice(doc.content, 0, 0))).toBe(text);
  });

  it("escapes backslash and brackets only inside link labels for lossless round-tripping", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("arr[0]\\x "),
        schema.text("array[i]\\j", [schema.mark("link", { href: "https://example.org" })]),
      ]),
    ]);
    const { text } = serializeDocToMarkdown(doc);
    expect(text).toBe("arr[0]\\x [array\\[i\\]\\\\j](https://example.org)");
    const reparsed = parse(text);
    expect(reparsed.eq(doc)).toBe(true);
  });

  it("preserves inline marks when converting pasted skill references into chips", () => {
    const runtime = createRuntime({ mode: () => "rendered" });
    const root = document.createElement("div");
    runtime.setRootElement(root);
    try {
      runtime.paste("**[$demo](/skills/demo/SKILL.md)**");
      const strong = root.querySelector("strong");
      expect(strong?.querySelector("[data-composer-chip=codexhost-skill]")).not.toBeNull();
      const { clipboardText, occurrences } = runtime.projection;
      expect(clipboardText).toBe("**[$demo](/skills/demo/SKILL.md)**");
      expect(occurrences).toHaveLength(1);
      expect(
        clipboardText.slice(
          occurrences[0]!.offset,
          occurrences[0]!.offset + occurrences[0]!.length,
        ),
      ).toBe("[$demo](/skills/demo/SKILL.md)");
    } finally {
      runtime.dispose();
    }
  });

  it("projects root-level block NodeSelection without extending to document end and accepts paste on an atomic block", () => {
    const docWithTail = parse("---\n\nafter");
    const projected = projectComposer(
      EditorState.create({ doc: docWithTail, selection: NodeSelection.create(docWithTail, 0) }),
    );
    expect(projected.selection).toEqual({ start: 0, end: 0 });

    const runtime = createRuntime({ mode: () => "rendered" });
    const root = document.createElement("div");
    document.body.append(root);
    runtime.setRootElement(root);
    try {
      runtime.paste("---");
      const hr = root.querySelector("hr");
      expect(hr).not.toBeNull();
      expect(root.lastElementChild?.tagName).toBe("P");
      const view = (
        runtime as unknown as {
          view: { state: EditorState; dispatch(tr: unknown): void };
        }
      ).view;
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));
      runtime.flush();
      expect(runtime.projection.selection).toEqual({ start: 0, end: 0 });
      runtime.paste("hello");
      expect(root.querySelector("hr")).toBeNull();
      expect(runtime.projection.clipboardText).toBe("hello\n");
    } finally {
      runtime.dispose();
      root.remove();
    }
  });

  it("normalizes a heading or blockquote to a paragraph when accepting a command claim", async () => {
    const submitted: string[] = [];
    const defaultSink = vi.fn(async () => ({ kind: "success" as const }));
    const inputTriggers = {
      track: vi.fn(),
      arbitrate: () => "pass" as const,
      onSpace: () => false,
      serializeReference: async (_source: string, ref: string) => ref,
      openReference: () => false,
      adjudicate: async () => undefined,
      lexicon: createSnapshotStore(new Map()),
    } as unknown as InputTriggerController;

    const shell = new SessionInputShell({
      actx: {} as Context,
      inputTriggers: () => inputTriggers,
      defaultSink,
      commandAttachments: {
        serialize: async () => [],
        release: () => {},
        unsupportedNotice: () => "",
      },
      pasteMarkdownMode: () => "rendered",
    });
    const root = document.createElement("div");
    document.body.append(root);
    shell.editor.setRootElement(root);
    try {
      for (const source of ["# /", "> /"]) {
        shell.setDraft("");
        shell.paste(source);
        expect(shell.editor.detectText).toBe("/\n");
        const applied = shell.beginCommand(
          {
            name: "goal",
            token: "/goal ",
            submit: async (args) => {
              submitted.push(args);
              return { kind: "success" as const };
            },
          },
          { start: 0, end: 1, draftRev: shell.snapshot.draftRev },
        );
        expect(applied).toBe(true);
        expect(shell.snapshot.phase).toBe("claimed");
        expect(shell.snapshot.draft).toBe("/goal \n");
        expect(root.querySelector("h1, blockquote")).toBeNull();
        shell.paste("ship it");
        expect(shell.snapshot.phase).toBe("claimed");
        expect(shell.snapshot.draft).toBe("/goal ship it\n");
        shell.submit("queue", "enter");
        await vi.waitFor(() => {
          expect(shell.snapshot.phase).toBe("plain");
        });
      }
      expect(submitted).toEqual(["ship it\n", "ship it\n"]);
      expect(defaultSink).not.toHaveBeenCalled();
    } finally {
      shell.dispose();
      root.remove();
    }
  });

  it("handles Shift+Enter inside code blocks and Backspace unwrapping for headings and list items", () => {
    const runtime = createRuntime({ mode: () => "rendered" });
    const root = document.createElement("div");
    document.body.append(root);
    runtime.setRootElement(root);
    try {
      runtime.paste("```ts\nconst a = 1;\n```");
      // Move the caret back inside the code block (paste leaves it in the trailing paragraph).
      expect(
        runtime.replaceText(
          {
            start: runtime.detectText.indexOf("```\n") - 1,
            end: runtime.detectText.indexOf("```\n") - 1,
          },
          "",
        ),
      ).toBe(true);
      root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
      expect(runtime.projection.clipboardText).toBe("```ts\nconst a = 1;\n\n```\n\n");

      // Backspace at offset 0 of a heading converts it to a paragraph.
      runtime.setDraft("");
      runtime.paste("# Heading");
      const headingText = root.querySelector("h1")?.firstChild;
      expect(headingText).not.toBeNull();
      document.getSelection()?.collapse(headingText!, 0);
      runtime.flush();
      // Sync selection into ProseMirror via ArrowLeft/Home or direct selection check via Backspace.
      runtime.replaceText({ start: 0, end: 0 }, "");
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
      expect(root.querySelector("h1")).toBeNull();
      expect(runtime.projection.clipboardText).toBe("Heading\n");

      // Backspace at offset 0 of a list item lifts it out of the list.
      runtime.setDraft("");
      runtime.paste("- alpha\n- beta");
      runtime.replaceText({ start: 0, end: 0 }, "");
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
      expect(runtime.projection.clipboardText).toBe("alpha\n\n- beta\n\n");
    } finally {
      runtime.dispose();
      root.remove();
    }
  });
});

interface SchemaNode {
  readonly dict?: Record<string, number>;
  readonly list?: readonly number[];
  readonly [field: string]: unknown;
}

interface SerializedSchema {
  readonly uid: number;
  readonly refs: Record<string, SchemaNode>;
}

function expand(schemaJson: SerializedSchema, uid = schemaJson.uid): unknown {
  const node = schemaJson.refs[String(uid)];
  if (node === undefined) throw new Error(`missing schema ref ${String(uid)}`);
  return {
    ...node,
    ...(node.dict === undefined
      ? {}
      : {
          dict: Object.fromEntries(
            Object.entries(node.dict).map(([key, ref]) => [key, expand(schemaJson, ref)]),
          ),
        }),
    ...(node.list === undefined ? {} : { list: node.list.map((ref) => expand(schemaJson, ref)) }),
  };
}

describe("conversation settings schema and Web server fixture parity", () => {
  it("defaults legacy settings to rendered without changing explicit plain mode", () => {
    expect(ConversationSettingsSchema({ busyEnter: "steer" })).toEqual({
      busyEnter: "steer",
      pasteMarkdownMode: "rendered",
    });
    expect(ConversationSettingsSchema({ pasteMarkdownMode: "plain" }).pasteMarkdownMode).toBe(
      "plain",
    );
  });

  it("matches the ui-conversation namespace served by packages/web-server", () => {
    const fixturePath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../../../packages/web-server/fixtures/settings-namespaces.json",
    );
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Array<{
      ns: string;
      schema: SerializedSchema;
      base: unknown;
      value: unknown;
    }>;
    const entry = fixture.find((ns) => ns.ns === CONVERSATION_SETTINGS_NAMESPACE);
    const client = z.object(ConversationSettingsFields).default({}) as unknown as {
      toJSON(): SerializedSchema;
    };

    expect(entry).toBeDefined();
    expect(expand(entry!.schema)).toEqual(expand(client.toJSON()));
    expect(entry!.base).toEqual({
      busyEnter: DEFAULT_BUSY_ENTER_BEHAVIOR,
      pasteMarkdownMode: DEFAULT_PASTE_MARKDOWN_MODE,
    });
    expect(entry!.value).toEqual(entry!.base);
  });
});
