import type {
  RendererHostRoute,
  RendererHostRouting,
} from "@codexhost/desktop-control/renderer-bindings";
import {
  GROUPS_CHANGED_EVENT,
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  HARNESS_PREFERENCES_CHANGED_METHOD,
  HARNESS_DISPLAY_CHANGED_METHOD,
  HARNESS_INSPECTION_CHANGED_METHOD,
  ROLES_CHANGED_EVENT,
  SKILLS_CHANGED_METHOD,
  hostThreadIdSchema,
} from "@codexhost/shared-contracts";
import {
  createRendererModelClient,
  THREAD_USAGE_UPDATED_METHOD,
  type RendererModelClient,
} from "./renderer-model-client.js";
import { installRendererExternalQueue } from "./renderer-external-queue.js";
import { installRendererExternalSteering } from "./renderer-external-steering.js";
import { createRemoteAttachmentSender } from "./renderer-remote-attachments.js";
import { restoreThreadReferenceCapability } from "./renderer-thread-reference-capability.js";
import { createThreadReferenceContext } from "./renderer-thread-reference-context.js";
import {
  installRendererManualCompaction,
  type RendererMessageTarget,
} from "./renderer-manual-compaction.js";

/** Model clients follow native connection identities, never the active Composer.
 * A captured client may finish an in-flight request after replacement, but may
 * not dispatch another request through a retired manager. */
export function createRendererHostClients(
  readRouting: () => RendererHostRouting | undefined,
  messages: RendererMessageTarget | null = null,
) {
  let disposed = false;
  const entries = new Map<
    string,
    {
      route: RendererHostRoute;
      client: RendererModelClient;
      cleanups: Set<() => void>;
    }
  >();
  const retire = (hostId: string): void => {
    const entry = entries.get(hostId);
    entries.delete(hostId);
    for (const cleanup of entry?.cleanups ?? []) {
      try {
        cleanup();
      } catch {
        /* Release the remaining hooks too. */
      }
    }
  };
  const forRoute = (route: RendererHostRoute | null): RendererModelClient | null => {
    if (disposed || !route) return null;
    const cached = entries.get(route.hostId);
    if (cached?.route === route) return cached.client;
    retire(route.hostId);
    const target = route.manager;
    const cleanups = new Set<() => void>();
    const nativeClient = createRendererModelClient([
      {
        sendRequest(method, params, options) {
          if (disposed || readRouting()?.forHost(route.hostId) !== route) {
            throw new Error(`Renderer request manager is unavailable for Host ${route.hostId}`);
          }
          return options === undefined
            ? target.sendRequest(method, params)
            : target.sendRequest(method, params, options);
        },
        ...(target.addNotificationCallback
          ? {
              addNotificationCallback(
                methods: string | readonly string[],
                listener: (notification: unknown) => void,
              ) {
                const unsubscribe = target.addNotificationCallback?.(methods, listener);
                if (
                  !messages ||
                  !(typeof methods === "string" ? [methods] : methods).some((method) =>
                    [
                      THREAD_USAGE_UPDATED_METHOD,
                      HARNESS_PREFERENCES_CHANGED_METHOD,
                      HARNESS_DISPLAY_CHANGED_METHOD,
                      HARNESS_INSPECTION_CHANGED_METHOD,
                      HARNESS_ACCOUNTS_CHANGED_METHOD,
                      SKILLS_CHANGED_METHOD,
                      GROUPS_CHANGED_EVENT,
                      ROLES_CHANGED_EVENT,
                    ].includes(method),
                  )
                )
                  return () => unsubscribe?.();
                // Like manual compaction, observe the real Host frame before Desktop's
                // app-server method table drops custom notifications. No synthetic Tokens.
                const onMessage: Parameters<RendererMessageTarget["addEventListener"]>[1] = (
                  event,
                ) => {
                  if (event.source != null && event.source !== messages) return;
                  const message = event.data;
                  if (
                    disposed ||
                    !message ||
                    typeof message !== "object" ||
                    !("type" in message) ||
                    message.type !== "mcp-notification" ||
                    !("hostId" in message) ||
                    message.hostId !== route.hostId ||
                    !("method" in message) ||
                    ![
                      THREAD_USAGE_UPDATED_METHOD,
                      HARNESS_PREFERENCES_CHANGED_METHOD,
                      HARNESS_DISPLAY_CHANGED_METHOD,
                      HARNESS_INSPECTION_CHANGED_METHOD,
                      HARNESS_ACCOUNTS_CHANGED_METHOD,
                      SKILLS_CHANGED_METHOD,
                      GROUPS_CHANGED_EVENT,
                      ROLES_CHANGED_EVENT,
                    ].includes(String(message.method)) ||
                    !(typeof methods === "string" ? [methods] : methods).includes(
                      String(message.method),
                    ) ||
                    readRouting()?.forHost(route.hostId) !== route
                  )
                    return;
                  listener(message);
                };
                const remove = () => {
                  messages.removeEventListener("message", onMessage);
                  cleanups.delete(remove);
                };
                messages.addEventListener("message", onMessage);
                cleanups.add(remove);
                return () => {
                  remove();
                  unsubscribe?.();
                };
              },
            }
          : {}),
      },
    ]);
    if (!nativeClient) return null;
    const client = restoreThreadReferenceCapability(
      nativeClient,
      target,
      () => !disposed && readRouting()?.forHost(route.hostId) === route,
      messages,
    );
    entries.set(route.hostId, { route, client, cleanups });
    try {
      if (route.hostId === "local") {
        const unsubscribe = target.addNotificationCallback?.(
          "mcpServer/startupStatus/updated",
          (notification) => {
            if (!notification || typeof notification !== "object" || !("params" in notification))
              return;
            const { params } = notification;
            if (
              !params ||
              typeof params !== "object" ||
              !("name" in params) ||
              params.name !== "codex_app" ||
              !("status" in params) ||
              params.status !== "ready" ||
              !("threadId" in params)
            )
              return;
            const threadId = hostThreadIdSchema.safeParse(params.threadId);
            if (threadId.success) {
              void client
                .inspectThread({ threadId: threadId.data, includeReferenceCapability: true })
                .catch(() => undefined);
            }
          },
        );
        if (unsubscribe) cleanups.add(unsubscribe);
      }
      for (const install of [
        () => installRendererExternalQueue(target),
        () =>
          installRendererExternalSteering(
            target,
            createRemoteAttachmentSender(
              target,
              route.hostId,
              () => !disposed && readRouting()?.forHost(route.hostId) === route,
            ),
            createThreadReferenceContext(
              target,
              route.hostId,
              () => !disposed && readRouting()?.forHost(route.hostId) === route,
              readRouting,
            ),
          ),
        () => installRendererManualCompaction(target, route.hostId, messages),
      ]) {
        const cleanup = install();
        if (cleanup) cleanups.add(cleanup);
      }
    } catch (error) {
      retire(route.hostId);
      throw error;
    }
    return client;
  };
  return {
    forRoute,
    forHost(hostId: string): RendererModelClient | null {
      if (disposed) return null;
      const route = readRouting()?.forHost(hostId) ?? null;
      if (!route) retire(hostId);
      return forRoute(route);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const hostId of entries.keys()) retire(hostId);
    },
  };
}
