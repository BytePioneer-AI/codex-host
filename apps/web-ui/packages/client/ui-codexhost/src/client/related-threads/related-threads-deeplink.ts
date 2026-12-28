import type { RelatedThreadTarget } from "@codexhost/shared-contracts";
import {
  probeHiddenRelatedThread,
  readRelatedThread,
  RelatedThreadsApiError,
} from "./related-threads-api.ts";

export const NEW_SESSION_QUERY = {
  path: "newSessionPath",
  harness: "newSessionHarness",
  model: "newSessionModel",
  prompt: "newSessionPrompt",
} as const;

export const FALLBACK_SESSION_QUERY = "fallbackSession";

/** Build a browser deep-link URL for a Session, preserving an optional local fallback target. */
export function sessionDeepLinkUrl(sessionId: string, fallbackSessionId?: string): string {
  const validFallback =
    fallbackSessionId !== undefined && fallbackSessionId !== sessionId
      ? fallbackSessionId
      : undefined;
  if (typeof window === "undefined") {
    const base = `https://codexhost.local/threads/${encodeURIComponent(sessionId)}`;
    return validFallback === undefined
      ? base
      : `${base}?${FALLBACK_SESSION_QUERY}=${encodeURIComponent(validFallback)}`;
  }
  const destination = new URL(window.location.href);
  destination.searchParams.set("session", sessionId);
  if (validFallback === undefined) {
    destination.searchParams.delete(FALLBACK_SESSION_QUERY);
  } else {
    destination.searchParams.set(FALLBACK_SESSION_QUERY, validFallback);
  }
  return destination.href;
}

export type ParsedDeepLink =
  | { readonly kind: "none" }
  | { readonly kind: "room"; readonly roomId: string }
  | { readonly kind: "explicit-related"; readonly target: RelatedThreadTarget }
  | { readonly kind: "invalid-related" }
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly fallbackSessionId?: string;
    }
  | {
      readonly kind: "new-session";
      readonly path: string;
      readonly harnessId?: string;
      readonly model?: string;
      readonly prompt?: string;
    }
  | { readonly kind: "invalid-new-session" };

function isValidLocalDeepLinkId(value: string | null): value is string {
  return (
    value !== null &&
    value.length > 0 &&
    !value.startsWith("web-remote:") &&
    !value.startsWith("draft-")
  );
}

/** Absolute POSIX or Windows folder path carried by `?newSessionPath=`. */
function isValidNewSessionPath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 4096 &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    (value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value))
  );
}

/**
 * Parse shell folder links, Group rooms, explicit related-thread links,
 * and ordinary/legacy session links, including `#sidechat=<id>`. Any presence of `relatedKind`,
 * `relatedChild`, or `#sidechat=` enforces full explicit validation so partial or malformed
 * related links never silently open the parent conversation.
 */
export function parseRelatedDeepLink(url: URL, allowNewSession = false): ParsedDeepLink {
  if (allowNewSession) {
    const paths = url.searchParams.getAll(NEW_SESSION_QUERY.path);
    if (paths.length > 0) {
      const [path] = paths;
      const [harnessId, ...otherHarnesses] = url.searchParams.getAll(NEW_SESSION_QUERY.harness);
      const [model, ...otherModels] = url.searchParams.getAll(NEW_SESSION_QUERY.model);
      const [prompt, ...otherPrompts] = url.searchParams.getAll(NEW_SESSION_QUERY.prompt);
      if (
        path === undefined ||
        !isValidNewSessionPath(path) ||
        paths.length !== 1 ||
        otherHarnesses.length > 0 ||
        otherModels.length > 0 ||
        otherPrompts.length > 0 ||
        harnessId?.trim() === "" ||
        model?.trim() === ""
      )
        return { kind: "invalid-new-session" };
      return {
        kind: "new-session",
        path,
        ...(harnessId === undefined ? {} : { harnessId }),
        ...(model === undefined ? {} : { model }),
        ...(prompt === undefined ? {} : { prompt }),
      };
    }
  }
  const roomId = url.searchParams.get("room");
  const sessionId = url.searchParams.get("session");
  const relatedKind = url.searchParams.get("relatedKind");
  const relatedChild = url.searchParams.get("relatedChild");
  const hashSidechat = url.hash.startsWith("#")
    ? new URLSearchParams(url.hash.slice(1)).get("sidechat")
    : null;

  if (roomId !== null && roomId.length > 0) {
    return { kind: "room", roomId };
  }

  if (relatedKind !== null || relatedChild !== null) {
    if (
      isValidLocalDeepLinkId(sessionId) &&
      (relatedKind === "subagent" || relatedKind === "sidechat") &&
      isValidLocalDeepLinkId(relatedChild) &&
      relatedChild !== sessionId
    ) {
      return {
        kind: "explicit-related",
        target: {
          hostId: "local",
          parentId: sessionId,
          childId: relatedChild,
          kind: relatedKind,
        },
      };
    }
    return { kind: "invalid-related" };
  }

  if (hashSidechat !== null) {
    if (
      isValidLocalDeepLinkId(sessionId) &&
      isValidLocalDeepLinkId(hashSidechat) &&
      hashSidechat !== sessionId
    ) {
      return {
        kind: "explicit-related",
        target: {
          hostId: "local",
          parentId: sessionId,
          childId: hashSidechat,
          kind: "sidechat",
        },
      };
    }
    return { kind: "invalid-related" };
  }

  if (sessionId !== null && sessionId.length > 0) {
    const rawFallback = url.searchParams.get(FALLBACK_SESSION_QUERY);
    const fallbackSessionId =
      sessionId.startsWith("web-remote:") &&
      isValidLocalDeepLinkId(rawFallback) &&
      rawFallback !== sessionId
        ? rawFallback
        : undefined;
    return {
      kind: "session",
      sessionId,
      ...(fallbackSessionId === undefined ? {} : { fallbackSessionId }),
    };
  }
  return { kind: "none" };
}

/** Remove consumed session/room/related deep-link params from the URL and return any Android click id. */
export function consumeRelatedDeepLinkUrl(
  url: URL,
  consumeNotificationClick: boolean,
): string | null {
  const deliveryId = consumeNotificationClick ? url.searchParams.get("notificationClick") : null;
  if (deliveryId) url.searchParams.delete("notificationClick");
  url.searchParams.delete("room");
  url.searchParams.delete("session");
  url.searchParams.delete(FALLBACK_SESSION_QUERY);
  url.searchParams.delete("relatedKind");
  url.searchParams.delete("relatedChild");
  if (url.hash.startsWith("#")) {
    const hashParams = new URLSearchParams(url.hash.slice(1));
    if (hashParams.has("sidechat")) {
      hashParams.delete("sidechat");
      const remainingHash = hashParams.toString();
      url.hash = remainingHash.length > 0 ? `#${remainingHash}` : "";
    }
  }
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  return deliveryId;
}

/** Remove consumed new-session deep-link query parameters from the current URL. */
export function clearNewSessionDeepLinkUrl(url: URL): void {
  for (const key of Object.values(NEW_SESSION_QUERY)) url.searchParams.delete(key);
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

export type RelatedProbeFailureKind = "unsupported" | "offline" | "unavailable";

/** Classify a probe or verification error so invalid/offline links never fall back to polluting main view. */
export function classifyRelatedProbeError(error: unknown): RelatedProbeFailureKind {
  if (error instanceof RelatedThreadsApiError) {
    if (
      error.code === "gateway/not-found" ||
      error.code === "gateway/unknown-method" ||
      error.code === "method-not-found"
    ) {
      return "unsupported";
    }
    if (
      error.code === "host/offline" ||
      error.code === "gateway/http" ||
      error.code === "related-thread/stale-epoch" ||
      error.code === "related-thread/stream-unavailable"
    ) {
      return "offline";
    }
    return "unavailable";
  }
  if (error instanceof TypeError) {
    // Browser fetch network failure while offline/reconnecting.
    return "offline";
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/unknown method|method not found|-32601/iu.test(message)) {
    return "unsupported";
  }
  if (/offline|network|failed to fetch/iu.test(message)) {
    return "offline";
  }
  return "unavailable";
}

/** A legacy session link may fall back when the Web lacks the probe; an explicit target must verify. */
export async function navigateRelatedLink(
  input: string | RelatedThreadTarget,
  navigation: AbortSignal,
  actions: {
    openSession: (id: string) => void;
    openRelated: (target: RelatedThreadTarget, navigation: AbortSignal) => Promise<boolean>;
    showUnavailable: (offline: boolean) => void;
  },
): Promise<"session" | "related" | "unavailable" | "retry" | "cancelled"> {
  if (navigation.aborted) return "cancelled";
  let target: string | RelatedThreadTarget | null = input;
  let offline = false;
  try {
    if (typeof input === "string") {
      if (!input.startsWith("web-remote:") && !input.startsWith("draft-")) {
        const probe = await probeHiddenRelatedThread(input, navigation);
        if (probe.hidden) target = probe.viewable ? probe.target : null;
      }
    } else {
      await readRelatedThread({ ...input, limit: 1 }, navigation);
    }
  } catch (error) {
    const failure = classifyRelatedProbeError(error);
    if (typeof input !== "string" || failure !== "unsupported") target = null;
    offline = failure === "offline";
  }
  if (navigation.aborted) return "cancelled";
  if (target === null) {
    actions.showUnavailable(offline);
    return offline ? "retry" : "unavailable";
  }
  if (typeof target === "string") {
    actions.openSession(target);
    return "session";
  }
  const opened = await actions.openRelated(target, navigation);
  if (navigation.aborted) return "cancelled";
  return opened ? "related" : "retry";
}

/** Open only once the requesting parent owns the sidebar, unless a newer navigation wins. */
export async function waitForRelatedParent(
  parentId: string,
  ready:
    { getSnapshot(): string | undefined; subscribe(listener: () => void): () => void } | undefined,
  navigation: AbortSignal,
  open: () => void,
  unavailable: () => void,
): Promise<boolean> {
  if (navigation.aborted) return false;
  if (ready?.getSnapshot() !== parentId) {
    const waiting = Promise.withResolvers<void>();
    const check = () => {
      if (ready?.getSnapshot() === parentId) waiting.resolve();
    };
    const stop = () => waiting.resolve();
    navigation.addEventListener("abort", stop, { once: true });
    // Older sidebar implementations have no readiness source.
    const timer = setTimeout(stop, ready === undefined ? 100 : 10_000);
    const unsubscribe = ready?.subscribe(check);
    check();
    await waiting.promise;
    unsubscribe?.();
    clearTimeout(timer);
    navigation.removeEventListener("abort", stop);
    if (navigation.aborted) return false;
    if (ready !== undefined && ready.getSnapshot() !== parentId) {
      unavailable();
      return false;
    }
  }
  open();
  return true;
}
