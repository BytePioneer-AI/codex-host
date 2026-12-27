import { describe, expect, it, vi } from "vitest";
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import { parseBrowserAddress } from "../src/client/browser/url.ts";
import type {
  TauriSidebarBrowserBridge,
  TauriSidebarBrowserEvent,
} from "../src/client/tauri/bridge.ts";
import { TauriWebViewFrame } from "../src/client/tauri/TauriWebViewFrame.ts";
import type { TauriWebViewPresentation } from "../src/client/tauri/TauriWebViewPresentation.ts";

function makeElement(): BrowserElementAnnotation {
  return {
    id: "tauri-el-1",
    url: "https://example.com/",
    pageTitle: "Example",
    selector: "main > h1",
    tag: "h1",
    domId: null,
    role: "heading",
    accessibleName: "Example Domain",
    text: "Example Domain",
    attributes: {},
    rect: { x: 40, y: 60, width: 300, height: 42 },
    viewport: { width: 1200, height: 800 },
  };
}

function createBridge(withAnnotate: boolean): {
  readonly bridge: TauriSidebarBrowserBridge;
  readonly emit: (event: TauriSidebarBrowserEvent) => void;
  readonly setAnnotate: ReturnType<typeof vi.fn>;
} {
  let listener: ((event: TauriSidebarBrowserEvent) => void) | undefined;
  const setAnnotate = vi.fn(async (_tabId: string, enabled: boolean) => enabled);
  const bridge: TauriSidebarBrowserBridge = {
    version: 1,
    ensure: vi.fn(async () => {}),
    navigate: vi.fn(async () => {}),
    setBounds: vi.fn(async () => {}),
    navAction: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    subscribe: (fn) => {
      listener = fn;
      return () => {
        if (listener === fn) listener = undefined;
      };
    },
    ...(withAnnotate ? { setAnnotate } : {}),
  };
  return {
    bridge,
    emit: (event) => listener?.(event),
    setAnnotate,
  };
}

describe("TauriWebViewFrame element picking", () => {
  it("exposes annotateSupported based on bridge.setAnnotate and routes annotate events", async () => {
    const onElementAnnotated = vi.fn();
    const { bridge, emit, setAnnotate } = createBridge(true);
    const presentation = { dispose: vi.fn() } as unknown as TauriWebViewPresentation;
    const frame = new TauriWebViewFrame(
      {
        tabId: "tab-1",
        initial: undefined,
        persist: () => {},
        openRequested: () => {},
        onElementAnnotated,
      },
      "sess:tab-1",
      "sess",
      bridge,
      presentation,
      { isLocalOrigin: () => true },
    );

    expect(frame.getSnapshot().annotateSupported).toBe(true);
    expect(frame.getSnapshot().annotating).toBe(false);

    const parsed = parseBrowserAddress("https://example.com/");
    if (!parsed.ok) throw new Error("expected valid URL");
    frame.loadUrl(parsed.target);
    await Promise.resolve();

    frame.setAnnotate(true);
    await Promise.resolve();
    expect(setAnnotate).toHaveBeenCalledWith("sess:tab-1", true);
    expect(frame.getSnapshot().annotating).toBe(true);

    const picked = makeElement();
    emit({ tabId: "sess:tab-1", kind: "annotated", annotation: picked });
    expect(onElementAnnotated).toHaveBeenCalledWith(picked);

    emit({ tabId: "sess:tab-1", kind: "annotateState", active: false });
    expect(frame.getSnapshot().annotating).toBe(false);

    await frame.dispose();
  });

  it("marks annotateSupported false when desktop bridge omits setAnnotate", async () => {
    const { bridge } = createBridge(false);
    const presentation = { dispose: vi.fn() } as unknown as TauriWebViewPresentation;
    const frame = new TauriWebViewFrame(
      {
        tabId: "tab-2",
        initial: undefined,
        persist: () => {},
        openRequested: () => {},
      },
      "sess:tab-2",
      "sess",
      bridge,
      presentation,
      { isLocalOrigin: () => true },
    );
    expect(frame.getSnapshot().annotateSupported).toBe(false);
    await frame.dispose();
  });
});
