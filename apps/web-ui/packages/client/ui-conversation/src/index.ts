/** Host registration for browser conversation preferences. */
import type {} from "@deepseek-ai/dsh-settings";

import type { Volatile, Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import {
  BUSY_ENTER_FIELD,
  ConversationSettingsFields,
  PASTE_MARKDOWN_FIELD,
  type BusyEnterBehavior,
  type PasteMarkdownMode,
} from "./submission-settings.ts";

export {
  BUSY_ENTER_BEHAVIORS,
  BUSY_ENTER_FIELD,
  CONVERSATION_SETTINGS_NAMESPACE,
  DEFAULT_BUSY_ENTER_BEHAVIOR,
  DEFAULT_PASTE_MARKDOWN_MODE,
  PASTE_MARKDOWN_FIELD,
  PASTE_MARKDOWN_MODES,
  type PasteMarkdownMode,
  type BusyEnterBehavior,
  type ConversationSettings,
} from "./submission-settings.ts";

/** Runtime preferences projected to the browser. */
export interface Config {
  /** Enter key behavior while a turn is running. */
  busyEnter: Volatile<BusyEnterBehavior>;
  pasteMarkdownMode: Volatile<PasteMarkdownMode>;
}

/** Live preferences projected to the browser. */
export const Config = z.object({
  [BUSY_ENTER_FIELD]: ConversationSettingsFields[BUSY_ENTER_FIELD].volatile(),
  [PASTE_MARKDOWN_FIELD]: ConversationSettingsFields[PASTE_MARKDOWN_FIELD].volatile(),
});

/** Host preferences are consumed through the configuration form projection.
 * @param ctx Plugin context used for optional settings presentation.
 */
export function apply(ctx: Context): void {
  ctx.inject(["settings"], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
  });
}
