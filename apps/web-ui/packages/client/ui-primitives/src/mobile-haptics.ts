/**
 * Zero-dependency wrapper for the native iOS/Android shell haptics bridge
 * (`window.__codexhostMobileHaptics`, v1). Silently no-ops on desktop and plain browsers.
 */

export type MobileHapticImpactStyle = "light" | "medium" | "heavy";
export type MobileHapticNotificationType = "success" | "warning" | "error";

export interface MobileHapticsBridge {
  readonly version: 1;
  impact(style?: MobileHapticImpactStyle): void;
  selection(): void;
  notification(type: MobileHapticNotificationType): void;
}

declare global {
  interface Window {
    readonly __codexhostMobileHaptics?: MobileHapticsBridge | undefined;
  }
}

function getMobileHapticsBridge(): MobileHapticsBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = window.__codexhostMobileHaptics;
  if (typeof candidate !== "object" || candidate === null) return undefined;
  return candidate;
}

export function triggerMobileHapticImpact(style: MobileHapticImpactStyle = "light"): void {
  const bridge = getMobileHapticsBridge();
  if (typeof bridge?.impact !== "function") return;
  try {
    bridge.impact(style);
  } catch {
    // Native bridge errors must never break UI interactions.
  }
}

export function triggerMobileHapticSelection(): void {
  const bridge = getMobileHapticsBridge();
  if (typeof bridge?.selection !== "function") return;
  try {
    bridge.selection();
  } catch {
    // Native bridge errors must never break UI interactions.
  }
}

export function triggerMobileHapticNotification(type: MobileHapticNotificationType): void {
  const bridge = getMobileHapticsBridge();
  if (typeof bridge?.notification !== "function") return;
  try {
    bridge.notification(type);
  } catch {
    // Native bridge errors must never break UI interactions.
  }
}
