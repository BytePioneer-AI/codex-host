/**
 * Eligibility and lightweight native drag feedback for dragging a sidebar
 * session row into the main conversation split drop overlay.
 */

export const SESSION_DRAG_MIME = "application/x-codexhost-session-id";

export interface SplitDragSessionCandidate {
  readonly blank?: boolean;
  readonly retainedBy: {
    readonly mainView?: number;
    readonly splitPane?: number;
  };
}

/** Shared eligibility rule matching sidebar split-pane actions. */
export function canOpenSessionInSplit(params: {
  readonly maxPanes: number;
  readonly archived: boolean;
  readonly session: SplitDragSessionCandidate | undefined;
}): boolean {
  const { maxPanes, archived, session } = params;
  if (maxPanes < 2 || archived || session === undefined || session.blank) {
    return false;
  }
  if ((session.retainedBy.mainView ?? 0) > 0 || (session.retainedBy.splitPane ?? 0) > 0) {
    return false;
  }
  return true;
}

/**
 * Attach a crisp, compact drag ghost pill to `DataTransfer` so dragging a
 * sidebar session shows clear, unobtrusive feedback in Light & Dark themes.
 */
export function attachSessionDragPreview(dataTransfer: DataTransfer, title: string): void {
  if (typeof document === "undefined" || typeof dataTransfer.setDragImage !== "function") {
    return;
  }
  const pill = document.createElement("div");
  pill.setAttribute("aria-hidden", "true");
  Object.assign(pill.style, {
    position: "fixed",
    top: "-9999px",
    left: "-9999px",
    zIndex: "-1",
    pointerEvents: "none",
    display: "inline-flex",
    alignItems: "center",
    gap: "7px",
    maxWidth: "240px",
    padding: "6px 12px",
    borderRadius: "10px",
    border: "1px solid var(--dsw-alias-border-l2)",
    background: "var(--dsw-alias-bg-layer-1)",
    color: "var(--dsw-alias-label-primary)",
    boxShadow: "var(--dsw-elevation-panel)",
    fontFamily: "var(--dsw-font-family)",
    fontSize: "13px",
    fontWeight: "500",
    lineHeight: "18px",
    whiteSpace: "nowrap",
    overflow: "hidden",
    boxSizing: "border-box",
  });

  const svgNS = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(svgNS, "svg");
  icon.setAttribute("width", "15");
  icon.setAttribute("height", "13");
  icon.setAttribute("viewBox", "0 0 18 16");
  icon.setAttribute("fill", "none");
  icon.style.flex = "none";
  icon.style.color = "var(--dsw-alias-state-business-primary)";

  const frame = document.createElementNS(svgNS, "rect");
  frame.setAttribute("x", "1");
  frame.setAttribute("y", "1.5");
  frame.setAttribute("width", "16");
  frame.setAttribute("height", "13");
  frame.setAttribute("rx", "2.5");
  frame.setAttribute("stroke", "currentColor");
  frame.setAttribute("stroke-width", "1.4");
  icon.appendChild(frame);

  const divider = document.createElementNS(svgNS, "line");
  divider.setAttribute("x1", "9");
  divider.setAttribute("y1", "2");
  divider.setAttribute("x2", "9");
  divider.setAttribute("y2", "14");
  divider.setAttribute("stroke", "currentColor");
  divider.setAttribute("stroke-width", "1.4");
  icon.appendChild(divider);

  const label = document.createElement("span");
  label.textContent = title;
  Object.assign(label.style, {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minWidth: "0",
  });

  pill.appendChild(icon);
  pill.appendChild(label);
  document.body.appendChild(pill);

  try {
    dataTransfer.setDragImage(pill, 16, 16);
  } catch {
    // Ignore environments where custom drag images are unsupported.
  }

  const cleanup = (): void => {
    pill.remove();
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(cleanup);
  } else {
    setTimeout(cleanup, 0);
  }
}
