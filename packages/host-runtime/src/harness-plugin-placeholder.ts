/**
 * Identifies loadTimeout placeholders without relying on user-visible messages.
 * Legacy 0.65.0 inspections on disk are also recognized by their pluginLoad stage + message.
 */
const unavailableAdapters = new WeakSet<object>();
const loadTimeoutAdapters = new WeakSet<object>();

export function markUnavailablePlaceholder<T extends object>(adapter: T): T {
  unavailableAdapters.add(adapter);
  return adapter;
}

export function isUnavailablePlaceholder(adapter: unknown): boolean {
  return typeof adapter === "object" && adapter !== null && unavailableAdapters.has(adapter);
}

export function markLoadTimeoutPlaceholder<T extends object>(adapter: T): T {
  loadTimeoutAdapters.add(adapter);
  return adapter;
}

export function isLoadTimeoutPlaceholder(adapter: unknown): boolean {
  return typeof adapter === "object" && adapter !== null && loadTimeoutAdapters.has(adapter);
}

export function isLoadTimeoutInspection(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Reflect.get(value, "status") !== "unavailable") return false;
  const error = Reflect.get(value, "error");
  if (typeof error !== "object" || error === null) return false;
  if (Reflect.get(error, "code") === "loadTimeout") return true;
  const stage = Reflect.get(error, "stage");
  const message = Reflect.get(error, "message");
  return stage === "pluginLoad" && typeof message === "string" && message.includes("loadTimeout");
}
