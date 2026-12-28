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
  resolveThreadLinkTargets,
  threadReferenceOf,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import type { OpenSessionOptions } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { SessionHarnessIcon } from "./SessionHarnessIcon.tsx";

type ChatLinks = NonNullable<Context["chatLinks"]>;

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

function sessionUrlFor(sessionId: SessionId): string {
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
  const isKnownSession = (id: string): boolean => {
    const sessionId = id as SessionId;
    return (
      sessions.list.getSnapshot().byId[sessionId] !== undefined ||
      workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)
    );
  };
  const subscribeCatalog = (listener: () => void): (() => void) => {
    const stopSessions = sessions.list.subscribe(listener);
    const stopWorkspaces = workspaces.list.subscribe(listener);
    return () => {
      stopSessions();
      stopWorkspaces();
    };
  };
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
  const makeChatLinkResolver = (defaultHostId: () => string) =>
    Object.assign(
      (href: string) => {
        const rawTargets = resolveThreadLinkTargets(href, defaultHostId());
        if (rawTargets === undefined) return;
        const targets = orderThreadLinkTargets(rawTargets, isKnownSession);
        const sessionId = targets.sessionId as SessionId;
        const fallbackSessionId = targets.fallbackSessionId as SessionId | undefined;
        return {
          href: sessionUrlFor(sessionId),
          open: () => openTargets(sessionId, fallbackSessionId),
        };
      },
      {
        autoLinkPattern: THREAD_LINK_PATTERN,
        subscribe: subscribeCatalog,
      },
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
      const sessionHostId = hostIdOfSession(sessions, sessionId);
      const declaredHostId = explicitHostId || sessionHostId;
      const rawHref = threadReferenceUri({ threadId, hostId: declaredHostId, title: "" });
      const rawTargets = resolveThreadLinkTargets(rawHref, sessionHostId);
      if (rawTargets === undefined) return;
      const targets = orderThreadLinkTargets(rawTargets, isKnownSession);
      const targetSessionId = targets.sessionId as SessionId;
      const fallbackSessionId = targets.fallbackSessionId as SessionId | undefined;
      const effectiveHostId =
        targetSessionId.startsWith("web-remote:") && declaredHostId === "local"
          ? sessionHostId
          : declaredHostId;
      const href = threadReferenceUri({ threadId, hostId: effectiveHostId, title: "" });
      return {
        href,
        sessionUrl: sessionUrlFor(targetSessionId),
        open: () => openTargets(targetSessionId, fallbackSessionId),
      };
    },
    resolve: defaultChatLinkResolver,
    resolveForSession: (sessionId) =>
      makeChatLinkResolver(() => hostIdOfSession(sessions, sessionId)),
  };
}
