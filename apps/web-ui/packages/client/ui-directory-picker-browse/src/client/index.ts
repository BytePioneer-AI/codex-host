/**
 * Browser half of the browse directory-picker backend: fills ui-workspace's
 * two directory-flow holes with the in-app Select Workspace Directory dialog
 * (figma `Harness` 813-23126 family), driving the node half's
 * `directoryPicker/list`/`directoryPicker/createDirectory` primitives.
 * Mounting this package therefore composes both sides of the browse
 * interaction with one cordis.yml row; no client code branches on a
 * capability kind. The dialog's copy is locale-registered here — the flow
 * package owns its own strings.
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
// Type-only: pulls the SlotMap merge declaring the directory-flow holes.
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type { BrowseFlowInjected } from "./flow.ts";
import { BrowseDirectoryFlow } from "./flow.ts";
import { loaders } from "./locales.ts";

/** Locale namespace owning the browser dialog's copy. */
const LOCALE_NS = "directory-browser";

/** Required services (cordis fiber inject): the slot registry, workspace UI service, and locale. */
export const inject = ["slots", "uiWorkspace", "locale"];

/**
 * Client plugin body: register the dialog's dictionaries and the browse flow
 * into both directory-flow holes through `slots.inject()` because the
 * ui-workspace entries may activate later or replace their declarations.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(
    () => ctx.locale.registerLazy(LOCALE_NS, loaders),
    "directory-picker-browse: dialog dictionaries",
  );

  const injected = (): BrowseFlowInjected => ({
    listDirectory: (path, signal) => ctx.uiWorkspace.listDirectory(path, signal),
    createDirectory: (path, name) => ctx.uiWorkspace.createDirectory(path, name),
    canPickNativeDirectory: () => ctx.uiWorkspace.canPickNativeDirectory?.() ?? false,
    pickNativeDirectory: (options) => ctx.uiWorkspace.pickDirectory(options),
    t: ctx.locale.bind(LOCALE_NS),
  });
  // Both declaration lifetimes must be live before the pair installs; the
  // generator makes the two registrations one transactional effect. The
  // outer/inner nesting order is arbitrary; neither hole has precedence.
  ctx.slots.inject("conversation.hero.workspace.directoryFlow", () =>
    ctx.slots.inject("sidebar.workspaces.directoryFlow", function* () {
      yield ctx.slots.register(
        {
          name: "conversation.hero.workspace.directoryFlow",
          inject: injected,
        },
        BrowseDirectoryFlow,
      );
      yield ctx.slots.register(
        {
          name: "sidebar.workspaces.directoryFlow",
          inject: injected,
        },
        BrowseDirectoryFlow,
      );
    }),
  );
}
