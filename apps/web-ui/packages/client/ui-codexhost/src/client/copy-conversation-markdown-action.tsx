/** Sidebar context-menu entry to copy a full conversation transcript as Markdown. */
import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCopyOutlineRegular,
  MenuItemButton,
  Toast,
  writeClipboard,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import { threadMarkdownApi } from "./api.ts";

const LOCALE_NS = "codexhostImport" as const;

export type CopyMarkdownOutcome = "copied" | "empty" | "failed";

interface CopyMarkdownNotice {
  readonly seq: number;
  readonly outcome: CopyMarkdownOutcome;
}

interface CopyMarkdownActionInjected {
  readonly copyAsMarkdown: (sessionId: SessionId) => void;
}

interface CopyMarkdownToastInjected {
  readonly hooks: {
    readonly notice: HostObservable<CopyMarkdownNotice | null>;
  };
  readonly dismiss: () => void;
}

type CopyMarkdownMenuItemProps = PropsRuntime<"sidebar.workspaces.session.menu.item"> &
  InjectFace<CopyMarkdownActionInjected> &
  PropsLocale<typeof LOCALE_NS>;

type CopyMarkdownToastProps = PropsRuntime<"shell.overlay"> &
  InjectFace<CopyMarkdownToastInjected> &
  PropsLocale<typeof LOCALE_NS>;

/** Shared eligibility rule: every persisted Thread (including archived/remote), never blank drafts. */
export function canCopySessionMarkdown(session: { readonly blank?: boolean } | undefined): boolean {
  return session !== undefined && session.blank !== true;
}

/**
 * Copy asynchronously loaded Markdown text while preserving Safari / WKWebView user-gesture
 * activation via Promise-backed `ClipboardItem`, falling back cleanly to `writeClipboard`.
 */
export async function copyConversationMarkdownToClipboard(
  loadMarkdown: () => Promise<string | null>,
  fallbackWrite: (text: string) => Promise<boolean> = writeClipboard,
): Promise<CopyMarkdownOutcome> {
  let state: "ready" | "empty" | "load-failed" = "ready";
  let loaded: string | null = null;
  const resolved = loadMarkdown().then(
    (text) => {
      if (text === null || text.trim() === "") {
        state = "empty";
        return null;
      }
      loaded = text;
      return text;
    },
    () => {
      state = "load-failed";
      return null;
    },
  );

  if (
    typeof ClipboardItem !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  ) {
    try {
      const blobPromise = resolved.then((text) => {
        if (text === null) throw new Error("No Markdown content to copy");
        return new Blob([text], { type: "text/plain" });
      });
      // Prevent an unhandled rejection if clipboard.write() rejects before consuming the Blob promise.
      void blobPromise.catch(() => undefined);
      const item = new ClipboardItem({ "text/plain": blobPromise });
      await navigator.clipboard.write([item]);
      return "copied";
    } catch {
      await resolved;
      if (state === "empty") return "empty";
      if (state === "load-failed" || loaded === null) return "failed";
      return (await fallbackWrite(loaded)) ? "copied" : "failed";
    }
  }

  const text = await resolved;
  if (state === "empty") return "empty";
  if (state === "load-failed" || text === null) return "failed";
  return (await fallbackWrite(text)) ? "copied" : "failed";
}

function CopyConversationMarkdownMenuItem({
  sessionId,
  useMenuOpenState,
  useSessions,
  copyAsMarkdown,
  t,
}: CopyMarkdownMenuItemProps) {
  const [, setMenuOpen] = useMenuOpenState();
  const available = useSessions((snapshot) => canCopySessionMarkdown(snapshot.byId[sessionId]));
  if (!available) return null;
  return (
    <MenuItemButton
      icon={<IconCopyOutlineRegular />}
      onSelect={() => {
        setMenuOpen(false);
        copyAsMarkdown(sessionId);
      }}
    >
      {t("session.copyAsMarkdown")}
    </MenuItemButton>
  );
}

function CopyConversationMarkdownToast({ useNotice, dismiss, t }: CopyMarkdownToastProps) {
  const notice = useNotice((value) => value);
  if (notice === null) return null;
  const text =
    notice.outcome === "copied"
      ? t("session.copyAsMarkdownCopied")
      : notice.outcome === "empty"
        ? t("session.copyAsMarkdownEmpty")
        : t("session.copyAsMarkdownFailed");
  return (
    <Toast
      key={notice.seq}
      text={text}
      {...(notice.outcome === "copied" ? { tone: "success" as const } : {})}
      onDone={dismiss}
    />
  );
}

export function registerCopyConversationMarkdownAction(ctx: Context): void {
  const noticeStore = createSnapshotStore<CopyMarkdownNotice | null>(null);
  let seq = 0;

  const copyAsMarkdown = (sessionId: SessionId): void => {
    void copyConversationMarkdownToClipboard(async () => {
      const result = await threadMarkdownApi.read(sessionId);
      return result.markdown;
    }).then((outcome) => {
      seq += 1;
      noticeStore.set({ seq, outcome });
    });
  };

  ctx.slots.inject("sidebar.workspaces.session.menu.item", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "codexhost.copy-conversation-markdown",
        order: 352,
        locale: LOCALE_NS,
        inject: (): CopyMarkdownActionInjected => ({ copyAsMarkdown }),
      },
      CopyConversationMarkdownMenuItem,
    ),
  );

  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.copy-conversation-markdown-toast",
        order: 520,
        locale: LOCALE_NS,
        inject: (): CopyMarkdownToastInjected => ({
          hooks: { notice: noticeStore },
          dismiss: () => noticeStore.set(null),
        }),
      },
      CopyConversationMarkdownToast,
    ),
  );
}
