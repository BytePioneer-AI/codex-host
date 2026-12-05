import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

let searchableHiddenOverride: boolean | undefined;

function detectSearchableHiddenSupport(): boolean {
  if (typeof document === "undefined") return false;
  if (document.body !== null) return "onbeforematch" in document.body;
  return document.documentElement !== null && "onbeforematch" in document.documentElement;
}

/**
 * Override `isSearchableHiddenSupported()` in unit tests; pass `undefined` to restore DOM capability detection.
 */
export function setSearchableHiddenSupportedForTest(supported: boolean | undefined): void {
  searchableHiddenOverride = supported;
}

/**
 * Check whether the host engine supports `hidden="until-found"` and `beforematch` reveal.
 */
export function isSearchableHiddenSupported(): boolean {
  if (searchableHiddenOverride !== undefined) return searchableHiddenOverride;
  return detectSearchableHiddenSupport();
}

/**
 * Apply searchable hidden state without unmounting a stable subtree.
 * @param hidden - whether the subtree is currently hidden.
 * @param reveal - callback for browser find's `beforematch` reveal.
 * @returns ref for the stable subtree root.
 */
export function useSearchableHidden(
  hidden: boolean,
  reveal: () => void,
): RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    if (hidden && element.contains(element.ownerDocument.activeElement)) {
      reveal();
      return;
    }
    if (hidden) element.setAttribute("hidden", "until-found");
    else element.removeAttribute("hidden");
  }, [hidden, reveal]);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    element.addEventListener("beforematch", reveal);
    return () => {
      element.removeEventListener("beforematch", reveal);
    };
  }, [reveal]);
  return ref;
}
