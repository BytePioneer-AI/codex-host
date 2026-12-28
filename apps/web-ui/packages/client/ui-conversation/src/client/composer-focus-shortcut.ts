/** Customizable shortcut that returns keyboard focus to the conversation composer. */
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
// Declaration merge for the `mainView` Session reference source.
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  ShortcutCommand,
  ShortcutCommandId,
  Shortcuts,
} from "@deepseek-ai/dsh-client-shortcuts/client";

/** Stable command id; users bind it in Settings → Keyboard Shortcuts. */
export const COMPOSER_FOCUS_SHORTCUT_ID = "composer.focus" as ShortcutCommandId;

/** Host services and localized copy needed to register the command. */
export interface ComposerFocusShortcutOptions {
  /** Localized command label shown in the shortcut reference and editor. */
  readonly label: () => string;
  /** Localized refusal when neither a Session composer nor the pending draft is mounted. */
  readonly unavailableReason: () => string;
  /** Session controller used to resolve the visible main-view Session. */
  readonly sessions: Pick<ISessions, "list" | "binding">;
  /** Focus the mounted composer of one Session. */
  readonly focus: (sessionId: SessionId) => void;
  /** Whether the new-Session hero draft editor is currently mounted. */
  readonly canFocusPendingDraft?: () => boolean;
  /** Focus the new-Session hero draft editor. */
  readonly focusPendingDraft?: () => void;
}

/**
 * Resolve the Session whose composer a focus command should address.
 *
 * A target inside a rendered Conversation owns that pane's Session (split panes
 * included). Targets elsewhere — sidebars, headers, or native menus — fall back
 * to the main-view Session, which the split controller keeps aligned with the
 * focused pane.
 * @param sessions - Session controller for binding liveness and main-view ownership.
 * @param target - original shortcut input element, or null for menu invocations.
 * @returns a bound Session id, or undefined when no composer can be addressed.
 */
export function resolveComposerFocusSessionId(
  sessions: Pick<ISessions, "list" | "binding">,
  target: Element | null,
): SessionId | undefined {
  const element = target ?? (typeof document === "undefined" ? null : document.activeElement);
  const content = element?.closest<HTMLElement>("[data-conversation-content]");
  const contentSession = content?.dataset.conversationSession;
  if (
    contentSession !== undefined &&
    contentSession !== "" &&
    sessions.binding(contentSession as SessionId) !== undefined
  ) {
    return contentSession as SessionId;
  }
  const pane = element?.closest<HTMLElement>('[data-split-pane="true"][data-split-focused="true"]');
  const paneSession = pane?.dataset.splitSession;
  if (
    paneSession !== undefined &&
    paneSession !== "" &&
    sessions.binding(paneSession as SessionId) !== undefined
  ) {
    return paneSession as SessionId;
  }
  const main = Object.values(sessions.list.getSnapshot().byId).find(
    (row) => (row.retainedBy.mainView ?? 0) > 0,
  );
  return main !== undefined && sessions.binding(main.id) !== undefined ? main.id : undefined;
}

/**
 * Build the composer-focus command; exported for resolver-level tests.
 * @param options - host services, focus callbacks, and localized copy.
 * @returns the unbound-by-default customizable command.
 */
export function createComposerFocusShortcut(
  options: ComposerFocusShortcutOptions,
): ShortcutCommand {
  return {
    id: COMPOSER_FOCUS_SHORTCUT_ID,
    label: options.label,
    aliases: ["focus input", "focus composer", "composer", "input"],
    defaults: {},
    regions: ["page", "editable", "terminal"],
    modals: [],
    resolve: (context) => {
      if (context.modal !== null) return { status: "blocked", reason: "modal" };
      const sessionId = resolveComposerFocusSessionId(options.sessions, context.target);
      if (sessionId !== undefined) {
        return {
          status: "handled",
          run: () => {
            options.focus(sessionId);
          },
        };
      }
      if (options.canFocusPendingDraft?.() === true && options.focusPendingDraft !== undefined) {
        return {
          status: "handled",
          run: () => {
            options.focusPendingDraft?.();
          },
        };
      }
      return { status: "blocked", reason: options.unavailableReason() };
    },
  };
}

/**
 * Register the composer-focus shortcut.
 * @param shortcuts - effective-binding registry for this window.
 * @param options - host services, focus callbacks, and localized copy.
 * @returns disposer removing the binding and catalog entry.
 */
export function installComposerFocusShortcut(
  shortcuts: Pick<Shortcuts, "register">,
  options: ComposerFocusShortcutOptions,
): () => void {
  return shortcuts.register(createComposerFocusShortcut(options));
}
