import type { RendererSettingsIconName } from "./icons.js";

export interface SponsorCostItem {
  readonly id: "development" | "ai-subscriptions" | "infrastructure";
  readonly icon: RendererSettingsIconName;
  readonly title: string;
  readonly description: string;
}

export interface SponsorCreditEntry {
  readonly name: string;
  readonly github?: string;
}

export const SPONSOR_CREDITS: readonly SponsorCreditEntry[] = Object.freeze([]);

export interface SponsorSettingsMessages {
  readonly pageDescription: string;
  readonly heroTitle: string;
  readonly introLine1: string;
  readonly introLine2BeforeStar: string;
  readonly introStarLabel: string;
  readonly introStarPunctuation: string;
  readonly introLine2AfterStar: string;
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
  readonly cheerIdleLabel: string;
  readonly cheerActivePrefix: string;
  readonly cheerAriaLabel: string;
  readonly creditsTitle: string;
  readonly creditsSubtitle: string;
  readonly creditsEmptyHint: string;
}

export const sponsorEnglish: SponsorSettingsMessages = Object.freeze({
  pageDescription: "Support ongoing development and long-term maintenance of CodexHost.",
  heroTitle: "Sponsor CodexHost",
  introLine1:
    "CodexHost is 100% free and open source. If CodexHost has been helpful to you, any support helps it go further:",
  introLine2BeforeStar: "A coffee, a ",
  introStarLabel: "GitHub Star",
  introStarPunctuation: ",",
  introLine2AfterStar: " or thoughtful feedback all mean a lot to us.",
  costsHeading: "Sponsorships help cover the real costs of running the project:",
  costItems: Object.freeze([
    Object.freeze({
      id: "development",
      icon: "git-pull-request",
      title: "Development & maintenance",
      description: "New features, bug fixes, and reviewing community PRs.",
    }),
    Object.freeze({
      id: "ai-subscriptions",
      icon: "sparkles",
      title: "AI subscriptions & API credits",
      description:
        "Paid plans and API credits across integrated Harnesses and AI services, keeping every integration tested and up to date.",
    }),
    Object.freeze({
      id: "infrastructure",
      icon: "server",
      title: "Servers & infrastructure",
      description:
        "Domains, multiple relay servers, Cloudflare release distribution and acceleration, and daily hosting expenses.",
    }),
  ]),
  personalBadge: "WeChat Reward Code",
  personalQrAlt: "CodexHost WeChat Reward Code",
  personalHint: "Any amount · Leave your GitHub ID for credits",
  commercialTitle: "Commercial sponsorship & advertising",
  commercialDescription:
    "We also welcome corporate sponsorships and advertising partnerships to support long-term maintenance.",
  contactChannelAriaLabel: "Contact channel",
  contactEmailTab: "Email",
  contactEmailAddress: "hello@chost.dev",
  contactWechatTab: "WeChat",
  contactWechatId: "a28417416",
  copyButton: "Copy",
  copiedButton: "Copied",
  copyFailedHint: "Copy failed — please copy manually.",
  thanksFooter: "Thank you for every bit of support",
  cheerIdleLabel: "Send a coffee",
  cheerActivePrefix: "Cheered",
  cheerAriaLabel: "Send a virtual coffee cheer for CodexHost",
  creditsTitle: "Thank you, supporters",
  creditsSubtitle: "Recognizing the people helping CodexHost go further",
  creditsEmptyHint:
    "This list is waiting for its first name — leave your GitHub ID when tipping and we'll add you here.",
});

export const sponsorChinese: SponsorSettingsMessages = Object.freeze({
  pageDescription: "支持 CodexHost 的持续开发与长期维护。",
  heroTitle: "赞助 CodexHost",
  introLine1:
    "CodexHost 全部功能永久免费开源。如果 CodexHost 帮到了你，欢迎用任意方式支持项目走得更远：",
  introLine2BeforeStar: "一杯咖啡、一个",
  introStarLabel: "GitHub Star",
  introStarPunctuation: "，",
  introLine2AfterStar: "或是一条认真的反馈，对我们都很重要。",
  costsHeading: "赞助将用于维持项目运行的实际成本：",
  costItems: Object.freeze([
    Object.freeze({
      id: "development",
      icon: "git-pull-request",
      title: "开发维护",
      description: "新功能迭代、问题修复与社区 PR 维护",
    }),
    Object.freeze({
      id: "ai-subscriptions",
      icon: "sparkles",
      title: "AI 订阅与额度",
      description:
        "覆盖已接入的各家 Harness 与 AI 付费订阅及 API 额度，确保每个集成都能实测并保持最新",
    }),
    Object.freeze({
      id: "infrastructure",
      icon: "server",
      title: "服务器与基础设施",
      description: "域名、多台中继服务器、Cloudflare 安装包分发与加速等日常开支",
    }),
  ]),
  personalBadge: "微信赞赏码",
  personalQrAlt: "CodexHost 微信赞赏码",
  personalHint: "金额随意 · 可留言 GitHub ID 加入鸣谢",
  commercialTitle: "商业赞助与广告合作",
  commercialDescription: "我们也接受企业赞助与广告合作，用于支持项目长期维护。",
  contactChannelAriaLabel: "联系方式",
  contactEmailTab: "邮箱",
  contactEmailAddress: "hello@chost.dev",
  contactWechatTab: "微信",
  contactWechatId: "a28417416",
  copyButton: "复制",
  copiedButton: "已复制",
  copyFailedHint: "复制失败，请手动复制",
  thanksFooter: "感谢每一份支持",
  cheerIdleLabel: "递一杯咖啡",
  cheerActivePrefix: "已为项目加油",
  cheerAriaLabel: "递一杯咖啡，为 CodexHost 加油",
  creditsTitle: "感谢支持者",
  creditsSubtitle: "记录一起让 CodexHost 走得更远的人",
  creditsEmptyHint: "鸣谢名单虚位以待——赞赏时留言 GitHub ID，我们会把你记录在这里。",
});
