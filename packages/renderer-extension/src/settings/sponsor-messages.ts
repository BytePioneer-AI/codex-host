import type { RendererSettingsIconName } from "./icons.js";

export interface SponsorCostItem {
  readonly id: "infrastructure" | "development" | "ai-subscriptions";
  readonly icon: RendererSettingsIconName;
  readonly title: string;
  readonly description: string;
  readonly badge: string;
  /** Inclusive-start, exclusive-end range on the 24-tick operating gauge. */
  readonly gaugeRange: readonly [number, number];
}

export type SponsorCreditTier = "coffee" | "community" | "core";

export interface SponsorCreditTierMeta {
  readonly id: SponsorCreditTier;
  readonly label: string;
  readonly threshold: string;
}

export interface SponsorCreditEntry {
  readonly name: string;
  readonly tier: SponsorCreditTier;
  readonly amount?: string;
  readonly date?: string;
  readonly github?: string;
  readonly message?: string;
}

export const SPONSOR_CREDITS_URL = "https://dl.chost.dev/sponsors.json";

export const SPONSOR_CREDITS: readonly SponsorCreditEntry[] = Object.freeze([
  Object.freeze({
    name: "Esko",
    tier: "core",
    amount: "¥330",
    date: "2026-12-18",
  }),
  Object.freeze({
    name: "Iverson.",
    tier: "coffee",
    amount: "¥20",
    date: "2026-12-18",
    message: "点杯咖啡🥷",
  }),
  Object.freeze({
    name: "HanMo-max",
    tier: "coffee",
    amount: "¥19.99",
    date: "2026-12-18",
    github: "HanMo-max",
    message: "Make codexhost great",
  }),
  Object.freeze({
    name: "第181秒.",
    tier: "coffee",
    amount: "¥18.88",
    date: "2026-12-18",
  }),
  Object.freeze({
    name: "MrXJG",
    tier: "coffee",
    amount: "¥10",
    date: "2026-12-19",
    github: "MrXJG",
  }),
  Object.freeze({
    name: "HKK",
    tier: "coffee",
    amount: "¥5",
    date: "2026-12-18",
    message: "群主 666",
  }),
]);

const GITHUB_HANDLE_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

function normalizeCreditTier(raw: unknown): SponsorCreditTier {
  if (raw === "core" || raw === "patron") return "core";
  if (raw === "community" || raw === "relay") return "community";
  return "coffee";
}

function normalizeOptionalString(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function normalizeGithubHandle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/^@/, "");
  return GITHUB_HANDLE_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** Parses and validates a remote `sponsors.json` payload; returns null when invalid. */
export function parseSponsorCreditsPayload(payload: unknown): readonly SponsorCreditEntry[] | null {
  const list = Array.isArray(payload)
    ? payload
    : payload &&
        typeof payload === "object" &&
        Array.isArray((payload as { credits?: unknown }).credits)
      ? (payload as { credits: unknown[] }).credits
      : null;
  if (!list) return null;

  const entries: SponsorCreditEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = normalizeOptionalString(record.name, 80);
    const github = normalizeGithubHandle(record.github);
    if (!name && !github) continue;

    const amount = normalizeOptionalString(record.amount, 32);
    const date = normalizeOptionalString(record.date, 32);
    const message = normalizeOptionalString(record.message, 240);

    entries.push(
      Object.freeze({
        name: name ?? github ?? "",
        tier: normalizeCreditTier(record.tier),
        ...(amount ? { amount } : {}),
        ...(date ? { date } : {}),
        ...(github ? { github } : {}),
        ...(message ? { message } : {}),
      }),
    );
  }
  return Object.freeze(entries);
}

export interface SponsorSettingsMessages {
  readonly pageDescription: string;
  readonly heroTitle: string;
  readonly introLead: string;
  readonly introBody: string;
  readonly costsHeading: string;
  readonly costItems: readonly SponsorCostItem[];
  readonly personalBadge: string;
  readonly personalQrAlt: string;
  readonly personalHint: string;
  readonly commercialTitle: string;
  readonly commercialDescription: string;
  readonly contactChannelAriaLabel: string;
  readonly contactEmailTab: string;
  readonly contactEmailAddress: string;
  readonly contactWechatTab: string;
  readonly contactWechatId: string;
  readonly copyButton: string;
  readonly copiedButton: string;
  readonly copyFailedHint: string;
  readonly thanksFooter: string;
  readonly creditsTitle: string;
  readonly creditsSubtitle: string;
  readonly creditsTiers: readonly SponsorCreditTierMeta[];
  readonly creditsOpenSeatBadge: string;
  readonly creditsEmptyHint: string;
}

export const sponsorEnglish: SponsorSettingsMessages = Object.freeze({
  pageDescription: "Support ongoing development and long-term maintenance of CodexHost.",
  heroTitle: "Sponsor CodexHost",
  introLead: "Every feature in CodexHost is free and open source forever.",
  introBody:
    "If it helps you, any support helps keep it going and shares server and ongoing maintenance costs.",
  costsHeading: "Where your sponsorship goes",
  costItems: Object.freeze([
    Object.freeze({
      id: "infrastructure",
      icon: "server",
      title: "Servers & infrastructure",
      description:
        "Domains and official encrypted relay servers powering fast, reliable remote connections across devices",
      badge: "Official relay",
      gaugeRange: Object.freeze([0, 10] as const),
    }),
    Object.freeze({
      id: "development",
      icon: "git-pull-request",
      title: "Development & maintenance",
      description: "New features, bug fixes, cross-platform maintenance, and community PR reviews",
      badge: "Core engineering",
      gaugeRange: Object.freeze([10, 17] as const),
    }),
    Object.freeze({
      id: "ai-subscriptions",
      icon: "sparkles",
      title: "AI subscriptions & credits",
      description:
        "AI subscriptions and API credits for daily testing and keeping every integration up to date",
      badge: "Adapter testing",
      gaugeRange: Object.freeze([17, 24] as const),
    }),
  ]),
  personalBadge: "WeChat Reward Code",
  personalQrAlt: "CodexHost WeChat Reward Code",
  personalHint: "Any amount · Leave your GitHub ID for credits",
  commercialTitle: "Commercial sponsorship & advertising",
  commercialDescription:
    "Corporate sponsorships and partnerships welcome (in-app, website, and GitHub README credits) to support long-term maintenance.",
  contactChannelAriaLabel: "Contact channel",
  contactEmailTab: "Email",
  contactEmailAddress: "hello@chost.dev",
  contactWechatTab: "WeChat",
  contactWechatId: "a28417416",
  copyButton: "Copy",
  copiedButton: "Copied",
  copyFailedHint: "Copy failed — please copy manually.",
  thanksFooter: "Thank you for every bit of support",
  creditsTitle: "Thank you, supporters",
  creditsSubtitle: "Recognizing the people helping CodexHost go further",
  creditsTiers: Object.freeze([
    Object.freeze({ id: "coffee", label: "Coffee Supporter", threshold: "Any amount" }),
    Object.freeze({ id: "community", label: "Co-Builder", threshold: "¥100+ total" }),
    Object.freeze({ id: "core", label: "Core Sponsor", threshold: "¥200+ total" }),
  ]),
  creditsOpenSeatBadge: "First spots open",
  creditsEmptyHint:
    "This list is waiting for its first name — leave your GitHub ID when tipping (or email hello@chost.dev) and we'll add you here.",
});

export const sponsorSpanish: SponsorSettingsMessages = Object.freeze({
  pageDescription: "Apoya el desarrollo continuo y el mantenimiento a largo plazo de CodexHost.",
  heroTitle: "Patrocinar CodexHost",
  introLead: "Todas las funciones de CodexHost son gratuitas y de código abierto para siempre.",
  introBody:
    "Si te resulta útil, cualquier apoyo ayuda a mantenerlo en marcha y a compartir los costos de servidores y mantenimiento continuo.",
  costsHeading: "A qué se destina tu patrocinio",
  costItems: Object.freeze([
    Object.freeze({
      id: "infrastructure",
      icon: "server",
      title: "Servidores e infraestructura",
      description:
        "Dominios y servidores Relay cifrados oficiales que impulsan conexiones remotas rápidas y confiables entre dispositivos",
      badge: "Relay oficial",
      gaugeRange: Object.freeze([0, 10] as const),
    }),
    Object.freeze({
      id: "development",
      icon: "git-pull-request",
      title: "Desarrollo y mantenimiento",
      description:
        "Nuevas funciones, corrección de errores, mantenimiento multiplataforma y revisión de PR de la comunidad",
      badge: "Ingeniería principal",
      gaugeRange: Object.freeze([10, 17] as const),
    }),
    Object.freeze({
      id: "ai-subscriptions",
      icon: "sparkles",
      title: "Suscripciones y créditos de IA",
      description:
        "Suscripciones de IA y créditos de API para pruebas diarias y para mantener actualizada cada integración",
      badge: "Pruebas de adaptadores",
      gaugeRange: Object.freeze([17, 24] as const),
    }),
  ]),
  personalBadge: "Código de agradecimiento de WeChat",
  personalQrAlt: "Código de agradecimiento de WeChat de CodexHost",
  personalHint: "Cualquier monto · Deja tu ID de GitHub para aparecer en los créditos",
  commercialTitle: "Patrocinio comercial y publicidad",
  commercialDescription:
    "Se aceptan patrocinios corporativos y alianzas (créditos en la aplicación, sitio web y README de GitHub) para apoyar el mantenimiento a largo plazo.",
  contactChannelAriaLabel: "Canal de contacto",
  contactEmailTab: "Correo electrónico",
  contactEmailAddress: "hello@chost.dev",
  contactWechatTab: "WeChat",
  contactWechatId: "a28417416",
  copyButton: "Copiar",
  copiedButton: "Copiado",
  copyFailedHint: "No se pudo copiar — cópialo manualmente.",
  thanksFooter: "Gracias por cada apoyo",
  creditsTitle: "Gracias a quienes nos apoyan",
  creditsSubtitle: "Reconocimiento a quienes ayudan a CodexHost a llegar más lejos",
  creditsTiers: Object.freeze([
    Object.freeze({ id: "coffee", label: "Apoyo de café", threshold: "Cualquier monto" }),
    Object.freeze({ id: "community", label: "Coconstructor", threshold: "¥100+ en total" }),
    Object.freeze({ id: "core", label: "Patrocinador principal", threshold: "¥200+ en total" }),
  ]),
  creditsOpenSeatBadge: "Primeros lugares disponibles",
  creditsEmptyHint:
    "Esta lista espera su primer nombre — deja tu ID de GitHub al aportar (o escribe a hello@chost.dev) y te agregaremos aquí.",
});

export const sponsorChinese: SponsorSettingsMessages = Object.freeze({
  pageDescription: "支持 CodexHost 的持续开发与长期维护。",
  heroTitle: "赞助 CodexHost",
  introLead: "CodexHost 全部功能永久免费开源。",
  introBody: "如果它帮到了你，欢迎用任意方式支持项目走得更远，一起分担服务器与持续维护成本。",
  costsHeading: "赞助将用于维持项目运行的实际成本",
  costItems: Object.freeze([
    Object.freeze({
      id: "infrastructure",
      icon: "server",
      title: "服务器与基础设施",
      description: "域名与多地官方加密中转服务器开销，用于保障与优化跨设备远程连接的速度与稳定性",
      badge: "官方中转与远程连接",
      gaugeRange: Object.freeze([0, 10] as const),
    }),
    Object.freeze({
      id: "development",
      icon: "git-pull-request",
      title: "开发维护",
      description: "新功能迭代、跨端适配、问题修复与社区 PR 维护",
      badge: "核心研发",
      gaugeRange: Object.freeze([10, 17] as const),
    }),
    Object.freeze({
      id: "ai-subscriptions",
      icon: "sparkles",
      title: "AI 订阅与额度",
      description: "各家 AI 订阅与 API 额度，用于日常实测并跟进版本适配",
      badge: "多端集成实测",
      gaugeRange: Object.freeze([17, 24] as const),
    }),
  ]),
  personalBadge: "微信赞赏码",
  personalQrAlt: "CodexHost 微信赞赏码",
  personalHint: "金额随意 · 可留言 GitHub ID 加入鸣谢",
  commercialTitle: "商业赞助与广告合作",
  commercialDescription:
    "欢迎企业赞助与广告合作（支持应用内、官网及 GitHub README 鸣谢位），用于支持项目长期维护。",
  contactChannelAriaLabel: "联系方式",
  contactEmailTab: "邮箱",
  contactEmailAddress: "hello@chost.dev",
  contactWechatTab: "微信",
  contactWechatId: "a28417416",
  copyButton: "复制",
  copiedButton: "已复制",
  copyFailedHint: "复制失败，请手动复制",
  thanksFooter: "感谢每一份支持",
  creditsTitle: "感谢支持者",
  creditsSubtitle: "记录一起让 CodexHost 走得更远的人",
  creditsTiers: Object.freeze([
    Object.freeze({ id: "coffee", label: "咖啡支持者", threshold: "任意心意" }),
    Object.freeze({ id: "community", label: "共建伙伴", threshold: "累计 ¥100+" }),
    Object.freeze({ id: "core", label: "核心赞助者", threshold: "累计 ¥200+" }),
  ]),
  creditsOpenSeatBadge: "首批席位虚位以待",
  creditsEmptyHint:
    "鸣谢名单虚位以待——赞赏时留言 GitHub ID（或发截图至 hello@chost.dev），我们会把你记录在这里。",
});
