/** Zero-dependency Relay v2 host scoping for terminal browser storage keys. */

interface RelayV2GlobalLike {
  readonly hostId?: unknown;
  readonly getState?: () => { readonly hostId?: unknown } | undefined;
}

function getRelayV2HostId(): string {
  const g = (globalThis as { __CODEXHOST_RELAY_V2__?: unknown }).__CODEXHOST_RELAY_V2__ as
    RelayV2GlobalLike | undefined;
  if (typeof g !== "object" || g === null) return "";
  if (typeof g.hostId === "string" && g.hostId.trim().length > 0) return g.hostId.trim();
  try {
    const fromState = g.getState?.()?.hostId;
    return typeof fromState === "string" ? fromState.trim() : "";
  } catch {
    return "";
  }
}

export function scopeTerminalStoragePrefix(basePrefix: string): string {
  const hostId = getRelayV2HostId();
  if (hostId.length === 0) return basePrefix;
  const encoded = encodeURIComponent(hostId);
  return basePrefix.endsWith(".")
    ? `${basePrefix.slice(0, -1)}:${encoded}.`
    : `${basePrefix}:${encoded}`;
}
