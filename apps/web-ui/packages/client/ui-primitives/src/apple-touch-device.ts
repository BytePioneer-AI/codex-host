/** iPadOS can request a desktop UA while still using an iOS touch viewport. */
export function isAppleTouchDevice(nav: Navigator = navigator): boolean {
  return (
    /iPhone|iPad|iPod/u.test(nav.userAgent) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1)
  );
}
