/**
 * Unified ESM roster of all built-in CodexHost Web UI plugins.
 *
 * - Tier 0 (`eager`): compiled statically into Vite's unified ESM module graph
 *   with whole-program tree-shaking, shared chunk deduplication, and static CSS
 *   extraction. Activates before first paint (`mountClient`).
 * - Tier 2 (`deferredChrome` & `deferredSidebarTabs`): code-split via dynamic
 *   `import()` so unopened secondary chrome, settings shell, shortcuts modal,
 *   directory picker, and right-sidebar tabs add zero bytes to the initial
 *   first-paint bundle.
 * - `@deepseek-ai/dsh-client-modules` is lazily imported only when external
 *   third-party DSH plugins are present.
 * - `@deepseek-ai/dsh-client-hmr` is excluded from production builds entirely.
 */
import type { BuiltinPluginRoster } from "@deepseek-ai/dsh-client-web";

// Tier-0 eager built-in plugins (resolved to src/client/index.ts by Vite alias).
import * as clientConnection from "@deepseek-ai/dsh-client-connection/client";
import * as typertRegistry from "@deepseek-ai/dsh-typert-registry/client";
import * as apiGateway from "@deepseek-ai/dsh-api-gateway/client";
import * as apiRemotes from "@deepseek-ai/dsh-api-remotes/client";
import * as clientFileUpload from "@deepseek-ai/dsh-client-file-upload/client";
import * as apiSessionController from "@deepseek-ai/dsh-api-session-controller/client";
import * as apiWorkspaceController from "@deepseek-ai/dsh-api-workspace-controller/client";
import * as uiRenderer from "@deepseek-ai/dsh-client-ui-renderer/client";
import * as uiSettings from "@deepseek-ai/dsh-client-ui-settings/client";
import * as clientLocale from "@deepseek-ai/dsh-client-locale/client";
import * as uiTheme from "@deepseek-ai/dsh-client-ui-theme/client";
import * as clientShortcuts from "@deepseek-ai/dsh-client-shortcuts/client";
import * as uiLayout from "@deepseek-ai/dsh-client-ui-layout/client";
import * as uiSession from "@deepseek-ai/dsh-client-ui-session/client";
import * as clientResources from "@deepseek-ai/dsh-client-resources/client";
import * as uiSidebar from "@deepseek-ai/dsh-client-ui-sidebar/client";
import * as uiSidebarRightProxy from "./sidebar-right-proxy.ts";
import * as uiWorkspace from "@deepseek-ai/dsh-client-ui-workspace/client";
import * as uiBrandOfficial from "@deepseek-ai/dsh-client-ui-brand-official/client";
import * as uiConversation from "@deepseek-ai/dsh-client-ui-conversation/client";
import * as uiChat from "@deepseek-ai/dsh-client-ui-chat/client";
import * as uiTool from "@deepseek-ai/dsh-client-ui-tool/client";
import * as uiInputTrigger from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import * as uiCommands from "@deepseek-ai/dsh-client-ui-commands/client";
import * as uiModelSelection from "@deepseek-ai/dsh-client-ui-model-selection/client";
import * as uiPermissionPresets from "@deepseek-ai/dsh-client-ui-permission-presets/client";
import * as uiApproval from "@deepseek-ai/dsh-client-ui-approval/client";
import * as uiAttachment from "@deepseek-ai/dsh-client-ui-attachment/client";
import * as uiUserQuestions from "@deepseek-ai/dsh-client-ui-user-questions/client";
import * as uiCodexhost from "@deepseek-ai/dsh-client-ui-codexhost/client";

export const BUILTIN_PLUGINS: BuiltinPluginRoster = {
  eager: [
    { id: "@deepseek-ai/dsh-client-connection", module: clientConnection },
    { id: "@deepseek-ai/dsh-typert-registry", module: typertRegistry },
    { id: "@deepseek-ai/dsh-api-gateway", module: apiGateway },
    { id: "@deepseek-ai/dsh-api-remotes", module: apiRemotes },
    { id: "@deepseek-ai/dsh-client-file-upload", module: clientFileUpload },
    { id: "@deepseek-ai/dsh-api-session-controller", module: apiSessionController },
    { id: "@deepseek-ai/dsh-api-workspace-controller", module: apiWorkspaceController },
    { id: "@deepseek-ai/dsh-client-ui-renderer", module: uiRenderer },
    { id: "@deepseek-ai/dsh-client-ui-settings", module: uiSettings },
    { id: "@deepseek-ai/dsh-client-locale", module: clientLocale },
    { id: "@deepseek-ai/dsh-client-ui-theme", module: uiTheme },
    { id: "@deepseek-ai/dsh-client-shortcuts", module: clientShortcuts },
    { id: "@deepseek-ai/dsh-client-ui-layout", module: uiLayout },
    { id: "@deepseek-ai/dsh-client-ui-session", module: uiSession },
    { id: "@deepseek-ai/dsh-client-resources", module: clientResources },
    { id: "@deepseek-ai/dsh-client-ui-sidebar", module: uiSidebar },
    { id: "@deepseek-ai/dsh-client-ui-sidebar-right", module: uiSidebarRightProxy },
    { id: "@deepseek-ai/dsh-client-ui-workspace", module: uiWorkspace },
    { id: "@deepseek-ai/dsh-client-ui-brand-official", module: uiBrandOfficial },
    { id: "@deepseek-ai/dsh-client-ui-conversation", module: uiConversation },
    { id: "@deepseek-ai/dsh-client-ui-chat", module: uiChat },
    { id: "@deepseek-ai/dsh-client-ui-tool", module: uiTool },
    { id: "@deepseek-ai/dsh-client-ui-input-trigger", module: uiInputTrigger },
    { id: "@deepseek-ai/dsh-client-ui-commands", module: uiCommands },
    { id: "@deepseek-ai/dsh-client-ui-model-selection", module: uiModelSelection },
    { id: "@deepseek-ai/dsh-client-ui-permission-presets", module: uiPermissionPresets },
    { id: "@deepseek-ai/dsh-client-ui-approval", module: uiApproval },
    { id: "@deepseek-ai/dsh-client-ui-attachment", module: uiAttachment },
    { id: "@deepseek-ai/dsh-client-ui-user-questions", module: uiUserQuestions },
    { id: "@deepseek-ai/dsh-client-ui-codexhost", module: uiCodexhost },
  ],
  deferredChrome: [
    {
      id: "@deepseek-ai/dsh-client-ui-sidebar-right-hydrate",
      load: async () => uiSidebarRightProxy.sidebarRightHydratePlugin,
    },
    {
      id: "@deepseek-ai/dsh-client-ui-settings-general",
      load: () => import("@deepseek-ai/dsh-client-ui-settings-general/client"),
    },
    {
      id: "@deepseek-ai/dsh-client-ui-shortcuts",
      load: () => import("@deepseek-ai/dsh-client-ui-shortcuts/client"),
    },
    {
      id: "@deepseek-ai/dsh-client-ui-directory-picker-browse",
      load: () => import("@deepseek-ai/dsh-client-ui-directory-picker-browse/client"),
    },
    {
      id: "@deepseek-ai/dsh-client-ui-subagent",
      load: () => import("@deepseek-ai/dsh-client-ui-subagent/client"),
    },
    {
      id: "@deepseek-ai/dsh-client-ui-plan",
      load: () => import("@deepseek-ai/dsh-client-ui-plan/client"),
    },
  ],
  deferredSidebarTabs: [
    {
      id: "@deepseek-ai/dsh-api-workspace-files",
      load: () => import("@deepseek-ai/dsh-api-workspace-files/client"),
    },
    {
      id: "@deepseek-ai/dsh-client-ui-sidebar-files",
      load: () => import("@deepseek-ai/dsh-client-ui-sidebar-files/client"),
    },
    {
      id: "@deepseek-ai/dsh-client-ui-sidebar-documentpreview",
      load: () => import("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client"),
    },
    {
      id: "@deepseek-ai/dsh-api-terminal-controller",
      load: () => import("@deepseek-ai/dsh-api-terminal-controller/client"),
    },
    {
      id: "@deepseek-ai/dsh-client-ui-sidebar-terminal",
      load: () => import("@deepseek-ai/dsh-client-ui-sidebar-terminal/client"),
    },
    {
      id: "@deepseek-ai/dsh-client-ui-sidebar-browser",
      load: () => import("@deepseek-ai/dsh-client-ui-sidebar-browser/client"),
    },
  ],
};
