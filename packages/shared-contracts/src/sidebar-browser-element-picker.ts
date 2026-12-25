/**
 * Wire contract for right-sidebar browser element picking (Stage 1: server-CDP Web stream mode).
 *
 * Kept free of runtime dependencies so `@codexhost/shared-contracts/sidebar-browser` remains
 * browser-safe and lightweight.
 */

const MAX_PICKER_VIEWPORT = 4096;
const MAX_PICKER_CLASSES = 6;
const MAX_PICKER_TAG_LENGTH = 32;
const MAX_PICKER_ID_LENGTH = 64;
const MAX_PICKER_CLASS_LENGTH = 48;
const MAX_PICKER_ROLE_LENGTH = 32;
const MAX_PICKER_TEST_ID_LENGTH = 64;
const MAX_PICKER_INPUT_TYPE_LENGTH = 24;
const MAX_PICKER_TEXT_LENGTH = 80;
const MAX_PICKER_SELECTOR_LENGTH = 160;

export type SidebarBrowserPickerAction = "hover" | "select";

export type SidebarBrowserPickerResetReason = "navigation" | "resize" | "closed";

/** Visual viewport CSS bounding box in the streamed tab's coordinate space. */
export interface SidebarBrowserElementBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Minimal, privacy-redacted element descriptor returned by server-side CDP inspection.
 * Never carries form values, passwords, cookies, arbitrary attributes, or full-page HTML.
 */
export interface SidebarBrowserPickedElement {
  readonly tag: string;
  readonly id?: string;
  readonly classes: readonly string[];
  readonly role?: string;
  readonly testId?: string;
  readonly ariaLabel?: string;
  readonly inputType?: string;
  readonly textSnippet?: string;
  readonly selector: string;
  readonly box: SidebarBrowserElementBox;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export type SidebarBrowserPickerClientMessage =
  | {
      readonly type: "picker-inspect";
      readonly action: SidebarBrowserPickerAction;
      readonly requestId: number;
      readonly x: number;
      readonly y: number;
    }
  | { readonly type: "picker-cancel" };

export type SidebarBrowserPickerServerMessage =
  | {
      readonly type: "picker-result";
      readonly action: SidebarBrowserPickerAction;
      readonly requestId: number;
      readonly element: SidebarBrowserPickedElement | null;
    }
  | {
      readonly type: "picker-reset";
      readonly reason: SidebarBrowserPickerResetReason;
    };

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const finite = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  finite(value, min, max) && Number.isInteger(value);

const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

const optionalText = (value: unknown, max: number): value is string | undefined =>
  value === undefined || boundedText(value, max);

export function parseSidebarBrowserPickerClientMessage(
  value: unknown,
): SidebarBrowserPickerClientMessage | undefined {
  const message = record(value);
  if (!message) return undefined;
  if (message.type === "picker-cancel") return { type: "picker-cancel" };
  if (message.type !== "picker-inspect") return undefined;
  const { action, requestId, x, y } = message;
  if (
    (action === "hover" || action === "select") &&
    integer(requestId, 1) &&
    finite(x, 0, MAX_PICKER_VIEWPORT) &&
    finite(y, 0, MAX_PICKER_VIEWPORT)
  ) {
    return { type: "picker-inspect", action, requestId, x, y };
  }
  return undefined;
}

function parseElementBox(value: unknown): SidebarBrowserElementBox | undefined {
  const box = record(value);
  if (!box) return undefined;
  const { x, y, width, height } = box;
  if (
    finite(x, 0, MAX_PICKER_VIEWPORT) &&
    finite(y, 0, MAX_PICKER_VIEWPORT) &&
    finite(width, 0, MAX_PICKER_VIEWPORT) &&
    finite(height, 0, MAX_PICKER_VIEWPORT)
  ) {
    return { x, y, width, height };
  }
  return undefined;
}

function parsePickedElement(value: unknown): SidebarBrowserPickedElement | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const box = parseElementBox(raw.box);
  if (!box) return undefined;
  if (
    !boundedText(raw.tag, MAX_PICKER_TAG_LENGTH) ||
    !boundedText(raw.selector, MAX_PICKER_SELECTOR_LENGTH) ||
    !optionalText(raw.id, MAX_PICKER_ID_LENGTH) ||
    !optionalText(raw.role, MAX_PICKER_ROLE_LENGTH) ||
    !optionalText(raw.testId, MAX_PICKER_TEST_ID_LENGTH) ||
    !optionalText(raw.ariaLabel, MAX_PICKER_TEXT_LENGTH) ||
    !optionalText(raw.inputType, MAX_PICKER_INPUT_TYPE_LENGTH) ||
    !optionalText(raw.textSnippet, MAX_PICKER_TEXT_LENGTH) ||
    !finite(raw.viewportWidth, 1, MAX_PICKER_VIEWPORT) ||
    !finite(raw.viewportHeight, 1, MAX_PICKER_VIEWPORT) ||
    !Array.isArray(raw.classes) ||
    raw.classes.length > MAX_PICKER_CLASSES ||
    !raw.classes.every((item) => boundedText(item, MAX_PICKER_CLASS_LENGTH))
  ) {
    return undefined;
  }
  return {
    tag: raw.tag,
    ...(raw.id === undefined ? {} : { id: raw.id }),
    classes: [...raw.classes],
    ...(raw.role === undefined ? {} : { role: raw.role }),
    ...(raw.testId === undefined ? {} : { testId: raw.testId }),
    ...(raw.ariaLabel === undefined ? {} : { ariaLabel: raw.ariaLabel }),
    ...(raw.inputType === undefined ? {} : { inputType: raw.inputType }),
    ...(raw.textSnippet === undefined ? {} : { textSnippet: raw.textSnippet }),
    selector: raw.selector,
    box,
    viewportWidth: raw.viewportWidth,
    viewportHeight: raw.viewportHeight,
  };
}

export function parseSidebarBrowserPickerServerMessage(
  value: unknown,
): SidebarBrowserPickerServerMessage | undefined {
  const message = record(value);
  if (!message) return undefined;
  if (message.type === "picker-reset") {
    const reason = message.reason;
    if (reason === "navigation" || reason === "resize" || reason === "closed") {
      return { type: "picker-reset", reason };
    }
    return undefined;
  }
  if (message.type !== "picker-result") return undefined;
  const { action, requestId, element } = message;
  if ((action !== "hover" && action !== "select") || !integer(requestId, 1)) return undefined;
  if (element === null) return { type: "picker-result", action, requestId, element: null };
  const parsed = parsePickedElement(element);
  return parsed ? { type: "picker-result", action, requestId, element: parsed } : undefined;
}
