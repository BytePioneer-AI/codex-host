import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { RelatedThreadTarget } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {} from "@deepseek-ai/dsh-client-ui-tool/client";
import { CollabToolRow, type CollabToolRowInjected } from "./CollabToolRow.tsx";
import {
  RelatedThreadsHeaderAction,
  type RelatedThreadsHeaderActionInjected,
} from "./RelatedThreadsHeaderAction.tsx";
import {
  RelatedThreadNoticeToast,
  RelatedThreadTabTitle,
  RelatedThreadViewer,
  type RelatedThreadViewerInjected,
} from "./RelatedThreadViewer.tsx";
import {
  parseRelatedThreadAddress,
  RELATED_THREAD_ADDRESS_PREFIX,
  RELATED_THREAD_TAB_ID,
  RELATED_THREAD_TAB_KIND,
  relatedThreadAddress,
} from "./related-threads-address.ts";
import {
  en,
  RELATED_THREADS_LOCALE_NS,
  zh,
  type RelatedThreadsLocaleKey,
} from "./related-threads-locales.ts";
import { waitForRelatedParent } from "./related-threads-deeplink.ts";
import { RelatedThreadsStore } from "./related-threads-store.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    [RELATED_THREADS_LOCALE_NS]: RelatedThreadsLocaleKey;
  }
}

export interface RelatedThreadsController {
  readonly store: RelatedThreadsStore;
  readonly openAside: (target: RelatedThreadTarget) => void;
  readonly showUnavailableNotice: (offline?: boolean) => void;
  readonly openWhenParentReady: (target: RelatedThreadTarget, navigation: AbortSignal) => void;
}

export function registerRelatedThreads(
  ctx: ClientContext,
  sharedStore?: RelatedThreadsStore,
): RelatedThreadsController {
  const ownsStore = sharedStore === undefined;
  const store = sharedStore ?? new RelatedThreadsStore();
  const t = ctx.locale.bind(RELATED_THREADS_LOCALE_NS);

  if (ownsStore) {
    ctx.effect(
      () => ctx.locale.register(RELATED_THREADS_LOCALE_NS, { zh, en }),
      "ui-codexhost: related-threads dictionaries",
    );
    ctx.effect(() => () => store.dispose(), "ui-codexhost: related-threads store");
  }

  const openAside = (target: RelatedThreadTarget): void => {
    const address = relatedThreadAddress(target);
    const parentSessionId = target.parentId as SessionId;
    const sidebar = ctx.sidebarRight;
    const existingTabs = sidebar.tabsIn?.(parentSessionId) ?? [];
    const soleGuideTab =
      existingTabs.length === 1 && existingTabs[0]?.kind === "guide" ? existingTabs[0] : undefined;
    if (typeof sidebar.openResourceIn === "function") {
      sidebar.openResourceIn(parentSessionId, address, {
        kind: RELATED_THREAD_TAB_KIND,
        ...(soleGuideTab !== undefined ? { replaceTab: soleGuideTab.id } : {}),
      });
    } else {
      sidebar.openResource(address, {
        kind: RELATED_THREAD_TAB_KIND,
      });
    }
  };

  const showUnavailableNotice = (offline = false): void => {
    store.showNotice(offline ? t("deeplink.offline") : t("deeplink.unavailable"));
  };

  const lifetime = new AbortController();
  ctx.effect(
    () => () => lifetime.abort(),
    "ui-codexhost: cancel pending related-thread navigation",
  );

  const openWhenParentReady = (target: RelatedThreadTarget, navigation: AbortSignal): void => {
    waitForRelatedParent(
      target.parentId,
      ctx.sidebarRight.ready,
      AbortSignal.any([navigation, lifetime.signal]),
      () => openAside(target),
      () => showUnavailableNotice(false),
    );
  };

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: RELATED_THREAD_TAB_ID,
        kind: RELATED_THREAD_TAB_KIND,
        patterns: [`${RELATED_THREAD_ADDRESS_PREFIX}**`],
        priority: "builtin",
        canOpen: (address) => parseRelatedThreadAddress(address) !== undefined,
        title: (address) => {
          const known = store.getKnownSummary(address);
          if (known) return known.title;
          const parsed = parseRelatedThreadAddress(address);
          if (!parsed) return t("header.button.label");
          return parsed.kind === "sidechat" ? t("kind.sidechat") : t("kind.subagent");
        },
      }),
    "ui-codexhost: related-threads right-sidebar tab type",
  );

  const viewerInject: RelatedThreadViewerInjected = { store };
  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab",
            key: RELATED_THREAD_TAB_ID,
            locale: RELATED_THREADS_LOCALE_NS,
            children: {
              "conversation.chat.readonly": { kind: "single", scope: "session" },
            },
            inject: (): RelatedThreadViewerInjected => viewerInject,
          },
          RelatedThreadViewer,
        ),
      ),
    "ui-codexhost: related-threads right-sidebar tab body",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab.title",
            key: RELATED_THREAD_TAB_ID,
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): RelatedThreadViewerInjected => viewerInject,
          },
          RelatedThreadTabTitle,
        ),
      ),
    "ui-codexhost: related-threads right-sidebar tab title",
  );

  const headerInject: RelatedThreadsHeaderActionInjected = {
    store,
    openRelatedAside: openAside,
  };
  ctx.effect(
    () =>
      ctx.slots.inject("conversation.session.header.actions", () =>
        ctx.slots.register(
          {
            name: "conversation.session.header.actions",
            id: "codexhost.related-threads-catalog",
            order: -25,
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): RelatedThreadsHeaderActionInjected => headerInject,
          },
          RelatedThreadsHeaderAction,
        ),
      ),
    "ui-codexhost: related-threads header action",
  );

  const collabInject: CollabToolRowInjected = {
    store,
    openRelatedAside: openAside,
  };
  ctx.effect(
    () =>
      ctx.slots.inject("tool.call.toolview", () =>
        ctx.slots.register(
          {
            name: "tool.call.toolview",
            key: "subagent_collab",
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): CollabToolRowInjected => collabInject,
          },
          CollabToolRow,
        ),
      ),
    "ui-codexhost: collabAgentToolCall inline card",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("shell.overlay", () =>
        ctx.slots.register(
          {
            name: "shell.overlay",
            id: "codexhost.related-threads-notice",
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): RelatedThreadViewerInjected => viewerInject,
          },
          RelatedThreadNoticeToast,
        ),
      ),
    "ui-codexhost: related-threads unavailable notice toast",
  );

  return { store, openAside, showUnavailableNotice, openWhenParentReady };
}
