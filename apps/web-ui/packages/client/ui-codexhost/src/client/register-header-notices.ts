/** Registers conversation header notice banners (Needs you, relay migration, connection, session opening). */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { HostConnectionStatus } from "./HostConnectionStatus.tsx";
import { MobileNeedsYouBar } from "./MobileNeedsYouBar.tsx";
import { RelayMigrationBanner } from "./RelayMigrationBanner.tsx";
import { SessionOpeningNotice } from "./SessionOpeningNotice.tsx";

export function registerConversationHeaderNotices(
  ctx: ClientContext,
  locale: "codexhostImport",
): void {
  ctx.slots.inject("conversation.header.notice", () =>
    ctx.slots.register(
      {
        name: "conversation.header.notice",
        id: "codexhost.mobile-needs-you",
        order: 5,
        locale,
        inject: () => ({
          openSession: (sessionId: SessionId) => {
            ctx.uiWorkspace.openSession(sessionId);
          },
        }),
      },
      MobileNeedsYouBar,
    ),
  );
  ctx.slots.inject("conversation.header.notice", () =>
    ctx.slots.register(
      {
        name: "conversation.header.notice",
        id: "codexhost.relay-migration-banner",
        locale,
      },
      RelayMigrationBanner,
    ),
  );
  ctx.slots.inject("conversation.header.notice", () =>
    ctx.slots.register(
      {
        name: "conversation.header.notice",
        id: "codexhost.connection",
        locale,
        inject: () => ({
          list: ctx.sessions.list,
          connection: ctx.get("connection") as ConnectionHandle,
          retryHistory: (id: SessionId) => ctx.sessions.retryHistory(id),
        }),
      },
      HostConnectionStatus,
    ),
  );
  ctx.slots.inject("conversation.header.notice", () =>
    ctx.slots.register(
      {
        name: "conversation.header.notice",
        id: "codexhost.session-opening",
        locale,
        inject: () => ({ navigation: ctx.uiWorkspace }),
      },
      SessionOpeningNotice,
    ),
  );
}
