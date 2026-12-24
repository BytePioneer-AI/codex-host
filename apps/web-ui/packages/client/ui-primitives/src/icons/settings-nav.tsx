/**
 * Settings navigation rail icons backed by Hugeicons Free via {@link UiIcon}.
 */
import {
  ChartColumnIcon,
  ContrastIcon,
  FavouriteIcon,
  Globe02Icon,
  InformationCircleIcon,
  Plug01Icon,
  PreferenceHorizontalIcon,
  PuzzleIcon,
  RefreshIcon,
  UserIcon,
  WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import { createUiIcon } from "./create-ui-icon.tsx";

/** Contrast / half-filled circle glyph for Appearance & display settings. */
export const IconSettingsAppearanceOutline = createUiIcon(ContrastIcon);

/** Plug glyph for Agents & Harness engines settings. */
export const IconSettingsAgentsOutline = createUiIcon(Plug01Icon);

/** Multi-agent collaboration workflow glyph. */
export const IconSettingsDelegationOutline = createUiIcon(WorkflowSquare01Icon);

/** User account & quota glyph. */
export const IconSettingsAccountsOutline = createUiIcon(UserIcon);

/** Column chart glyph for Usage statistics. */
export const IconSettingsUsageOutline = createUiIcon(ChartColumnIcon);

/** Horizontal sliders glyph for Resources / background session management. */
export const IconSettingsResourcesOutline = createUiIcon(PreferenceHorizontalIcon);

/** Globe glyph for Remote access & multi-host connectivity. */
export const IconSettingsRemoteOutline = createUiIcon(Globe02Icon);

/** Circular refresh/update arrow glyph for Updates. */
export const IconSettingsUpdatesOutline = createUiIcon(RefreshIcon);

/** Info circle glyph for About. */
export const IconSettingsAboutOutline = createUiIcon(InformationCircleIcon);

/** Heart glyph for Sponsor. */
export const IconSettingsSponsorOutline = createUiIcon(FavouriteIcon);

/** Puzzle piece glyph for dynamic extension settings pages. */
export const IconSettingsExtensionsOutline = createUiIcon(PuzzleIcon);
