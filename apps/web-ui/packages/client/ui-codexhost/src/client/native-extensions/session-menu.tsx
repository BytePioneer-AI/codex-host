/**
 * Host bridge for `api.sessionMenu.registerTrigger`.
 *
 * A registered trigger mounts into the existing title-adjacent header actions
 * list slot and opens a menu whose rows are the host's existing
 * `sidebar.workspaces.session.menu.item` entries for the header's session, so
 * extensions reuse the shipped session actions instead of coupling to the
 * sidebar row or the internal slot machinery. With no trigger registered the
 * header is unchanged.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { IconEllipsisOutlineRegular, Menu } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsRenderSlots, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { HostObservable, SlotHookFactory } from "@deepseek-ai/dsh-client-ui-slots";
import type { ShortcutCatalogEntry } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { MenuOpenState, UseMenuOpenState } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {
  WebExtensionDispose,
  WebExtensionSessionMenuTrigger,
} from "@codexhost/shared-contracts";
import {
  EXTENSION_CONTRIBUTION_ORDER,
  resolveContributionTitle,
  runDisposerSafely,
} from "./contributions.ts";
import { useHostLocale } from "./right-sidebar.tsx";
import css from "./session-menu.module.css";

type SessionMenuTriggerProps = PropsRuntime<"conversation.session.header.actions"> &
  PropsRenderSlots<"sidebar.workspaces.session.menu.item">;

/**
 * Binds the trigger occurrence's menu-open state pair (passed as hookContext)
 * into the entries' `useMenuOpenState` hook, mirroring the sidebar row's
 * declaration of the same slot face.
 */
const menuOpenStateFactory: SlotHookFactory<
  "sidebar.workspaces.session.menu.item",
  UseMenuOpenState
> = (_standard, state) => () => state;

interface RegisteredTriggerRecord {
  dispose: () => void;
}

function validateTrigger(trigger: WebExtensionSessionMenuTrigger): {
  id: string;
  title: WebExtensionSessionMenuTrigger["title"];
  render: WebExtensionSessionMenuTrigger["render"];
} {
  if (!trigger || typeof trigger !== "object") {
    throw new Error("Web extension sessionMenu trigger must be an object");
  }
  const id = typeof trigger.id === "string" ? trigger.id.trim() : "";
  if (id.length === 0 || id.length > 128 || /\s/u.test(id)) {
    throw new Error(
      "Web extension sessionMenu trigger requires a non-empty string id without whitespace",
    );
  }
  const title: unknown = trigger.title;
  const nonEmpty = (value: unknown): boolean =>
    typeof value === "string" && value.trim().length > 0;
  const validTitle =
    nonEmpty(title) ||
    (typeof title === "object" &&
      title !== null &&
      nonEmpty((title as { en?: unknown }).en) &&
      nonEmpty((title as { "zh-CN"?: unknown })["zh-CN"]));
  if (!validTitle) {
    throw new Error(`Web extension sessionMenu trigger "${id}" requires a valid title`);
  }
  if (trigger.render !== undefined && typeof trigger.render !== "function") {
    throw new Error(`Web extension sessionMenu trigger "${id}" render must be a function`);
  }
  return { id, title: trigger.title, render: trigger.render };
}

/** Manages all session-menu triggers owned by one extension activation generation. */
export class ExtensionSessionMenuRegistry {
  private readonly triggers = new Map<string, RegisteredTriggerRecord>();
  private readonly activeControllers = new Set<AbortController>();
  private disposed = false;

  constructor(
    private readonly ctx: ClientContext,
    private readonly extensionId: string,
    private readonly extensionSignal: AbortSignal,
  ) {}

  registerTrigger(trigger: WebExtensionSessionMenuTrigger): () => void {
    this.guard();
    const spec = validateTrigger(trigger);

    const slots = this.ctx.get("slots");
    if (slots === undefined) {
      throw new Error("Slot registry is unavailable");
    }

    // Re-registering the same trigger id within the same extension replaces it.
    this.triggers.get(spec.id)?.dispose();

    const { ctx, extensionId, extensionSignal, activeControllers } = this;
    const render = spec.render;

    const TriggerComponent = ({
      sessionId,
      useSessions,
      renderSlot,
    }: SessionMenuTriggerProps): ReactNode => {
      // Re-resolve the localized trigger label when the host language switches.
      useHostLocale(ctx);
      const [menuOpen, setMenuOpen] = useState(false);
      const menuOpenState = useMemo((): MenuOpenState => [menuOpen, setMenuOpen], [menuOpen]);
      const summary = useSessions((state) => state.byId[sessionId]);
      const contentRef = useRef<HTMLSpanElement | null>(null);

      useEffect(() => {
        const container = contentRef.current;
        if (render === undefined || container === null || extensionSignal.aborted) return;
        const controller = new AbortController();
        activeControllers.add(controller);
        let cleaned = false;
        let disposeFn: WebExtensionDispose | undefined;
        const onExtensionAbort = (): void => {
          teardown();
        };
        const teardown = (): void => {
          if (cleaned) return;
          cleaned = true;
          activeControllers.delete(controller);
          extensionSignal.removeEventListener("abort", onExtensionAbort);
          if (!controller.signal.aborted) controller.abort();
          const currentDispose = disposeFn;
          disposeFn = undefined;
          runDisposerSafely(extensionId, spec.id, currentDispose);
          container.replaceChildren();
        };
        extensionSignal.addEventListener("abort", onExtensionAbort, { once: true });
        container.replaceChildren();
        try {
          const result = render(container, { signal: controller.signal, sessionId });
          if (
            result !== undefined &&
            result !== null &&
            typeof (result as PromiseLike<unknown>).then === "function"
          ) {
            void Promise.resolve(result).then(
              (resolved) => {
                if (cleaned || controller.signal.aborted || extensionSignal.aborted) {
                  runDisposerSafely(
                    extensionId,
                    spec.id,
                    typeof resolved === "function" ? resolved : undefined,
                  );
                  container.replaceChildren();
                  return;
                }
                if (typeof resolved === "function") {
                  disposeFn = resolved;
                }
              },
              (error: unknown) => {
                console.error(
                  `[web-native-extensions] sessionMenu trigger render failed (${extensionId}/${spec.id})`,
                  error,
                );
              },
            );
          } else if (typeof result === "function") {
            disposeFn = result;
          }
        } catch (error) {
          console.error(
            `[web-native-extensions] sessionMenu trigger render failed (${extensionId}/${spec.id})`,
            error,
          );
        }
        return teardown;
      }, [sessionId]);

      // Blank drafts have no session menu in the sidebar either; stay hidden here.
      if (summary?.blank === true) return null;

      const label = resolveContributionTitle(ctx, spec.title);
      return (
        <Menu
          open={menuOpen}
          onClose={() => {
            setMenuOpen(false);
          }}
          portal
          autoFocus
          anchor={
            <button
              type="button"
              className={css.trigger}
              aria-label={label}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-cx-web-ext-session-menu={`${extensionId}:${spec.id}`}
              onClick={() => {
                setMenuOpen((value) => !value);
              }}
            >
              {render === undefined ? (
                <IconEllipsisOutlineRegular size={20} />
              ) : (
                <span ref={contentRef} className={css.triggerContent} />
              )}
            </button>
          }
        >
          {renderSlot(
            "sidebar.workspaces.session.menu.item",
            {
              sessionId,
              displayTitle: summary?.displayTitle ?? "",
            },
            { hookContext: menuOpenState },
          )}
        </Menu>
      );
    };

    const shortcuts = ctx.get("shortcuts" as never) as
      { readonly catalog?: HostObservable<readonly ShortcutCatalogEntry[]> } | undefined;
    if (shortcuts?.catalog === undefined) {
      throw new Error("Shortcuts service is unavailable");
    }
    const shortcutCatalog = shortcuts.catalog;

    const slotId = `cx-ext-session-menu:${extensionId}:${spec.id}`;
    const releaseInjection = slots.inject("conversation.session.header.actions", () =>
      slots.register(
        {
          name: "conversation.session.header.actions",
          id: slotId,
          order: EXTENSION_CONTRIBUTION_ORDER,
          children: {
            "sidebar.workspaces.session.menu.item": {
              kind: "list",
              scope: "root",
              inject: {
                hooks: { menuOpenState: menuOpenStateFactory, shortcuts: shortcutCatalog },
              },
            },
          },
        },
        TriggerComponent,
      ),
    );

    let released = false;
    const record: RegisteredTriggerRecord = {
      dispose: () => {
        if (released) return;
        released = true;
        if (this.triggers.get(spec.id) === record) {
          this.triggers.delete(spec.id);
        }
        try {
          releaseInjection();
        } catch (error) {
          console.error(
            `[web-native-extensions] failed to unregister sessionMenu trigger (${extensionId}/${spec.id})`,
            error,
          );
        }
      },
    };
    this.triggers.set(spec.id, record);
    return record.dispose;
  }

  abortAll(): void {
    for (const controller of [...this.activeControllers]) {
      if (!controller.signal.aborted) controller.abort();
    }
    this.activeControllers.clear();
  }

  disposeAll(): void {
    this.disposed = true;
    this.abortAll();
    for (const record of [...this.triggers.values()]) record.dispose();
    this.triggers.clear();
  }

  private guard(): void {
    if (this.disposed) throw new Error("Web extension is unloading");
    this.extensionSignal.throwIfAborted();
  }
}
