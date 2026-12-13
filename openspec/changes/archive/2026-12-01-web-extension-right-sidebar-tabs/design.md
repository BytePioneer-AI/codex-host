# Design: Web Extension Right Sidebar Tabs (`api.rightSidebar`)

## Architecture Overview

1. **Contract Layer (`packages/shared-contracts/src/web-native-extensions.ts`)**
   - Adds optional `rightSidebar?: WebExtensionRightSidebarApi` on `WebExtensionApi`.
   - Defines `WebExtensionLocalizedText`, `WebExtensionRightSidebarTab`, `WebExtensionRightSidebarTabContext`, `WebExtensionRightSidebarTabRender`, `WebExtensionRightSidebarOpenOptions`, and `WebExtensionRightSidebarApi`.
   - Remains 100% browser-safe with zero workspace dependencies.

2. **Right Sidebar Seam (`apps/web-ui/packages/client/ui-sidebar-right`)**
   - Declares `sidebar.right.strip.action` (`kind: "list"`, `scope: "session"`) in `contract/slots.ts`, registered as a child slot of `rightbar.session` in `index.ts`, and rendered inside `PanelChrome` in `shell/SidebarRight.tsx` right before the fullscreen and collapse controls.
   - Adds `closeTabsOfKind(kind: string): void` on `SidebarRightController` (`service.ts`) so unregistering a dynamic tab type cleanly closes its open tabs across all adopted sessions via existing `closeIn` semantics (collapsing the sidebar automatically if it was the sole docked tab).
   - Preserves built-in `TabSlot` fallback (`tab.unavailable`) for persisted tabs whose extension is no longer installed on a subsequent page load, and automatically hydrates persisted tabs once an enabled extension registers its tab after boot.

3. **Extension Host Bridge (`apps/web-ui/packages/client/ui-codexhost/src/client/native-extensions/`)**
   - New cohesive module `right-sidebar.tsx` + `right-sidebar.module.css` managed alongside `ExtensionContributionRegistry` and reclaimed on `api.reclaim()`.
   - **Namespace Isolation**: Every registered tab maps to `kind = id = cx-ext-right-tab:${extensionId}:${tabId}`. Because `hostExtensionIdSchema` excludes `:`, `(extensionId, tabId)` mapping is injective and cannot collide with built-in kinds (`files`, `terminal`, `browser`, `plan`, `guide`, `subagent`) or other extensions.
   - **Icon Validation**: Validates `icon` synchronously in `registerTab`:
     - Allows same-origin asset URLs strictly under this activation's `hostExtensionAssetBaseUrl({ id, activationId, digest })` (resolved against `document.baseURI` when hierarchical, without `..` path traversal or query/hash bypass).
     - Allows restricted `data:image/(png|jpeg|webp|svg+xml)` URLs within a size limit (256 KiB).
     - Rejects `javascript:`, external `http(s):`, other extensions' asset paths, `blob:`, `file:`, and other `data:` MIME types.
     - Always renders via `<img>` so SVG icons cannot execute script. Falls back to the host default extension glyph when omitted.
   - **Registration & Ordering**:
     - Registers `sidebar.right.pane.tab` (body) and `sidebar.right.pane.tab.title` (chip title) before `sidebarRightTabs.register(...)` so any waiting persisted tab hydrates immediately.
     - Guide entries use `order >= 100` (after built-in `files=10`, `terminal=20`, `browser=30`) when `showInGuide !== false`.
     - Registers `sidebar.right.strip.action` entry when `pinInStrip === true`, matching `.iconButton` sizing, tooltip, active indicator, and live locale updates.
   - **Tab Context & Isolation**:
     - Extracts `readSessionSnapshotById(ctx, sessionId)` in `api.ts` so `context.session` always reads the tab's owning session (`cwd`, `workspaceId`, `title`, `isBlank`, `isRemote`, `running`) rather than assuming the foreground main-view session, and supports `context.onSessionChange(...)`.
     - Provides `signal`, `tabId`, `sessionId`, `session`, `onSessionChange`, `params`, `onParamsChange`, `setTitle`, and `close`.
     - Tab container carries `data-cx-web-ext-right-tab`, `--cx-page-*` CSS theme tokens, live `lang`, and live `colorScheme`.
     - Synchronous and asynchronous `render` errors are caught, logged with extension/tab identity, and rendered as a benign localized error notice inside the tab body without affecting other tabs.
   - **Teardown & Hot-Reload**:
     - Disposal aborts all mount `AbortController`s, invokes plugin disposers safely, closes open tabs via `closeTabsOfKind(kind)`, removes title overrides, and unregisters strip actions, tab type, and tab body/title slots.
