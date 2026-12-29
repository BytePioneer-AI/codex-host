import type {
  UpdateCheckResult,
  UpdateReleaseHistoryEntry,
  UpdateReleaseHistoryResult,
} from "@codexhost/shared-contracts";

import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsLocale, RendererSettingsMessages } from "./localization.js";
import { formatReleaseAnnouncementDate } from "./release-announcement-dialog.js";
import {
  createReleaseNotesElement,
  extractReleaseNotesSummary,
  selectLocalizedReleaseNotes,
} from "./release-notes.js";

function fallbackHistoryEntriesFromCheck(
  result: UpdateCheckResult | null,
): readonly UpdateReleaseHistoryEntry[] {
  if (!result?.releaseNotes) return [];
  const version =
    result.updateAvailable && result.latestVersion
      ? result.latestVersion
      : (result.latestVersion ?? result.currentVersion);
  if (!version || version === "0.0.0") return [];
  return [
    {
      version,
      publishedAt: null,
      releaseNotes: result.releaseNotes,
      releaseNotesUrl: result.releaseNotesUrl,
    },
  ];
}

export function mergeReleaseHistoryEntries(
  history: UpdateReleaseHistoryResult | null,
  check: UpdateCheckResult | null,
): { entries: readonly UpdateReleaseHistoryEntry[]; degraded: boolean } {
  const fromHistory = history?.releases ?? [];
  const fallback = fallbackHistoryEntriesFromCheck(check);
  if (fromHistory.length === 0) {
    return {
      entries: fallback,
      degraded: Boolean(history?.degraded && fallback.length > 0),
    };
  }
  // Ensure the latest check release (for example from R2/CNB before GitHub API updates)
  // appears at the top if not yet present in the GitHub Releases list.
  const entries = [...fromHistory];
  const latestFallback = fallback[0];
  if (
    latestFallback &&
    check?.updateAvailable &&
    !entries.some((item) => item.version === latestFallback.version)
  ) {
    entries.unshift(latestFallback);
  }
  return {
    entries,
    degraded: Boolean(history?.degraded && entries.length <= 1),
  };
}

function formatReleaseDate(publishedAt: string | null, locale: RendererSettingsLocale): string {
  if (!publishedAt) return "";
  return formatReleaseAnnouncementDate(publishedAt, locale);
}

export interface ReleaseTimelineController {
  render(params: {
    readonly check: UpdateCheckResult | null;
    readonly history: UpdateReleaseHistoryResult | null;
    readonly loading: boolean;
  }): void;
}

export function createReleaseTimelineController(options: {
  readonly container: HTMLElement;
  readonly messages: RendererSettingsMessages;
  readonly releasesUrl: string;
}): ReleaseTimelineController {
  const { container, messages, releasesUrl } = options;
  const document = container.ownerDocument;
  let expandedVersions = new Set<string>();
  let hasInitializedExpanded = false;

  return {
    render({ check, history, loading }) {
      const { entries, degraded } = mergeReleaseHistoryEntries(history, check);
      container.replaceChildren();
      if (entries.length === 0 && !loading) {
        return;
      }

      if (!hasInitializedExpanded && entries.length > 0) {
        expandedVersions = new Set([entries[0]!.version]);
        hasInitializedExpanded = true;
      } else if (entries.length > 0) {
        const validVersions = new Set(entries.map((entry) => entry.version));
        for (const version of [...expandedVersions]) {
          if (!validVersions.has(version)) expandedVersions.delete(version);
        }
        if (expandedVersions.size === 0) {
          expandedVersions.add(entries[0]!.version);
        }
      }

      const notesHeader = document.createElement("div");
      notesHeader.className = "settings-update-notes-header";
      const notesHeadingGroup = document.createElement("div");
      notesHeadingGroup.className = "settings-update-notes-heading";
      const notesTitle = document.createElement("h2");
      notesTitle.className = "settings-update-group__title";
      notesTitle.textContent = messages.updateNotesTitle;
      notesHeadingGroup.append(notesTitle);
      if (entries.length > 0) {
        const countPill = document.createElement("span");
        countPill.className = "settings-update-notes-count";
        countPill.textContent =
          entries.length === 1
            ? messages.updateHistoryCountOne
            : messages.updateHistoryCount.replace("{count}", String(entries.length));
        notesHeadingGroup.append(countPill);
      }
      notesHeader.append(notesHeadingGroup);

      const releasesHeaderLink = document.createElement("a");
      releasesHeaderLink.className = "settings-update-releases-link";
      releasesHeaderLink.href = check?.releaseNotesUrl || releasesUrl;
      releasesHeaderLink.target = "_blank";
      releasesHeaderLink.rel = "noopener noreferrer";
      releasesHeaderLink.append(
        messages.updateReleasesRowTitle,
        createRendererSettingsIcon("external-link", 13),
      );
      notesHeader.append(releasesHeaderLink);
      container.append(notesHeader);

      if (entries.length === 0 && loading) {
        const loadingCard = document.createElement("div");
        loadingCard.className = "settings-update-timeline settings-update-timeline--loading";
        loadingCard.textContent = messages.updateHistoryLoading;
        container.append(loadingCard);
        return;
      }

      const timeline = document.createElement("div");
      timeline.className = "settings-update-timeline";

      entries.forEach((entry, index) => {
        const isCurrent = Boolean(check?.currentVersion && entry.version === check.currentVersion);
        const isNewerAvailable = Boolean(
          check?.updateAvailable && check.latestVersion && entry.version === check.latestVersion,
        );
        const isExpanded = expandedVersions.has(entry.version);
        const localizedMarkdown = entry.releaseNotes
          ? selectLocalizedReleaseNotes(entry.releaseNotes, messages.locale)
          : "";
        const summaryPreview = localizedMarkdown
          ? extractReleaseNotesSummary(localizedMarkdown, 140)
          : null;
        const dateLabel = formatReleaseDate(entry.publishedAt, messages.locale);

        const item = document.createElement("article");
        item.className = "settings-update-release";
        item.dataset.version = entry.version;
        item.dataset.expanded = isExpanded ? "true" : "false";
        item.dataset.first = index === 0 ? "true" : "false";
        item.dataset.last = index === entries.length - 1 ? "true" : "false";
        const nodeKind = isNewerAvailable ? "available" : isCurrent ? "current" : "history";
        item.dataset.node = nodeKind;

        const rail = document.createElement("div");
        rail.className = "settings-update-release__rail";
        rail.setAttribute("aria-hidden", "true");
        const node = document.createElement("span");
        node.className = "settings-update-release__node";
        rail.append(node);

        const main = document.createElement("div");
        main.className = "settings-update-release__main";

        const trigger = document.createElement("button");
        trigger.type = "button";
        trigger.className = "settings-update-release__trigger";
        trigger.setAttribute("aria-expanded", String(isExpanded));

        const triggerRow = document.createElement("div");
        triggerRow.className = "settings-update-release__head";
        const versionCluster = document.createElement("div");
        versionCluster.className = "settings-update-release__version-group";

        const versionLabel = document.createElement("span");
        versionLabel.className = "settings-update-release__version";
        versionLabel.textContent = `v${entry.version}`;
        versionCluster.append(versionLabel);

        if (isNewerAvailable) {
          const newTag = document.createElement("span");
          newTag.className = "settings-update-release__tag settings-update-release__tag--new";
          newTag.textContent = messages.updateVersionNewTag;
          versionCluster.append(newTag);
        }
        if (isCurrent) {
          const currentTag = document.createElement("span");
          currentTag.className =
            "settings-update-release__tag settings-update-release__tag--current";
          currentTag.textContent = messages.updateVersionCurrentTag;
          versionCluster.append(currentTag);
        }

        const rightMeta = document.createElement("div");
        rightMeta.className = "settings-update-release__meta";
        if (dateLabel) {
          const dateEl = document.createElement("time");
          dateEl.className = "settings-update-release__date";
          if (entry.publishedAt) dateEl.dateTime = entry.publishedAt;
          dateEl.textContent = dateLabel;
          rightMeta.append(dateEl);
        }
        const chevron = createRendererSettingsIcon("chevron-down", 14);
        chevron.classList.add("settings-update-release__chevron");
        rightMeta.append(chevron);

        triggerRow.append(versionCluster, rightMeta);
        trigger.append(triggerRow);

        let previewEl: HTMLParagraphElement | null = null;
        if (summaryPreview) {
          previewEl = document.createElement("p");
          previewEl.className = "settings-update-release__preview";
          previewEl.textContent = summaryPreview;
          previewEl.hidden = isExpanded;
          trigger.append(previewEl);
        }

        const body = document.createElement("div");
        body.className = "settings-update-release__body";
        body.hidden = !isExpanded;
        let bodyRendered = false;
        const ensureBodyRendered = (): void => {
          if (bodyRendered) return;
          bodyRendered = true;
          if (localizedMarkdown) {
            body.append(createReleaseNotesElement(document, localizedMarkdown));
          } else {
            const empty = document.createElement("p");
            empty.className = "settings-update-release__empty";
            empty.textContent = messages.updateHistoryNoNotes;
            body.append(empty);
          }
          if (entry.releaseNotesUrl) {
            const footer = document.createElement("div");
            footer.className = "settings-update-release__footer";
            const tagLink = document.createElement("a");
            tagLink.className = "settings-update-release__tag-link";
            tagLink.href = entry.releaseNotesUrl;
            tagLink.target = "_blank";
            tagLink.rel = "noopener noreferrer";
            tagLink.append(
              messages.updateHistoryViewOnGitHub.replace("{version}", entry.version),
              createRendererSettingsIcon("external-link", 12),
            );
            footer.append(tagLink);
            body.append(footer);
          }
        };

        if (isExpanded) {
          ensureBodyRendered();
        }

        trigger.addEventListener("click", () => {
          const nextExpanded = !expandedVersions.has(entry.version);
          if (nextExpanded) {
            expandedVersions.add(entry.version);
            ensureBodyRendered();
          } else {
            expandedVersions.delete(entry.version);
          }
          item.dataset.expanded = nextExpanded ? "true" : "false";
          trigger.setAttribute("aria-expanded", String(nextExpanded));
          body.hidden = !nextExpanded;
          if (previewEl) previewEl.hidden = nextExpanded;
        });

        main.append(trigger, body);
        item.append(rail, main);
        timeline.append(item);
      });

      container.append(timeline);

      if (degraded) {
        const hint = document.createElement("p");
        hint.className = "settings-update-notes-degraded";
        hint.append(createRendererSettingsIcon("info", 13), messages.updateHistoryDegradedHint);
        container.append(hint);
      }
    },
  };
}
