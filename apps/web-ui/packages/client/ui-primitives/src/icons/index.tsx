/**
 * Shared current-color product icons backed by Hugeicons Free via {@link UiIcon}.
 * Names identify the glyph and weight; rendered size remains a prop instead of part
 * of the component name.
 */
import {
  Add01Icon,
  Alert02Icon,
  AlertCircleIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  ArrowRightFromLineIcon,
  ArrowUp01Icon,
  ArrowUp02Icon,
  ArrowUpRight01Icon,
  Atom02Icon,
  Attachment01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckListIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  CornerDownLeftIcon,
  DatabaseSettingIcon,
  Delete02Icon,
  Download04Icon,
  File02Icon,
  FileStarIcon,
  FoldVerticalIcon,
  Folder01Icon,
  FolderAddIcon,
  FolderOpenIcon,
  GitBranchIcon,
  Globe02Icon,
  HashtagIcon,
  HelpCircleIcon,
  InboxDownloadIcon,
  InformationCircleIcon,
  LayoutTwoColumnIcon,
  LeftToRightListBulletIcon,
  Link02Icon,
  LoaderCircleIcon,
  Message01Icon,
  Mic01Icon,
  MoreHorizontalIcon,
  NoteEditIcon,
  PauseCircleIcon,
  PencilEdit02Icon,
  PinIcon,
  PlayCircleIcon,
  PuzzleIcon,
  RefreshIcon,
  Search01Icon,
  SentIcon,
  Settings02Icon,
  Share01Icon,
  Share02Icon,
  Shield01Icon,
  SidebarLeftIcon,
  SlidersHorizontalIcon,
  SourceCodeIcon,
  SparklesIcon,
  SplitIcon,
  StopIcon,
  Target02Icon,
  TextWrapIcon,
  Tick02Icon,
  UserMultiple02Icon,
} from "@hugeicons/core-free-icons";
import type { UiIconData } from "../UiIcon.tsx";
import {
  createUiIcon,
  UI_ICON_MEDIUM_STROKE_WIDTH,
  type CreateUiIconDefaults,
} from "./create-ui-icon.tsx";

export type { IconProps } from "./props.ts";
export { IconCursorPointer, type IconCursorPointerProps } from "./cursor-pointer.tsx";

/** Shared shield contour used by composite icons outside this module. */
export const SHIELD_OUTLINE_PATH =
  "M6.80132 2.14853C7.70663 1.80917 8.70422 1.80919 9.60952 2.14859L14.1296 3.84317V7.11961C14.1296 11.6089 10.7615 13.5975 8.20543 14.5779C5.64931 13.5975 2.28052 11.6089 2.28052 7.11961V3.84317L6.80132 2.14853Z";

/** Regular stroke width used by 16px custom SVG composite icons (PermissionIcon, ReferenceIcon, BrowserBody). */
export const ICON_REGULAR_STROKE = 1.2;

/** Medium stroke width used by emphasized 16px custom SVG composite icons. */
export const ICON_MEDIUM_STROKE = 1.4;

const regular = (icon: UiIconData, defaults?: Omit<CreateUiIconDefaults, "strokeWidth">) =>
  createUiIcon(icon, defaults);

const medium = (icon: UiIconData, defaults?: Omit<CreateUiIconDefaults, "strokeWidth">) =>
  createUiIcon(icon, { ...defaults, strokeWidth: UI_ICON_MEDIUM_STROKE_WIDTH });

/* ==================== Sidebar, Workspaces & Sessions ==================== */

export const IconPanelLeftOutlineRegular = regular(SidebarLeftIcon);
export const IconPanelLeftOutlineMedium = medium(SidebarLeftIcon);

export const IconNewChatOutlineRegular = regular(PencilEdit02Icon);
export const IconNewChatOutlineMedium = medium(PencilEdit02Icon);

export const IconSettingsOutlineRegular = regular(Settings02Icon);
export const IconSettingsOutlineMedium = medium(Settings02Icon);

export const IconSlidersTwoOutlineRegular = regular(SlidersHorizontalIcon);
export const IconSlidersTwoOutlineMedium = medium(SlidersHorizontalIcon);

export const IconFolderCloseRegular = regular(Folder01Icon);
export const IconFolderCloseMedium = medium(Folder01Icon);

export const IconFolderOpenRegular = regular(FolderOpenIcon);
export const IconFolderOpenMedium = medium(FolderOpenIcon);

export const IconFolderOpenOutlineRegular = regular(FolderOpenIcon);
export const IconFolderOpenOutlineMedium = medium(FolderOpenIcon);

export const IconProjectAddOutlineRegular = regular(FolderAddIcon);
export const IconProjectAddOutlineMedium = medium(FolderAddIcon);

export const IconArchiveOutlineRegular = regular(ArchiveIcon, { size: 20 });
export const IconArchiveOutlineMedium = medium(ArchiveIcon, { size: 20 });

export const IconUnarchiveOutlineRegular = regular(ArchiveRestoreIcon, { size: 20 });
export const IconUnarchiveOutlineMedium = medium(ArchiveRestoreIcon, { size: 20 });

export const IconPinOutlineRegular = regular(PinIcon);
export const IconPinOutlineMedium = medium(PinIcon);

export const IconPinFillRegular = regular(PinIcon, { fill: "currentColor" });
export const IconPinFillMedium = medium(PinIcon, { fill: "currentColor" });

export const IconBranchOutlineRegular = regular(GitBranchIcon);
export const IconBranchOutlineMedium = medium(GitBranchIcon);

const HORIZONTAL_FORK_STYLE = { transform: "rotate(90deg)" } as const;

export const IconForkOutlineRegular = regular(SplitIcon, { style: HORIZONTAL_FORK_STYLE });
export const IconForkOutlineMedium = medium(SplitIcon, { style: HORIZONTAL_FORK_STYLE });

export const IconQueueOutlineRegular = regular(Message01Icon, { size: 14 });
export const IconQueueOutlineMedium = medium(Message01Icon, { size: 14 });

export const IconClockOutlineRegular = regular(Clock01Icon);
export const IconClockOutlineMedium = medium(Clock01Icon);

export const IconUsersOutlineRegular = regular(UserMultiple02Icon);
export const IconUsersOutlineMedium = medium(UserMultiple02Icon);

/* ==================== Chat, Composer, Editor & Tools ==================== */

export const IconSendOutlineRegular = regular(ArrowUp02Icon, { size: 14 });
export const IconSendOutlineMedium = medium(ArrowUp02Icon, { size: 14 });

export const IconPaperPlaneOutlineRegular = regular(SentIcon, { size: 14 });
export const IconPaperPlaneOutlineMedium = medium(SentIcon, { size: 14 });

export const IconPaperclipOutlineRegular = regular(Attachment01Icon);
export const IconPaperclipOutlineMedium = medium(Attachment01Icon);

export const IconMicrophoneOutlineRegular = regular(Mic01Icon);
export const IconMicrophoneOutlineMedium = medium(Mic01Icon);

export const IconStopFillRegular = regular(StopIcon, { fill: "currentColor" });
export const IconStopFillMedium = medium(StopIcon, { fill: "currentColor" });

export const IconCopyOutlineRegular = regular(Copy01Icon);
export const IconCopyOutlineMedium = medium(Copy01Icon);

export const IconEditOutlineRegular = regular(PencilEdit02Icon);
export const IconEditOutlineMedium = medium(PencilEdit02Icon);

export const IconTrashOutlineRegular = regular(Delete02Icon);
export const IconTrashOutlineMedium = medium(Delete02Icon);

export const IconShareOutlineRegular = regular(Share01Icon);
export const IconShareOutlineMedium = medium(Share01Icon);

export const IconDownloadOutlineRegular = regular(Download04Icon);
export const IconDownloadOutlineMedium = medium(Download04Icon);

export const IconLinkOutlineRegular = regular(Link02Icon);
export const IconLinkOutlineMedium = medium(Link02Icon);

export const IconCornerDownLeftOutlineRegular = regular(CornerDownLeftIcon);
export const IconCornerDownLeftOutlineMedium = medium(CornerDownLeftIcon);

export const IconSwapOutlineRegular = regular(ArrowReloadHorizontalIcon);
export const IconSwapOutlineMedium = medium(ArrowReloadHorizontalIcon);

export const IconCompareSplitOutlineRegular = regular(LayoutTwoColumnIcon);
export const IconCompareSplitOutlineMedium = medium(LayoutTwoColumnIcon);

export const IconBrowseOutlineRegular = regular(File02Icon);
export const IconBrowseOutlineMedium = medium(File02Icon);

export const IconPlanOutlineRegular = regular(NoteEditIcon, { size: 14 });
export const IconPlanOutlineMedium = medium(NoteEditIcon, { size: 14 });

export const IconChecklistOutlineRegular = regular(CheckListIcon, { size: 14 });
export const IconChecklistOutlineMedium = medium(CheckListIcon, { size: 14 });

export const IconFlatListOutlineRegular = regular(LeftToRightListBulletIcon);
export const IconFlatListOutlineMedium = medium(LeftToRightListBulletIcon);

export const IconWrapLinesOutlineRegular = regular(TextWrapIcon);
export const IconWrapLinesOutlineMedium = medium(TextWrapIcon);

export const IconWrapFillRegular = regular(TextWrapIcon);
export const IconWrapFillMedium = medium(TextWrapIcon);

export const IconNowrapFillRegular = regular(ArrowRightFromLineIcon);
export const IconNowrapFillMedium = medium(ArrowRightFromLineIcon);

export const IconApiOutlineRegular = regular(ComputerTerminal01Icon, { size: 14 });
export const IconApiOutlineMedium = medium(ComputerTerminal01Icon, { size: 14 });

export const IconCodeOutlineRegular = regular(HashtagIcon);
export const IconCodeOutlineMedium = medium(HashtagIcon);

export const IconInspectOutlineRegular = regular(SourceCodeIcon, { size: 12 });
export const IconInspectOutlineMedium = medium(SourceCodeIcon, { size: 12 });

export const IconThinkOutlineRegular = regular(Atom02Icon);
export const IconThinkOutlineMedium = medium(Atom02Icon);

export const IconSparkleRegular = regular(SparklesIcon);
export const IconSparkleMedium = medium(SparklesIcon);

export const IconSkillOutlineRegular = regular(FileStarIcon);
export const IconSkillOutlineMedium = medium(FileStarIcon);

export const IconGoalOutlineRegular = regular(Target02Icon);
export const IconGoalOutlineMedium = medium(Target02Icon);

export const IconAgentPresetOutlineRegular = regular(Share02Icon);
export const IconAgentPresetOutlineMedium = medium(Share02Icon);

export const IconContextInjectionOutlineRegular = regular(InboxDownloadIcon);
export const IconContextInjectionOutlineMedium = medium(InboxDownloadIcon);

export const IconDataOutlineRegular = regular(DatabaseSettingIcon);
export const IconDataOutlineMedium = medium(DatabaseSettingIcon);

export const IconCordisPluginOutlineRegular = regular(PuzzleIcon, { size: 14 });
export const IconCordisPluginOutlineMedium = medium(PuzzleIcon, { size: 14 });

export const IconCompactOutlineRegular = regular(FoldVerticalIcon);
export const IconCompactOutlineMedium = medium(FoldVerticalIcon);

/* ==================== Navigation, Status, Media & Overlays ==================== */

export const IconChevronDownOutlineRegular = regular(ArrowDown01Icon, { size: 14 });
export const IconChevronDownOutlineMedium = medium(ArrowDown01Icon, { size: 14 });

export const IconChevronUpOutlineRegular = regular(ArrowUp01Icon, { size: 14 });
export const IconChevronUpOutlineMedium = medium(ArrowUp01Icon, { size: 14 });

export const IconChevronLeftOutlineRegular = regular(ArrowLeft01Icon, { size: 14 });
export const IconChevronLeftOutlineMedium = medium(ArrowLeft01Icon, { size: 14 });

export const IconChevronRightOutlineRegular = regular(ArrowRight01Icon, { size: 14 });
export const IconChevronRightOutlineMedium = medium(ArrowRight01Icon, { size: 14 });

export const IconRightUpOutlineRegular = regular(ArrowUpRight01Icon);
export const IconRightUpOutlineMedium = medium(ArrowUpRight01Icon);

export const IconPlusOutlineRegular = regular(Add01Icon);
export const IconPlusOutlineMedium = medium(Add01Icon);

export const IconCloseOutlineRegular = regular(Cancel01Icon);
export const IconCloseOutlineMedium = medium(Cancel01Icon);

export const IconCloseFillRegular = regular(Cancel01Icon, { size: 14 });
export const IconCloseFillMedium = medium(Cancel01Icon, { size: 14 });

export const IconCloseCircleFillRegular = regular(CancelCircleIcon);
export const IconCloseCircleFillMedium = medium(CancelCircleIcon);

export const IconCheckOutlineRegular = regular(Tick02Icon);
export const IconCheckOutlineMedium = medium(Tick02Icon);

export const IconCheckCircleOutlineRegular = regular(CheckmarkCircle02Icon);
export const IconCheckCircleOutlineMedium = medium(CheckmarkCircle02Icon);

export const IconCheckCircleFillRegular = regular(CheckmarkCircle02Icon);
export const IconCheckCircleFillMedium = medium(CheckmarkCircle02Icon);

export const IconEllipsisOutlineRegular = regular(MoreHorizontalIcon);
export const IconEllipsisOutlineMedium = medium(MoreHorizontalIcon);

export const IconSearchOutlineRegular = regular(Search01Icon);
export const IconSearchOutlineMedium = medium(Search01Icon);

export const IconRefreshOutlineRegular = regular(RefreshIcon);
export const IconRefreshOutlineMedium = medium(RefreshIcon);

export const IconLoadingOutlineRegular = regular(LoaderCircleIcon);
export const IconLoadingOutlineMedium = medium(LoaderCircleIcon);

export const IconGlobeOutlineRegular = regular(Globe02Icon, { size: 14 });
export const IconGlobeOutlineMedium = medium(Globe02Icon, { size: 14 });

export const IconShieldOutlineRegular = regular(Shield01Icon);
export const IconShieldOutlineMedium = medium(Shield01Icon);

export const IconInfoOutlineRegular = regular(InformationCircleIcon, { size: 14 });
export const IconInfoOutlineMedium = medium(InformationCircleIcon, { size: 14 });

export const IconQuestionOutlineRegular = regular(HelpCircleIcon, { size: 14 });
export const IconQuestionOutlineMedium = medium(HelpCircleIcon, { size: 14 });

export const IconWarningOutlineRegular = regular(AlertCircleIcon);
export const IconWarningOutlineMedium = medium(AlertCircleIcon);

export const IconWarningTriangleOutlineRegular = regular(Alert02Icon);
export const IconWarningTriangleOutlineMedium = medium(Alert02Icon);

export const IconPlayOutlineRegular = regular(PlayCircleIcon);
export const IconPlayOutlineMedium = medium(PlayCircleIcon);

export const IconPauseOutlineRegular = regular(PauseCircleIcon);
export const IconPauseOutlineMedium = medium(PauseCircleIcon);
