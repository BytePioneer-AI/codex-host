import { decodeHarnessPluginRoute } from "@codexhost/shared-contracts";

export function isNativeModelCarrierLoadingButton(button: HTMLButtonElement): boolean {
  if (
    !button.disabled ||
    button.getAttribute("data-composer-navigation-target") !== "reasoning" ||
    button.getAttribute("aria-busy") !== "true" ||
    button.hasAttribute("aria-haspopup")
  )
    return false;

  // A loading-state span counts as a skeleton only when it carries no visible
  // text at all: either its first child is not a text node (icon/nested
  // markup) with an otherwise empty label, or the text node itself is blank.
  // A button that renders any non-empty, non-route text is not a skeleton.
  let skeleton = false;
  for (const label of button.children) {
    if (label.localName !== "span") continue;
    const text = label.firstChild;
    if (text?.nodeName !== "#text") {
      if (!(label.textContent ?? "").trim()) skeleton = true;
      continue;
    }
    try {
      if (decodeHarnessPluginRoute(text.nodeValue)) return true;
    } catch {
      // Malformed labels are not route carriers.
    }
    if (!(label.textContent ?? "").trim()) skeleton = true;
  }
  return skeleton;
}
