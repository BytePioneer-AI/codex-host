/*
 * Dedicated one-click Annual Journal Share Modal.
 * Registers the interactive Annual Journal HTML as a persistent `web` Artifact and publishes
 * it to the user's personal `https://<subdomain>.chost.page/<year>/` address (30-day default TTL),
 * claiming a personal subdomain inline when the user has not claimed one yet.
 */

import type {
  AnnualReportClassification,
  AnnualReportResult,
  ArtifactDetail,
  ArtifactShareOfficialProfile,
  ArtifactSharePublishResult,
  ArtifactShareRecord,
  ArtifactShareStatusResult,
} from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import { fill } from "../usage/format.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";
import { buildAnnualReportShareHtml } from "./export-share-html.js";
import {
  extractCustomPathFromUrl,
  formatSubdomainHint,
  isArtifactNotFoundError,
  isPathConflictError,
  isSubdomainTakenError,
  launchCelebrationFireworks,
  readStoredAnnualArtifact,
  suggestSubdomainFromEmail,
  validateAnnualSubdomainInput,
  writeClipboardText,
  writeStoredAnnualArtifact,
  type StoredAnnualArtifactRef,
} from "./share-effects.js";
export {
  suggestSubdomainFromEmail,
  validateAnnualSubdomainInput,
  type SubdomainCheckResult,
} from "./share-effects.js";
import type { AnnualReportFormatContext, AnnualReportPrivacy, AnnualReportTheme } from "./model.js";

const DEFAULT_BASE_DOMAIN = "chost.page";
const DEFAULT_SHARE_TTL_DAYS = 30 as const;

export interface AnnualReportShareTransport {
  getShareStatus(artifactId?: string, signal?: AbortSignal): Promise<ArtifactShareStatusResult>;
  claimSubdomain(
    subdomain: string,
    signal?: AbortSignal,
  ): Promise<ArtifactShareOfficialProfile | null>;
  createWebArtifact(
    params: { readonly title: string; readonly content: string; readonly note?: string },
    signal?: AbortSignal,
  ): Promise<ArtifactDetail>;
  updateWebArtifact(
    params: {
      readonly artifactId: string;
      readonly baseVersion: number;
      readonly content: string;
      readonly note?: string;
    },
    signal?: AbortSignal,
  ): Promise<ArtifactDetail>;
  getArtifact(artifactId: string, signal?: AbortSignal): Promise<ArtifactDetail | null>;
  publishShare(
    params: {
      readonly artifactId: string;
      readonly version: number;
      readonly provider: "official" | "cloudflare_byo";
      readonly accessMode: "public" | "code";
      readonly ttlDays?: 7 | 30;
      readonly customSubdomain?: string | null;
      readonly customPath?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<ArtifactSharePublishResult>;
  updateShare(
    params: {
      readonly artifactId: string;
      readonly version: number;
      readonly provider: "official" | "cloudflare_byo";
      readonly remoteRef: string;
      readonly accessMode?: "public" | "code";
      readonly ttlDays?: 7 | 30;
      readonly resetAccessCode?: boolean;
      readonly customSubdomain?: string | null;
      readonly customPath?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<ArtifactSharePublishResult>;
  revokeShare(
    params: {
      readonly artifactId: string;
      readonly provider: "official" | "cloudflare_byo";
      readonly remoteRef: string;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly revoked: boolean }>;
}

export interface OpenAnnualShareOverlayOptions {
  readonly document: Document;
  readonly container: HTMLElement;
  readonly report: AnnualReportResult;
  readonly classification: AnnualReportClassification;
  readonly ctx: AnnualReportFormatContext;
  readonly theme: AnnualReportTheme;
  readonly initialPrivacy: AnnualReportPrivacy;
  readonly scopeLabel?: string;
  readonly transport: AnnualReportShareTransport;
  /** Optional prefetched share status so the modal opens instantaneously without blocking. */
  readonly initialStatus?: ArtifactShareStatusResult | null;
  readonly signal: AbortSignal;
  readonly onClose?: () => void;
}

const SHARE_STATUS_TIMEOUT_MS = 8_000;

function withTimeoutSignal(
  parent: AbortSignal,
  timeoutMs: number,
): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
  readonly didTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = (): void => controller.abort();
  if (parent.aborted) {
    controller.abort();
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      window.clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}

/**
 * Opens the dedicated PickUI-styled Annual Journal Share Modal inside the active journal overlay.
 * Privacy default: keeps `$` spend visible (user's primary share motivation) while masking
 * private repo/project & machine names by default; both toggles are 1-click adjustable.
 */
export function openAnnualReportShareOverlay(options: OpenAnnualShareOverlayOptions): {
  dispose(): void;
} {
  const {
    document,
    container,
    report,
    classification,
    ctx,
    theme,
    initialPrivacy,
    scopeLabel,
    transport,
    initialStatus = null,
    signal,
    onClose,
  } = options;
  const zh = ctx.locale.toLowerCase().startsWith("zh");
  const year = report.year;
  const fixedPath = String(year);

  const modalController = new AbortController();
  const onParentAbort = (): void => dispose();
  signal.addEventListener("abort", onParentAbort, { once: true });

  // Privacy defaults tailored to developer share psychology:
  // Show `$` spend & Token flex by default (unless explicitly hidden in journal),
  // while protecting private company repo names & machine names by default.
  let privacy: AnnualReportPrivacy = {
    hideCost: initialPrivacy.hideCost,
    maskNames: true,
  };

  let loadingStatus = initialStatus === null;
  let submitting = false;
  let mutating = false;
  let status: ArtifactShareStatusResult | null = initialStatus;
  let statusLoadFailed = false;
  let subdomainInput = "";
  let subdomainTouched = false;
  let errorText: string | null = null;
  let infoText: string | null = null;
  let savedLocalOnlyArtifactId: string | null = null;
  let activeArtifact: StoredAnnualArtifactRef | null = readStoredAnnualArtifact(year);
  let activeShare: ArtifactShareRecord | null = null;
  let latestAccessCode: string | null = null;
  let newlyClaimedDomain: string | null = null;
  let autoCopiedOnPublish = false;
  let disposed = false;

  function applyLoadedStatus(res: ArtifactShareStatusResult): void {
    status = res;
    statusLoadFailed = false;
    if (!getClaimedSubdomain() && !subdomainInput) {
      subdomainInput = suggestSubdomainFromEmail(res.officialAccountEmail);
    }
    if (activeArtifact) {
      const candidates = res.shares.filter(
        (item) => item.artifactId === activeArtifact!.artifactId && !item.localArtifactDeleted,
      );
      const match =
        candidates.find((item) => item.provider === "official") ??
        candidates.find((item) => item.provider === "cloudflare_byo");
      if (match) activeShare = match;
    }
  }

  if (initialStatus) {
    applyLoadedStatus(initialStatus);
  }

  const backdrop = h(document, "div", {
    className: "ar-share-backdrop",
    "data-ar-theme": theme,
    "data-annual-share-modal": "true",
    role: "dialog",
    "aria-modal": "true",
    "aria-label": zh ? `分享 ${year} 年度手账` : `Share ${year} Annual Journal`,
  });

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    modalController.abort();
    signal.removeEventListener("abort", onParentAbort);
    backdrop.remove();
    onClose?.();
  }

  let pointerDownInsideShare = false;
  backdrop.addEventListener("pointerdown", (event) => {
    pointerDownInsideShare = event.target !== backdrop;
  });
  backdrop.addEventListener("click", (event) => {
    const startedInside = pointerDownInsideShare;
    pointerDownInsideShare = false;
    if (!startedInside && event.target === backdrop) {
      event.stopPropagation();
      dispose();
    }
  });

  const onKeyDown = (event: KeyboardEvent): void => {
    if (disposed || event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      dispose();
    }
  };
  document.addEventListener("keydown", onKeyDown, {
    capture: true,
    signal: modalController.signal,
  });

  function getBaseDomain(): string {
    return status?.officialProfile?.baseDomain?.trim() || DEFAULT_BASE_DOMAIN;
  }

  function getClaimedSubdomain(): string | null {
    const list = status?.officialProfile?.subdomains ?? [];
    return list.length > 0 ? list[0]! : null;
  }

  function getTargetSubdomain(): string | null {
    const claimed = getClaimedSubdomain();
    if (claimed) return claimed;
    const check = validateAnnualSubdomainInput(subdomainInput);
    return check.ok ? check.normalized : null;
  }

  function buildShareHtml(): string {
    return buildAnnualReportShareHtml({
      document,
      report,
      classification,
      ctx,
      theme,
      privacy,
      ...(scopeLabel && !privacy.maskNames ? { scopeLabel } : {}),
    });
  }

  function artifactTitle(): string {
    return zh ? `${year} CodexHost 年度手账` : `${year} CodexHost Annual Journal`;
  }

  async function ensureWebArtifact(html: string): Promise<ArtifactDetail> {
    if (activeArtifact) {
      let existing: ArtifactDetail | null = null;
      try {
        existing = await transport.getArtifact(activeArtifact.artifactId, modalController.signal);
      } catch (err) {
        if (!isArtifactNotFoundError(err)) throw err;
        existing = null;
      }
      if (existing && !existing.artifact.deletedAt) {
        const updated = await transport.updateWebArtifact(
          {
            artifactId: existing.artifact.id,
            baseVersion: existing.artifact.headVersion,
            content: html,
            note: zh ? `更新 ${year} 年度手账分享快照` : `Update ${year} Annual Journal snapshot`,
          },
          modalController.signal,
        );
        activeArtifact = {
          artifactId: updated.artifact.id,
          version: updated.artifact.headVersion,
        };
        writeStoredAnnualArtifact(year, activeArtifact);
        return updated;
      }
    }
    const created = await transport.createWebArtifact(
      {
        title: artifactTitle(),
        content: html,
        note: zh
          ? `生成 ${year} 年度手账互动网页产物`
          : `Create ${year} interactive Annual Journal`,
      },
      modalController.signal,
    );
    activeArtifact = {
      artifactId: created.artifact.id,
      version: created.artifact.headVersion,
    };
    writeStoredAnnualArtifact(year, activeArtifact);
    return created;
  }

  async function handlePublishOfficial(): Promise<void> {
    if (submitting || mutating || !status) return;
    errorText = null;
    infoText = null;

    let claimed = getClaimedSubdomain();
    if (!claimed) {
      subdomainTouched = true;
      const check = validateAnnualSubdomainInput(subdomainInput);
      if (!check.ok) {
        render();
        return;
      }
      claimed = check.normalized;
    }

    submitting = true;
    render();

    try {
      // Step 1: Claim personal subdomain inline if user does not have one yet.
      let claimedJustNow = false;
      if (!getClaimedSubdomain()) {
        try {
          const nextProfile = await transport.claimSubdomain(claimed, modalController.signal);
          if (nextProfile && status) {
            status = { ...status, officialProfile: nextProfile };
          } else if (status?.officialProfile) {
            const subdomains = status.officialProfile.subdomains.includes(claimed)
              ? status.officialProfile.subdomains
              : [claimed, ...status.officialProfile.subdomains];
            status = {
              ...status,
              officialProfile: { ...status.officialProfile, subdomains },
            };
          }
          claimedJustNow = true;
        } catch (err) {
          if (isSubdomainTakenError(err)) {
            errorText = zh
              ? `域名「${claimed}」已被其他用户认领，试试加上后缀（例如 ${claimed}-dev）`
              : `Subdomain "${claimed}" is already taken — try "${claimed}-dev"`;
            submitting = false;
            render();
            return;
          }
          throw err;
        }
      }

      // Step 2: Register / update interactive HTML as a persistent `web` Artifact.
      const html = buildShareHtml();
      const detail = await ensureWebArtifact(html);

      // Step 3: Publish (or update in-place) on `https://<subdomain>.chost.page/2026/` for 30 days.
      const existingOfficial =
        activeShare &&
        activeShare.provider === "official" &&
        activeShare.artifactId === detail.artifact.id
          ? activeShare
          : null;

      let published: ArtifactSharePublishResult;
      if (existingOfficial) {
        const existingPath = extractCustomPathFromUrl(existingOfficial.shareUrl) ?? fixedPath;
        published = await transport.updateShare(
          {
            artifactId: detail.artifact.id,
            version: detail.artifact.headVersion,
            provider: "official",
            remoteRef: existingOfficial.remoteRef,
            accessMode: existingOfficial.accessMode,
            ttlDays: DEFAULT_SHARE_TTL_DAYS,
            customSubdomain: claimed,
            customPath: existingPath,
          },
          modalController.signal,
        );
      } else {
        try {
          published = await transport.publishShare(
            {
              artifactId: detail.artifact.id,
              version: detail.artifact.headVersion,
              provider: "official",
              accessMode: "public",
              ttlDays: DEFAULT_SHARE_TTL_DAYS,
              customSubdomain: claimed,
              customPath: fixedPath,
            },
            modalController.signal,
          );
        } catch (err) {
          if (!isPathConflictError(err)) throw err;
          // Fallback cleanly if another non-annual artifact already owns `/<year>`.
          published = await transport.publishShare(
            {
              artifactId: detail.artifact.id,
              version: detail.artifact.headVersion,
              provider: "official",
              accessMode: "public",
              ttlDays: DEFAULT_SHARE_TTL_DAYS,
              customSubdomain: claimed,
              customPath: `annual-${year}`,
            },
            modalController.signal,
          );
          infoText = zh
            ? `路径 /${year} 已被其他产物占用，已自动发布到 /annual-${year}`
            : `Path /${year} was in use by another artifact — published to /annual-${year}`;
        }
      }

      if (disposed) return;
      activeShare = published.share;
      if (published.accessCode) latestAccessCode = published.accessCode;
      if (claimedJustNow) {
        newlyClaimedDomain = `${claimed}.${getBaseDomain()}`;
        launchCelebrationFireworks(document, backdrop, modalController.signal);
      }
      autoCopiedOnPublish = await writeClipboardText(document, published.share.shareUrl);
    } catch (err) {
      if (disposed) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (!disposed) {
        submitting = false;
        render();
      }
    }
  }

  async function handlePublishCloudflare(): Promise<void> {
    if (submitting || mutating) return;
    errorText = null;
    infoText = null;
    submitting = true;
    render();
    try {
      const detail = await ensureWebArtifact(buildShareHtml());
      const published = await transport.publishShare(
        {
          artifactId: detail.artifact.id,
          version: detail.artifact.headVersion,
          provider: "cloudflare_byo",
          accessMode: "public",
        },
        modalController.signal,
      );
      if (disposed) return;
      activeShare = published.share;
      autoCopiedOnPublish = await writeClipboardText(document, published.share.shareUrl);
    } catch (err) {
      if (!disposed) errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (!disposed) {
        submitting = false;
        render();
      }
    }
  }

  async function handleSaveLocalArtifactOnly(): Promise<void> {
    if (submitting || mutating) return;
    errorText = null;
    infoText = null;
    submitting = true;
    render();
    try {
      const detail = await ensureWebArtifact(buildShareHtml());
      if (disposed) return;
      savedLocalOnlyArtifactId = detail.artifact.id;
      infoText = zh
        ? `已存为本地互动网页产物（v${detail.artifact.headVersion}），可在「产物库」随时回看或分享。`
        : `Saved as a local interactive Web Artifact (v${detail.artifact.headVersion}) in Artifacts Library.`;
    } catch (err) {
      if (!disposed) errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (!disposed) {
        submitting = false;
        render();
      }
    }
  }

  async function handleToggleAccessCode(): Promise<void> {
    if (!activeShare || mutating || activeShare.provider !== "official") return;
    mutating = true;
    errorText = null;
    render();
    try {
      const nextMode = activeShare.accessMode === "code" ? "public" : "code";
      const updated = await transport.updateShare(
        {
          artifactId: activeShare.artifactId,
          version: activeShare.publishedVersion,
          provider: "official",
          remoteRef: activeShare.remoteRef,
          accessMode: nextMode,
          ...(nextMode === "code" ? { resetAccessCode: true } : {}),
          ttlDays: DEFAULT_SHARE_TTL_DAYS,
          customSubdomain: getClaimedSubdomain(),
          customPath: extractCustomPathFromUrl(activeShare.shareUrl) ?? fixedPath,
        },
        modalController.signal,
      );
      if (disposed) return;
      activeShare = updated.share;
      latestAccessCode = nextMode === "code" ? (updated.accessCode ?? null) : null;
    } catch (err) {
      if (!disposed) errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (!disposed) {
        mutating = false;
        render();
      }
    }
  }

  async function handleRevokeShare(): Promise<void> {
    if (!activeShare || mutating) return;
    mutating = true;
    errorText = null;
    render();
    try {
      await transport.revokeShare(
        {
          artifactId: activeShare.artifactId,
          provider: activeShare.provider,
          remoteRef: activeShare.remoteRef,
        },
        modalController.signal,
      );
      if (disposed) return;
      activeShare = null;
      latestAccessCode = null;
      autoCopiedOnPublish = false;
      infoText = zh
        ? "已撤回公网分享，原链接已立即失效。"
        : "Share revoked — the link is now offline.";
    } catch (err) {
      if (!disposed) errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (!disposed) {
        mutating = false;
        render();
      }
    }
  }

  function createSwitchRow(
    title: string,
    desc: string,
    checked: boolean,
    testId: string,
    onToggle: () => void,
  ): HTMLElement {
    const toggleBtn = h(
      document,
      "button",
      {
        type: "button",
        role: "switch",
        className: "ar-switch",
        "aria-checked": checked ? "true" : "false",
        "data-annual-share-switch": testId,
      },
      h(document, "span", { className: "ar-switch__thumb", "aria-hidden": "true" }),
    );
    const row = h(
      document,
      "div",
      { className: "ar-switch-row" },
      h(
        document,
        "div",
        { className: "ar-switch-row__text" },
        h(document, "span", { className: "ar-switch-row__title" }, title),
        h(document, "span", { className: "ar-switch-row__desc" }, desc),
      ),
      toggleBtn,
    );
    row.addEventListener("click", () => {
      if (submitting || mutating) return;
      onToggle();
    });
    return row;
  }

  function renderPrivacySwitches(): HTMLElement {
    return h(
      document,
      "div",
      { className: "ar-share-switches" },
      createSwitchRow(
        zh ? "脱敏项目与会话名" : "Mask project & session names",
        zh
          ? "默认开启：仓库与会话名中间以 * 遮盖（如 co***st），保留真实感并保护隐私"
          : "Recommended: masks middle characters with * (e.g. co***st) to stay authentic yet private",
        privacy.maskNames,
        "maskNames",
        () => {
          privacy = { ...privacy, maskNames: !privacy.maskNames };
          render();
        },
      ),
      createSwitchRow(
        zh ? "隐藏美元花费" : "Hide USD spend",
        zh
          ? "默认关闭，完整展示全年 Token 与 $ 花费战绩；开启后仅展示 Token"
          : "Off by default so your $ spend & Token flex stay visible",
        privacy.hideCost,
        "hideCost",
        () => {
          privacy = { ...privacy, hideCost: !privacy.hideCost };
          render();
        },
      ),
    );
  }

  function createMorphCopyButton(
    textToCopy: string,
    label: string,
    copiedLabel: string,
  ): HTMLButtonElement {
    const btn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-morph-copy",
        "data-annual-share-copy": "true",
      },
      createRendererSettingsIcon("copy", 13),
      h(document, "span", {}, label),
    );
    let timer: number | undefined;
    btn.addEventListener("click", () => {
      void writeClipboardText(document, textToCopy).then((ok) => {
        if (!ok || disposed) return;
        if (timer !== undefined) window.clearTimeout(timer);
        btn.dataset.copied = "true";
        btn.replaceChildren(
          createRendererSettingsIcon("check-mark", 13),
          h(document, "span", {}, copiedLabel),
        );
        timer = window.setTimeout(() => {
          if (disposed) return;
          delete btn.dataset.copied;
          btn.replaceChildren(
            createRendererSettingsIcon("copy", 13),
            h(document, "span", {}, label),
          );
          timer = undefined;
        }, 1_800);
      });
    });
    return btn;
  }

  function render(): void {
    if (disposed) return;
    const baseDomain = getBaseDomain();
    const claimedSubdomain = getClaimedSubdomain();

    const closeBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-share-close",
        "aria-label": zh ? "关闭" : "Close",
        "data-annual-share-close": "true",
      },
      createRendererSettingsIcon("close", 16),
    );
    closeBtn.addEventListener("click", dispose);

    const header = h(
      document,
      "div",
      { className: "ar-share-head" },
      h(
        document,
        "div",
        { className: "ar-share-head__left" },
        h(
          document,
          "span",
          { className: "ar-share-kicker" },
          createRendererSettingsIcon("sparkles", 12),
          h(
            document,
            "span",
            {},
            activeShare?.provider === "cloudflare_byo" ||
              (!status?.officialLoggedIn && status?.cloudflareConfigured)
              ? zh
                ? "互动网页产物 · Cloudflare 托管"
                : "Interactive Web Artifact · Cloudflare"
              : zh
                ? "互动网页产物 · 30 天有效"
                : "Interactive Web Artifact · 30 Days",
          ),
        ),
        h(
          document,
          "h3",
          { className: "ar-share-title" },
          zh ? `分享我的 ${year} 年度手账` : `Share My ${year} Annual Journal`,
        ),
        h(
          document,
          "p",
          { className: "ar-share-subtitle" },
          zh
            ? "生成离线可交互网页（支持撕票开屏、翻页/长卷与热力图悬停），并永久存入产物库。"
            : "Creates an offline interactive journal page with ticket reveal, story/scroll modes & heatmap tooltips.",
        ),
      ),
      closeBtn,
    );

    const bodyNodes: (HTMLElement | null)[] = [];

    if (loadingStatus) {
      bodyNodes.push(
        h(
          document,
          "div",
          { className: "ar-share-loading", "data-annual-share-state": "loading" },
          h(document, "span", { className: "ar-pulse-dot", "aria-hidden": "true" }),
          h(document, "span", {}, zh ? "正在检查你的专属域名状态…" : "Checking your share domain…"),
        ),
      );
    } else if (activeShare) {
      // Published Success Boarding Card
      const share = activeShare;
      const copyBtn = createMorphCopyButton(
        share.shareUrl,
        zh ? "复制链接" : "Copy",
        zh ? "已复制" : "Copied",
      );
      const openLink = h(
        document,
        "a",
        {
          className: "ar-share-ghost-btn",
          href: share.shareUrl,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        createRendererSettingsIcon("external-link", 13),
        h(document, "span", {}, zh ? "新窗口打开" : "Open"),
      );

      const codeRow =
        share.accessMode === "code"
          ? h(
              document,
              "div",
              { className: "ar-share-code-pill", "data-annual-share-code-box": "true" },
              h(
                document,
                "span",
                {},
                zh ? "4 位访问码：" : "Access code:",
                " ",
                h(
                  document,
                  "span",
                  { className: "ar-share-code-pill__val" },
                  latestAccessCode ?? "••••",
                ),
              ),
              latestAccessCode
                ? createMorphCopyButton(
                    latestAccessCode,
                    zh ? "复制码" : "Copy code",
                    zh ? "已复制" : "Copied",
                  )
                : null,
            )
          : null;

      if (newlyClaimedDomain) {
        bodyNodes.push(
          h(
            document,
            "div",
            {
              className: "ar-share-milestone",
              "data-annual-share-milestone": "first-domain",
            },
            h(
              document,
              "div",
              { className: "ar-share-milestone__title" },
              createRendererSettingsIcon("sparkles", 14),
              h(
                document,
                "span",
                {},
                zh ? "恭喜！你已拥有专属域名 " : "Congrats! You claimed ",
                h(
                  document,
                  "span",
                  { className: "ar-share-milestone__domain" },
                  newlyClaimedDomain,
                ),
              ),
            ),
            h(
              document,
              "p",
              { className: "ar-share-milestone__desc" },
              zh
                ? "今后你在 CodexHost 中创作的文档、白板和互动网页产物，都可以一键发布到这个专属域名，支持公开展示或设置访问码分享。"
                : "From now on, any document, whiteboard, or interactive web Artifact you create in CodexHost can be published directly to your personal domain — publicly or with an access code.",
            ),
          ),
        );
      }

      bodyNodes.push(
        h(
          document,
          "div",
          { className: "ar-share-success-box", "data-annual-share-state": "published" },
          h(
            document,
            "div",
            { className: "ar-share-meta-row" },
            h(
              document,
              "span",
              { className: "ar-share-status-ok" },
              createRendererSettingsIcon("check-mark", 13),
              h(
                document,
                "span",
                {},
                autoCopiedOnPublish
                  ? zh
                    ? "已生成并自动复制到剪贴板"
                    : "Published & copied to clipboard"
                  : zh
                    ? "专属分享链接已在线"
                    : "Share link is live",
              ),
            ),
            h(
              document,
              "span",
              {},
              share.provider === "cloudflare_byo"
                ? zh
                  ? "托管于你的 Cloudflare · 已存入产物库"
                  : "Hosted on Cloudflare · Saved in Artifacts"
                : zh
                  ? "默认 30 天有效 · 已存入产物库"
                  : "30-day TTL · Saved in Artifacts",
            ),
          ),
          h(
            document,
            "div",
            { className: "ar-share-copy-bar" },
            h(
              document,
              "a",
              {
                className: "ar-share-copy-bar__url",
                href: share.shareUrl,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              share.shareUrl,
            ),
            copyBtn,
          ),
          codeRow,
        ),
        renderPrivacySwitches(),
      );

      if (infoText) {
        bodyNodes.push(h(document, "div", { className: "ar-share-banner is-info" }, infoText));
      }
      if (errorText) {
        bodyNodes.push(h(document, "div", { className: "ar-share-banner" }, errorText));
      }

      const updateContentBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "ar-share-primary-btn",
          disabled: submitting || mutating,
          "data-annual-share-update": "true",
        },
        h(
          document,
          "span",
          {},
          submitting
            ? zh
              ? "正在同步最新手账…"
              : "Updating share…"
            : zh
              ? "按当前设置同步更新（链接不变）"
              : "Sync Latest Changes (Same URL)",
        ),
      );
      updateContentBtn.addEventListener("click", () => {
        if (share.provider === "official") void handlePublishOfficial();
        else void handlePublishCloudflare();
      });

      const toggleCodeBtn =
        share.provider === "official"
          ? (() => {
              const btn = h(
                document,
                "button",
                {
                  type: "button",
                  className: "ar-share-ghost-btn",
                  disabled: submitting || mutating,
                  "data-annual-share-toggle-code": "true",
                },
                h(
                  document,
                  "span",
                  {},
                  share.accessMode === "code"
                    ? zh
                      ? "改为公开访问"
                      : "Switch to Public"
                    : zh
                      ? "设为 4 位访问码"
                      : "Add 4-Char Code",
                ),
              );
              btn.addEventListener("click", () => void handleToggleAccessCode());
              return btn;
            })()
          : null;

      const revokeBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "ar-share-ghost-btn is-danger",
          disabled: submitting || mutating,
          "data-annual-share-revoke": "true",
        },
        h(document, "span", {}, zh ? "撤回分享" : "Revoke"),
      );
      revokeBtn.addEventListener("click", () => void handleRevokeShare());

      bodyNodes.push(
        h(
          document,
          "div",
          { className: "ar-share-actions" },
          updateContentBtn,
          h(
            document,
            "div",
            { className: "ar-share-secondary-row" },
            h(
              document,
              "div",
              { style: "display:flex;gap:6px;flex-wrap:wrap;" },
              openLink,
              toggleCodeBtn,
            ),
            revokeBtn,
          ),
        ),
      );
    } else if (status?.officialLoggedIn) {
      // Official Logged-In Publish View (Claim inline if no subdomain, or 1-click publish if already claimed)
      const check = validateAnnualSubdomainInput(subdomainInput);
      const showValidationError = !claimedSubdomain && subdomainTouched && !check.ok;

      if (claimedSubdomain) {
        const lockedUrl = `https://${claimedSubdomain}.${baseDomain}/${fixedPath}/`;
        bodyNodes.push(
          h(
            document,
            "div",
            { className: "ar-share-field" },
            h(
              document,
              "div",
              { className: "ar-share-field__label-row" },
              h(
                document,
                "span",
                { className: "ar-share-field__label" },
                zh ? "你的专属分享地址" : "Your share address",
              ),
              h(
                document,
                "span",
                { className: "ar-share-field__ttl" },
                zh ? "专属域名已就绪 · 30 天" : "Domain ready · 30d",
              ),
            ),
            h(
              document,
              "div",
              { className: "ar-url-locked", "data-annual-share-locked-url": lockedUrl },
              h(document, "span", { className: "ar-url-locked__text" }, lockedUrl),
            ),
          ),
        );
      } else {
        const inputEl = h(document, "input", {
          type: "text",
          className: "ar-url-box__input",
          value: subdomainInput,
          maxlength: "32",
          autocomplete: "off",
          spellcheck: "false",
          placeholder: zh ? "起个专属名，如 alice" : "your-name",
          "aria-label": zh ? "专属域名前缀" : "Personal subdomain",
          "data-annual-share-subdomain-input": "true",
        });

        const clearBtn =
          subdomainInput.length > 0
            ? h(
                document,
                "button",
                {
                  type: "button",
                  className: "ar-url-box__clear",
                  "aria-label": zh ? "清空" : "Clear",
                },
                createRendererSettingsIcon("close", 12),
              )
            : null;
        clearBtn?.addEventListener("click", () => {
          subdomainInput = "";
          subdomainTouched = false;
          errorText = null;
          render();
          backdrop.querySelector<HTMLInputElement>("[data-annual-share-subdomain-input]")?.focus();
        });

        inputEl.addEventListener("input", () => {
          subdomainInput = inputEl.value;
          subdomainTouched = true;
          errorText = null;
          // Update validation text & submit button state in-place without losing input focus/caret.
          const liveCheck = validateAnnualSubdomainInput(subdomainInput);
          const box = inputEl.closest(".ar-url-box");
          if (box) box.classList.toggle("is-invalid", !liveCheck.ok);
          const hintNode = backdrop.querySelector<HTMLElement>("[data-annual-share-hint]");
          if (hintNode) {
            hintNode.textContent = formatSubdomainHint(liveCheck, zh);
            hintNode.classList.toggle("is-error", !liveCheck.ok);
          }
          const countNode = backdrop.querySelector<HTMLElement>("[data-annual-share-count]");
          if (countNode) countNode.textContent = `${subdomainInput.trim().length}/32`;
          const submitBtn = backdrop.querySelector<HTMLButtonElement>(
            "[data-annual-share-publish]",
          );
          if (submitBtn) submitBtn.disabled = submitting || !liveCheck.ok;
        });

        inputEl.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !ev.isComposing) {
            ev.preventDefault();
            void handlePublishOfficial();
          }
        });

        bodyNodes.push(
          h(
            document,
            "div",
            { className: "ar-share-field" },
            h(
              document,
              "div",
              { className: "ar-share-field__label-row" },
              h(
                document,
                "span",
                { className: "ar-share-field__label" },
                zh ? "为自己命名一个专属地址" : "Claim your personal share address",
              ),
              h(
                document,
                "span",
                { className: "ar-share-field__ttl" },
                zh ? "免费认领 · 默认 30 天" : "Free · 30 days",
              ),
            ),
            h(
              document,
              "div",
              { className: showValidationError ? "ar-url-box is-invalid" : "ar-url-box" },
              h(document, "span", { className: "ar-url-box__prefix" }, "https://"),
              inputEl,
              clearBtn,
              h(
                document,
                "span",
                { className: "ar-url-box__suffix" },
                `.${baseDomain}/${fixedPath}/`,
              ),
            ),
            h(
              document,
              "div",
              { className: "ar-share-field__meta" },
              h(
                document,
                "span",
                {
                  className: showValidationError
                    ? "ar-share-field__hint is-error"
                    : "ar-share-field__hint",
                  "data-annual-share-hint": "true",
                },
                showValidationError
                  ? formatSubdomainHint(check, zh)
                  : zh
                    ? `认领后将自动成为你的个人域名，后缀 /${fixedPath}/ 已为你固定`
                    : `Becomes your personal domain with fixed /${fixedPath}/ path`,
              ),
              h(
                document,
                "span",
                { className: "ar-share-field__count", "data-annual-share-count": "true" },
                `${subdomainInput.trim().length}/32`,
              ),
            ),
          ),
        );
      }

      bodyNodes.push(renderPrivacySwitches());

      if (infoText) {
        bodyNodes.push(h(document, "div", { className: "ar-share-banner is-info" }, infoText));
      }
      if (errorText) {
        bodyNodes.push(h(document, "div", { className: "ar-share-banner" }, errorText));
      }

      const publishBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "ar-share-primary-btn",
          disabled: submitting || (!claimedSubdomain && !getTargetSubdomain()),
          "data-annual-share-publish": "true",
        },
        createRendererSettingsIcon("sparkles", 15),
        h(
          document,
          "span",
          {},
          submitting
            ? zh
              ? "正在生成并发布专属链接…"
              : "Publishing your share link…"
            : claimedSubdomain
              ? fill(zh ? "生成我的 {year} 分享链接" : "Publish My {year} Share Link", { year })
              : fill(zh ? "认领域名并生成 {year} 分享链接" : "Claim & Publish {year} Link", {
                  year,
                }),
        ),
      );
      publishBtn.addEventListener("click", () => void handlePublishOfficial());

      const localOnlyBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "ar-share-ghost-btn",
          disabled: submitting,
          "data-annual-share-local-only": "true",
        },
        h(document, "span", {}, zh ? "仅存到本地产物库（不公开）" : "Save to Local Artifacts Only"),
      );
      localOnlyBtn.addEventListener("click", () => void handleSaveLocalArtifactOnly());

      bodyNodes.push(
        h(
          document,
          "div",
          { className: "ar-share-actions" },
          publishBtn,
          h(document, "div", { className: "ar-share-secondary-row" }, localOnlyBtn),
        ),
      );
    } else {
      // Not logged in to CodexHost official account (offer Cloudflare BYO if configured, or local save)
      bodyNodes.push(
        h(
          document,
          "div",
          { className: "ar-url-locked" },
          h(
            document,
            "span",
            { className: "ar-url-locked__text" },
            `https://<your-name>.${baseDomain}/${fixedPath}/`,
          ),
        ),
        h(
          document,
          "div",
          { className: "ar-share-banner is-info" },
          zh
            ? "在「设置 → 账号」登录 CodexHost 账号即可免费认领专属域名并一键公网分享（默认 30 天有效）。你也可以先保存为本地互动网页产物。"
            : "Sign in under Settings → Account to claim a free personal domain and share publicly (30-day TTL), or save locally to Artifacts Library.",
        ),
        renderPrivacySwitches(),
      );

      if (infoText) {
        bodyNodes.push(h(document, "div", { className: "ar-share-banner is-info" }, infoText));
      }
      if (errorText) {
        bodyNodes.push(h(document, "div", { className: "ar-share-banner" }, errorText));
      }

      const actions: HTMLElement[] = [];
      if (statusLoadFailed) {
        const retryStatusBtn = h(
          document,
          "button",
          {
            type: "button",
            className: "ar-share-ghost-btn",
            disabled: submitting,
            "data-annual-share-retry-status": "true",
          },
          h(document, "span", {}, zh ? "重试检查域名状态" : "Retry Status Check"),
        );
        retryStatusBtn.addEventListener("click", () => loadShareStatus(true));
        actions.push(retryStatusBtn);
      }
      if (status?.cloudflareConfigured) {
        const cfBtn = h(
          document,
          "button",
          {
            type: "button",
            className: "ar-share-primary-btn",
            disabled: submitting,
            "data-annual-share-cloudflare": "true",
          },
          h(
            document,
            "span",
            {},
            submitting
              ? zh
                ? "正在部署到 Cloudflare…"
                : "Deploying to Cloudflare…"
              : zh
                ? "使用自有 Cloudflare 发布分享"
                : "Publish with Your Cloudflare",
          ),
        );
        cfBtn.addEventListener("click", () => void handlePublishCloudflare());
        actions.push(cfBtn);
      }

      const localBtn = h(
        document,
        "button",
        {
          type: "button",
          className: status?.cloudflareConfigured ? "ar-share-ghost-btn" : "ar-share-primary-btn",
          disabled: submitting,
          "data-annual-share-local-only": "true",
        },
        h(
          document,
          "span",
          {},
          savedLocalOnlyArtifactId
            ? zh
              ? "再次更新本地产物"
              : "Update Local Artifact"
            : zh
              ? "存为本地互动网页产物"
              : "Save to Local Artifacts Library",
        ),
      );
      localBtn.addEventListener("click", () => void handleSaveLocalArtifactOnly());
      actions.push(localBtn);

      bodyNodes.push(h(document, "div", { className: "ar-share-actions" }, ...actions));
    }

    const card = h(document, "div", { className: "ar-share-card" }, header, ...bodyNodes);
    const existingFireworks = backdrop.querySelector<HTMLCanvasElement>(".ar-share-fireworks");
    backdrop.replaceChildren(card);
    if (existingFireworks) backdrop.append(existingFireworks);
  }

  function loadShareStatus(showLoadingSpinner: boolean): void {
    if (disposed) return;
    if (showLoadingSpinner) {
      loadingStatus = true;
      errorText = null;
      statusLoadFailed = false;
      render();
    }
    const req = withTimeoutSignal(modalController.signal, SHARE_STATUS_TIMEOUT_MS);
    void transport
      .getShareStatus(activeArtifact?.artifactId, req.signal)
      .then((res) => {
        if (disposed) return;
        applyLoadedStatus(res);
      })
      .catch((err) => {
        if (disposed || modalController.signal.aborted) return;
        // Only surface failure when we do not already have a prefetched snapshot.
        if (!status) {
          statusLoadFailed = true;
          errorText = req.didTimeout()
            ? zh
              ? "检查专属域名状态超时，请点下方重试，或直接存为本地互动网页产物。"
              : "Checking share domain timed out. Retry below or save locally to Artifacts."
            : err instanceof Error
              ? err.message
              : String(err);
        }
      })
      .finally(() => {
        req.cleanup();
        if (!disposed) {
          loadingStatus = false;
          render();
        }
      });
  }

  container.append(backdrop);
  render();

  // If no prefetched status exists, fetch immediately with timeout; if prefetched, refresh quietly.
  loadShareStatus(initialStatus === null);

  return { dispose };
}
