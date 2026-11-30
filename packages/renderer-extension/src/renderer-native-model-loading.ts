import { committedReactAncestors } from "@codexhost/desktop-control/renderer-bindings";
import { decodeHarnessPluginRoute } from "@codexhost/shared-contracts";

const NATIVE_MODEL_LOADING_FIBER_WALK_DEPTH = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCarrierLabel(button: HTMLButtonElement): boolean {
  // Desktop renders the Model label as the span's first text node, followed by optional Thinking.
  for (const label of button.children) {
    const text = label.firstChild;
    if (label.localName !== "span" || text?.nodeName !== "#text") continue;
    try {
      if (decodeHarnessPluginRoute(text.nodeValue)) return true;
    } catch {
      // Malformed labels are not route carriers.
    }
  }
  return false;
}

function hasSkeletonPlaceholder(button: HTMLButtonElement): boolean {
  if (!button.getAttribute("aria-label")?.trim() || button.children.length !== 1) return false;
  const placeholder = button.children[0];
  return (
    placeholder?.localName === "span" &&
    placeholder.getAttribute("aria-hidden") === "true" &&
    Boolean(placeholder.getAttribute("data-size")?.trim()) &&
    (placeholder.children?.length ?? 0) === 0 &&
    (placeholder.textContent ?? "").trim() === ""
  );
}

function hasNativeModelPickerLoadingOwner(button: HTMLButtonElement, composer: Element): boolean {
  const fiberKey = Object.getOwnPropertyNames(button).find((key) =>
    key.startsWith("__reactFiber$"),
  );
  if (!fiberKey) return false;
  const ancestors = committedReactAncestors(
    Object.getOwnPropertyDescriptor(button, fiberKey)?.value,
  );
  const host = ancestors[0];
  const hostProps = isRecord(host?.memoizedProps) ? host.memoizedProps : undefined;
  if (
    host?.stateNode !== button ||
    hostProps?.["data-composer-navigation-target"] !== "reasoning" ||
    hostProps?.["aria-busy"] !== true ||
    hostProps?.disabled !== true
  ) {
    return false;
  }
  for (const owner of ancestors.slice(1, NATIVE_MODEL_LOADING_FIBER_WALK_DEPTH)) {
    if (owner.stateNode === composer) break;
    const props = isRecord(owner.memoizedProps) ? owner.memoizedProps : undefined;
    if (!props) continue;
    if (
      "conversationId" in props &&
      "permissionsHostId" in props &&
      "permissionsCwdOverride" in props &&
      ("hasThreadResumeFailed" in props || "serviceTierDefaults" in props || isRecord(props.home))
    ) {
      return true;
    }
  }
  return false;
}

export function isNativeModelLoadingButton(button: HTMLButtonElement, composer: Element): boolean {
  if (
    !button.disabled ||
    button.getAttribute("data-composer-navigation-target") !== "reasoning" ||
    button.getAttribute("aria-busy") !== "true" ||
    button.hasAttribute("aria-haspopup")
  )
    return false;

  if (hasCarrierLabel(button)) return true;
  return hasSkeletonPlaceholder(button) && hasNativeModelPickerLoadingOwner(button, composer);
}
