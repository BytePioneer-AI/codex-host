// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import {
  installReasoningTranscriptLiveOutput,
  type RendererMessageTarget,
} from "../src/renderer-reasoning-live-output.js";

const itemId = "pi-message-v1-1-reasoning";

type MessageListener = Parameters<RendererMessageTarget["addEventListener"]>[1];

class FakeWindow implements RendererMessageTarget {
  readonly listeners = new Set<MessageListener>();

  addEventListener(type: "message", listener: MessageListener): void {
    if (type === "message") this.listeners.add(listener);
  }

  removeEventListener(type: "message", listener: MessageListener): void {
    if (type === "message") this.listeners.delete(listener);
  }

  notify(method: string, params: unknown, source: unknown = null): void {
    for (const listener of [...this.listeners])
      listener({ data: { type: "mcp-notification", hostId: "local", method, params }, source });
  }
}

function transcriptNode(document: Document, ids: string[]): HTMLElement {
  const item = document.createElement("div");
  item.setAttribute("data-local-conversation-item-target-ids", ids.join(" "));
  const body = document.createElement("div");
  body.setAttribute("data-testid", "exec-shell-body");
  const shell = document.createElement("div");
  shell.setAttribute("aria-label", "$ thinking");
  body.append(shell);
  item.append(body);
  document.body.append(item);
  return item;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

describe("Reasoning transcript live output", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("mirrors streamed deltas into the empty thinking card", async () => {
    const document = window.document;
    const messages = new FakeWindow();
    transcriptNode(document, [itemId, `${itemId}-summary`]);
    const dispose = installReasoningTranscriptLiveOutput(messages, document);

    messages.notify("item/commandExecution/outputDelta", {
      threadId: "t",
      turnId: "u",
      itemId,
      delta: "Let me ",
    });
    messages.notify("item/commandExecution/outputDelta", {
      threadId: "t",
      turnId: "u",
      itemId,
      delta: "think.",
    });
    await flush();

    const pre = document.querySelector("pre[data-codexhost-reasoning-live-output='true']");
    expect(pre?.textContent).toBe("Let me think.");
    expect(pre?.dataset.itemId).toBe(itemId);
    dispose();
  });

  it("does not touch ordinary command output or non-matching items", async () => {
    const document = window.document;
    const messages = new FakeWindow();
    const other = transcriptNode(document, ["other-item"]);
    const body = other.querySelector("div[data-testid='exec-shell-body']") as HTMLElement;
    body.querySelector("[aria-label='$ thinking']")?.remove();
    const dispose = installReasoningTranscriptLiveOutput(messages, document);

    messages.notify("item/commandExecution/outputDelta", { itemId: "other-item", delta: "$ ls" });
    await flush();

    expect(document.querySelector("pre[data-codexhost-reasoning-live-output='true']")).toBeNull();
    dispose();
  });

  it("yields to native output and keeps the finished transcript untouched", async () => {
    const document = window.document;
    const messages = new FakeWindow();
    transcriptNode(document, [itemId]);
    const dispose = installReasoningTranscriptLiveOutput(messages, document);

    messages.notify("item/commandExecution/outputDelta", { itemId, delta: "live" });
    await flush();
    // Desktop's own rendering arrives while the Turn is still running.
    const body = document.querySelector("div[data-testid='exec-shell-body']") as HTMLElement;
    const native = document.createElement("div");
    native.textContent = "native tail";
    body.append(native);
    messages.notify("item/commandExecution/outputDelta", { itemId, delta: " more" });
    await flush();

    expect(document.querySelector("pre[data-codexhost-reasoning-live-output='true']")).toBeNull();

    messages.notify("item/completed", { itemId });
    await flush();
    expect(body.textContent).toContain("native tail");
    dispose();
  });

  it("removes the injected node when the item completes", async () => {
    const document = window.document;
    const messages = new FakeWindow();
    transcriptNode(document, [itemId]);
    const dispose = installReasoningTranscriptLiveOutput(messages, document);

    messages.notify("item/commandExecution/outputDelta", { itemId, delta: "thinking" });
    await flush();
    expect(
      document.querySelector("pre[data-codexhost-reasoning-live-output='true']"),
    ).not.toBeNull();

    messages.notify("item/completed", { itemId });
    await flush();
    expect(document.querySelector("pre[data-codexhost-reasoning-live-output='true']")).toBeNull();
    dispose();
  });

  it("bounds tracked live text and removes nodes on dispose", async () => {
    const document = window.document;
    const messages = new FakeWindow();
    transcriptNode(document, [itemId]);
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { liveTextLimit: 4 });

    messages.notify("item/commandExecution/outputDelta", { itemId, delta: "abcdefgh" });
    await flush();
    expect(
      document.querySelector("pre[data-codexhost-reasoning-live-output='true']")?.textContent,
    ).toBe("efgh");

    dispose();
    expect(document.querySelector("pre[data-codexhost-reasoning-live-output='true']")).toBeNull();
    const second = installReasoningTranscriptLiveOutput(messages, document);
    second();
    expect(() => second()).not.toThrow();
  });

  it("ignores messages from a foreign window source", async () => {
    const document = window.document;
    const messages = new FakeWindow();
    transcriptNode(document, [itemId]);
    const dispose = installReasoningTranscriptLiveOutput(messages, document);

    const foreign = new FakeWindow();
    messages.notify("item/commandExecution/outputDelta", { itemId, delta: "nope" }, foreign);
    await flush();

    expect(document.querySelector("pre[data-codexhost-reasoning-live-output='true']")).toBeNull();
    dispose();
  });
});
