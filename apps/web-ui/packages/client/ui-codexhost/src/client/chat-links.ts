/** Session-scoped Thread link resolution and watch-target helpers provided to `ui-chat`. */
import { createElement } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { IWorkspaces } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import {
  THREAD_LINK_PATTERN,
  localThreadId,
  orderThreadLinkTargets,
  resolveThreadLinkSessionId,
  resolveThreadLinkTargets,
  threadReferenceOf,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import type { OpenSessionOptions } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { composeArtifactLinkResolver } from "./artifacts/artifact-link-resolver.ts";
import { SessionHarnessIcon } from "./SessionHarnessIcon.tsx";

type ChatLinks = NonNullable<Context["chatLinks"]>;

export interface SessionCatalogLookup {
  readonly isKnown: (sessionId: string) => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

/** Check non-archived loaded Sessions so archived entries never shadow an uncached peer candidate. */
export function createSessionCatalogLookup(
  sessionsList: Pick<ISessions["list"], "getSnapshot" | "subscribe">,
  workspacesList: Pick<IWorkspaces["list"], "getSnapshot" | "subscribe">,
): SessionCatalogLookup {
  return {
    isKnown: (id: string): boolean => {
      const sessionId = id as SessionId;
      return (
        sessionsList.getSnapshot().byId[sessionId] !== undefined &&
        !workspacesList.getSnapshot().archivedSessionIds.includes(sessionId)
      );
    },
    subscribe: (listener: () => void): (() => void) => {
      const stopSessions = sessionsList.subscribe(listener);
      const stopWorkspaces = workspacesList.subscribe(listener);
      return () => {
        stopSessions();
        stopWorkspaces();
      };
    },
  };
}

export interface ChatLinksDeps {
  readonly sessions: Pick<ISessions, "list">;
  readonly workspaces: Pick<IWorkspaces, "list">;
  readonly openSession: (
    sessionId: SessionId,
    continuation?: AbortSignal,
    options?: OpenSessionOptions,
  ) => void;
  readonly saveAs: (sessionId: SessionId, filePath: string) => Promise<void>;
}

/** Determine the owning hostId (`local` or `remote-*`) for a Web SessionId. */
export function hostIdOfSession(sessions: Pick<ISessions, "list">, sessionId: SessionId): string {
  const row = sessions.list.getSnapshot().byId[sessionId];
  const fromRow =
    row?.projectionValues?.threadReference?.hostId ?? row?.projectionValues?.remoteHost?.hostId;
  if (fromRow) return fromRow;
  const raw = String(sessionId);
  if (raw.startsWith("web-remote:")) {
    try {
      const base64 = raw.slice("web-remote:".length).replaceAll("-", "+").replaceAll("_", "/");
      const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
      const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0]) {
        return parsed[0];
      }
    } catch {
      // Malformed remote SessionId falls back to local.
    }
  }
  return "local";
}

/** Build a browser URL pointing to a single Web SessionId without altering deep-link contracts. */
export function sessionUrlFor(sessionId: string): string {
  if (typeof window === "undefined") {
    return `https://codexhost.local/threads/${encodeURIComponent(sessionId)}`;
  }
  const destination = new URL(window.location.href);
  destination.searchParams.set("session", sessionId);
  return destination.href;
}

/** Build the `chatLinks` service with remote/local disambiguation for `?hostId=local` links. */
export function createChatLinks(deps: ChatLinksDeps): ChatLinks {
  const { sessions, workspaces, openSession, saveAs } = deps;
  const catalog = createSessionCatalogLookup(sessions.list, workspaces.list);
  const localTarget = (href: string) => {
    const threadId = localThreadId(href);
    if (threadId === undefined) return;
    const sessionId = threadId as SessionId;
    const row = sessions.list.getSnapshot().byId[sessionId];
    const reference = row === undefined ? undefined : threadReferenceOf(row);
    if (reference === undefined) return;
    return { sessionId, title: reference.title };
  };
  const openTargets = (sessionId: SessionId, fallbackSessionId?: SessionId): void => {
    openSession(
      sessionId,
      undefined,
      fallbackSessionId === undefined ? undefined : { fallbackSessionId },
    );
  };
  const makeChatLinkResolver = (defaultHostId: () => string, sessionId?: SessionId) =>
    composeArtifactLinkResolver(
      Object.assign(
        (href: string) => {
          const rawTargets = resolveThreadLinkTargets(href, defaultHostId());
          if (rawTargets === undefined) return;
          const targets = orderThreadLinkTargets(rawTargets, catalog.isKnown);
          const targetSessionId = targets.sessionId as SessionId;
          const fallbackSessionId = targets.fallbackSessionId as SessionId | undefined;
          return {
            href: sessionUrlFor(targetSessionId),
            open: () => openTargets(targetSessionId, fallbackSessionId),
          };
        },
        {
          autoLinkPattern: THREAD_LINK_PATTERN,
          subscribe: catalog.subscribe,
        },
      ),
      { hostId: defaultHostId(), sessionId },
    );
  const defaultChatLinkResolver = makeChatLinkResolver(() => "local");
  return {
    saveAs,
    describe: (href) => {
      const target = localTarget(href);
      if (target === undefined) return;
      return {
        title: target.title,
        icon: createElement(SessionHarnessIcon, {
          sessionId: target.sessionId,
          list: sessions.list,
        }),
      };
    },
    watchTarget: (sessionId, threadId, explicitHostId) => {
      const hostId = explicitHostId || hostIdOfSession(sessions, sessionId);
      const href = threadReferenceUri({ threadId, hostId, title: "" });
      const targetSessionId = resolveThreadLinkSessionId(href, hostId) as SessionId | undefined;
      if (targetSessionId === undefined) return;
      return {
        href,
        sessionUrl: sessionUrlFor(targetSessionId),
        open: () => openSession(targetSessionId),
      };
    },
    resolve: defaultChatLinkResolver,
    resolveForSession: (sessionId) =>
      makeChatLinkResolver(() => hostIdOfSession(sessions, sessionId), sessionId),
  };
}
