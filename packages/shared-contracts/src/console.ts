import {
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
} from "./acp-registry.js";
import {
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
} from "./harness-enablement.js";
import { z } from "zod";
import { HARNESS_AUTH_METHOD } from "./harness-auth.js";

/** A validated, visible project announcement; disabled documents become null. */
export const consoleAnnouncementSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  type: z.enum(["info", "warning", "danger"]),
  body: z
    .string()
    .trim()
    .min(1)
    .max(16 * 1024),
});

export type ConsoleAnnouncement = z.infer<typeof consoleAnnouncementSchema>;

/** Opens the local codexhost console in the default browser. Local Host only. */
export const CONSOLE_OPEN_METHOD = "codexhost/console/open";

export const consoleOpenParamsSchema = z.strictObject({});

export const consoleOpenResultSchema = z.strictObject({
  /** The console address. */
  url: z
    .string()
    .max(2048)
    .regex(/^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}\/(?:\?.*)?$/u),
});

export type ConsoleOpenResult = z.infer<typeof consoleOpenResultSchema>;

/**
 * Host methods the local console may call through the Host Runtime's console
 * channel: the settings Codex exposes, never Thread or Turn operations.
 */
export const CONSOLE_HOST_METHODS = Object.freeze([
  "codexhost/console/remote-connections",
  "codexhost/runtime/status",
  "codexhost/remote/ssh-setup",
  "codexhost/harness/plugins/list",
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  "codexhost/harness/display-settings/capabilities",
  "codexhost/harness/display-settings/get",
  "codexhost/harness/display-settings/set",
  "codexhost/harness/inspect",
  "codexhost/harness/installation",
  "codexhost/harness/installation/start",
  "codexhost/harness/installation/status",
  "codexhost/codex/status",
  "codexhost/codex/installation",
  "codexhost/codex/installation/start",
  "codexhost/codex/installation/status",
  "codexhost/codex/reset-credits/consume",
  "codexhost/harness/launch-settings/get",
  "codexhost/harness/launch-settings/set",
  "codexhost/harness/web-ui/open",
  "codexhost/harness/accounts/sources",
  "codexhost/harness/accounts/list",
  "codexhost/harness/accounts/inspect",
  "codexhost/harness/credential-imports",
  HARNESS_AUTH_METHOD,
  "codexhost/harness/session-import/sources",
  "codexhost/harness/session-import/list",
  "codexhost/harness/session-import/import",
  "codexhost/account/list",
  "codexhost/account/refresh",
  "codexhost/account/usage/inspect",
  "codexhost/usage/model-prices/get",
  "codexhost/usage/model-prices/set",
  "codexhost/usage/model-prices/default",
  "codexhost/usage/statistics/get",
  "codexhost/usage/annual-report/get",
  "codexhost/usage/annual-report/prompt/get",
  "codexhost/usage/annual-report/prompt/acknowledge",
  "codexhost/update/check",
  "codexhost/update/releases",
  "codexhost/update/start",
  "codexhost/update/status",
  "codexhost/update/restartWhenIdle",
  "codexhost/update/cancelRestartWhenIdle",
  "codexhost/update/preferences/get",
  "codexhost/update/preferences/set",
  "codexhost/update/recovery/get",
  "codexhost/update/recovery/dismiss",
] as const);

export type ConsoleHostMethod = (typeof CONSOLE_HOST_METHODS)[number];

export function isConsoleHostMethod(method: string): method is ConsoleHostMethod {
  return (CONSOLE_HOST_METHODS as readonly string[]).includes(method);
}
