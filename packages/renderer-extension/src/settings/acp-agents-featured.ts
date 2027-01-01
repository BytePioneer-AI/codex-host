import { FEATURED_ACP_REGISTRY_AGENTS } from "@codexhost/shared-contracts";
import { formatAcpMessage, type AcpAgentsMessages } from "./acp-agents-messages.js";
import {
  ACP_BADGE_NEUTRAL,
  ACP_BTN_GHOST,
  ACP_BTN_TINTED_COMPACT,
  createAcpButton,
  createFeaturedAcpAgentIcon,
} from "./acp-agents-shared.js";
import { createRendererSettingsIcon } from "./icons.js";

export interface AcpFeaturedPanelOptions {
  readonly document: Document;
  readonly messages: AcpAgentsMessages;
  readonly onInstallFeatured: (agentId: string, opener: HTMLButtonElement) => void;
  readonly onOpenRegistry: (opener: HTMLButtonElement) => void;
  readonly onOpenCustom: (opener: HTMLButtonElement) => void;
}

export interface AcpFeaturedPanelController {
  readonly element: HTMLElement;
  setVisible(visible: boolean): void;
  setSummaryText(text: string): void;
  setRegistryTotalCount(count: number | null): void;
  setExcludedAgents(
    excludedHarnessIds: ReadonlySet<string>,
    excludedAgentIds: ReadonlySet<string>,
  ): void;
}

export function createAcpFeaturedPanel(
  options: AcpFeaturedPanelOptions,
): AcpFeaturedPanelController {
  const { document, messages, onInstallFeatured, onOpenRegistry, onOpenCustom } = options;

  const root = document.createElement("section");
  root.className = "border-t border-settings-divider bg-settings-panel text-settings-text";
  root.dataset.acpSummaryStrip = "true";
  root.hidden = true;

  const featuredBlock = document.createElement("div");
  featuredBlock.className = "border-b border-settings-divider";
  featuredBlock.dataset.acpFeaturedList = "true";

  const featuredHeader = document.createElement("div");
  featuredHeader.className =
    "flex items-center justify-between gap-2 border-b border-settings-divider bg-settings-subpanel-fill px-4 py-2";
  const featuredTitle = document.createElement("span");
  featuredTitle.className = "text-xs leading-4 font-medium text-settings-muted";
  featuredTitle.textContent = messages.featuredTitle;
  const featuredCount = document.createElement("span");
  featuredCount.className = "text-[11px] leading-4 text-settings-subtle tabular-nums";
  featuredHeader.append(featuredTitle, featuredCount);

  const featuredRows = document.createElement("div");
  featuredRows.className = "flex flex-col";
  featuredRows.setAttribute("role", "list");
  featuredRows.setAttribute("aria-label", messages.featuredTitle);
  featuredBlock.append(featuredHeader, featuredRows);

  const footer = document.createElement("div");
  footer.className =
    "flex flex-wrap items-center justify-between gap-2.5 bg-settings-subpanel-fill px-4 py-2.5";

  const summaryMeta = document.createElement("p");
  summaryMeta.className =
    "m-0 min-w-0 flex-1 text-xs leading-[18px] text-settings-muted tabular-nums";
  summaryMeta.dataset.acpSummaryStatus = "true";
  summaryMeta.textContent = messages.summaryDescription;

  const footerActions = document.createElement("div");
  footerActions.className = "flex shrink-0 flex-wrap items-center gap-1.5 max-sm:w-full";

  const browseBtn = document.createElement("button");
  browseBtn.type = "button";
  browseBtn.className = ACP_BTN_GHOST;
  browseBtn.dataset.acpOpenRegistry = "true";
  const browseLabel = document.createElement("span");
  browseLabel.className = "tabular-nums";
  browseLabel.textContent = messages.browseRegistryButton;
  browseBtn.append(
    createRendererSettingsIcon("layout-grid", 14),
    browseLabel,
    createRendererSettingsIcon("chevron-right", 14),
  );
  browseBtn.addEventListener("click", () => onOpenRegistry(browseBtn));

  const customBtn = createAcpButton(document, messages.customAcpButton, ACP_BTN_GHOST, "terminal");
  customBtn.dataset.acpOpenCustom = "true";
  customBtn.addEventListener("click", () => onOpenCustom(customBtn));

  footerActions.append(browseBtn, customBtn);
  footer.append(summaryMeta, footerActions);
  root.append(featuredBlock, footer);

  let renderedSignature = "";

  const renderFeaturedRows = (
    excludedHarnessIds: ReadonlySet<string>,
    excludedAgentIds: ReadonlySet<string>,
  ): void => {
    const visibleAgents = FEATURED_ACP_REGISTRY_AGENTS.filter(
      (featured) =>
        !excludedHarnessIds.has(featured.harnessId) && !excludedAgentIds.has(featured.agentId),
    );
    const signature = visibleAgents.map((item) => item.agentId).join(",");
    if (signature === renderedSignature) return;
    renderedSignature = signature;

    featuredRows.replaceChildren();
    if (visibleAgents.length === 0) {
      featuredBlock.hidden = true;
      return;
    }

    featuredBlock.hidden = false;
    featuredCount.textContent = formatAcpMessage(messages.featuredCount, {
      count: visibleAgents.length,
    });

    for (const featured of visibleAgents) {
      const row = document.createElement("div");
      row.className =
        "relative flex min-h-12 items-center justify-between gap-3 px-4 py-2 transition-colors hover:bg-settings-hover before:pointer-events-none before:absolute before:top-0 before:right-4 before:left-4 before:h-px before:bg-settings-divider first:before:hidden";
      row.setAttribute("role", "listitem");
      row.dataset.acpFeaturedAgent = featured.agentId;
      row.dataset.acpFeaturedHarness = featured.harnessId;

      const identity = document.createElement("div");
      identity.className = "flex min-w-0 flex-1 items-center gap-2.5";

      const iconWrap = document.createElement("span");
      iconWrap.className =
        "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-settings-text";
      iconWrap.setAttribute("aria-hidden", "true");
      iconWrap.dataset.acpFeaturedIcon = featured.agentId;
      iconWrap.append(createFeaturedAcpAgentIcon(document, featured, 18));

      const nameEl = document.createElement("span");
      nameEl.className = "truncate text-[13px] leading-5 font-medium text-settings-text";
      nameEl.textContent = featured.name;

      const acpBadge = document.createElement("span");
      acpBadge.className = ACP_BADGE_NEUTRAL;
      acpBadge.dataset.acpFeaturedBadge = "true";
      acpBadge.textContent = messages.featuredBadge;

      identity.append(iconWrap, nameEl, acpBadge);

      const installBtn = createAcpButton(
        document,
        messages.installButton,
        ACP_BTN_TINTED_COMPACT,
        "add",
      );
      installBtn.dataset.acpFeaturedInstall = featured.agentId;
      installBtn.setAttribute(
        "aria-label",
        formatAcpMessage(messages.featuredInstallAria, { name: featured.name }),
      );
      installBtn.addEventListener("click", () => onInstallFeatured(featured.agentId, installBtn));

      row.append(identity, installBtn);
      featuredRows.append(row);
    }
  };

  renderFeaturedRows(new Set(), new Set());

  return {
    element: root,
    setVisible(visible) {
      root.hidden = !visible;
    },
    setSummaryText(text) {
      summaryMeta.textContent = text;
    },
    setRegistryTotalCount(count) {
      browseLabel.textContent =
        count !== null && count > 0
          ? formatAcpMessage(messages.browseRegistryCountButton, { count })
          : messages.browseRegistryButton;
    },
    setExcludedAgents(excludedHarnessIds, excludedAgentIds) {
      renderFeaturedRows(excludedHarnessIds, excludedAgentIds);
    },
  };
}
