import { committedReactAncestors } from "@codexhost/desktop-control/renderer-bindings";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const NATIVE_MODEL_RETRY_LABELS = /^(?:重试加载模型|retry(?:\s+loading)?\s+models)$/iu;

function containsMessage(children: unknown, id: string): boolean {
  const pending = [children];
  for (let remaining = 16; remaining > 0 && pending.length > 0; remaining -= 1) {
    const child = pending.pop();
    if (Array.isArray(child) && child.length <= 8) {
      for (const item of child) pending.push(item);
      continue;
    }
    const props = record(record(child)?.props);
    if (props?.id === id) return true;
    if (props?.children !== undefined) pending.push(props.children);
  }
  return false;
}

function isRetryLabelText(children: unknown): boolean {
  const pending = [children];
  const parts: string[] = [];
  for (let remaining = 16; remaining > 0 && pending.length > 0; remaining -= 1) {
    const child = pending.pop();
    if (typeof child === "string") {
      parts.push(child);
      continue;
    }
    if (Array.isArray(child)) {
      if (child.length > 8) return false;
      for (let index = child.length - 1; index >= 0; index -= 1) pending.push(child[index]);
      continue;
    }
    const props = record(record(child)?.props);
    if (props?.children !== undefined) pending.push(props.children);
  }
  if (pending.length > 0) return false;
  return NATIVE_MODEL_RETRY_LABELS.test(parts.join("").trim());
}

/**
 * 26.1117 renders a button action with FormattedMessage IDs under the native Model error tooltip.
 * 26.1218 renders the retry button label as a plain string without the message ID.
 */
export function isNativeModelRetryButton(button: Element, composer: Element): boolean {
  if (
    button.getAttribute("data-composer-navigation-target") !== "reasoning" ||
    button.hasAttribute("aria-haspopup") ||
    button.getAttribute("aria-busy") === "true"
  )
    return false;
  const keys = Object.getOwnPropertyNames(button);
  const fiberKey = keys.find((key) => key.startsWith("__reactFiber$"));
  const propsKey = keys.find((key) => key.startsWith("__reactProps$"));
  if (!fiberKey || !propsKey) return false;
  const ancestors = committedReactAncestors(
    Object.getOwnPropertyDescriptor(button, fiberKey)?.value,
  );
  const host = ancestors[0];
  const props = record(host?.memoizedProps);
  const current = record(Object.getOwnPropertyDescriptor(button, propsKey)?.value);
  if (
    host?.stateNode !== button ||
    props?.["data-composer-navigation-target"] !== "reasoning" ||
    typeof props.onClick !== "function" ||
    props.onClick !== current?.onClick
  )
    return false;
  // Message IDs identify the error branch independently of locale or styling.
  if (containsMessage(props.children, "composer.modelPicker.retryModels")) {
    for (const owner of ancestors.slice(1, 60)) {
      if (owner.stateNode === composer) break;
      const tooltip = record(owner.memoizedProps)?.content;
      if (record(record(tooltip)?.props)?.id === "composer.modelPicker.modelsUnavailable")
        return true;
    }
    return false;
  }
  return isRetryLabelText(props.children);
}
