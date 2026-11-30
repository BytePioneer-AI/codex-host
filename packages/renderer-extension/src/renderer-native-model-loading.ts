import { decodeHarnessPluginRoute } from "@codexhost/shared-contracts";

export function isNativeModelCarrierLoadingButton(button: HTMLButtonElement): boolean {
  if (
    !button.disabled ||
    button.getAttribute("data-composer-navigation-target") !== "reasoning" ||
    button.getAttribute("aria-busy") !== "true" ||
    button.hasAttribute("aria-haspopup")
  )
    return false;

  // Desktop renders the Model label as the span's first text node, followed by optional Thinking.
  // While the native model configuration is still loading and no model name is known yet, the
  // span renders as a text-less skeleton placeholder instead.
  let skeleton = false;
  for (const label of button.children) {
    if (label.localName !== "span") continue;
    const text = label.firstChild;
    if (text?.nodeName !== "#text") {
      skeleton = true;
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
