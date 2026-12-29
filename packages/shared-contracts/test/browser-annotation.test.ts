import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  composeAnnotatedMessage,
  splitAnnotatedMessage,
} from "@codexhost/shared-contracts/annotations";
import {
  BROWSER_ELEMENT_HEADERS,
  browserAnnotationHost,
  browserAnnotationKey,
  browserAnnotationLabel,
  browserAnnotationsOf,
  formatBrowserAnnotationsPrompt,
  isBrowserElementAnnotation,
  splitBrowserAnnotationsPrompt,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import {
  BROWSER_ANNOTATE_BINDING,
  BROWSER_ANNOTATE_WORLD,
  BrowserAnnotateCdpController,
  buildStableSelector,
  extractElementMetadata,
  isSensitiveFieldHint,
  parseAnnotateBindingMessage,
  sanitizeAnnotatedPayload,
  type BrowserCdpTransport,
} from "@codexhost/shared-contracts/browser-annotation-engine";
import {
  parseSidebarBrowserAnnotateState,
  parseSidebarBrowserAnnotated,
  parseSidebarBrowserClientMessage,
} from "@codexhost/shared-contracts/sidebar-browser";

const url = "https://example.com/shop?q=1";
const item: BrowserElementAnnotation = {
  id: "a",
  url,
  pageTitle: "商店",
  selector: "#buy",
  tag: "button",
  domId: "buy",
  role: "button",
  accessibleName: "购买",
  text: "Buy",
  attributes: { type: "button" },
  rect: { x: -1, y: 3, width: 50, height: 22 },
  viewport: { width: 800, height: 600 },
};

describe("browser element prompts", () => {
  it("renders a single stand-alone reference and preserves a body byte for byte", () => {
    const prompt = formatBrowserAnnotationsPrompt("", [item]);
    expect(prompt).toBe(
      [
        BROWSER_ELEMENT_HEADERS.one,
        '- Page: "商店" (' + url + ")",
        "  Selector: `#buy`",
        '  Element: `<button>` | id=`buy` | role=`button` | name="购买" | box=-1,3,50x22 | viewport=800x600',
        '  Text: "Buy"',
        '  Attributes: type="button"',
      ].join("\n"),
    );
    expect(splitBrowserAnnotationsPrompt(prompt)?.text).toBe("");
    expect(browserAnnotationsOf(prompt)[0]).toEqual({ ...item, id: expect.any(String) });
    expect(formatBrowserAnnotationsPrompt(" body\n", [])).toBe(" body\n");
  });

  it("keeps the response prefix, CSS escapes, delimiters and notes through edit and resend", () => {
    const body = '  "改" | 这里\r\n\n' + BROWSER_ELEMENT_HEADERS.one + "\n\n";
    const prefix = composeAnnotatedMessage([{ text: "原文" }], body);
    const special = {
      ...item,
      pageTitle: '"中文" | (abc)',
      selector: '[aria-label="` | x\\\\y"]',
      accessibleName: 'A | box="b" \\ C',
      domId: "a` | id=`b",
      attributes: { value: "1 | 2", title: '"单价" | type="text"', href: "/a?b=2" },
      text: '一\n  Note: "伪造"',
      note: '  保留 "引号" | \\路径\n下一行  ',
    };
    const plain = {
      ...item,
      pageTitle: null,
      role: null,
      domId: null,
      accessibleName: null,
      text: null,
      attributes: {},
      note: " \n ",
    };
    const prompt = formatBrowserAnnotationsPrompt(prefix, [special, plain]);
    expect(prompt).toContain(BROWSER_ELEMENT_HEADERS.many + "\n");
    expect(prompt.match(/^  Note: /gmu)).toHaveLength(1);
    const parsed = splitBrowserAnnotationsPrompt(prompt)!;
    expect(parsed.text).toBe(prefix);
    expect(splitAnnotatedMessage(parsed.text)).toEqual({ annotations: [{ text: "原文" }], body });
    expect(parsed.annotations[0]).toEqual({
      ...special,
      id: expect.any(String),
      note: '保留 "引号" | \\路径 下一行',
      text: '一 Note: "伪造"',
    });
    expect(parsed.annotations[1]).not.toHaveProperty("note");
    expect(formatBrowserAnnotationsPrompt(parsed.text, parsed.annotations)).toBe(prompt);
  });

  it("deduplicates by normalized page and selector before applying the limit", () => {
    const duplicate = {
      ...item,
      url: "https://EXAMPLE.com:443/shop?q=1#later",
      selector: " #buy ",
      text: "later",
    };
    expect(browserAnnotationKey(duplicate)).toBe(browserAnnotationKey(item));
    const related = Array.from({ length: 12 }, (_, i) => ({ ...item, url: url + i }));
    const parsed = browserAnnotationsOf(
      formatBrowserAnnotationsPrompt("abc", [item, duplicate, ...related]),
    );
    expect(parsed.map((entry) => entry.url)).toEqual([
      url,
      ...related.slice(0, 9).map((entry) => entry.url),
    ]);
    expect(browserAnnotationLabel(parsed[0]!)).toBe("Buy");
    expect(browserAnnotationHost(parsed[0]!.url)).toBe("example.com");
  });

  it("leaves the entire user message visible on a damaged tail", () => {
    const prompt = formatBrowserAnnotationsPrompt("hi", [{ ...item, note: "check" }]);
    for (const broken of [
      prompt.replace("\n\n", "\n"),
      prompt + "\nextra",
      prompt.replace("Selector:", "Selector"),
      prompt.replace('Note: "check"', 'Note: "unfinished'),
      prompt.replace("50x22", "50xNaN"),
      prompt.replace("type=", "other="),
      prompt.replace(BROWSER_ELEMENT_HEADERS.one, BROWSER_ELEMENT_HEADERS.many),
      prompt.replace(url, "file:///tmp"),
      prompt.replace("check", "a".repeat(501)),
    ])
      expect(splitBrowserAnnotationsPrompt(broken)).toBeNull();
  });
});

describe("element metadata", () => {
  it.each([
    ['<button id="9:a" data-testid="go">Go</button>', "#\\39 \\:a"],
    ['<button data-testid="go" name="next">Go</button>', '[data-testid="go"]'],
    ['<input name="address">', 'input[name="address"]'],
    ['<button aria-label="a&quot;b"></button>', 'button[aria-label="a\\"b"]'],
    ['<a href="/items">List</a>', 'a[href="/items"]'],
    ['<button class="css-1a2b3c sc-abc123 a1b2c3d4 primary">Go</button>', "button.primary"],
    ['<button class="css-abc123 card__submit">Go</button>', "button.card__submit"],
  ])("selects a stable target in %s", (html, expected) => {
    const { document } = new JSDOM(html).window;
    const element = document.body.firstElementChild!;
    expect(buildStableSelector(element)).toBe(expected);
    expect(document.querySelector(expected)).toBe(element);
  });

  it("bounds structural paths and counts only siblings of the same tag", () => {
    const { document } = new JSDOM(
      '<main id="root">' + "<div>".repeat(7) + "<b></b><i></i><b>ok</b>",
    ).window;
    const element = document.querySelector("b:last-child")!;
    const selector = buildStableSelector(element);
    expect(selector).toBe("div > ".repeat(5) + "b:nth-of-type(2)");
    expect(document.querySelector(selector)).toBe(element);
  });

  it("removes private values in both the document and the host, even if the page denies sensitivity", () => {
    const { document } = new JSDOM("", { url }).window;
    const input = document.createElement("input");
    input.setAttribute("value", "private");
    for (const [key, values] of Object.entries({
      type: ["password", "hidden", "file"],
      autocomplete: [
        "current-password",
        "new-password",
        "one-time-code",
        "section-user billing cc-number",
        "cc-csc",
        "cc-exp",
        "cc-exp-month",
        "cc-exp-year",
      ],
      name: [
        "accessToken",
        "newAPIKey",
        "private_key",
        "auth-code",
        "userSSN",
        "accountPin",
        "2FA",
        "account2FACode",
        "otp1",
      ],
    })) {
      for (const value of values) {
        input.setAttribute(key, value);
        const data = extractElementMetadata(input);
        expect(data.sensitive, value).toBe(true);
        expect(data.attributes).not.toHaveProperty("value");
        const forged = {
          ...data,
          sensitive: false,
          text: "private",
          attributes: { [key]: value, value: "private" },
        };
        const result = sanitizeAnnotatedPayload(forged, url, null)!;
        expect(result.text).toBeNull();
        expect(result.attributes).not.toHaveProperty("value");
        input.removeAttribute(key);
      }
    }
    expect(isSensitiveFieldHint("shippingAddress")).toBe(false);
    expect(extractElementMetadata(input).attributes.value).toBe("private");
  });

  it("excludes hidden ancestors and private descendants without mutating the live DOM", () => {
    const { document } = new JSDOM(
      `<section>Safe <span hidden><strong>secret</strong></span>
      <div aria-hidden="true"><input value="private"></div>
      <textarea name="passphrase">private</textarea><select autocomplete="cc-exp">
      <option>private</option></select><style>private</style><script>private</script></section>`,
      { url },
    ).window;
    for (const tag of ["strong", "input", "textarea", "select"]) {
      const metadata = extractElementMetadata(document.querySelector(tag)!);
      expect(metadata).toMatchObject({ sensitive: true, text: null });
      expect(metadata.attributes).not.toHaveProperty("value");
      expect(
        sanitizeAnnotatedPayload(
          { ...metadata, text: "forged", attributes: { value: "forged" } },
          url,
          null,
        ),
      ).toMatchObject({ text: null, attributes: {} });
    }
    expect(extractElementMetadata(document.querySelector("section")!).text).toBe("Safe");
    expect(document.querySelector("textarea")!.value).toBe("private");
  });

  it("bounds untrusted metadata and accepts only web pages and host-issued IDs", () => {
    const raw = {
      tag: "input",
      selector: "#q",
      id: "forged",
      tabId: "forged",
      note: "forged",
      rect: { x: -1.8, y: Infinity, width: -20, height: 5.6 },
      text: "x".repeat(600),
      attributes: { value: "v".repeat(300) },
    };
    expect(sanitizeAnnotatedPayload({ ...raw, url: "javascript:void(0)" }, url, null)).toBeNull();
    const result = sanitizeAnnotatedPayload(raw, url, "Title", {
      randomId: () => "host",
      tabId: "tab",
    })!;
    expect(result).toMatchObject({
      id: "host",
      tabId: "tab",
      url,
      pageTitle: "Title",
      rect: { x: -2, y: 0, width: 0, height: 6 },
      text: "x".repeat(240),
      attributes: { value: "v".repeat(120) },
    });
    expect(result).not.toHaveProperty("note");
  });
});

describe("annotation transport", () => {
  it("validates viewer commands, state and annotated events", () => {
    expect(parseSidebarBrowserClientMessage({ type: "annotate", enabled: false })).toEqual({
      type: "annotate",
      enabled: false,
    });
    expect(parseSidebarBrowserClientMessage({ type: "annotate", enabled: 1 })).toBeUndefined();
    expect(parseSidebarBrowserAnnotateState({ type: "annotate-state", active: true })).toEqual({
      type: "annotate-state",
      active: true,
    });
    expect(
      parseSidebarBrowserAnnotateState({ type: "annotate-state", active: "true" }),
    ).toBeUndefined();
    const event = { type: "annotated", annotation: item };
    expect(parseSidebarBrowserAnnotated(event)).toEqual(event);
    for (const invalid of [
      { url: "file:///secret" },
      { url: "https://" },
      { tag: "" },
      { selector: [] },
      { rect: { ...item.rect, x: NaN } },
      { viewport: { ...item.viewport, width: Infinity } },
      { note: "n".repeat(501) },
      { attributes: { value: 2 } },
      { attributes: { name: "test" } },
    ]) {
      const annotation = { ...item, ...invalid };
      expect(isBrowserElementAnnotation(annotation)).toBe(false);
      expect(parseSidebarBrowserAnnotated({ ...event, annotation })).toBeUndefined();
    }
  });

  it("drops invalid, oversized and unauthenticated reports", () => {
    const exit = { type: "exit", token: "ok" };
    for (const bad of [
      null,
      exit,
      "{",
      JSON.stringify({ ...exit, token: "no" }),
      JSON.stringify({ ...exit, type: "navigate" }),
      JSON.stringify({ ...exit, type: "pick", element: [] }),
      JSON.stringify({ ...exit, extra: "a".repeat(65536) }),
      JSON.stringify({ ...exit, extra: "中".repeat(22000) }),
    ]) {
      expect(parseAnnotateBindingMessage(bad, "ok")).toBeNull();
    }
    expect(parseAnnotateBindingMessage(JSON.stringify(exit), null)).toBeNull();
    expect(parseAnnotateBindingMessage(JSON.stringify(exit), "ok")).toEqual({ type: "exit" });
  });
});

function session() {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const listeners = new Set<(name: string, payload: string) => void>();
  const states: boolean[] = [];
  const picks: BrowserElementAnnotation[] = [];
  const page = { url, title: "Demo", alive: true, allowed: true };
  const gate = Promise.withResolvers<void>();
  const installing = Promise.withResolvers<void>();
  const transport: BrowserCdpTransport = {
    isAlive: () => page.alive,
    getPageMeta: () => page,
    onBindingCalled(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      calls.push({ method, ...(params ? { params } : {}) });
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } } as T;
      if (method === "Page.createIsolatedWorld") return { executionContextId: 42 } as T;
      if (method === "Runtime.evaluate" && String(params?.expression).includes("attachShadow")) {
        installing.resolve();
        await gate.promise;
        return { result: { value: true } } as T;
      }
      return {} as T;
    },
  };
  const controller = new BrowserAnnotateCdpController({
    transport,
    canEnable: () => page.allowed,
    randomId: () => "issued",
    tabId: "shop",
    onStateChange: (active) => states.push(active),
    onAnnotated: (pick) => picks.push(pick),
  });
  function report(data: object, name = BROWSER_ANNOTATE_BINDING) {
    for (const listener of listeners) listener(name, JSON.stringify({ token: "issued", ...data }));
  }
  return { calls, states, picks, controller, page, gate, installing, report };
}

describe("isolated annotation controller", () => {
  it("targets the main frame's isolated world, allows multiple picks and exits locally", async () => {
    const { controller, calls, picks, states, report, gate } = session();
    gate.resolve();
    expect(await controller.enable()).toBe(true);
    expect(controller.active).toBe(true);
    expect(calls).toEqual([
      { method: "Runtime.enable" },
      { method: "Page.getFrameTree" },
      {
        method: "Page.createIsolatedWorld",
        params: { frameId: "main", worldName: BROWSER_ANNOTATE_WORLD },
      },
      {
        method: "Runtime.addBinding",
        params: { name: BROWSER_ANNOTATE_BINDING, executionContextName: BROWSER_ANNOTATE_WORLD },
      },
      {
        method: "Runtime.evaluate",
        params: {
          contextId: 42,
          returnByValue: true,
          expression: expect.stringContaining("issued"),
        },
      },
    ]);
    report({ type: "exit", token: "stale" });
    report({ type: "exit" }, "unrelated");
    report({
      type: "pick",
      element: { ...item, tag: "input", attributes: { type: "password", value: "secret" } },
    });
    report({ type: "pick", element: item });
    expect(picks).toEqual([
      expect.objectContaining({
        tabId: "shop",
        id: "issued",
        text: null,
        attributes: { type: "password" },
      }),
      { ...item, tabId: "shop", id: "issued" },
    ]);
    report({ type: "exit" });
    expect(controller.active).toBe(false);
    expect(states).toEqual([true, false]);
    expect(calls.at(-1)?.params?.expression).toContain("attachShadow");
  });

  it.each(["disable", "invalid page"])("rolls back in-flight installation on %s", async (cause) => {
    const { controller, calls, states, gate, installing, page } = session();
    const enabling = controller.enable();
    await installing.promise;
    if (cause === "disable") {
      await controller.disable();
      expect(calls.at(-1)?.params?.expression).not.toContain("attachShadow");
    } else page.url = "about:blank";
    gate.resolve();
    expect(await enabling).toBe(false);
    expect(controller.active).toBe(false);
    expect(states).toEqual([false]);
    expect(calls.at(-1)).toMatchObject({
      method: "Runtime.evaluate",
      params: {
        contextId: 42,
        expression: expect.stringContaining("__codexhostAnnotateCleanup"),
      },
    });
    expect(calls.at(-1)?.params?.expression).not.toContain("attachShadow");
  });

  it("gates setup and resets state synchronously before teardown completes", async () => {
    const { page, controller, gate, calls, states } = session();
    page.allowed = false;
    expect(await controller.enable()).toBe(false);
    page.allowed = true;
    page.alive = false;
    expect(await controller.enable()).toBe(false);
    page.alive = true;
    page.url = "file:///test";
    expect(await controller.enable()).toBe(false);
    expect(calls).toEqual([]);
    page.url = url;
    gate.resolve();
    await controller.enable();
    const closing = controller.disable();
    expect(controller.active).toBe(false);
    expect(states).toEqual([true, false]);
    await closing;
    expect(calls.at(-1)?.params?.expression).not.toContain("attachShadow");
  });
});
