/**
 * Shared current-color product icons backed by Solar Icons via {@link UiIcon}.
 * Names identify the glyph and weight; rendered size remains a prop instead of part
 * of the component name.
 */
import { PinIcon as PinBoldIcon, StopIcon as StopBoldIcon } from "@solar-icons/react/bold";
import {
  AddIcon,
  AltArrowDownIcon,
  AltArrowLeftIcon,
  AltArrowRightIcon,
  AltArrowUpIcon,
  ArchiveIcon,
  ArchiveUpIcon,
  ArrowRightFromLineIcon,
  ArrowRightUpIcon,
  ArrowUpIcon,
  AtomIcon,
  ChatRoundDotsIcon,
  CheckCircleIcon,
  CheckIcon,
  ChecklistIcon,
  ChevronsDownUpIcon,
  ClipboardListIcon,
  ClockCircleIcon,
  CloseCircleIcon,
  CloseIcon,
  CodeIcon,
  Columns2Icon,
  CopyIcon,
  DangerCircleIcon,
  DangerTriangleIcon,
  DatabaseIcon,
  DownloadMinimalisticIcon,
  FileFavoriteIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  GlobalIcon,
  HashtagIcon,
  InboxInIcon,
  InfoCircleIcon,
  LinkIcon,
  ListUnorderedIcon,
  LoaderIcon,
  MagnifierIcon,
  MenuDotsIcon,
  PanelLeftCloseIcon,
  PaperclipIcon,
  PauseCircleIcon,
  PenNewSquareIcon,
  PinIcon,
  Plane3Icon,
  PlayCircleIcon,
  ProgrammingIcon,
  QuestionCircleIcon,
  RefreshIcon,
  SettingsIcon,
  ShareIcon,
  ShieldMinimalisticIcon,
  SoundwaveIcon,
  SparklesIcon,
  TargetIcon,
  TransferHorizontalIcon,
  TrashBinTrashIcon,
  Tuning2Icon,
  UsersGroupRoundedIcon,
  VolumeLoudIcon,
  VolumeOffIcon,
  Widget2Icon,
} from "@solar-icons/react/linear";
import {
  CornerDownLeftIcon,
  MinimalMicrophoneIcon,
  MinimalMicrophoneOffIcon,
  SplitIcon,
  TextWrapIcon,
} from "./solar-extras.tsx";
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

export const IconPanelLeftOutlineRegular = regular(PanelLeftCloseIcon);
export const IconPanelLeftOutlineMedium = medium(PanelLeftCloseIcon);

export const IconNewChatOutlineRegular = regular(PenNewSquareIcon);
export const IconNewChatOutlineMedium = medium(PenNewSquareIcon);

export const IconSettingsOutlineRegular = regular(SettingsIcon);
export const IconSettingsOutlineMedium = medium(SettingsIcon);

export const IconSlidersTwoOutlineRegular = regular(Tuning2Icon);
export const IconSlidersTwoOutlineMedium = medium(Tuning2Icon);

export const IconFolderCloseRegular = regular(FolderIcon);
export const IconFolderCloseMedium = medium(FolderIcon);

export const IconFolderOpenRegular = regular(FolderOpenIcon);
export const IconFolderOpenMedium = medium(FolderOpenIcon);

export const IconFolderOpenOutlineRegular = regular(FolderOpenIcon);
export const IconFolderOpenOutlineMedium = medium(FolderOpenIcon);

export const IconProjectAddOutlineRegular = regular(FolderPlusIcon);
export const IconProjectAddOutlineMedium = medium(FolderPlusIcon);

export const IconArchiveOutlineRegular = regular(ArchiveIcon, { size: 20 });
export const IconArchiveOutlineMedium = medium(ArchiveIcon, { size: 20 });

export const IconUnarchiveOutlineRegular = regular(ArchiveUpIcon, { size: 20 });
export const IconUnarchiveOutlineMedium = medium(ArchiveUpIcon, { size: 20 });

export const IconPinOutlineRegular = regular(PinIcon);
export const IconPinOutlineMedium = medium(PinIcon);

export const IconPinFillRegular = regular(PinBoldIcon);
export const IconPinFillMedium = medium(PinBoldIcon);

export const IconBranchOutlineRegular = regular(GitBranchIcon);
export const IconBranchOutlineMedium = medium(GitBranchIcon);

const HORIZONTAL_FORK_STYLE = { transform: "rotate(90deg)" } as const;

export const IconForkOutlineRegular = regular(SplitIcon, { style: HORIZONTAL_FORK_STYLE });
export const IconForkOutlineMedium = medium(SplitIcon, { style: HORIZONTAL_FORK_STYLE });

export const IconQueueOutlineRegular = regular(ChatRoundDotsIcon, { size: 14 });
export const IconQueueOutlineMedium = medium(ChatRoundDotsIcon, { size: 14 });

export const IconClockOutlineRegular = regular(ClockCircleIcon);
export const IconClockOutlineMedium = medium(ClockCircleIcon);

export const IconUsersOutlineRegular = regular(UsersGroupRoundedIcon);
export const IconUsersOutlineMedium = medium(UsersGroupRoundedIcon);

/* ==================== Chat, Composer, Editor & Tools ==================== */

export const IconSendOutlineRegular = regular(ArrowUpIcon, { size: 14 });
export const IconSendOutlineMedium = medium(ArrowUpIcon, { size: 14 });

export const IconPaperPlaneOutlineRegular = regular(Plane3Icon, { size: 14 });
export const IconPaperPlaneOutlineMedium = medium(Plane3Icon, { size: 14 });

export const IconPaperclipOutlineRegular = regular(PaperclipIcon);
export const IconPaperclipOutlineMedium = medium(PaperclipIcon);

export const IconMicrophoneOutlineRegular = regular(MinimalMicrophoneIcon);
export const IconMicrophoneOutlineMedium = medium(MinimalMicrophoneIcon);

export const IconMicrophoneOffOutlineRegular = regular(MinimalMicrophoneOffIcon);
export const IconMicrophoneOffOutlineMedium = medium(MinimalMicrophoneOffIcon);

export const IconSoundwaveOutlineRegular = regular(SoundwaveIcon);
export const IconSoundwaveOutlineMedium = medium(SoundwaveIcon);

export const IconVolumeOnOutlineRegular = regular(VolumeLoudIcon);
export const IconVolumeOnOutlineMedium = medium(VolumeLoudIcon);

export const IconVolumeOffOutlineRegular = regular(VolumeOffIcon);
export const IconVolumeOffOutlineMedium = medium(VolumeOffIcon);

export const IconStopFillRegular = regular(StopBoldIcon);
export const IconStopFillMedium = medium(StopBoldIcon);

export const IconCopyOutlineRegular = regular(CopyIcon);
export const IconCopyOutlineMedium = medium(CopyIcon);

export const IconEditOutlineRegular = regular(PenNewSquareIcon);
export const IconEditOutlineMedium = medium(PenNewSquareIcon);

export const IconTrashOutlineRegular = regular(TrashBinTrashIcon);
export const IconTrashOutlineMedium = medium(TrashBinTrashIcon);

export const IconShareOutlineRegular = regular(ShareIcon);
export const IconShareOutlineMedium = medium(ShareIcon);

export const IconDownloadOutlineRegular = regular(DownloadMinimalisticIcon);
export const IconDownloadOutlineMedium = medium(DownloadMinimalisticIcon);

export const IconLinkOutlineRegular = regular(LinkIcon);
export const IconLinkOutlineMedium = medium(LinkIcon);

export const IconCornerDownLeftOutlineRegular = regular(CornerDownLeftIcon);
export const IconCornerDownLeftOutlineMedium = medium(CornerDownLeftIcon);

export const IconSwapOutlineRegular = regular(TransferHorizontalIcon);
export const IconSwapOutlineMedium = medium(TransferHorizontalIcon);

export const IconCompareSplitOutlineRegular = regular(Columns2Icon);
export const IconCompareSplitOutlineMedium = medium(Columns2Icon);

export const IconBrowseOutlineRegular = regular(FileIcon);
export const IconBrowseOutlineMedium = medium(FileIcon);

export const IconPlanOutlineRegular = regular(ClipboardListIcon, { size: 14 });
export const IconPlanOutlineMedium = medium(ClipboardListIcon, { size: 14 });

export const IconChecklistOutlineRegular = regular(ChecklistIcon, { size: 14 });
export const IconChecklistOutlineMedium = medium(ChecklistIcon, { size: 14 });

export const IconFlatListOutlineRegular = regular(ListUnorderedIcon);
export const IconFlatListOutlineMedium = medium(ListUnorderedIcon);

export const IconWrapLinesOutlineRegular = regular(TextWrapIcon);
export const IconWrapLinesOutlineMedium = medium(TextWrapIcon);

export const IconWrapFillRegular = regular(TextWrapIcon);
export const IconWrapFillMedium = medium(TextWrapIcon);

export const IconNowrapFillRegular = regular(ArrowRightFromLineIcon);
export const IconNowrapFillMedium = medium(ArrowRightFromLineIcon);

export const IconApiOutlineRegular = regular(ProgrammingIcon, { size: 14 });
export const IconApiOutlineMedium = medium(ProgrammingIcon, { size: 14 });

export const IconCodeOutlineRegular = regular(HashtagIcon);
export const IconCodeOutlineMedium = medium(HashtagIcon);

export const IconInspectOutlineRegular = regular(CodeIcon, { size: 12 });
export const IconInspectOutlineMedium = medium(CodeIcon, { size: 12 });

export const IconThinkOutlineRegular = regular(AtomIcon);
export const IconThinkOutlineMedium = medium(AtomIcon);

export const IconSparkleRegular = regular(SparklesIcon);
export const IconSparkleMedium = medium(SparklesIcon);

export const IconSkillOutlineRegular = regular(FileFavoriteIcon);
export const IconSkillOutlineMedium = medium(FileFavoriteIcon);

export const IconGoalOutlineRegular = regular(TargetIcon);
export const IconGoalOutlineMedium = medium(TargetIcon);

export const IconAgentPresetOutlineRegular = regular(ShareIcon);
export const IconAgentPresetOutlineMedium = medium(ShareIcon);

export const IconContextInjectionOutlineRegular = regular(InboxInIcon);
export const IconContextInjectionOutlineMedium = medium(InboxInIcon);

export const IconDataOutlineRegular = regular(DatabaseIcon);
export const IconDataOutlineMedium = medium(DatabaseIcon);

export const IconCordisPluginOutlineRegular = regular(Widget2Icon, { size: 14 });
export const IconCordisPluginOutlineMedium = medium(Widget2Icon, { size: 14 });

export const IconCompactOutlineRegular = regular(ChevronsDownUpIcon);
export const IconCompactOutlineMedium = medium(ChevronsDownUpIcon);

/* ==================== Navigation, Status, Media & Overlays ==================== */

export const IconChevronDownOutlineRegular = regular(AltArrowDownIcon, { size: 14 });
export const IconChevronDownOutlineMedium = medium(AltArrowDownIcon, { size: 14 });

export const IconChevronUpOutlineRegular = regular(AltArrowUpIcon, { size: 14 });
export const IconChevronUpOutlineMedium = medium(AltArrowUpIcon, { size: 14 });

export const IconChevronLeftOutlineRegular = regular(AltArrowLeftIcon, { size: 14 });
export const IconChevronLeftOutlineMedium = medium(AltArrowLeftIcon, { size: 14 });

export const IconChevronRightOutlineRegular = regular(AltArrowRightIcon, { size: 14 });
export const IconChevronRightOutlineMedium = medium(AltArrowRightIcon, { size: 14 });

export const IconRightUpOutlineRegular = regular(ArrowRightUpIcon);
export const IconRightUpOutlineMedium = medium(ArrowRightUpIcon);

export const IconPlusOutlineRegular = regular(AddIcon);
export const IconPlusOutlineMedium = medium(AddIcon);

export const IconCloseOutlineRegular = regular(CloseIcon);
export const IconCloseOutlineMedium = medium(CloseIcon);

export const IconCloseFillRegular = regular(CloseIcon, { size: 14 });
export const IconCloseFillMedium = medium(CloseIcon, { size: 14 });

export const IconCloseCircleFillRegular = regular(CloseCircleIcon);
export const IconCloseCircleFillMedium = medium(CloseCircleIcon);

export const IconCheckOutlineRegular = regular(CheckIcon);
export const IconCheckOutlineMedium = medium(CheckIcon);

export const IconCheckCircleOutlineRegular = regular(CheckCircleIcon);
export const IconCheckCircleOutlineMedium = medium(CheckCircleIcon);

export const IconCheckCircleFillRegular = regular(CheckCircleIcon);
export const IconCheckCircleFillMedium = medium(CheckCircleIcon);

export const IconEllipsisOutlineRegular = regular(MenuDotsIcon);
export const IconEllipsisOutlineMedium = medium(MenuDotsIcon);

export const IconSearchOutlineRegular = regular(MagnifierIcon);
export const IconSearchOutlineMedium = medium(MagnifierIcon);

export const IconRefreshOutlineRegular = regular(RefreshIcon);
export const IconRefreshOutlineMedium = medium(RefreshIcon);

export const IconLoadingOutlineRegular = regular(LoaderIcon);
export const IconLoadingOutlineMedium = medium(LoaderIcon);

export const IconGlobeOutlineRegular = regular(GlobalIcon, { size: 14 });
export const IconGlobeOutlineMedium = medium(GlobalIcon, { size: 14 });

export const IconShieldOutlineRegular = regular(ShieldMinimalisticIcon);
export const IconShieldOutlineMedium = medium(ShieldMinimalisticIcon);

export const IconInfoOutlineRegular = regular(InfoCircleIcon, { size: 14 });
export const IconInfoOutlineMedium = medium(InfoCircleIcon, { size: 14 });

export const IconQuestionOutlineRegular = regular(QuestionCircleIcon, { size: 14 });
export const IconQuestionOutlineMedium = medium(QuestionCircleIcon, { size: 14 });

export const IconWarningOutlineRegular = regular(DangerCircleIcon);
export const IconWarningOutlineMedium = medium(DangerCircleIcon);

export const IconWarningTriangleOutlineRegular = regular(DangerTriangleIcon);
export const IconWarningTriangleOutlineMedium = medium(DangerTriangleIcon);

export const IconPlayOutlineRegular = regular(PlayCircleIcon);
export const IconPlayOutlineMedium = medium(PlayCircleIcon);

export const IconPauseOutlineRegular = regular(PauseCircleIcon);
export const IconPauseOutlineMedium = medium(PauseCircleIcon);
