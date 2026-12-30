/**
 * Settings navigation rail icons backed by Solar Icons via {@link UiIcon}.
 */
import {
  ChartIcon,
  ContrastIcon,
  GlobalIcon,
  InfoCircleIcon,
  PlugIcon,
  RefreshIcon,
  Tuning2Icon,
  UserIcon,
  Widget2Icon,
  WorkflowIcon,
} from "@solar-icons/react/linear";
import { createUiIcon } from "./create-ui-icon.tsx";

/** Contrast / half-filled circle glyph for Appearance & display settings. */
export const IconSettingsAppearanceOutline = createUiIcon(ContrastIcon);

/** Plug glyph for Agents & Harness engines settings. */
export const IconSettingsAgentsOutline = createUiIcon(PlugIcon);

/** Multi-agent collaboration workflow glyph. */
export const IconSettingsDelegationOutline = createUiIcon(WorkflowIcon);

/** User account & quota glyph. */
export const IconSettingsAccountsOutline = createUiIcon(UserIcon);

/** Column chart glyph for Usage statistics. */
export const IconSettingsUsageOutline = createUiIcon(ChartIcon);

/** Horizontal sliders glyph for Resources / background session management. */
export const IconSettingsResourcesOutline = createUiIcon(Tuning2Icon);

/** Globe glyph for Remote access & multi-host connectivity. */
export const IconSettingsRemoteOutline = createUiIcon(GlobalIcon);

/** Circular refresh/update arrow glyph for Updates. */
export const IconSettingsUpdatesOutline = createUiIcon(RefreshIcon);

/** Info circle glyph for About. */
export const IconSettingsAboutOutline = createUiIcon(InfoCircleIcon);

/** Puzzle piece glyph for dynamic extension settings pages. */
export const IconSettingsExtensionsOutline = createUiIcon(Widget2Icon);
