// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { PwaInstall } from "@deepseek-ai/dsh-client-web";
import { PwaInstallRow } from "../src/client/PwaInstallRow.tsx";
import { en, zh } from "../src/client/locales.ts";

type PwaInstallGuide = PwaInstall["guide"];
type PwaInstallState = ReturnType<PwaInstall["store"]["getSnapshot"]>;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  if (root !== undefined) {
    act(() => {
      root!.unmount();
    });
    root = undefined;
  }
  container?.remove();
  container = undefined;
});

function createFakeInstallation(options: {
  guide: PwaInstallGuide;
  secureContext: boolean;
  state?: PwaInstallState;
}): PwaInstall {
  const snapshot = options.state ?? "manual";
  return {
    guide: options.guide,
    secureContext: options.secureContext,
    store: {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
    },
    install: async () => undefined,
    dispose: () => undefined,
  } as unknown as PwaInstall;
}

function renderRow(installation: PwaInstall, dict: Record<string, string> = zh): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const t = ((key: string) => dict[key] ?? key) as Parameters<typeof PwaInstallRow>[0]["t"];
  act(() => {
    root!.render(
      createElement(PwaInstallRow, {
        installation,
        t,
      } as Parameters<typeof PwaInstallRow>[0]),
    );
  });
  return container;
}

describe("PwaInstallRow", () => {
  it("shows iOS Add to Home Screen steps with a gentle HTTP note on non-secure iOS origins", () => {
    const el = renderRow(createFakeInstallation({ guide: "ios", secureContext: false }), zh);

    expect(el.textContent).toContain(zh["pwa.summary.iosInsecure"]);
    expect(el.textContent).not.toContain(zh["pwa.guide.insecure"]);

    const toggle = el.querySelector("button");
    expect(toggle).not.toBeNull();
    act(() => {
      toggle!.click();
    });

    expect(el.textContent).toContain(zh["pwa.guide.ios.step1"]);
    expect(el.textContent).toContain(zh["pwa.guide.ios.step2"]);
    expect(el.textContent).toContain(zh["pwa.guide.ios.step3Insecure"]);
    expect(el.textContent).toContain(zh["pwa.guide.iosInsecureNote"]);
    expect(el.textContent).not.toContain(zh["pwa.guide.insecure"]);
  });

  it("shows standard iOS steps without HTTP limitation note on secure iOS origins", () => {
    const el = renderRow(createFakeInstallation({ guide: "ios", secureContext: true }), en);

    expect(el.textContent).toContain(en["pwa.summary.ios"]);
    const toggle = el.querySelector("button");
    act(() => {
      toggle!.click();
    });

    expect(el.textContent).toContain(en["pwa.guide.ios.step1"]);
    expect(el.textContent).toContain(en["pwa.guide.ios.step2"]);
    expect(el.textContent).toContain(en["pwa.guide.ios.step3"]);
    expect(el.textContent).not.toContain(en["pwa.guide.iosInsecureNote"]);
  });

  it("keeps the HTTPS requirement guidance for non-iOS browsers on plain HTTP", () => {
    const el = renderRow(createFakeInstallation({ guide: "insecure", secureContext: false }), zh);

    expect(el.textContent).toContain(zh["pwa.guide.insecure"]);
    const toggle = el.querySelector("button");
    act(() => {
      toggle!.click();
    });

    expect(el.textContent).toContain(zh["pwa.guide.insecure"]);
    expect(el.textContent).not.toContain(zh["pwa.guide.ios.step1"]);
  });

  it("shows installed status without action button when already running in iOS standalone mode over HTTP", () => {
    const el = renderRow(
      createFakeInstallation({ guide: "ios", secureContext: false, state: "installed" }),
      zh,
    );

    expect(el.textContent).toContain(zh["pwa.installed"]);
    expect(el.querySelector("button")).toBeNull();
  });
});
