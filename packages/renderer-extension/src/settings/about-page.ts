import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import {
  CONTRIBUTORS_DATA_URL,
  contributorsFingerprint,
  fetchRemoteContributorsData,
  getCachedRemoteContributorsData,
  type ContributorEntry,
  type ContributorsDataset,
} from "./contributors-data.js";
import { mountContributorsPool } from "./contributors-pool.js";
import { getInitials, getMorandiColor } from "./contributors-pool-engine.js";
import { BUNDLED_CONTRIBUTORS_DATA } from "./contributors-snapshot.js";
import { createRendererColoredBrandMark } from "../renderer-brand-mark.js";
import { createGitHubStarControl } from "./github-star-control.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import type { RendererUpdateClient } from "./pages.js";
import { mountSponsorSection, type SponsorSettingsPageOptions } from "./sponsor-page.js";
import type { SponsorCreditEntry } from "./sponsor-messages.js";
import { runBoundedRendererUpdateRequest } from "./update-request.js";

const FEATURED_ROSTER_LIMIT = 8;

export interface AboutPageLinkConfig {
  readonly repositoryUrl: string;
  readonly releasesUrl: string;
  readonly issuesUrl: string;
  readonly createConsoleRow: (
    doc: Document,
    messages: RendererSettingsMessages,
    client: RendererUpdateClient | null,
  ) => HTMLElement | null;
  readonly remoteContributorsUrl?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly sponsorCredits?: readonly SponsorCreditEntry[];
  readonly sponsorOptions?: SponsorSettingsPageOptions;
}

function createAboutLinkRow(
  doc: Document,
  {
    title,
    description,
    href,
    meta,
  }: {
    title: string;
    description: string;
    href: string;
    meta?: string;
  },
): HTMLAnchorElement {
  const row = doc.createElement("a");
  row.className = "about-link-row";
  row.href = href;
  row.target = "_blank";
  row.rel = "noopener noreferrer";

  const copy = doc.createElement("span");
  copy.className = "about-link-copy";
  const titleEl = doc.createElement("strong");
  titleEl.className = "about-link-title";
  titleEl.textContent = title;
  const descEl = doc.createElement("span");
  descEl.className = "about-link-desc";
  descEl.textContent = description;
  copy.append(titleEl, descEl);

  const right = doc.createElement("span");
  right.className = "about-link-right";
  if (meta) {
    const metaEl = doc.createElement("span");
    metaEl.className = "about-link-meta";
    metaEl.textContent = meta;
    right.append(metaEl);
  }
  const arrow = doc.createElement("span");
  arrow.className = "about-link-arrow";
  arrow.setAttribute("aria-hidden", "true");
  arrow.append(createRendererSettingsIcon("external-link", 14));
  right.append(arrow);

  row.append(copy, right);
  return row;
}

function populateContributorAvatar(
  doc: Document,
  container: HTMLElement,
  entry: ContributorEntry,
): void {
  container.style.background = getMorandiColor(entry.login);
  const initial = doc.createElement("span");
  initial.className = "about-roster-initial";
  initial.textContent = getInitials(entry.login);
  container.append(initial);

  const img = doc.createElement("img");
  img.className = "about-roster-avatar-img";
  img.src = entry.avatar;
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.draggable = false;
  img.addEventListener("load", () => {
    if (img.naturalWidth > 0) img.classList.add("is-loaded");
  });
  img.addEventListener("error", () => {
    img.remove();
  });
  container.append(img);
  if (img.complete && img.naturalWidth > 0) {
    img.classList.add("is-loaded");
  }
}

function sortRosterContributors(list: readonly ContributorEntry[]): ContributorEntry[] {
  return [...list].sort(
    (a, b) =>
      b.prs - a.prs || b.contributions - a.contributions || a.firstTagIndex - b.firstTagIndex,
  );
}

function createFeaturedRosterItem(
  doc: Document,
  entry: ContributorEntry,
  messages: RendererSettingsMessages,
): HTMLAnchorElement {
  const row = doc.createElement("a");
  row.className = "about-roster-card";
  row.href = entry.url;
  row.target = "_blank";
  row.rel = "noopener noreferrer";

  const avatar = doc.createElement("span");
  avatar.className = "about-roster-avatar";
  avatar.dataset.tier = entry.tier;
  populateContributorAvatar(doc, avatar, entry);

  const info = doc.createElement("span");
  info.className = "about-roster-info";

  const nameRow = doc.createElement("span");
  nameRow.className = "about-roster-name-row";
  const login = doc.createElement("strong");
  login.className = "about-roster-login";
  login.textContent = `@${entry.login}`;
  const firstTag = doc.createElement("span");
  firstTag.className = "about-roster-since";
  firstTag.textContent = entry.firstTag;
  nameRow.append(login, firstTag);

  const stats = doc.createElement("span");
  stats.className = "about-roster-stats";
  const parts: string[] = [];
  if (entry.prs > 0) {
    parts.push(`${entry.prs.toLocaleString()} ${messages.aboutContributors.prsUnit}`);
  }
  parts.push(`${entry.contributions.toLocaleString()} ${messages.aboutContributors.commitsUnit}`);
  stats.textContent = parts.join(" · ");

  info.append(nameRow, stats);

  const arrow = doc.createElement("span");
  arrow.className = "about-roster-arrow";
  arrow.setAttribute("aria-hidden", "true");
  arrow.textContent = "↗";

  row.append(avatar, info, arrow);
  return row;
}

function createCompactRosterChip(
  doc: Document,
  entry: ContributorEntry,
  messages: RendererSettingsMessages,
): HTMLAnchorElement {
  const chip = doc.createElement("a");
  chip.className = "about-roster-chip";
  chip.href = entry.url;
  chip.target = "_blank";
  chip.rel = "noopener noreferrer";
  chip.title =
    entry.prs > 0
      ? `@${entry.login} · ${entry.prs} ${messages.aboutContributors.prsUnit} · ${entry.contributions} ${messages.aboutContributors.commitsUnit}`
      : `@${entry.login} · ${entry.contributions} ${messages.aboutContributors.commitsUnit}`;

  const avatar = doc.createElement("span");
  avatar.className = "about-roster-chip-avatar";
  populateContributorAvatar(doc, avatar, entry);

  const login = doc.createElement("span");
  login.className = "about-roster-chip-login";
  login.textContent = entry.login;

  const count = doc.createElement("span");
  count.className = "about-roster-chip-count";
  count.textContent = entry.prs > 0 ? `${entry.prs} PR` : `${entry.contributions}`;

  chip.append(avatar, login, count);
  return chip;
}

export function createAboutSettingsPage(
  messages: RendererSettingsMessages,
  getClient: () => RendererUpdateClient | null,
  config: AboutPageLinkConfig,
): RendererSettingsPageDefinition {
  const contribCopy = messages.aboutContributors;

  return Object.freeze({
    id: "about",
    label: messages.pageLabels.about,
    icon: "about",
    mount(context: RendererSettingsPageMountContext) {
      const doc = context.content.ownerDocument;
      const page = doc.createElement("div");
      page.className = "settings-about-page about-page";

      // 1. Page header
      const header = doc.createElement("header");
      header.className = "about-header";
      const heading = doc.createElement("h1");
      heading.className = "settings-section-label";
      heading.textContent = messages.pageLabels.about;
      const description = doc.createElement("p");
      description.className = "settings-page-description";
      description.textContent = messages.aboutDescription;
      header.append(heading, description);

      // 2. Hero brand card (TuffUI Surface Shell -> Panel)
      const heroShell = doc.createElement("div");
      heroShell.className = "about-shell";
      const heroPanel = doc.createElement("section");
      heroPanel.className = "about-panel about-hero-panel";

      const brand = doc.createElement("div");
      brand.className = "about-brand";
      const mark = doc.createElement("span");
      mark.className = "about-brand-mark";
      mark.append(createRendererColoredBrandMark(doc, 32));

      const brandMeta = doc.createElement("div");
      brandMeta.className = "about-brand-meta";
      const titleRow = doc.createElement("div");
      titleRow.className = "about-brand-title-row";
      const product = doc.createElement("strong");
      product.className = "about-product";
      product.textContent = "CodexHost";
      const versionBadge = doc.createElement("span");
      versionBadge.className = "settings-version-pill";
      versionBadge.hidden = true;
      titleRow.append(product, versionBadge);

      const tagline = doc.createElement("p");
      tagline.className = "about-tagline";
      tagline.textContent = messages.aboutTagline;
      brandMeta.append(titleRow, tagline);

      const client = getClient();
      const brandActions = createGitHubStarControl(doc, messages, client, context.signal, true);
      const sponsorSection = doc.createElement("section");
      sponsorSection.className = "about-sponsor-section";
      sponsorSection.dataset.aboutSponsorSection = "true";

      const sponsorButton = doc.createElement("button");
      sponsorButton.type = "button";
      sponsorButton.className = "settings-github-pill";
      const heartWrap = doc.createElement("span");
      heartWrap.style.display = "inline-flex";
      heartWrap.style.alignItems = "center";
      heartWrap.style.color = "light-dark(#e11d48, #fb7185)";
      heartWrap.setAttribute("aria-hidden", "true");
      heartWrap.append(createRendererSettingsIcon("heart", 14));
      const sponsorLabel = doc.createElement("span");
      sponsorLabel.textContent = messages.aboutSponsorButton;
      sponsorButton.append(heartWrap, sponsorLabel);
      sponsorButton.addEventListener("click", () => {
        sponsorSection.scrollIntoView?.({ behavior: "smooth", block: "start" });
      });
      brandActions.append(sponsorButton);
      brand.append(mark, brandMeta, brandActions);

      const heroSummary = doc.createElement("p");
      heroSummary.className = "about-hero-summary";
      heroSummary.textContent = messages.aboutParagraphs[0] ?? messages.aboutOpenSource;

      heroPanel.append(brand, heroSummary);
      heroShell.append(heroPanel);

      // 3. Visual Hero Stage: Interactive 2D Gravity Contributors Pool
      const poolHost = doc.createElement("div");
      poolHost.className = "about-pool-host";
      const remoteUrl =
        config.remoteContributorsUrl === undefined
          ? CONTRIBUTORS_DATA_URL
          : config.remoteContributorsUrl;
      let activeDataset: ContributorsDataset =
        (!config.fetchImpl && remoteUrl ? getCachedRemoteContributorsData(remoteUrl) : null) ??
        BUNDLED_CONTRIBUTORS_DATA;
      const poolController = mountContributorsPool(
        poolHost,
        activeDataset,
        contribCopy,
        context.signal,
      );

      // 4. Community Contributors Roster (featured top 8 + collapsible full wall)
      const rosterShell = doc.createElement("div");
      rosterShell.className = "about-shell";
      const rosterPanel = doc.createElement("section");
      rosterPanel.className = "about-panel about-roster-panel";

      const rosterHead = doc.createElement("div");
      rosterHead.className = "about-roster-head";
      const rosterHeadLeft = doc.createElement("div");
      const rosterTitle = doc.createElement("h2");
      rosterTitle.className = "about-section-heading";
      rosterTitle.textContent = contribCopy.rosterTitle;
      const rosterSub = doc.createElement("p");
      rosterSub.className = "about-section-sub";
      rosterHeadLeft.append(rosterTitle, rosterSub);
      rosterHead.append(rosterHeadLeft);

      const featuredGrid = doc.createElement("div");
      featuredGrid.className = "about-roster-grid";

      const restWrap = doc.createElement("div");
      restWrap.className = "about-roster-rest";
      restWrap.hidden = true;
      const restGrid = doc.createElement("div");
      restGrid.className = "about-roster-chips";
      restWrap.append(restGrid);

      const toggleRosterBtn = doc.createElement("button");
      toggleRosterBtn.type = "button";
      toggleRosterBtn.className = "about-roster-toggle";
      toggleRosterBtn.setAttribute("aria-expanded", "false");
      let rosterExpanded = false;

      const renderRoster = (dataset: ContributorsDataset): void => {
        const sorted = sortRosterContributors(dataset.contributors);
        const featured = sorted.slice(0, FEATURED_ROSTER_LIMIT);
        const rest = sorted.slice(FEATURED_ROSTER_LIMIT);

        rosterSub.textContent = contribCopy.rosterSummary(
          dataset.stats.contributors,
          dataset.stats.prs,
          dataset.stats.firstTag,
          dataset.stats.latestTag,
        );

        featuredGrid.replaceChildren(
          ...featured.map((entry) => createFeaturedRosterItem(doc, entry, messages)),
        );

        if (rest.length > 0) {
          toggleRosterBtn.hidden = false;
          toggleRosterBtn.textContent = rosterExpanded
            ? contribCopy.rosterCollapse
            : contribCopy.rosterExpand(dataset.stats.contributors);
          if (rosterExpanded) {
            restGrid.replaceChildren(
              ...rest.map((entry) => createCompactRosterChip(doc, entry, messages)),
            );
          } else {
            restGrid.replaceChildren();
          }
          restWrap.hidden = !rosterExpanded;
        } else {
          toggleRosterBtn.hidden = true;
          restWrap.hidden = true;
        }
      };

      toggleRosterBtn.addEventListener("click", () => {
        rosterExpanded = !rosterExpanded;
        toggleRosterBtn.setAttribute("aria-expanded", rosterExpanded ? "true" : "false");
        renderRoster(activeDataset);
      });

      renderRoster(activeDataset);
      rosterPanel.append(rosterHead, featuredGrid, restWrap, toggleRosterBtn);
      rosterShell.append(rosterPanel);

      // 5. Links & Tools card
      const linksShell = doc.createElement("div");
      linksShell.className = "about-shell";
      const linksPanel = doc.createElement("section");
      linksPanel.className = "about-panel about-links-panel";

      const linksTitle = doc.createElement("h2");
      linksTitle.className = "about-section-heading about-links-heading";
      linksTitle.textContent = messages.aboutLinksTitle;

      const linksList = doc.createElement("div");
      linksList.className = "about-links-list";
      linksList.append(
        createAboutLinkRow(doc, {
          title: messages.aboutRepository,
          description: messages.aboutRepositoryDescription,
          href: config.repositoryUrl,
          meta: "BytePioneer-AI/codex-host",
        }),
        createAboutLinkRow(doc, {
          title: messages.aboutReleases,
          description: messages.aboutReleasesDescription,
          href: config.releasesUrl,
        }),
        createAboutLinkRow(doc, {
          title: messages.aboutIssues,
          description: messages.aboutIssuesDescription,
          href: config.issuesUrl,
        }),
      );
      const consoleEntry = config.createConsoleRow(doc, messages, client);
      if (consoleEntry) linksList.append(consoleEntry);
      linksPanel.append(linksTitle, linksList);
      linksShell.append(linksPanel);

      const disposeSponsor = mountSponsorSection(
        {
          ...context,
          content: sponsorSection,
        },
        messages,
        config.sponsorCredits,
        {
          ...config.sponsorOptions,
          embedded: true,
        },
      );

      page.append(header, heroShell, poolHost, rosterShell, linksShell, sponsorSection);
      context.content.append(page);

      // Async version badge check (preserves existing contract)
      if (client) {
        void runBoundedRendererUpdateRequest(() => client.checkUpdate(), context.signal)
          .then((result) => {
            if (context.signal.aborted || !result?.currentVersion) return;
            versionBadge.textContent = `v${result.currentVersion}`;
            versionBadge.hidden = false;
          })
          .catch(() => {});
      }

      // Silent background refresh from Cloudflare R2 contributors.json
      if (remoteUrl) {
        const currentFp = contributorsFingerprint(activeDataset);
        void fetchRemoteContributorsData(remoteUrl, context.signal, config.fetchImpl).then(
          (remote) => {
            if (!remote || context.signal.aborted) return;
            if (contributorsFingerprint(remote) === currentFp) return;
            activeDataset = remote;
            poolController.updateDataset(remote);
            renderRoster(remote);
          },
        );
      }

      return () => {
        poolController.destroy();
        disposeSponsor();
      };
    },
  });
}
