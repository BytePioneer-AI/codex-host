/**
 * Snapshot capture, modal scoping, interactive pruning, unnamed-control hints, Myers line diff,
 * and disk rotation for collaborative sidebar browser tabs.
 */

import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { diffArrays } from "diff";
import type { Page } from "playwright-core";
import type { SidebarBrowserSnapshotPayload } from "@codexhost/shared-contracts";

const MAX_SNAPSHOT_BYTES = 12 * 1024;
export const MAX_COMPACT_NODE_TEXT_CHARS = 240;
const MAX_SAVED_SNAPSHOTS = 20;
const MAX_HINT_PROBES = 16;
const HINT_PROBE_TIMEOUT_MS = 400;
const ARIA_REF_FRAME_RE = /^(f\d+)?e\d+$/u;
const DELTA_CHANGE_RATIO_THRESHOLD = 0.6;
const MODAL_SCOPED_HEADER = "[modal-scoped: use --full for background]";

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

const SEMANTIC_CONTAINER_ROLES = new Set([
  "heading",
  "alert",
  "alertdialog",
  "status",
  "dialog",
  "region",
  "navigation",
  "main",
  "form",
  "table",
  "row",
  "rowheader",
  "columnheader",
  "cell",
  "gridcell",
  "list",
  "listitem",
  "tabpanel",
  "tablist",
  "toolbar",
  "menu",
  "menubar",
  "group",
  "article",
  "banner",
  "complementary",
  "contentinfo",
  "paragraph",
  "document",
  "img",
]);

const PASSTHROUGH_ROLES = new Set(["generic", "none", "presentation", "fragment"]);

interface AriaJsonNode {
  readonly role: string;
  readonly name?: string;
  readonly ref?: string;
  readonly text?: string;
  readonly checked?: boolean | "mixed";
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly active?: boolean;
  readonly invalid?: boolean;
  readonly level?: number;
  readonly pressed?: boolean | "mixed";
  readonly required?: boolean;
  readonly selected?: boolean;
  readonly cursor?: string;
  readonly url?: string;
  readonly placeholder?: string;
  readonly ariaHidden?: boolean;
  readonly children?: ReadonlyArray<AriaJsonNode | string> | undefined;
}

interface DetectedModalInfo {
  readonly hasVisibleModal: boolean;
  readonly names: readonly string[];
}

export interface SnapshotMemory {
  readonly rev: string;
  readonly revNumber: number;
  readonly url: string;
  readonly modalScoped: boolean;
  readonly lines: readonly string[];
}

export interface CaptureSnapshotOptions {
  readonly page: Page;
  readonly displayUrl: string;
  readonly artifactsDirectory: string;
  readonly previous: SnapshotMemory | undefined;
  readonly interactive?: boolean;
  readonly full?: boolean;
  readonly maxDepth?: number;
  readonly preferDelta?: boolean;
  readonly signal?: AbortSignal;
}

export interface CaptureSnapshotResult {
  readonly rev: string;
  readonly previousRev?: string;
  readonly modalScoped: boolean;
  readonly snapshot: SidebarBrowserSnapshotPayload;
  readonly memory: SnapshotMemory;
}

function isAriaJsonNode(value: unknown): value is AriaJsonNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { role?: unknown }).role === "string"
  );
}

function parseAriaNodes(raw: unknown): AriaJsonNode[] {
  if (Array.isArray(raw)) return raw.filter(isAriaJsonNode);
  if (isAriaJsonNode(raw)) return [raw];
  return [];
}

async function detectVisibleModal(page: Page): Promise<DetectedModalInfo> {
  try {
    return await page.evaluate(() => {
      const candidates = Array.from(
        document.querySelectorAll(
          "dialog[open], [role='dialog'], [role='alertdialog'], [aria-modal='true']",
        ),
      );
      const visibleModals: string[] = [];
      for (const el of candidates) {
        if (!(el instanceof HTMLElement)) continue;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
          continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const role = el.getAttribute("role");
        const isDialogOpen = el.tagName === "DIALOG" && (el as HTMLDialogElement).open;
        const isAriaModal = el.getAttribute("aria-modal") === "true";
        const isAlertDialog = role === "alertdialog";
        const isTopLayerDialog =
          role === "dialog" && (style.position === "fixed" || style.position === "absolute");
        if (!isDialogOpen && !isAriaModal && !isAlertDialog && !isTopLayerDialog) continue;
        const labelledBy = el.getAttribute("aria-labelledby");
        const labelledText = labelledBy
          ? labelledBy
              .split(/\s+/u)
              .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
              .filter(Boolean)
              .join(" ")
          : "";
        const name = (el.getAttribute("aria-label") || labelledText || "").trim();
        visibleModals.push(name);
      }
      return { hasVisibleModal: visibleModals.length > 0, names: visibleModals };
    });
  } catch {
    return { hasVisibleModal: false, names: [] };
  }
}

function hasDialogNode(nodes: ReadonlyArray<AriaJsonNode | string>): boolean {
  for (const entry of nodes) {
    if (typeof entry === "string") continue;
    if (entry.role === "dialog" || entry.role === "alertdialog") return true;
    if (entry.children && hasDialogNode(entry.children)) return true;
  }
  return false;
}

function findTopmostModalNode(
  nodes: readonly AriaJsonNode[],
  modalInfo: DetectedModalInfo,
): AriaJsonNode | undefined {
  if (!modalInfo.hasVisibleModal) return undefined;
  const dialogs: AriaJsonNode[] = [];
  const walk = (list: ReadonlyArray<AriaJsonNode | string>) => {
    for (const entry of list) {
      if (typeof entry === "string") continue;
      if (entry.role === "dialog" || entry.role === "alertdialog") {
        dialogs.push(entry);
      }
      if (entry.children) walk(entry.children);
    }
  };
  walk(nodes);
  if (dialogs.length === 0) return undefined;
  const preferredName = [...modalInfo.names].reverse().find((n) => n.length > 0);
  if (preferredName) {
    const exact = [...dialogs].reverse().find((d) => d.name?.trim() === preferredName);
    if (exact) return exact;
  }
  return dialogs.at(-1);
}

function pruneTree(
  nodes: ReadonlyArray<AriaJsonNode | string>,
  interactiveOnly: boolean,
  depth: number,
  maxDepth: number | undefined,
): Array<AriaJsonNode | string> {
  if (maxDepth !== undefined && depth > maxDepth) return [];
  const result: Array<AriaJsonNode | string> = [];
  for (const entry of nodes) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.length > 0) result.push(trimmed);
      continue;
    }
    if (entry.ariaHidden) continue;
    const prunedChildren = entry.children
      ? pruneTree(entry.children, interactiveOnly, depth + 1, maxDepth)
      : [];
    if (!interactiveOnly) {
      result.push(
        prunedChildren.length > 0
          ? { ...entry, children: prunedChildren }
          : { ...entry, children: undefined },
      );
      continue;
    }
    const isInteractive = INTERACTIVE_ROLES.has(entry.role);
    const isSemantic = SEMANTIC_CONTAINER_ROLES.has(entry.role);
    const isText = entry.role === "text";
    if (isText) {
      const text = (entry.text ?? entry.name ?? "").trim();
      if (text.length > 0) result.push(entry);
      continue;
    }
    if (isInteractive) {
      result.push(
        prunedChildren.length > 0
          ? { ...entry, children: prunedChildren }
          : { ...entry, children: undefined },
      );
      continue;
    }
    if (PASSTHROUGH_ROLES.has(entry.role)) {
      // Flatten decorative containers while preserving their meaningful children.
      if (entry.text?.trim()) result.push(entry.text.trim());
      result.push(...prunedChildren);
      continue;
    }
    if (isSemantic) {
      if (prunedChildren.length > 0 || entry.name?.trim() || entry.text?.trim() || entry.ref) {
        result.push(
          prunedChildren.length > 0
            ? { ...entry, children: prunedChildren }
            : { ...entry, children: undefined },
        );
      }
      continue;
    }
    // Unknown wrapper roles: keep only if they contain meaningful descendants or ref.
    if (prunedChildren.length > 0) {
      result.push(...prunedChildren);
    } else if (entry.text?.trim()) {
      result.push(entry.text.trim());
    }
  }
  return result;
}

function collectHintCandidateRefs(nodes: ReadonlyArray<AriaJsonNode | string>): string[] {
  const candidates = new Set<string>();
  const preOrderIndex = new Map<string, number>();
  let nextOrder = 0;

  const walk = (list: ReadonlyArray<AriaJsonNode | string>) => {
    const siblingCounts = new Map<string, AriaJsonNode[]>();
    for (const entry of list) {
      if (typeof entry === "string") continue;
      if (entry.ref && !preOrderIndex.has(entry.ref)) {
        preOrderIndex.set(entry.ref, nextOrder++);
      }
      if (INTERACTIVE_ROLES.has(entry.role) && entry.ref) {
        const trimmedName = entry.name?.trim() ?? "";
        if (trimmedName.length === 0) {
          candidates.add(entry.ref);
        } else {
          const key = `${entry.role}\0${trimmedName}`;
          const bucket = siblingCounts.get(key) ?? [];
          bucket.push(entry);
          siblingCounts.set(key, bucket);
        }
      }
      if (entry.children) walk(entry.children);
    }
    for (const bucket of siblingCounts.values()) {
      if (bucket.length > 1) {
        for (const node of bucket) {
          if (node.ref) candidates.add(node.ref);
        }
      }
    }
  };
  walk(nodes);
  return [...candidates]
    .slice(0, MAX_HINT_PROBES)
    .sort((a, b) => (preOrderIndex.get(a) ?? 0) - (preOrderIndex.get(b) ?? 0));
}

function groupRefsByFrame(refs: readonly string[]): string[][] {
  const groups = new Map<string, string[]>();
  const ungrouped: string[][] = [];
  for (const ref of refs) {
    const match = ARIA_REF_FRAME_RE.exec(ref);
    if (!match) {
      ungrouped.push([ref]);
      continue;
    }
    const frameKey = match[1] ?? "";
    let bucket = groups.get(frameKey);
    if (!bucket) {
      bucket = [];
      groups.set(frameKey, bucket);
    }
    bucket.push(ref);
  }
  return [...groups.values(), ...ungrouped];
}

type HintBatchEvalResult = { readonly ok: boolean; readonly hints: readonly string[] };

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<
  { readonly status: "resolved"; readonly value: T } | { readonly status: "timeout" | "error" }
> {
  if (signal?.aborted) {
    void promise.catch(() => undefined);
    return { status: "timeout" };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ status: "resolved" as const, value })),
      new Promise<{ readonly status: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs);
        if (signal) {
          onAbort = () => resolve({ status: "timeout" });
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } catch {
    return { status: "error" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    void promise.catch(() => undefined);
  }
}

function evaluateHintBatchInBrowser(
  _anchor: SVGElement | HTMLElement,
  payload: {
    readonly elements: ReadonlyArray<Node>;
    readonly expectedCount: number;
  },
): HintBatchEvalResult {
  const { elements, expectedCount } = payload;
  if (expectedCount !== 1 && elements.length !== expectedCount) {
    return { ok: false, hints: [] };
  }
  const first = elements[0];
  if (!(first instanceof Element)) {
    return expectedCount === 1 ? { ok: true, hints: [""] } : { ok: false, hints: [] };
  }
  const doc = first.ownerDocument;
  if (expectedCount > 1 && (!doc || doc.querySelector("[aria-owns]") !== null)) {
    return { ok: false, hints: [] };
  }

  // Keep hint extraction inline (no nested named helpers) so esbuild/tsx `keepNames`
  // never injects `__name(...)` references into the browser-evaluated callback.
  const out: string[] = [];
  const limit = expectedCount === 1 ? 1 : elements.length;
  for (let i = 0; i < limit; i += 1) {
    const element = elements[i];
    if (!(element instanceof Element)) {
      if (expectedCount === 1) {
        out.push("");
        continue;
      }
      return { ok: false, hints: [] };
    }
    if (expectedCount > 1) {
      // If any element lives in a ShadowRoot or is slotted via <slot>, Playwright's aria tree
      // order can diverge from `sortInDOMOrder()`, so fall back to per-ref probing.
      if (element.getRootNode() !== doc) {
        return { ok: false, hints: [] };
      }
      for (let cur: Element | null = element; cur; cur = cur.parentElement) {
        if (cur.assignedSlot !== null) {
          return { ok: false, hints: [] };
        }
      }
    }

    const testId = element.getAttribute("data-testid")?.trim();
    if (testId) {
      out.push(`testid=${testId}`);
      continue;
    }
    const ariaLabel = element.getAttribute("aria-label")?.trim();
    if (ariaLabel) {
      out.push(`aria=${ariaLabel.slice(0, 32)}`);
      continue;
    }
    const title = element.getAttribute("title")?.trim();
    if (title) {
      out.push(`title=${title.slice(0, 32)}`);
      continue;
    }
    const name = element.getAttribute("name")?.trim();
    if (name) {
      out.push(`name=${name.slice(0, 32)}`);
      continue;
    }
    const img = element.querySelector("img");
    if (img) {
      const alt = img.getAttribute("alt")?.trim();
      if (alt) {
        out.push(`img=${alt.slice(0, 24)}`);
        continue;
      }
    }
    const svg = element.querySelector("svg");
    if (svg) {
      const svgLabel =
        svg.getAttribute("aria-label")?.trim() ||
        svg.querySelector("title")?.textContent?.trim() ||
        (typeof svg.className === "string"
          ? svg.className.trim()
          : svg.getAttribute("class")?.trim()) ||
        "svg";
      if (svgLabel) {
        out.push(`icon=${svgLabel.slice(0, 24)}`);
        continue;
      }
    }
    const nearby = (
      element.closest("tr, li, [role='row'], [role='listitem']")?.textContent ??
      element.parentElement?.textContent ??
      ""
    )
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 24);
    out.push(nearby ? `near="${nearby}"` : "");
  }
  return { ok: true, hints: out };
}

async function probeLocatorHandles(
  locator: ReturnType<Page["getByRef"]>,
  expectedCount: number,
  signal?: AbortSignal,
): Promise<
  | { readonly status: "resolved"; readonly value: HintBatchEvalResult }
  | { readonly status: "timeout" | "error" }
> {
  const handlesOutcome = await raceWithTimeout(
    locator.elementHandles(),
    HINT_PROBE_TIMEOUT_MS,
    signal,
  );
  if (handlesOutcome.status !== "resolved") {
    return handlesOutcome;
  }
  const handles = handlesOutcome.value;
  try {
    if (handles.length === 0) {
      return {
        status: "resolved",
        value: expectedCount === 1 ? { ok: true, hints: [""] } : { ok: false, hints: [] },
      };
    }
    if (expectedCount > 1 && handles.length !== expectedCount) {
      return { status: "resolved", value: { ok: false, hints: [] } };
    }
    // Evaluate through `handles[0]` so cross-origin/subframe handles execute in their own frame.
    return await raceWithTimeout(
      handles[0]!.evaluate(evaluateHintBatchInBrowser, {
        elements: handles,
        expectedCount,
      }),
      HINT_PROBE_TIMEOUT_MS,
      signal,
    );
  } finally {
    for (const handle of handles) {
      void handle.dispose().catch(() => undefined);
    }
  }
}

async function probeSingleControlHint(
  page: Page,
  ref: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return "";
  try {
    const locator = page.getByRef(ref);
    if (typeof locator.elementHandles === "function") {
      const outcome = await probeLocatorHandles(locator, 1, signal);
      return outcome.status === "resolved" ? (outcome.value.hints[0] ?? "") : "";
    }
    const hint = await locator.evaluate(
      (element) => {
        if (!(element instanceof Element)) return "";
        const testId = element.getAttribute("data-testid")?.trim();
        if (testId) return `testid=${testId}`;
        const ariaLabel = element.getAttribute("aria-label")?.trim();
        if (ariaLabel) return `aria=${ariaLabel.slice(0, 32)}`;
        const title = element.getAttribute("title")?.trim();
        if (title) return `title=${title.slice(0, 32)}`;
        const name = element.getAttribute("name")?.trim();
        if (name) return `name=${name.slice(0, 32)}`;
        const img = element.querySelector("img");
        if (img) {
          const alt = img.getAttribute("alt")?.trim();
          if (alt) return `img=${alt.slice(0, 24)}`;
        }
        const svg = element.querySelector("svg");
        if (svg) {
          const svgLabel =
            svg.getAttribute("aria-label")?.trim() ||
            svg.querySelector("title")?.textContent?.trim() ||
            (typeof svg.className === "string"
              ? svg.className.trim()
              : svg.getAttribute("class")?.trim()) ||
            "svg";
          if (svgLabel) return `icon=${svgLabel.slice(0, 24)}`;
        }
        const nearby = (
          element.closest("tr, li, [role='row'], [role='listitem']")?.textContent ??
          element.parentElement?.textContent ??
          ""
        )
          .replace(/\s+/gu, " ")
          .trim()
          .slice(0, 24);
        return nearby ? `near="${nearby}"` : "";
      },
      undefined,
      { timeout: HINT_PROBE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) },
    );
    return hint ?? "";
  } catch {
    // Element may have detached or live outside the timeout budget.
    return "";
  }
}

async function resolveFrameControlHints(
  page: Page,
  groupRefs: readonly string[],
  hints: Map<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  if (groupRefs.length === 0 || signal?.aborted) return;

  if (groupRefs.length > 1) {
    const firstLocator = page.getByRef(groupRefs[0]!);
    if (
      typeof firstLocator.or === "function" &&
      typeof firstLocator.elementHandles === "function"
    ) {
      let combined = firstLocator;
      for (let i = 1; i < groupRefs.length; i += 1) {
        combined = combined.or(page.getByRef(groupRefs[i]!));
      }
      // `locator.or(...).elementHandles()` queries Playwright's utility world (where `aria-ref`
      // snapshots live) in one call and sorts matches in DOM pre-order (`sortInDOMOrder`).
      // Evaluating on `handles[0]` runs inside that frame for both main-frame and iframe batches.
      const outcome = await probeLocatorHandles(combined, groupRefs.length, signal);
      if (outcome.status === "timeout" || signal?.aborted) return;
      if (
        outcome.status === "resolved" &&
        outcome.value.ok &&
        outcome.value.hints.length === groupRefs.length
      ) {
        for (let i = 0; i < groupRefs.length; i += 1) {
          const hint = outcome.value.hints[i];
          if (hint) hints.set(groupRefs[i]!, hint);
        }
        return;
      }
    }
  }

  await Promise.all(
    groupRefs.map(async (ref) => {
      const hint = await probeSingleControlHint(page, ref, signal);
      if (hint) hints.set(ref, hint);
    }),
  );
}

async function resolveControlHints(
  page: Page,
  refs: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const hints = new Map<string, string>();
  if (refs.length === 0 || signal?.aborted) return hints;
  const groups = groupRefsByFrame(refs);
  await Promise.all(
    groups.map((groupRefs) => resolveFrameControlHints(page, groupRefs, hints, signal)),
  );
  return hints;
}

function truncateCompactText(raw: string, maxChars: number): string {
  const singleLine = raw.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  const limit = Math.max(1, maxChars - 1);
  let cut = limit;
  const code = singleLine.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1;
  }
  return `${singleLine.slice(0, cut).trimEnd()}…`;
}

function formatNodeLine(
  node: AriaJsonNode,
  hints: ReadonlyMap<string, string>,
  maxTextChars?: number,
): string {
  const parts: string[] = [node.role];
  const displayName =
    node.name !== undefined
      ? maxTextChars === undefined
        ? node.name
        : truncateCompactText(node.name, maxTextChars)
      : undefined;
  const displayText =
    node.text !== undefined
      ? maxTextChars === undefined
        ? node.text
        : truncateCompactText(node.text, maxTextChars)
      : undefined;
  if (displayName) parts.push(JSON.stringify(displayName));
  const attrs: string[] = [];
  if (node.ref) attrs.push(`ref=${node.ref}`);
  if (node.level !== undefined) attrs.push(`level=${node.level}`);
  if (node.checked === true) attrs.push("checked");
  else if (node.checked === "mixed") attrs.push("checked=mixed");
  if (node.disabled) attrs.push("disabled");
  if (node.expanded) attrs.push("expanded");
  if (node.active) attrs.push("active");
  if (node.invalid) attrs.push("invalid");
  if (node.pressed === true) attrs.push("pressed");
  else if (node.pressed === "mixed") attrs.push("pressed=mixed");
  if (node.required) attrs.push("required");
  if (node.selected) attrs.push("selected");
  if (node.placeholder) attrs.push(`placeholder=${JSON.stringify(node.placeholder)}`);
  if (node.url) attrs.push(`url=${JSON.stringify(node.url)}`);
  if (attrs.length > 0) parts.push(`[${attrs.join(" ")}]`);
  if (displayText && node.text !== node.name && displayText !== displayName) {
    parts.push(`: ${JSON.stringify(displayText)}`);
  }
  const hint = node.ref ? hints.get(node.ref) : undefined;
  if (hint) parts.push(`[hint: ${hint}]`);
  return parts.join(" ");
}

function renderLines(
  nodes: ReadonlyArray<AriaJsonNode | string>,
  hints: ReadonlyMap<string, string>,
  options: { readonly maxTextChars?: number } = {},
  indent = 0,
  out: string[] = [],
): string[] {
  const prefix = `${"  ".repeat(indent)}- `;
  const { maxTextChars } = options;
  for (const entry of nodes) {
    if (typeof entry === "string") {
      const text = maxTextChars === undefined ? entry : truncateCompactText(entry, maxTextChars);
      if (text.length > 0) out.push(`${prefix}text: ${JSON.stringify(text)}`);
      continue;
    }
    if (entry.role === "text") {
      const rawText = (entry.text ?? entry.name ?? "").trim();
      const text =
        maxTextChars === undefined ? rawText : truncateCompactText(rawText, maxTextChars);
      if (text.length > 0) out.push(`${prefix}text: ${JSON.stringify(text)}`);
      continue;
    }
    out.push(`${prefix}${formatNodeLine(entry, hints, maxTextChars)}`);
    if (entry.children && entry.children.length > 0) {
      renderLines(entry.children, hints, options, indent + 1, out);
    }
  }
  return out;
}

function computeDeltaText(
  prevLines: readonly string[],
  nextLines: readonly string[],
): {
  mode: "unchanged" | "delta" | "full";
  text: string;
} {
  const parts = diffArrays([...prevLines], [...nextLines]) ?? [];
  let added = 0;
  let removed = 0;
  for (const part of parts) {
    if (part.added) added += part.count ?? part.value.length;
    else if (part.removed) removed += part.count ?? part.value.length;
  }
  if (added === 0 && removed === 0) {
    return { mode: "unchanged", text: "" };
  }
  const baseSize = Math.max(1, nextLines.length);
  if ((added + removed) / baseSize >= DELTA_CHANGE_RATIO_THRESHOLD) {
    return { mode: "full", text: nextLines.join("\n") };
  }

  // Emit unified hunks with 1 line of surrounding context.
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.added) {
      for (const line of part.value) out.push(`+ ${line}`);
    } else if (part.removed) {
      for (const line of part.value) out.push(`- ${line}`);
    } else {
      const prevChanged = i > 0 && (parts[i - 1]?.added || parts[i - 1]?.removed);
      const nextChanged = i + 1 < parts.length && (parts[i + 1]?.added || parts[i + 1]?.removed);
      if (part.value.length <= 2) {
        if (prevChanged || nextChanged) {
          for (const line of part.value) out.push(`  ${line}`);
        }
      } else {
        if (prevChanged) out.push(`  ${part.value[0]!}`);
        if (prevChanged && nextChanged) out.push("  ...");
        if (nextChanged) out.push(`  ${part.value[part.value.length - 1]!}`);
      }
    }
  }
  return { mode: "delta", text: out.join("\n") };
}

function capSnapshotText(text: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= MAX_SNAPSHOT_BYTES) {
    return { text, truncated: false };
  }
  const suffix = "\n... [truncated; inspect full snapshot file]";
  const budget = Math.max(256, MAX_SNAPSHOT_BYTES - Buffer.byteLength(suffix, "utf8"));
  let end = budget;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return {
    text: `${bytes.subarray(0, end).toString("utf8")}${suffix}`,
    truncated: true,
  };
}

async function persistFullSnapshot(
  artifactsDirectory: string,
  rev: string,
  content: string,
): Promise<string> {
  await mkdir(artifactsDirectory, { recursive: true });
  const filePath = join(artifactsDirectory, `snap-${rev}.txt`);
  await writeFile(filePath, content, "utf8");
  // Rotate oldest snapshot files, keeping the most recent MAX_SAVED_SNAPSHOTS.
  const entries = await readdir(artifactsDirectory).catch(() => [] as string[]);
  const snapFiles = entries
    .map((name) => {
      const match = /^snap-r(\d+)\.txt$/u.exec(name);
      return match ? { name, num: Number.parseInt(match[1]!, 10) } : undefined;
    })
    .filter((entry): entry is { name: string; num: number } => entry !== undefined)
    .sort((a, b) => b.num - a.num);
  for (const stale of snapFiles.slice(MAX_SAVED_SNAPSHOTS)) {
    await unlink(join(artifactsDirectory, stale.name)).catch(() => undefined);
  }
  return filePath;
}

export async function captureSidebarBrowserSnapshot(
  options: CaptureSnapshotOptions,
): Promise<CaptureSnapshotResult> {
  const interactive = options.interactive !== false;
  const full = options.full === true;
  const rawTree = await options.page.ariaSnapshotJSON({
    mode: "ai",
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const roots = parseAriaNodes(rawTree);

  const modalInfo =
    full || !hasDialogNode(roots)
      ? { hasVisibleModal: false, names: [] }
      : await detectVisibleModal(options.page);
  const modalNode = findTopmostModalNode(roots, modalInfo);
  const modalScoped = modalNode !== undefined;
  const scopedRoots: readonly AriaJsonNode[] = modalScoped ? [modalNode] : roots;

  const pruned = pruneTree(scopedRoots, interactive && !full, 0, options.maxDepth);
  const hintRefs = collectHintCandidateRefs(pruned);
  const hints = await resolveControlHints(options.page, hintRefs, options.signal);

  const prunedLines = renderLines(pruned, hints, { maxTextChars: MAX_COMPACT_NODE_TEXT_CHARS });
  if (modalScoped) {
    prunedLines.unshift(MODAL_SCOPED_HEADER);
  }

  const nextRevNumber = (options.previous?.revNumber ?? 0) + 1;
  const rev = `r${String(nextRevNumber)}`;

  const fullLines = renderLines(roots, hints);
  const fullFile = await persistFullSnapshot(
    options.artifactsDirectory,
    rev,
    fullLines.join("\n"),
  ).catch(() => undefined);

  let mode: "unchanged" | "delta" | "full" = "full";
  let rawText = prunedLines.join("\n");

  const canDiff =
    options.preferDelta === true &&
    !full &&
    options.previous !== undefined &&
    options.previous.url === options.displayUrl &&
    options.previous.modalScoped === modalScoped;

  if (canDiff && options.previous) {
    const computed = computeDeltaText(options.previous.lines, prunedLines);
    mode = computed.mode;
    rawText =
      mode === "unchanged" ? `[unchanged rev=${rev} url=${options.displayUrl}]` : computed.text;
  }

  const capped = capSnapshotText(rawText);
  const memory: SnapshotMemory = {
    rev,
    revNumber: nextRevNumber,
    url: options.displayUrl,
    modalScoped,
    lines: prunedLines,
  };

  return {
    rev,
    ...(options.previous === undefined ? {} : { previousRev: options.previous.rev }),
    modalScoped,
    snapshot: {
      mode,
      text: capped.text,
      truncated: capped.truncated,
      ...(fullFile === undefined ? {} : { file: fullFile }),
      ...(modalScoped ? { modalScoped: true } : {}),
    },
    memory,
  };
}
