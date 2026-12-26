export function localizer(locale: string) {
  const language = locale.trim().toLowerCase().split(/[-_]/u)[0];
  return (zh: string, en: string, es: string) =>
    language === "zh" ? zh : language === "es" ? es : en;
}
