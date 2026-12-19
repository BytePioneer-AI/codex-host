/**
 * General and Appearance settings sections share the `settings.general.item`
 * preference ledger and group rows by domain so each page stays focused and
 * scannable.
 */
import { useId, useState } from "react";
import { DisclosureRow, IconSlidersTwoOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { SettingsKey } from "./locales.ts";
import { useRenderGeneralItem } from "./general-item-context.ts";
import css from "./GeneralSection.module.css";

interface PreferenceGroupSpec {
  readonly title: SettingsKey;
  readonly items: readonly string[];
}

const GENERAL_GROUPS: readonly PreferenceGroupSpec[] = [
  {
    title: "general.appAndNotifications",
    items: ["codexhost.notifications", "codexhost.pwa-install", "codexhost.codex-desktop"],
  },
  {
    title: "general.interaction",
    items: [
      "transcript-view",
      "developer-tools",
      "shortcuts",
      "link-opening",
      "browser-search-engine",
      "browser-address-opening",
      "composer-enter",
      "codexhost.composer-suggestions",
      "codexhost.voice",
    ],
  },
];

const APPEARANCE_GROUPS: readonly PreferenceGroupSpec[] = [
  {
    title: "appearance.languageAndTheme",
    items: ["language", "appearance", "codexhost.wallpaper"],
  },
  {
    title: "appearance.typographyAndZoom",
    items: ["font-size", "fonts", "codexhost.shell-zoom"],
  },
  {
    title: "appearance.sidebarAndSessions",
    items: [
      "workspace.thread-tree-style",
      "workspace.recent-navigation",
      "codexhost.group-chats-visibility",
      "sidebar.navigation-visibility",
      "codexhost.ops-preferences",
    ],
  },
];

const GENERAL_ADVANCED_ITEMS = ["codexhost.projectless-workspace-root"] as const;

const KNOWN_ITEMS = new Set([
  ...GENERAL_GROUPS.flatMap((group) => group.items),
  ...APPEARANCE_GROUPS.flatMap((group) => group.items),
  ...GENERAL_ADVANCED_ITEMS,
  "current-version",
]);

/** Registered row identities, supplied by the settings.general.item slot ledger. */
export interface GeneralSectionInjected {
  hooks: { items: HostObservable<readonly string[]> };
}

/** Full component props: section owner share plus the preference ledger hook. */
export type GeneralSectionComponentProps = PropsRuntime<"settings.section"> &
  PropsLocale<"settings"> &
  InjectFace<GeneralSectionInjected>;

function GroupedPreferencesSection({
  titleKey,
  descriptionKey,
  groups,
  includeUnknown,
  advancedItems = [],
  t,
  useItems,
}: {
  titleKey: SettingsKey;
  descriptionKey: SettingsKey;
  groups: readonly PreferenceGroupSpec[];
  includeUnknown: boolean;
  advancedItems?: readonly string[];
  t: GeneralSectionComponentProps["t"];
  useItems: GeneralSectionComponentProps["useItems"];
}) {
  const headingId = useId();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const renderItem = useRenderGeneralItem();
  const items = useItems((value) => value);
  const resolvedGroups = groups.map((group) => ({
    title: group.title,
    items: items.filter((id) => group.items.includes(id)),
  }));
  if (includeUnknown) {
    resolvedGroups.push({
      title: "general.other",
      items: items.filter((id) => !KNOWN_ITEMS.has(id)),
    });
  }
  const resolvedAdvancedItems = items.filter((id) => advancedItems.includes(id));

  return (
    <div className={css.section}>
      <header className={css.heading}>
        <h2 className={css.title}>{t(titleKey)}</h2>
        <p className={css.description}>{t(descriptionKey)}</p>
      </header>
      {resolvedGroups
        .filter((group) => group.items.length > 0)
        .map((group) => (
          <section
            className={css.group}
            key={group.title}
            aria-labelledby={`${headingId}-${group.title}`}
          >
            <h3 className={css.groupTitle} id={`${headingId}-${group.title}`}>
              {t(group.title)}
            </h3>
            <div className={css.card}>
              {group.items.map((id) => (
                <div className={css.item} key={id}>
                  {renderItem(id)}
                </div>
              ))}
            </div>
          </section>
        ))}
      {resolvedAdvancedItems.length > 0 && (
        <section className={css.advanced} aria-label={t("general.advanced")}>
          <DisclosureRow
            icon={<IconSlidersTwoOutlineRegular />}
            title={t("general.advanced")}
            open={advancedOpen}
            expandable
            expandOnRowClick
            rowClassName={css.advancedRow}
            titleClassName={css.advancedTitle}
            onToggle={() => setAdvancedOpen((value) => !value)}
          >
            <div className={css.card}>
              {resolvedAdvancedItems.map((id) => (
                <div className={css.item} key={id}>
                  {renderItem(id)}
                </div>
              ))}
            </div>
          </DisclosureRow>
        </section>
      )}
    </div>
  );
}

/**
 * Render the General section content column (notifications, app integration, interaction).
 * @param props - composed slot props (contract/slots.ts).
 * @returns the section element tree.
 */
export function GeneralSection({ t, useItems }: GeneralSectionComponentProps) {
  return (
    <GroupedPreferencesSection
      titleKey="general.nav"
      descriptionKey="general.description"
      groups={GENERAL_GROUPS}
      includeUnknown
      advancedItems={GENERAL_ADVANCED_ITEMS}
      t={t}
      useItems={useItems}
    />
  );
}

/**
 * Render the Appearance & display section content column (language, theme, typography, sidebar).
 * @param props - composed slot props (contract/slots.ts).
 * @returns the section element tree.
 */
export function AppearanceSection({ t, useItems }: GeneralSectionComponentProps) {
  return (
    <GroupedPreferencesSection
      titleKey="appearance.nav"
      descriptionKey="appearance.description"
      groups={APPEARANCE_GROUPS}
      includeUnknown={false}
      t={t}
      useItems={useItems}
    />
  );
}
