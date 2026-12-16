/** Minimal reactive locale & colorScheme bridge for Host settings and extensions. */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-theme/client";
import type { HostExtensionPageColorScheme } from "@codexhost/shared-contracts";
import type { HostSettingsSource } from "../host-settings-loader.ts";

export interface SurfaceAppearance {
  readonly locale: HostSettingsSource<string>;
  readonly colorScheme: HostSettingsSource<HostExtensionPageColorScheme>;
}

export function webExtensionAppearance(ctx: ClientContext): SurfaceAppearance {
  return {
    locale: {
      get: () => ctx.locale.getLocale().active,
      subscribe: (listener) => ctx.locale.subscribe(listener),
    },
    colorScheme: {
      get: () => ctx.theme.getTheme().active.colorScheme,
      subscribe: (listener) => ctx.on("theme/change", listener),
    },
  };
}
