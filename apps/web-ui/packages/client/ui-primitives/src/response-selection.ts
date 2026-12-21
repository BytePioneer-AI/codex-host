/** UTF-16 text offsets in a rendered Web reply. */
export interface ResponseAnnotationAnchor {
  readonly answerKey: string;
  readonly start: number;
  readonly end: number;
}

/** Chrome that never contributes selected prose or counted response text. */
export const EXCLUDED_SELECTION = [
  "[data-code-block-controls]",
  "[data-selection-actions]",
  "[contenteditable='true']",
  "textarea",
].join(",");

/** Editable inputs whose selections should never trigger response annotation actions. */
const EDITABLE_SELECTION = "[contenteditable='true'], textarea, input";

/**
 * Non-prose UI chrome that routinely sits immediately adjacent to an answer body
 * (turn-tail action rows/timestamps, buttons, aria-hidden labels). Overshooting a
 * drag selection past the last line of an answer lands the DOM Range end inside or
 * past these elements even though `user-select: none` prevents them from highlighting.
 */
const NON_SELECTABLE_CHROME = "[data-turn-tail], button, [aria-hidden='true']";

function isNonSelectableChrome(el: Element): boolean {
  if (el.closest(NON_SELECTABLE_CHROME) !== null) return true;
  const view = el.ownerDocument.defaultView;
  if (view === null) return false;
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    if (cur === el.ownerDocument.body || cur === el.ownerDocument.documentElement) break;
    const style = view.getComputedStyle(cur);
    const val = (style.userSelect || style.getPropertyValue("-webkit-user-select")).trim();
    if (val === "none") return true;
    if (val === "text" || val === "all" || val === "contain") return false;
  }
  return false;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SHOW_ELEMENT = 1;
const SHOW_TEXT = 4;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;
const FILTER_SKIP = 3;

export type ResolvedAnswerSelection =
  | { readonly kind: "none" }
  | {
      readonly kind: "ready";
      readonly host: Element;
      readonly range: Range;
      readonly streaming: boolean;
    };

/** Blocks whose edges are line breaks of their own, as Desktop's serializer reads them. */
const BLOCK_TAGS = new Set([
  "BLOCKQUOTE",
  "DIV",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "P",
  "PRE",
]);

/** True when `element` sits inside a margin annotation mark owned by `host`. */
export function isInsideAnnotationMark(element: Element | null, host: Element): boolean {
  for (let node = element; node !== null && node !== host; node = node.parentElement) {
    if (node.hasAttribute("data-annotation-mark")) return true;
  }
  return false;
}

function elementOfNode(node: Node): Element | null {
  return node.nodeType === ELEMENT_NODE ? (node as Element) : node.parentElement;
}

/**
 * Resolve a live browser selection against `[data-selection-answer]` hosts inside `root`.
 *
 * Browsers routinely place drag-selection endpoints on outer wrappers, on the zero-offset
 * boundary of a following sibling, or inside non-prose chrome such as code-block toolbars
 * and margin annotation marks even when every selected character belongs to a single answer.
 * Walking only the text slices actually intersected by `range` recovers a tightly clamped
 * range inside that single answer while still rejecting editable inputs, selections spanning
 * multiple answers, or selections that include real prose outside the answer.
 */
export function resolveAnswerSelectionRange(root: Element, range: Range): ResolvedAnswerSelection {
  if (range.collapsed) return { kind: "none" };
  const startEl = elementOfNode(range.startContainer);
  const endEl = elementOfNode(range.endContainer);
  if (startEl?.closest(EDITABLE_SELECTION) != null) {
    return { kind: "none" };
  }
  // If the drag ended inside an editable input/composer, allow clamping only when
  // the selection started inside the transcript root (dragged downward past the
  // last answer into the composer right below it).
  if (endEl?.closest(EDITABLE_SELECTION) != null && (startEl === null || !root.contains(startEl))) {
    return { kind: "none" };
  }

  const commonEl = elementOfNode(range.commonAncestorContainer);
  if (commonEl === null) return { kind: "none" };
  if (!root.contains(commonEl) && !commonEl.contains(root)) return { kind: "none" };
  // Walk from `commonEl` (pruned by `range.intersectsNode`) so real prose outside `root`
  // is still inspected and rejected before clamping benign edge bleed inside `root`.
  const walkRoot = commonEl;

  // When the entire selection sits inside a single text node, resolve directly without a walker.
  if (range.startContainer.nodeType === TEXT_NODE && range.startContainer === range.endContainer) {
    const textNode = range.startContainer as Text;
    if (range.endOffset <= range.startOffset) return { kind: "none" };
    const parent = textNode.parentElement;
    if (parent === null || parent.closest(EXCLUDED_SELECTION) != null) return { kind: "none" };
    const host = parent.closest("[data-selection-answer]");
    if (host === null || !root.contains(host)) return { kind: "none" };
    return {
      kind: "ready",
      host,
      range: range.cloneRange(),
      streaming: host.hasAttribute("data-selection-answer-streaming"),
    };
  }

  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(walkRoot, SHOW_ELEMENT | SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === ELEMENT_NODE) {
        const el = node as Element;
        if (el.matches(EXCLUDED_SELECTION)) return FILTER_REJECT;
        if (!range.intersectsNode(el)) return FILTER_REJECT;
        return FILTER_SKIP;
      }
      return range.intersectsNode(node) ? FILTER_ACCEPT : FILTER_SKIP;
    },
  });

  let ownerHost: Element | null = null;
  let firstNode: Text | null = null;
  let firstOffset = 0;
  let lastNode: Text | null = null;
  let lastOffset = 0;

  for (let next = walker.nextNode(); next !== null; next = walker.nextNode()) {
    const textNode = next as Text;
    if (textNode.length === 0) continue;
    const sliceStart = textNode === range.startContainer ? range.startOffset : 0;
    const sliceEnd = textNode === range.endContainer ? range.endOffset : textNode.length;
    if (sliceEnd <= sliceStart) continue;

    const parent = textNode.parentElement;
    if (parent === null || parent.closest(EXCLUDED_SELECTION) != null) continue;

    const host = parent.closest("[data-selection-answer]");
    if (host === null || !root.contains(host)) {
      // Non-selectable chrome (e.g. turn-tail timestamps, action buttons, status banners,
      // or any `user-select: none` element) never counts as external selected prose.
      if (isNonSelectableChrome(parent)) continue;
      // Genuine non-whitespace selectable prose outside any answer means the selection crosses out of the answer.
      if (textNode.data.slice(sliceStart, sliceEnd).trim() !== "") {
        return { kind: "none" };
      }
      continue;
    }

    if (ownerHost !== null && ownerHost !== host) {
      return { kind: "none" };
    }
    ownerHost = host;
    if (firstNode === null) {
      firstNode = textNode;
      firstOffset = sliceStart;
    }
    lastNode = textNode;
    lastOffset = sliceEnd;
  }

  if (ownerHost === null || firstNode === null || lastNode === null) {
    return { kind: "none" };
  }

  const clamped = doc.createRange();
  clamped.setStart(firstNode, firstOffset);
  clamped.setEnd(lastNode, lastOffset);
  return clamped.collapsed
    ? { kind: "none" }
    : {
        kind: "ready",
        host: ownerHost,
        range: clamped,
        streaming: ownerHost.hasAttribute("data-selection-answer-streaming"),
      };
}

/** Project the selection using the same block and line boundaries as Desktop. */
export function selectedText(range: Range): string {
  const ownerDocument = range.startContainer.ownerDocument;
  if (ownerDocument === null) return "";
  const container = ownerDocument.createElement("div");
  container.append(range.cloneContents());
  for (const excluded of container.querySelectorAll(EXCLUDED_SELECTION)) excluded.remove();
  // A list stands where its text stands: Desktop replaces it with a newline
  // followed by the list's own children before projecting text.
  for (const list of container.querySelectorAll("ol, ul"))
    list.replaceWith("\n", ...Array.from(list.childNodes));
  const common = range.commonAncestorContainer;
  const rootParentTag =
    common.nodeType === ELEMENT_NODE
      ? (common as Element).tagName
      : (common.parentElement?.tagName ?? container.tagName);
  return serialize(container, rootParentTag).trim();
}

/**
 * Capture a response selection as a stable answer-local UTF-16 interval.
 *
 * Excluded controls contribute no text to the interval, so a toolbar changing
 * its DOM cannot move the range into a repeated prose passage.
 */
export function captureResponseAnnotationAnchor(
  host: Element,
  range: Range,
): ResponseAnnotationAnchor | undefined {
  const answerKey = host.getAttribute("data-selection-answer");
  if (
    !answerKey ||
    range.collapsed ||
    !host.contains(range.startContainer) ||
    !host.contains(range.endContainer)
  )
    return undefined;

  let start = 0;
  let end = 0;
  for (const node of responseTextNodes(host)) {
    const relative = range.comparePoint(node, node.length);
    if (node === range.startContainer) start += range.startOffset;
    else if (relative < 0) start += node.length;
    if (node === range.endContainer) {
      end += range.endOffset;
      break;
    }
    if (relative > 0) break;
    end += node.length;
  }
  return end > start && selectedText(range) !== "" ? { answerKey, start, end } : undefined;
}

/**
 * Restore an answer-local interval after the reply's DOM has been rendered
 * again, accepting it only when the projected text still matches exactly.
 */
export function restoreResponseAnnotationRange(
  host: Element,
  anchor: ResponseAnnotationAnchor,
  text: string,
): Range | undefined {
  if (
    host.getAttribute("data-selection-answer") !== anchor.answerKey ||
    !Number.isSafeInteger(anchor.start) ||
    !Number.isSafeInteger(anchor.end) ||
    anchor.start < 0 ||
    anchor.end <= anchor.start
  )
    return undefined;

  let position = 0;
  let range: Range | undefined;
  for (const node of responseTextNodes(host)) {
    const next = position + node.length;
    if (range === undefined && anchor.start < next) {
      range = host.ownerDocument.createRange();
      range.setStart(node, anchor.start - position);
    }
    if (range !== undefined && anchor.end <= next) {
      range.setEnd(node, anchor.end - position);
      return selectedText(range) === text ? range : undefined;
    }
    position = next;
  }
  return undefined;
}

/** Find and validate an annotation's rendered owner in the current transcript. */
export function locateResponseAnnotation(
  root: Element,
  anchor: ResponseAnnotationAnchor,
  text: string,
): { readonly host: Element; readonly range: Range } | undefined {
  const hosts = root.matches("[data-selection-answer]")
    ? [root, ...root.querySelectorAll<Element>("[data-selection-answer]")]
    : Array.from(root.querySelectorAll<Element>("[data-selection-answer]"));
  for (const host of hosts) {
    if (host.getAttribute("data-selection-answer") !== anchor.answerKey) continue;
    const range = restoreResponseAnnotationRange(host, anchor, text);
    if (range !== undefined) return { host, range };
  }
  return undefined;
}

function* responseTextNodes(host: Element): Iterable<Text> {
  const walker = host.ownerDocument.createTreeWalker(host, SHOW_TEXT);
  for (let next = walker.nextNode(); next !== null; next = walker.nextNode()) {
    const text = next as Text;
    if (text.length > 0 && text.parentElement?.closest(EXCLUDED_SELECTION) == null) yield text;
  }
}

function lastSelectableText(
  host: Element,
  skipElement?: (element: Element, host: Element) => boolean,
): Text | null {
  const walker = host.ownerDocument.createTreeWalker(host, SHOW_TEXT);
  let last: Text | null = null;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (
      node.nodeValue &&
      parent !== null &&
      parent.closest(EXCLUDED_SELECTION) === null &&
      !skipElement?.(parent, host)
    ) {
      last = node as Text;
    }
  }
  return last;
}

/**
 * Keep native double/triple-click selection inside `host` when the browser
 * extends the range past its last block into following chrome or the composer.
 */
export function clampMultiClickSelection(
  host: Element,
  skipElement?: (element: Element, host: Element) => boolean,
): void {
  const selection = host.ownerDocument.defaultView?.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!host.contains(range.startContainer) || host.contains(range.endContainer)) return;
  if (!(host.compareDocumentPosition(range.endContainer) & Node.DOCUMENT_POSITION_FOLLOWING)) {
    return;
  }
  const startElement =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  if (startElement?.closest(EXCLUDED_SELECTION) != null) return;
  const last = lastSelectableText(host, skipElement);
  if (last === null) return;
  const clamped = range.cloneRange();
  clamped.setEnd(last, last.data.length);
  selection.removeAllRanges();
  if (!clamped.collapsed) {
    selection.addRange(clamped);
  }
}

function serialize(parent: Element, parentTag = parent.tagName): string {
  let text = "";
  for (const child of parent.childNodes) text += serializeNode(child, parentTag);
  return text;
}

function serializeNode(node: Node, parentTag: string): string {
  if (node.nodeType === TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== ELEMENT_NODE) return "";
  const element = node as Element;
  switch (element.tagName) {
    case "BR":
      return "\n";
    case "TABLE":
      return `${Array.from(element.querySelectorAll("tr")).map(serializeRow).join("\n")}\n`;
    case "TD":
    case "TH":
      // A range between cell text nodes clones the cells without their row.
      return `${element.previousElementSibling?.matches("td, th") ? "\t" : ""}${serialize(element).trimEnd()}`;
    case "TR":
      return `${serializeRow(element)}\n`;
    case "THEAD":
    case "TBODY":
    case "TFOOT":
      return serialize(element);
    case "P":
      return serializeParagraph(element, parentTag);
    default: {
      const text = serialize(element);
      return BLOCK_TAGS.has(element.tagName) ? `${text}\n` : text;
    }
  }
}

function serializeRow(row: Element): string {
  return Array.from(row.children)
    .filter((cell) => cell.tagName === "TH" || cell.tagName === "TD")
    .map((cell) => serialize(cell).trim())
    .join("\t");
}

function serializeParagraph(node: Element, parentTag: string): string {
  const previous = node.previousElementSibling;
  const separated =
    previous?.tagName === "P" &&
    previous.textContent?.trim() !== "" &&
    node.textContent?.trim() !== "" &&
    parentTag !== "LI"
      ? "\n"
      : "";
  return `${separated}${serialize(node)}\n`;
}
