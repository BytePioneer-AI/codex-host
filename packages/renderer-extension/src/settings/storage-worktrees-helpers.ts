import { createRendererSettingsIcon, type RendererSettingsIconName } from "./icons.js";

export type ThinkingTone = "accent" | "warning" | "danger" | "primary" | "neutral";

const THINKING_TONE_VARS: Record<ThinkingTone, string> = {
  accent: "var(--settings-focus)",
  warning: "var(--settings-warning)",
  danger: "var(--settings-danger)",
  primary: "var(--settings-primary-text)",
  neutral: "var(--settings-muted)",
};

export function makeButton(
  document: Document,
  label: string,
  className: string,
  icon?: RendererSettingsIconName,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  if (icon) {
    button.dataset.buttonIcon = icon;
    button.append(createRendererSettingsIcon(icon, 14));
  }
  const span = document.createElement("span");
  span.dataset.buttonLabel = "true";
  span.textContent = label;
  button.append(span);
  return button;
}

export function setButtonLabel(button: HTMLButtonElement, label: string): void {
  const span = button.querySelector<HTMLElement>('[data-button-label="true"]');
  if (span) span.textContent = label;
  else button.textContent = label;
}

/**
 * Compact 3x3 diagonal-wave dot indicator adapted from
 * BoardUI AgentThinking (MIT — https://github.com/BoardUI/boardui).
 */
function createBoardDotsGrid(document: Document): HTMLElement {
  const grid = document.createElement("span");
  grid.className = "codexhost-thinking__dots";
  grid.setAttribute("aria-hidden", "true");
  grid.dataset.settingsBoardDots = "true";
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      const dot = document.createElement("span");
      dot.className = "codexhost-thinking__dot";
      dot.style.setProperty("--dot-diag", String(row + col));
      grid.append(dot);
    }
  }
  return grid;
}

export function setButtonLoading(
  button: HTMLButtonElement,
  loading: boolean,
  label: string,
  tone: ThinkingTone = "accent",
): void {
  const doc = button.ownerDocument;
  const labelEl = button.querySelector<HTMLElement>('[data-button-label="true"]');
  setButtonLabel(button, label);
  const existingDots = button.querySelector<HTMLElement>('[data-settings-board-dots="true"]');
  const existingIcon = button.querySelector<SVGSVGElement>(":scope > svg");
  if (loading) {
    button.setAttribute("aria-busy", "true");
    button.dataset.loading = "true";
    button.style.setProperty("--codexhost-thinking-tone", THINKING_TONE_VARS[tone]);
    labelEl?.classList.add("codexhost-thinking__label");
    existingIcon?.remove();
    if (!existingDots) {
      button.prepend(createBoardDotsGrid(doc));
    }
  } else {
    button.removeAttribute("aria-busy");
    delete button.dataset.loading;
    button.style.removeProperty("--codexhost-thinking-tone");
    labelEl?.classList.remove("codexhost-thinking__label");
    existingDots?.remove();
    const iconName = button.dataset.buttonIcon as RendererSettingsIconName | undefined;
    if (iconName && !existingIcon) {
      button.prepend(createRendererSettingsIcon(iconName, 14));
    }
  }
}

/**
 * Slim horizontal storage meter visually inspired by PickUI `coss-ui-meter` (MIT):
 * crisp label + tabular-nums percentage above a 6px pill track with smooth fill transition.
 */
export interface StorageMeterHandle {
  readonly root: HTMLElement;
  update(opts: {
    readonly visible: boolean;
    readonly label: string;
    readonly value: number;
    readonly max: number;
    readonly tone: "accent" | "warning" | "neutral";
  }): void;
}

export function createStorageMeter(document: Document): StorageMeterHandle {
  const root = document.createElement("div");
  root.className = "mt-1.5 flex w-full max-w-[360px] flex-col gap-1";
  root.hidden = true;

  const meta = document.createElement("div");
  meta.className =
    "flex items-center justify-between gap-2 text-[11px] leading-4 text-settings-muted";
  const labelEl = document.createElement("span");
  labelEl.className = "min-w-0 truncate tabular-nums";
  const pctEl = document.createElement("span");
  pctEl.className = "shrink-0 font-medium text-settings-text tabular-nums";
  meta.append(labelEl, pctEl);

  const track = document.createElement("div");
  track.setAttribute("role", "meter");
  track.setAttribute("aria-valuemin", "0");
  track.className = "block h-1 w-full overflow-hidden rounded-full bg-settings-surface-hover";
  const indicator = document.createElement("div");
  indicator.className = "h-full rounded-full transition-[width] duration-300 ease-out";
  indicator.style.width = "0%";
  track.append(indicator);
  root.append(meta, track);

  const toneClass: Record<"accent" | "warning" | "neutral", string> = {
    accent: "bg-settings-focus",
    warning: "bg-settings-warning/80",
    neutral: "bg-settings-subtle",
  };

  return {
    root,
    update({ visible, label, value, max, tone }) {
      root.hidden = !visible;
      if (!visible) return;
      const safeMax = Math.max(1, max);
      const clamped = Math.max(0, Math.min(value, safeMax));
      const pct = Math.round((clamped / safeMax) * 100);
      labelEl.textContent = label;
      pctEl.textContent = `${pct}%`;
      track.setAttribute("aria-valuemax", String(safeMax));
      track.setAttribute("aria-valuenow", String(clamped));
      track.setAttribute("aria-label", label);
      indicator.className = `h-full rounded-full transition-[width] duration-300 ease-out ${toneClass[tone]}`;
      indicator.style.width = `${clamped > 0 ? Math.max(4, pct) : 0}%`;
    },
  };
}

export function openDialogModal(dialog: HTMLDialogElement): void {
  dialog.tabIndex = -1;
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
  dialog.focus({ preventScroll: true });
}

export function closeDialogModal(dialog: HTMLDialogElement): void {
  if (typeof dialog.close === "function") {
    dialog.close();
  } else {
    dialog.removeAttribute("open");
    dialog.dispatchEvent(new Event("close"));
  }
}

export async function copyTextToClipboard(owner: Window, text: string): Promise<boolean> {
  try {
    if (owner.navigator?.clipboard?.writeText) {
      await owner.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below.
  }
  try {
    const doc = owner.document;
    const area = doc.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    doc.body.append(area);
    area.select();
    const ok = doc.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
