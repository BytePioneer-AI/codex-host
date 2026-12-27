/**
 * Pure state initialization, read-only restoration, required-field validation,
 * and single-line submission summary helpers for V1b Spec UI Cards.
 */
import {
  evaluateSpecVisibleWhen,
  type UiCardSpecChoiceNode,
  type UiCardSpecNode,
  type UiCardSpecPayload,
  type UiCardSpecSelectNode,
  type UiCardSpecState,
  type UiCardSpecStateValue,
} from "@codexhost/shared-contracts";

export interface SpecSummaryBooleanLabels {
  readonly booleanTrue: string;
  readonly booleanFalse: string;
}

function cloneStateValue(value: UiCardSpecStateValue): UiCardSpecStateValue {
  return Array.isArray(value) ? [...value] : value;
}

export function cloneSpecState(source: UiCardSpecState | undefined): UiCardSpecState {
  const next: UiCardSpecState = {};
  if (!source) return next;
  for (const [key, value] of Object.entries(source)) {
    next[key] = cloneStateValue(value);
  }
  return next;
}

function fillMissingNodeDefaults(nodes: readonly UiCardSpecNode[], target: UiCardSpecState): void {
  for (const node of nodes) {
    switch (node.type) {
      case "stack":
      case "grid":
      case "section":
        fillMissingNodeDefaults(node.children, target);
        break;
      case "slider":
        if (!Object.prototype.hasOwnProperty.call(target, node.stateKey)) {
          target[node.stateKey] = node.min;
        }
        break;
      case "switch":
        if (!Object.prototype.hasOwnProperty.call(target, node.stateKey)) {
          target[node.stateKey] = false;
        }
        break;
      case "choice":
        if (!Object.prototype.hasOwnProperty.call(target, node.stateKey)) {
          target[node.stateKey] = node.multiple ? [] : "";
        }
        break;
      case "select":
        if (!Object.prototype.hasOwnProperty.call(target, node.stateKey)) {
          target[node.stateKey] =
            node.display === "segmented" && node.options.length > 0 ? node.options[0]!.value : "";
        }
        break;
      case "input":
      case "textarea":
      case "date":
        if (!Object.prototype.hasOwnProperty.call(target, node.stateKey)) {
          target[node.stateKey] = "";
        }
        break;
      case "number":
        if (!Object.prototype.hasOwnProperty.call(target, node.stateKey)) {
          target[node.stateKey] = null;
        }
        break;
      case "table":
        if (
          node.selectableStateKey !== undefined &&
          !Object.prototype.hasOwnProperty.call(target, node.selectableStateKey)
        ) {
          target[node.selectableStateKey] = null;
        }
        break;
      case "text":
      case "metric":
      case "callout":
      case "badge":
      case "divider":
      case "progress":
      case "chart":
        break;
      default: {
        const _exhaustive: never = node;
        void _exhaustive;
      }
    }
  }
}

export function buildInitialSpecState(payload: UiCardSpecPayload): UiCardSpecState {
  const initial = cloneSpecState(payload.initialState);
  fillMissingNodeDefaults(payload.nodes, initial);
  return initial;
}

export function buildReadonlySpecState(
  payload: UiCardSpecPayload,
  submissionState: UiCardSpecState | undefined,
): UiCardSpecState {
  const merged = buildInitialSpecState(payload);
  if (!submissionState) return merged;
  for (const [key, value] of Object.entries(submissionState)) {
    merged[key] = cloneStateValue(value);
  }
  return merged;
}

function isRequiredValueEmpty(
  node: UiCardSpecNode,
  value: UiCardSpecStateValue | undefined,
): boolean {
  switch (node.type) {
    case "input":
    case "textarea":
    case "date":
    case "select":
      return typeof value !== "string" || value.trim().length === 0;
    case "number":
    case "slider":
      return typeof value !== "number" || !Number.isFinite(value);
    case "choice":
      if (node.multiple) {
        return !Array.isArray(value) || value.length === 0;
      }
      return typeof value !== "string" || value.trim().length === 0;
    default:
      return false;
  }
}

export function collectSpecRequiredErrors(
  nodes: readonly UiCardSpecNode[],
  state: UiCardSpecState,
  errorMessage: string,
  errors: Record<string, string> = {},
): Record<string, string> {
  for (const node of nodes) {
    if (!evaluateSpecVisibleWhen(node.visibleWhen, state)) continue;
    if (node.type === "stack" || node.type === "grid" || node.type === "section") {
      collectSpecRequiredErrors(node.children, state, errorMessage, errors);
      continue;
    }
    if (
      (node.type === "input" ||
        node.type === "textarea" ||
        node.type === "number" ||
        node.type === "slider" ||
        node.type === "select" ||
        node.type === "choice" ||
        node.type === "date") &&
      node.required === true
    ) {
      const value = Object.prototype.hasOwnProperty.call(state, node.stateKey)
        ? state[node.stateKey]
        : undefined;
      if (isRequiredValueEmpty(node, value)) {
        errors[node.stateKey] = errorMessage;
      }
    }
  }
  return errors;
}

function compactText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function formatOptionLabel(node: UiCardSpecSelectNode | UiCardSpecChoiceNode, raw: string): string {
  const match = node.options.find((opt) => opt.value === raw);
  return match ? match.label : raw;
}

export function buildSpecSubmissionSummary(
  payload: UiCardSpecPayload,
  state: UiCardSpecState,
  labels: SpecSummaryBooleanLabels,
): string | undefined {
  const entries: string[] = [];
  const seenKeys = new Set<string>();

  const visit = (nodes: readonly UiCardSpecNode[]): void => {
    for (const node of nodes) {
      if (!evaluateSpecVisibleWhen(node.visibleWhen, state)) continue;
      if (node.type === "stack" || node.type === "grid" || node.type === "section") {
        visit(node.children);
        continue;
      }
      if (node.type === "table") {
        const key = node.selectableStateKey;
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        const val = state[key];
        if (val !== undefined && val !== null && !Array.isArray(val) && String(val).trim() !== "") {
          entries.push(`${compactText(key, 24)}: ${compactText(String(val), 36)}`);
        }
        continue;
      }
      if (
        node.type !== "input" &&
        node.type !== "textarea" &&
        node.type !== "number" &&
        node.type !== "slider" &&
        node.type !== "switch" &&
        node.type !== "select" &&
        node.type !== "choice" &&
        node.type !== "date"
      ) {
        continue;
      }
      if (seenKeys.has(node.stateKey)) continue;
      seenKeys.add(node.stateKey);
      const val = state[node.stateKey];
      if (val === undefined || val === null) continue;

      let display: string | null = null;
      if (node.type === "switch") {
        display = val === true ? labels.booleanTrue : labels.booleanFalse;
      } else if (node.type === "slider" || node.type === "number") {
        if (typeof val === "number" && Number.isFinite(val)) {
          display = node.unit ? `${val}${node.unit}` : String(val);
        }
      } else if (node.type === "select") {
        if (typeof val === "string" && val.trim().length > 0) {
          display = formatOptionLabel(node, val);
        }
      } else if (node.type === "choice") {
        if (Array.isArray(val) && val.length > 0) {
          display = val.map((item) => formatOptionLabel(node, item)).join(", ");
        } else if (typeof val === "string" && val.trim().length > 0) {
          display = formatOptionLabel(node, val);
        }
      } else if (typeof val === "string" && val.trim().length > 0) {
        display = val;
      }

      if (display !== null) {
        entries.push(`${compactText(node.label, 24)}: ${compactText(display, 40)}`);
      }
    }
  };

  visit(payload.nodes);
  if (entries.length === 0) return undefined;
  const shown = entries.slice(0, 3);
  const remaining = entries.length - shown.length;
  const joined = remaining > 0 ? `${shown.join(" · ")} · +${remaining}` : shown.join(" · ");
  return compactText(joined, 180);
}
