import type { GroupsLocaleKey } from "../groups/locales.ts";
import groupsDe from "../groups/locales/de.json";
import groupsEn from "../groups/locales/en.json";
import groupsEs from "../groups/locales/es.json";
import groupsFr from "../groups/locales/fr.json";
import groupsJa from "../groups/locales/ja.json";
import groupsKo from "../groups/locales/ko.json";
import groupsPtBR from "../groups/locales/pt-BR.json";
import groupsRu from "../groups/locales/ru.json";
import groupsZh from "../groups/locales/zh.json";
import groupsZhTW from "../groups/locales/zh-TW.json";

type DesktopLocaleId = "zh-TW" | "zh" | "ja" | "ko" | "ru" | "es" | "pt-BR" | "fr" | "de" | "en";

export interface DesktopLocaleBundle<K extends string> {
  readonly en: Readonly<Record<K, string>>;
  readonly zh: Readonly<Partial<Record<K, string>>>;
  readonly "zh-TW"?: Readonly<Partial<Record<K, string>>>;
  readonly ja?: Readonly<Partial<Record<K, string>>>;
  readonly ko?: Readonly<Partial<Record<K, string>>>;
  readonly ru?: Readonly<Partial<Record<K, string>>>;
  readonly es?: Readonly<Partial<Record<K, string>>>;
  readonly "pt-BR"?: Readonly<Partial<Record<K, string>>>;
  readonly fr?: Readonly<Partial<Record<K, string>>>;
  readonly de?: Readonly<Partial<Record<K, string>>>;
}

export const GROUPS_BUNDLE: DesktopLocaleBundle<GroupsLocaleKey> = {
  en: groupsEn,
  zh: groupsZh,
  "zh-TW": groupsZhTW,
  ja: groupsJa,
  ko: groupsKo,
  ru: groupsRu,
  es: groupsEs,
  "pt-BR": groupsPtBR,
  fr: groupsFr,
  de: groupsDe,
};

function resolveDesktopLocaleChain(locale: string): readonly DesktopLocaleId[] {
  const normalized = locale.trim().toLowerCase();
  if (normalized === "zh-tw" || /^zh-(?:hant|hk|mo)(?:-|$)/u.test(normalized)) {
    return ["zh-TW", "zh", "en"];
  }
  if (normalized === "zh" || normalized.startsWith("zh-")) {
    return ["zh", "en"];
  }
  if (normalized === "ja" || normalized.startsWith("ja-")) {
    return ["ja", "en"];
  }
  if (normalized === "ko" || normalized.startsWith("ko-")) {
    return ["ko", "en"];
  }
  if (normalized === "ru" || normalized.startsWith("ru-")) {
    return ["ru", "en"];
  }
  if (normalized === "es" || normalized.startsWith("es-")) {
    return ["es", "en"];
  }
  if (normalized === "pt" || normalized.startsWith("pt-")) {
    return ["pt-BR", "en"];
  }
  if (normalized === "fr" || normalized.startsWith("fr-")) {
    return ["fr", "en"];
  }
  if (normalized === "de" || normalized.startsWith("de-")) {
    return ["de", "en"];
  }
  return ["en"];
}

export function createTranslator<K extends string>(
  bundle: DesktopLocaleBundle<K>,
  locale: string,
): (key: K, params?: Record<string, string | number>) => string {
  const chain = resolveDesktopLocaleChain(locale);
  return (key, params) => {
    let raw: string | undefined;
    for (const lang of chain) {
      const candidate = bundle[lang]?.[key];
      if (candidate !== undefined) {
        raw = candidate;
        break;
      }
    }
    const resolved = raw ?? String(key);
    if (!params) return resolved;
    return resolved.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_match, name: string) =>
      Object.hasOwn(params, name) ? String(params[name]) : `{${name}}`,
    );
  };
}
