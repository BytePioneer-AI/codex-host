import type { HarnessPluginDescriptor } from "@codexhost/shared-contracts";
import type { RendererSettingsLocale } from "./localization.js";
import { spanishPluginText } from "./spanish-plugin-text.js";

export function pluginText(
  value: HarnessPluginDescriptor["notice"],
  locale: RendererSettingsLocale,
): string | undefined {
  if (!value) return undefined;
  if (locale === "es") return spanishPluginText(value.en);
  return value[locale] ?? value.en;
}

export function harnessHasInstallCommands(plugin?: HarnessPluginDescriptor): boolean {
  return (plugin?.installation?.commands.length ?? 0) > 0;
}

export function harnessInstallationGuide(
  plugin: HarnessPluginDescriptor | undefined,
  locale: RendererSettingsLocale,
) {
  const guide = plugin?.installation;
  return {
    url: plugin?.links?.installation ?? plugin?.links?.documentation ?? plugin?.links?.website,
    commands: guide?.commands ?? [],
    downloads: guide?.downloads ?? [],
    before: pluginText(guide?.before, locale),
    after: pluginText(guide?.after, locale),
  };
}
