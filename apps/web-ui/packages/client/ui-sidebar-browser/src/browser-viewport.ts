/** Sidebar Browser viewport presets, custom templates, and fit geometry. */

/** Setting value that follows the sidebar container size. */
export const ADAPTIVE_VIEWPORT_VALUE = "adaptive";

/** Prefix for custom template setting values (`custom:<templateId>`). */
export const CUSTOM_VIEWPORT_PREFIX = "custom:";

/** Inclusive bounds for custom viewport dimensions in CSS pixels. */
export const BROWSER_VIEWPORT_MIN = 120;
/** Must stay aligned with `MAX_VIEWPORT` in `@codexhost/shared-contracts/sidebar-browser`. */
export const BROWSER_VIEWPORT_MAX = 4096;

/** Maximum stored custom template name length. */
export const BROWSER_CUSTOM_VIEWPORT_NAME_MAX = 64;

/** Common device sizes offered without user setup. */
export const BROWSER_VIEWPORT_PRESETS = [
  { id: "1920x1080", width: 1920, height: 1080 },
  { id: "1440x900", width: 1440, height: 900 },
  { id: "1280x720", width: 1280, height: 720 },
  { id: "768x1024", width: 768, height: 1024 },
  { id: "390x844", width: 390, height: 844 },
] as const;

/** Identifier of a built-in viewport preset. */
export type BrowserViewportPresetId = (typeof BROWSER_VIEWPORT_PRESETS)[number]["id"];

/** A named custom viewport template stored in settings. */
export interface BrowserCustomViewportTemplate {
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

/** Resolved viewport choice for one tab, including preset or template dimensions. */
export type BrowserViewportSelection =
  | { readonly kind: "adaptive" }
  | {
      readonly kind: "preset";
      readonly id: BrowserViewportPresetId;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly kind: "custom";
      readonly id: string;
      readonly name: string;
      readonly width: number;
      readonly height: number;
    };

/** Carrier-facing viewport geometry: follow the container, or a fixed logical size. */
export type BrowserResolvedViewport =
  | { readonly kind: "adaptive" }
  | { readonly kind: "fixed"; readonly width: number; readonly height: number };

/** Scaled, centered geometry that fits a target viewport inside an available area. */
export interface BrowserViewportFit {
  readonly scale: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

/** Fixed viewport canvas layout derived from the actual decoded frame source size. */
export interface BrowserFixedViewportLayout extends BrowserViewportFit {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

/** Result of validating one custom viewport template draft. */
export type BrowserCustomViewportResult =
  | { readonly ok: true; readonly template: BrowserCustomViewportTemplate }
  | { readonly ok: false; readonly reason: "name" | "dimensions" };

/** Encode a selection into the string stored in settings and tab state. */
export function encodeBrowserViewportSelection(selection: BrowserViewportSelection): string {
  if (selection.kind === "adaptive") return ADAPTIVE_VIEWPORT_VALUE;
  if (selection.kind === "preset") return selection.id;
  return `${CUSTOM_VIEWPORT_PREFIX}${selection.id}`;
}

/** Build the setting value that references one custom template id. */
export function customViewportSettingValue(templateId: string): string {
  return `${CUSTOM_VIEWPORT_PREFIX}${templateId}`;
}

/** Decode a persisted viewport value against the current template list. */
export function decodeBrowserViewportSetting(
  value: string | undefined,
  templates: readonly BrowserCustomViewportTemplate[],
): BrowserViewportSelection {
  if (value === undefined || value === "" || value === ADAPTIVE_VIEWPORT_VALUE) {
    return { kind: "adaptive" };
  }
  const preset = BROWSER_VIEWPORT_PRESETS.find((candidate) => candidate.id === value);
  if (preset !== undefined) {
    return { kind: "preset", id: preset.id, width: preset.width, height: preset.height };
  }
  if (value.startsWith(CUSTOM_VIEWPORT_PREFIX)) {
    const id = value.slice(CUSTOM_VIEWPORT_PREFIX.length);
    const template = templates.find((candidate) => candidate.id === id);
    // Templates outside the protocol's viewport range (for example from older settings) fall back
    // to adaptive instead of sending a viewport message the Host parser would drop.
    if (
      template !== undefined &&
      isValidBrowserViewportDimension(template.width) &&
      isValidBrowserViewportDimension(template.height)
    ) {
      return {
        kind: "custom",
        id: template.id,
        name: template.name,
        width: template.width,
        height: template.height,
      };
    }
  }
  return { kind: "adaptive" };
}

/** Convert a decoded selection into the carrier-facing geometry. */
export function resolveBrowserViewportSelection(
  selection: BrowserViewportSelection,
): BrowserResolvedViewport {
  return selection.kind === "adaptive"
    ? { kind: "adaptive" }
    : { kind: "fixed", width: selection.width, height: selection.height };
}

/** Decode and resolve one persisted viewport value in a single step. */
export function resolveBrowserViewportSetting(
  value: string | undefined,
  templates: readonly BrowserCustomViewportTemplate[],
): BrowserResolvedViewport {
  return resolveBrowserViewportSelection(decodeBrowserViewportSetting(value, templates));
}

/** Whether a numeric dimension is an integer within the supported range. */
export function isValidBrowserViewportDimension(value: number): boolean {
  return Number.isInteger(value) && value >= BROWSER_VIEWPORT_MIN && value <= BROWSER_VIEWPORT_MAX;
}

/** Parse one integer-pixel dimension input; invalid values return undefined. */
export function parseBrowserViewportDimensionInput(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return isValidBrowserViewportDimension(value) ? value : undefined;
}

/** Keep only valid, uniquely identified templates from untrusted settings data. */
export function normalizeCustomViewports(value: unknown): BrowserCustomViewportTemplate[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: BrowserCustomViewportTemplate[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const candidate = raw as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" ||
      candidate.id.length === 0 ||
      candidate.id.length > 64 ||
      seen.has(candidate.id) ||
      typeof candidate.name !== "string" ||
      candidate.name.length === 0 ||
      candidate.name.length > BROWSER_CUSTOM_VIEWPORT_NAME_MAX ||
      typeof candidate.width !== "number" ||
      typeof candidate.height !== "number" ||
      !isValidBrowserViewportDimension(candidate.width) ||
      !isValidBrowserViewportDimension(candidate.height)
    ) {
      continue;
    }
    seen.add(candidate.id);
    result.push({
      id: candidate.id,
      name: candidate.name,
      width: candidate.width,
      height: candidate.height,
    });
  }
  return result;
}

let customViewportIdSequence = 0;

/**
 * Allocate a non-reused custom template id so a deleted template's `custom:<id>` references in
 * other tabs or restored sessions cannot silently bind to a later template.
 */
export function nextCustomViewportTemplateId(
  templates: readonly BrowserCustomViewportTemplate[],
): string {
  const used = new Set(templates.map((template) => template.id));
  for (;;) {
    customViewportIdSequence += 1;
    const id = `custom-${Date.now().toString(36)}-${customViewportIdSequence.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    if (!used.has(id)) return id;
  }
}

/** Validate a template draft and assign its id when creating one. */
export function createCustomViewportTemplate(
  templates: readonly BrowserCustomViewportTemplate[],
  input: {
    readonly id?: string;
    readonly name: string;
    readonly width: number;
    readonly height: number;
  },
): BrowserCustomViewportResult {
  const name = input.name.trim();
  if (name.length === 0 || name.length > BROWSER_CUSTOM_VIEWPORT_NAME_MAX) {
    return { ok: false, reason: "name" };
  }
  if (
    !isValidBrowserViewportDimension(input.width) ||
    !isValidBrowserViewportDimension(input.height)
  ) {
    return { ok: false, reason: "dimensions" };
  }
  return {
    ok: true,
    template: {
      id: input.id ?? nextCustomViewportTemplateId(templates),
      name,
      width: input.width,
      height: input.height,
    },
  };
}

/** Insert or replace one template by id while preserving list order. */
export function upsertCustomViewportTemplate(
  templates: readonly BrowserCustomViewportTemplate[],
  template: BrowserCustomViewportTemplate,
): BrowserCustomViewportTemplate[] {
  const index = templates.findIndex((candidate) => candidate.id === template.id);
  if (index === -1) return [...templates, template];
  return templates.map((candidate, position) => (position === index ? template : candidate));
}

/** Remove one template by id. */
export function removeCustomViewportTemplate(
  templates: readonly BrowserCustomViewportTemplate[],
  id: string,
): BrowserCustomViewportTemplate[] {
  return templates.filter((template) => template.id !== id);
}

/** Compute the single settings mutation that removes a template and resets a default reference. */
export function deleteCustomViewportSettings(
  settings: {
    readonly defaultViewport: string;
    readonly customViewports: readonly BrowserCustomViewportTemplate[];
  },
  id: string,
): {
  readonly customViewports: BrowserCustomViewportTemplate[];
  readonly defaultViewport: string;
  readonly resetDefault: boolean;
} {
  const customViewports = removeCustomViewportTemplate(settings.customViewports, id);
  const resetDefault = settings.defaultViewport === customViewportSettingValue(id);
  return {
    customViewports,
    defaultViewport: resetDefault ? ADAPTIVE_VIEWPORT_VALUE : settings.defaultViewport,
    resetDefault,
  };
}

export interface ViewportPickerPlacement {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly maxHeight: number;
}

/** Position the picker inside a narrow/short window so the whole popup stays scrollable. */
export function computeViewportPickerPlacement(
  anchor: { readonly left: number; readonly bottom: number },
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
  gap = 6,
  preferredWidth = 272,
  preferredMaxHeight = 520,
): ViewportPickerPlacement {
  const width = Math.max(1, Math.min(preferredWidth, viewportWidth - margin * 2));
  const maxLeft = Math.max(margin, viewportWidth - margin - width);
  const left = Math.max(margin, Math.min(anchor.left, maxLeft));
  const top = anchor.bottom + gap;
  const maxHeight = Math.max(1, Math.min(preferredMaxHeight, viewportHeight - top - margin));
  return { left, top, width, maxHeight };
}

/**
 * Scale a target viewport down to fit, or center it at 1:1 when it fits.
 * Never upscales and never crops.
 */
export function computeBrowserViewportFit(
  targetWidth: number,
  targetHeight: number,
  availableWidth: number,
  availableHeight: number,
): BrowserViewportFit {
  const width = Math.max(1, Math.round(targetWidth));
  const height = Math.max(1, Math.round(targetHeight));
  if (!(availableWidth > 0) || !(availableHeight > 0)) {
    return { scale: 1, displayWidth: width, displayHeight: height, offsetX: 0, offsetY: 0 };
  }
  const scale = Math.min(1, availableWidth / width, availableHeight / height);
  const displayWidth = Math.max(1, Math.min(Math.floor(availableWidth), Math.round(width * scale)));
  const displayHeight = Math.max(
    1,
    Math.min(Math.floor(availableHeight), Math.round(height * scale)),
  );
  return {
    scale,
    displayWidth,
    displayHeight,
    offsetX: Math.max(0, Math.round((availableWidth - displayWidth) / 2)),
    offsetY: Math.max(0, Math.round((availableHeight - displayHeight) / 2)),
  };
}

/** Fit an actual frame source into a container without stretching to a requested target size. */
export function computeFixedViewportLayout(
  sourceWidth: number,
  sourceHeight: number,
  availableWidth: number,
  availableHeight: number,
): BrowserFixedViewportLayout {
  const safeSourceWidth = Math.max(1, Math.round(sourceWidth));
  const safeSourceHeight = Math.max(1, Math.round(sourceHeight));
  return {
    ...computeBrowserViewportFit(
      safeSourceWidth,
      safeSourceHeight,
      availableWidth,
      availableHeight,
    ),
    sourceWidth: safeSourceWidth,
    sourceHeight: safeSourceHeight,
  };
}
