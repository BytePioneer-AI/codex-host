import type { RelatedThreadKind, RelatedThreadTarget } from "@codexhost/shared-contracts";

export const RELATED_THREAD_TAB_KIND = "relatedThread" as const;
export const RELATED_THREAD_TAB_ID = "@codexhost/ui-sidebar-related-thread" as const;
export const SIDE_CHAT_TAB_KIND = "codexhost-side-chat" as const;
export const SIDE_CHAT_TAB_ID = "@codexhost/ui-sidebar-side-chat" as const;
export const RELATED_THREAD_ADDRESS_PREFIX = "dsh-resource://related-thread/" as const;

export function relatedThreadTabKindFor(
  kind: RelatedThreadKind,
): typeof RELATED_THREAD_TAB_KIND | typeof SIDE_CHAT_TAB_KIND {
  return kind === "sidechat" ? SIDE_CHAT_TAB_KIND : RELATED_THREAD_TAB_KIND;
}

export function relatedThreadAddress(target: RelatedThreadTarget): string {
  const query = new URLSearchParams({
    parent: target.parentId,
    host: target.hostId,
  });
  return `${RELATED_THREAD_ADDRESS_PREFIX}${target.kind}/${encodeURIComponent(target.childId)}?${query}`;
}

export function parseRelatedThreadAddress(address: string): RelatedThreadTarget | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (url.protocol !== "dsh-resource:" || url.hostname.toLowerCase() !== "related-thread") {
    return undefined;
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) return undefined;
  const kind = parts[0];
  if (kind !== "subagent" && kind !== "sidechat") return undefined;
  const parentId = url.searchParams.get("parent")?.trim() ?? "";
  const hostId = url.searchParams.get("host")?.trim() ?? "";
  if (!parentId || !hostId) return undefined;
  let childId: string;
  try {
    childId = decodeURIComponent(parts[1] ?? "").trim();
  } catch {
    return undefined;
  }
  if (!childId || childId === parentId) return undefined;
  return {
    hostId,
    parentId,
    childId,
    kind: kind as RelatedThreadKind,
  };
}
