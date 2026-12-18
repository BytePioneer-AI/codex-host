// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../src/client/related-threads/related-threads-locales.ts";
import { RelatedThreadsApiError } from "../src/client/related-threads/related-threads-api.ts";
import {
  SideChatComposer,
  type SideChatComposerProps,
  type SideChatComposerSubmitPayload,
} from "../src/client/related-threads/SideChatComposer.tsx";
import {
  clipboardImageFiles,
  encodeSideChatImage,
  isSideChatImage,
  sideChatSendErrorMessage,
} from "../src/client/related-threads/side-chat-composer-images.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64"));

function imageFile(name = "shot.png", type = "image/png"): File {
  return new File([PNG], name, { type });
}

function createTranslator() {
  const dict = en as unknown as Record<string, string>;
  const t = ((key: string, params?: Record<string, string>) => {
    let text = dict[key] ?? key;
    for (const [name, value] of Object.entries(params ?? {})) {
      text = text.replaceAll(`{${name}}`, value);
    }
    return text;
  }) as unknown as SideChatComposerProps["t"];
  return { t, text: (key: string) => dict[key] ?? key };
}

/** A clipboard or drop carrying files, shaped like the DataTransfer a browser dispatches. */
function transfer(files: readonly File[], text = ""): Record<string, unknown> {
  return {
    types: [...(files.length > 0 ? ["Files"] : []), ...(text ? ["text/plain"] : [])],
    files,
    items: files.map((file) => ({ kind: "string", type: file.type })),
    getData: () => text,
  };
}

/** Dispatch a DOM event and settle the React updates it triggers; false when a handler cancelled it. */
async function fire(
  target: Element,
  type: string,
  init: Record<string, unknown>,
): Promise<boolean> {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [name, value] of Object.entries(init)) {
    Object.defineProperty(event, name, { value, configurable: true });
  }
  let dispatched = false;
  await act(async () => {
    dispatched = target.dispatchEvent(event);
  });
  return dispatched;
}

describe("SideChatComposer image helpers", () => {
  const { t, text } = createTranslator();

  it("admits the raster types a Side Chat can send and encodes image bytes for the request", async () => {
    expect(
      ["image/png", "image/jpeg", "image/webp", "image/gif"].map((type) =>
        isSideChatImage(imageFile("x", type)),
      ),
    ).toEqual([true, true, true, true]);
    expect(isSideChatImage(imageFile("photo.heic", "image/heic"))).toBe(false);
    expect(isSideChatImage(imageFile("doc.pdf", "application/pdf"))).toBe(false);
    expect(isSideChatImage(imageFile("no-type", ""))).toBe(false);

    expect(await encodeSideChatImage(imageFile())).toEqual({
      data: Buffer.from(PNG).toString("base64"),
      mediaType: "image/png",
    });
  });

  it("reads image files from a clipboard and names the reason when the Web Host refuses them", () => {
    const shot = imageFile();
    const clipboard = {
      items: [
        { kind: "string", type: "text/plain", getAsString: () => "ignored" },
        { kind: "file", type: "image/png", getAsFile: () => shot },
        { kind: "file", type: "image/png", getAsFile: () => null },
      ],
    };
    expect(clipboardImageFiles(clipboard.items as unknown as DataTransferItem[])).toEqual([shot]);

    const refused = (reason: string) =>
      new RelatedThreadsApiError("Image gate message", "session/attachment-invalid", { reason });
    expect(sideChatSendErrorMessage(refused("INVALID_IMAGE"), t, "fallback")).toBe(
      text("sidechat.composer.imageUnsupportedType"),
    );
    expect(sideChatSendErrorMessage(refused("IMAGE_TOO_LARGE"), t, "fallback")).toBe(
      text("sidechat.composer.imageFileTooLarge"),
    );
    expect(sideChatSendErrorMessage(refused("TOO_MANY_IMAGES"), t, "fallback")).toBe(
      text("sidechat.composer.imageTooMany"),
    );
    expect(sideChatSendErrorMessage(refused("HARNESS_REFUSED"), t, "fallback")).toBe(
      "Sending images failed (HARNESS_REFUSED); re-add them and try again",
    );
    // A failure that is not an image rejection keeps the message the Host or Harness reported.
    expect(
      sideChatSendErrorMessage(
        new RelatedThreadsApiError("Harness is unavailable", "related-thread/host-offline"),
        t,
        "fallback",
      ),
    ).toBe("Harness is unavailable");
    expect(sideChatSendErrorMessage(new Error(""), t, "fallback")).toBe("fallback");
    expect(sideChatSendErrorMessage(undefined, t, "fallback")).toBe("fallback");
  });
});

describe("SideChatComposer image attachments", () => {
  const { t, text } = createTranslator();
  let container: HTMLDivElement;
  let root: Root;
  let objectUrls: string[];

  function render(props: Partial<SideChatComposerProps> = {}) {
    act(() => {
      root.render(
        createElement(SideChatComposer, {
          mode: "create",
          running: false,
          submitting: false,
          onSubmit: () => true,
          t,
          ...props,
        }),
      );
    });
  }

  const query = (selector: string) => Array.from(container.querySelectorAll(selector));
  const thumbnails = () =>
    query("[data-side-chat-images] img").map((img) => img.getAttribute("src"));
  const alertText = () =>
    query("[data-side-chat-error]")
      .map((node) => node.textContent)
      .join("|");
  const textarea = () =>
    container.querySelector("textarea[data-side-chat-input]") as HTMLTextAreaElement;

  const paste = (clipboard: Record<string, unknown>) =>
    fire(textarea(), "paste", { clipboardData: clipboard });

  async function drop(files: readonly File[]): Promise<boolean> {
    const composer = container.querySelector("[data-side-chat-composer]") as HTMLElement;
    await fire(composer, "dragenter", { dataTransfer: transfer(files) });
    return fire(composer, "drop", { dataTransfer: transfer(files) });
  }

  async function pick(files: readonly File[]): Promise<void> {
    const input = container.querySelector("input[data-side-chat-image-input]") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: files, configurable: true });
    await fire(input, "change", {});
  }

  async function typeText(value: string): Promise<void> {
    const field = textarea();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      field,
      value,
    );
    await fire(field, "input", {});
  }

  async function send(): Promise<SideChatComposerSubmitPayload | undefined> {
    await act(async () => {
      (container.querySelector("[data-side-chat-send]") as HTMLButtonElement).click();
    });
    return onSubmit.mock.calls.at(-1)?.[0];
  }

  let onSubmit: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    objectUrls = [];
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn((file: File) => {
        const url = `blob:preview-${String(objectUrls.length + 1)}-${file.name}`;
        objectUrls.push(url);
        return url;
      }),
      revokeObjectURL: vi.fn(),
    });
    onSubmit = vi.fn();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("previews pasted, dropped, and picked images, removes them, and sends them with the text", async () => {
    render({ onSubmit });
    expect(thumbnails()).toEqual([]);
    expect(await paste(transfer([], "plain text"))).toBe(true);

    expect(
      await paste({ items: [{ kind: "file", getAsFile: () => imageFile("pasted.png") }] }),
    ).toBe(false);
    await drop([imageFile("dropped-a.jpg", "image/jpeg")]);
    await pick([imageFile("picked.webp", "image/webp")]);
    expect(thumbnails()).toEqual([
      "blob:preview-1-pasted.png",
      "blob:preview-2-dropped-a.jpg",
      "blob:preview-3-picked.webp",
    ]);
    expect(textarea().value).toBe("");

    // An unsupported format is refused as a whole batch and leaves the draft alone.
    expect(
      await paste({
        items: [
          { kind: "file", getAsFile: () => imageFile("doc.pdf", "application/pdf") },
          { kind: "file", getAsFile: () => imageFile("fine.png") },
        ],
      }),
    ).toBe(false);
    expect(alertText()).toBe(text("sidechat.composer.imageUnsupportedType"));
    expect(thumbnails()).toHaveLength(3);

    await act(async () => {
      query("[data-side-chat-images] button")[1]?.dispatchEvent(
        new Event("click", { bubbles: true }),
      );
    });
    expect(thumbnails()).toEqual(["blob:preview-1-pasted.png", "blob:preview-3-picked.webp"]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview-2-dropped-a.jpg");

    await typeText("What is in these?");
    onSubmit.mockResolvedValueOnce(true);
    const payload = await send();
    expect(payload).toEqual({
      text: "What is in these?",
      quotes: [],
      images: [
        { data: Buffer.from(PNG).toString("base64"), mediaType: "image/png" },
        { data: Buffer.from(PNG).toString("base64"), mediaType: "image/webp" },
      ],
      selection: null,
    });
    // A sent message clears the draft and releases its previews.
    expect(thumbnails()).toEqual([]);
    expect(textarea().value).toBe("");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview-1-pasted.png");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview-3-picked.webp");
  });

  it("sends an image without text and keeps the draft when the send is refused", async () => {
    render({ onSubmit });
    const sendButton = container.querySelector("[data-side-chat-send]") as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    await drop([imageFile("only.png")]);
    expect(sendButton.disabled).toBe(false);
    expect(textarea().value).toBe("");

    onSubmit.mockResolvedValueOnce(false);
    expect(await send()).toEqual({
      text: "",
      quotes: [],
      images: [{ data: Buffer.from(PNG).toString("base64"), mediaType: "image/png" }],
      selection: null,
    });
    expect(thumbnails()).toEqual(["blob:preview-1-only.png"]);
    expect(textarea().value).toBe("");

    // A refused send that throws also keeps the draft and releases the composer.
    await typeText("Try once");
    onSubmit.mockRejectedValueOnce(new Error("offline"));
    await send();
    expect(alertText()).toBe(text("sidechat.composer.sendError"));
    expect(thumbnails()).toEqual(["blob:preview-1-only.png"]);
    expect(textarea().value).toBe("Try once");
    expect(textarea().disabled).toBe(false);
    expect(sendButton.disabled).toBe(false);

    onSubmit.mockResolvedValueOnce(true);
    expect(await send()).toMatchObject({ text: "Try once", images: [{ mediaType: "image/png" }] });
    expect(thumbnails()).toEqual([]);
    expect(textarea().value).toBe("");
  });

  it("leaves dropped text to the browser and takes over only file drops", async () => {
    render({ onSubmit });
    const composer = container.querySelector("[data-side-chat-composer]") as HTMLElement;
    const ancestorEvents: string[] = [];
    const ancestorListener = (event: Event) => ancestorEvents.push(event.type);
    for (const type of ["dragenter", "dragover", "drop"]) {
      document.body.addEventListener(type, ancestorListener);
    }
    try {
      // A text drag carries no files: no highlight, no interception, and the events still bubble.
      await fire(composer, "dragenter", { dataTransfer: transfer([], "selected words") });
      expect(composer.className).not.toMatch(/DragActive/u);
      expect(
        await fire(composer, "dragover", { dataTransfer: transfer([], "selected words") }),
      ).toBe(true);
      expect(await fire(composer, "drop", { dataTransfer: transfer([], "selected words") })).toBe(
        true,
      );
      expect(ancestorEvents).toEqual(["dragenter", "dragover", "drop"]);
      expect(thumbnails()).toEqual([]);

      // A file drag is taken over by the composer and never reaches the parent drop handlers.
      ancestorEvents.length = 0;
      expect(await fire(composer, "dragenter", { dataTransfer: transfer([imageFile()]) })).toBe(
        false,
      );
      expect(composer.className).toMatch(/DragActive/u);
      expect(await fire(composer, "dragover", { dataTransfer: transfer([imageFile()]) })).toBe(
        false,
      );
      expect(await fire(composer, "drop", { dataTransfer: transfer([imageFile()]) })).toBe(false);
      expect(ancestorEvents).toEqual([]);
      expect(composer.className).not.toMatch(/DragActive/u);
      expect(thumbnails()).toEqual(["blob:preview-1-shot.png"]);
    } finally {
      for (const type of ["dragenter", "dragover", "drop"]) {
        document.body.removeEventListener(type, ancestorListener);
      }
    }
  });

  it("offers no image intake while the composer is submitting or disabled", async () => {
    render({ submitting: true });
    expect(
      (container.querySelector("[data-side-chat-image-add]") as HTMLButtonElement).disabled,
    ).toBe(true);
    await paste({ items: [{ kind: "file", getAsFile: () => imageFile() }] });
    await drop([imageFile()]);
    await pick([imageFile()]);
    expect(thumbnails()).toEqual([]);

    render({ submitting: false, disabled: true });
    await drop([imageFile()]);
    expect(thumbnails()).toEqual([]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("locks the draft while images encode and keeps it for retry when encoding fails", async () => {
    const encodes: Array<ReturnType<typeof Promise.withResolvers<ArrayBuffer>>> = [];
    const slowFile = {
      name: "slow.png",
      type: "image/png",
      arrayBuffer: () => {
        const deferred = Promise.withResolvers<ArrayBuffer>();
        encodes.push(deferred);
        return deferred.promise;
      },
    } as unknown as File;
    render({ onSubmit });
    await drop([slowFile]);
    await typeText("check this");
    const sendButton = container.querySelector("[data-side-chat-send]") as HTMLButtonElement;
    const control = <T extends Element>(selector: string) => container.querySelector(selector) as T;
    const imageRemove = () => control<HTMLButtonElement>("[data-side-chat-images] button");
    expect(imageRemove().disabled).toBe(false);

    await act(async () => {
      sendButton.click();
    });

    // Encoding is still in flight: every draft control is disabled and no send has started.
    expect(textarea().disabled).toBe(true);
    expect(sendButton.disabled).toBe(true);
    expect(control<HTMLButtonElement>("[data-side-chat-image-add]").disabled).toBe(true);
    expect(control<HTMLInputElement>("input[data-side-chat-image-input]").disabled).toBe(true);
    expect(control<HTMLButtonElement>("[data-side-chat-model-trigger]").disabled).toBe(true);
    expect(control<HTMLButtonElement>("[data-side-chat-quote-toggle]").disabled).toBe(true);
    expect(imageRemove().disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();

    // Editing, removing, pasting, dropping, and picking are all refused while encoding.
    await paste({ items: [{ kind: "file", getAsFile: () => imageFile("pasted.png") }] });
    await drop([imageFile("dropped.png")]);
    await pick([imageFile("picked.png")]);
    await typeText("changed");
    imageRemove().click();
    expect(thumbnails()).toEqual(["blob:preview-1-slow.png"]);
    expect(onSubmit).not.toHaveBeenCalled();

    // A failed encode unlocks the composer and keeps the whole draft, text included.
    await act(async () => {
      encodes.at(-1)!.reject(new Error("encode failed"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(alertText()).toBe(text("sidechat.composer.sendError"));
    expect(thumbnails()).toEqual(["blob:preview-1-slow.png"]);
    expect(textarea().value).toBe("check this");
    expect(textarea().disabled).toBe(false);
    expect(sendButton.disabled).toBe(false);
    expect(imageRemove().disabled).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();

    // Retrying encodes the same snapshot and clears the draft on success.
    onSubmit.mockResolvedValueOnce(true);
    await act(async () => {
      sendButton.click();
    });
    await act(async () => {
      encodes.at(-1)!.resolve(Uint8Array.from(PNG).buffer);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toEqual({
      text: "check this",
      quotes: [],
      images: [{ data: Buffer.from(PNG).toString("base64"), mediaType: "image/png" }],
      selection: null,
    });
    expect(thumbnails()).toEqual([]);
    expect(textarea().value).toBe("");
    expect(sendButton.disabled).toBe(true);
  });
});
