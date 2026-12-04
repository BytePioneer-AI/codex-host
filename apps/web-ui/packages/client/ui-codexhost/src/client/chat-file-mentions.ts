/** Inline-code file mentions in assistant replies: clickable paths that open the Sidebar preview. */
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TurnTailOwnerProps } from "@deepseek-ai/dsh-client-ui-chat/client";
import type { MarkdownFileMentions } from "@deepseek-ai/dsh-client-ui-primitives/client";
import { isAbsoluteWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";

/**
 * Whether an inline-code token names a file path this product can open.
 * Conservative by design: the token must carry a path separator and name a
 * file through its final segment, so ordinary labels (`text/plain`,
 * `GET/HEAD`, `origin/main`), command tokens (`/compact`) and glob patterns
 * stay inert code, while real local paths — including ones with spaces —
 * are recognized. UNC and double-slash network paths (`\\host\share`,
 * `//host/share`) are rejected here so a click can never reach the Host
 * filesystem and trigger outbound SMB/NTLM probing. Existence is not checked
 * here — the open goes through the Session's file interface, which reports
 * missing files.
 * @param value - the authored token, exactly as written.
 */
export function inlineCodeFilePathToken(value: string): boolean {
  if (value === "") return false;
  // Control characters make the token unopenable and are never a path.
  if (/[\u0000-\u001f\u007f]/u.test(value)) return false;
  // Globs and wildcards are patterns, not files to open.
  if (/[*?]/u.test(value)) return false;
  // Flag-like tokens are commands, not paths.
  if (/^[-~]/u.test(value)) return false;
  // A scheme other than a Windows drive (e.g. `https://`, `dsh-resource://`) is not a path.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(value)) return false;
  if (/^[@#]/u.test(value)) return false;
  // UNC and double-slash network paths must not reach the Host fs:
  // on Windows a UNC resolution triggers outbound SMB/NTLM probing.
  if (/^[\\/]{2}/u.test(value)) return false;
  if (!/[\\/]/u.test(value)) return false;
  // The final segment must name a file (carry an extension), so slash
  // combinations like `text/plain`, `GET/HEAD`, `origin/main`, `true/false`
  // and bare command words like `/compact` stay inert code.
  const name =
    value
      .replace(/[\\/]+$/u, "")
      .split(/[\\/]/u)
      .pop() ?? "";
  if (name === "" || !/\./u.test(name)) return false;
  return true;
}

/**
 * Resolve inline-code tokens in a closed Turn's prose to Sidebar file previews.
 * Relative paths need the Session's workspace root; absolute paths (including
 * Windows drives, as Claude Code emits them) open regardless of cwd.
 * @param ctx - client context carrying the Session list.
 */
export function registerChatFileMentions(ctx: Context): void {
  const forClosing = (
    owner: TurnTailOwnerProps,
    sessionId: SessionId,
  ): MarkdownFileMentions | undefined => {
    const cwd = ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd;
    return {
      resolve: (value) => {
        const opens = isAbsoluteWorkspacePath(value) || (cwd !== undefined && cwd !== "");
        if (!opens || !inlineCodeFilePathToken(value)) return undefined;
        return { open: () => owner.openFile(value), label: value, title: value };
      },
    };
  };
  ctx.provide("chatFileMentions", { forClosing });
}
