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

/** A copy control and the toast it raises report one result; feel it once. */
const SAME_RESULT_MS = 500;
let lastResult: { readonly type: MobileHapticNotificationType; readonly at: number } | undefined;

export function triggerMobileHapticNotification(type: MobileHapticNotificationType): void {
  const bridge = getMobileHapticsBridge();
  if (typeof bridge?.notification !== "function") return;
  const at = performance.now();
  if (lastResult?.type === type && at - lastResult.at < SAME_RESULT_MS) return;
  lastResult = { type, at };
  try {
    bridge.notification(type);
  } catch {
    // Native bridge errors must never break UI interactions.
  }
}
