/**
 * Cordis-free React primitives styled only through `--dsw-*` tokens.
 * Live component catalog referenced by repository `DESIGN.md`.
 */

/* ==================== Form Controls ==================== */

export { Button } from "./Button.tsx";
export type { ButtonVariant } from "./Button.tsx";
export { Input } from "./Input.tsx";
export { NumberInput } from "./NumberInput.tsx";
export type { NumberInputProps } from "./NumberInput.tsx";
export { Slider } from "./Slider.tsx";
export type { SliderPreset, SliderProps } from "./Slider.tsx";
export { DateField } from "./DateField.tsx";
export type { DateFieldProps } from "./DateField.tsx";
export { FormField } from "./FormField.tsx";
export type { FormFieldProps } from "./FormField.tsx";
export { ColorPickerPanel } from "./ColorPickerPanel.tsx";
export type { ColorPickerPanelProps, ColorPreset } from "./ColorPickerPanel.tsx";
export { Textarea } from "./Textarea.tsx";
export type { TextareaProps } from "./Textarea.tsx";
export { SelectField } from "./SelectField.tsx";
export type { SelectFieldOption, SelectFieldProps } from "./SelectField.tsx";
export { SearchField } from "./SearchField.tsx";
export { InlineEditor } from "./InlineEditor.tsx";
export { Switch } from "./Switch.tsx";
export { Checkbox } from "./Checkbox.tsx";
export type { CheckboxProps } from "./Checkbox.tsx";
export { SegmentedControl } from "./SegmentedControl.tsx";
export type { SegmentedControlOption } from "./SegmentedControl.tsx";
export { SegmentedTabs } from "./SegmentedTabs.tsx";
export type { SegmentedTab } from "./SegmentedTabs.tsx";
export { SlidingTabs } from "./SlidingTabs.tsx";
export type {
  SlidingTabOption,
  SlidingTabsProps,
  SlidingTabsSize,
  SlidingTabsVariant,
} from "./SlidingTabs.tsx";
export { SlidingListHighlight } from "./SlidingListHighlight.tsx";
export type { SlidingListHighlightProps } from "./SlidingListHighlight.tsx";

/* ==================== Overlays, Menus & Feedback ==================== */

export { Menu, MenuItemButton } from "./Menu.tsx";
export { MenuSubmenu, resolveSubmenuPlacement } from "./MenuSubmenu.tsx";
export type { MenuSubmenuProps, SubmenuPlacement } from "./MenuSubmenu.tsx";
export type {
  MenuItemButtonProps,
  MenuEntry,
  MenuItem,
  MenuSearch,
  MenuSeparator,
  MenuLabel,
} from "./Menu.tsx";
export { MenuSurface } from "./MenuSurface.tsx";
export type { MenuSurfaceProps } from "./MenuSurface.tsx";
export { MenuGroup, observeStickyMenuGroups, useStickyMenuGroups } from "./MenuGroup.tsx";
export { BottomSheet } from "./BottomSheet.tsx";
export type { BottomSheetProps } from "./BottomSheet.tsx";
export { Modal } from "./Modal.tsx";
export { RiskConfirmation } from "./RiskConfirmation.tsx";
export type { RiskConfirmationProps } from "./RiskConfirmation.tsx";
export { Tooltip } from "./Tooltip.tsx";
export type { TooltipSide } from "./Tooltip.tsx";
export { HoverCard } from "./HoverCard.tsx";
export { Toast } from "./Toast.tsx";
export { ImageLightbox } from "./ImageLightbox.tsx";
export type { ImageLightboxLabels, ImageLightboxNavigation } from "./ImageLightbox.tsx";
export { ImageCompareStage } from "./ImageCompareStage.tsx";
export type {
  ImageCompareItem,
  ImageCompareMode,
  ImageCompareStageLabels,
  ImageCompareStageProps,
} from "./ImageCompareStage.tsx";
export {
  ImageLightboxGalleryProvider,
  OPEN_IMAGE_LIGHTBOX_EVENT,
  dedupeAdjacentGalleryEntries,
  findGalleryEntryIndex,
  useImageLightboxGallery,
} from "./ImageLightboxGallery.tsx";
export type {
  ImageLightboxGalleryContextValue,
  ImageLightboxGalleryLabels,
  ImageLightboxGalleryProviderProps,
  LightboxGalleryEntry,
  LightboxOriginalLease,
  OpenImageLightboxEventDetail,
  OpenLightboxImageRequest,
} from "./ImageLightboxGallery.tsx";
export {
  extractMarkdownImages,
  isLightboxRenderableImagePath,
  lightboxImageNameOf,
  normalizeGalleryFilePath,
  normalizeLightboxImageUrl,
} from "./markdown/extract-images.ts";
export type {
  ExtractMarkdownImagesOptions,
  ExtractedMarkdownImage,
} from "./markdown/extract-images.ts";
export {
  BoundedImageDecodeQueue,
  ControlledImageThumbnailCache,
  DEFAULT_PERSISTENT_THUMBNAIL_MAX_BYTES,
  DEFAULT_PERSISTENT_THUMBNAIL_MAX_ENTRIES,
  DEFAULT_PERSISTENT_THUMBNAIL_MAX_ENTRY_BYTES,
  DEFAULT_PERSISTENT_THUMBNAIL_TTL_MS,
  DEFAULT_THUMBNAIL_DETACH_GRACE_MS,
  IMAGE_PREVIEW_QUERY_PARAM,
  IMAGE_PREVIEW_RESPONSE_HEADER,
  IMAGE_PREVIEW_THUMBNAIL_VALUE,
  IMAGE_PREVIEW_WIDTH_PARAM,
  PERSISTENT_THUMBNAIL_DB_NAME,
  PERSISTENT_THUMBNAIL_DB_VERSION,
  PERSISTENT_THUMBNAIL_FORMAT_VERSION,
  PERSISTENT_THUMBNAIL_STORE_NAME,
  PersistentThumbnailStore,
  OriginalImageRequests,
  acquireControlledOriginalImage,
  buildImagePreviewThumbnailUrl,
  clearControlledImageThumbnailCache,
  clearImageThumbnailCachesForSignOut,
  clearInFlightControlledOriginalImages,
  computeThumbnailDimensions,
  computeThumbnailTargetMaxEdge,
  createAbortError,
  currentDevicePixelRatio,
  currentImageCacheHostIdentity,
  defaultDecodeConcurrency,
  defaultDownloadConcurrency,
  detectAnimatedImageHeader,
  downsampleImageBlob,
  estimateDecodedImageBytes,
  isAbortError,
  isAnimatedImageHeader,
  isControlledSameOriginImageUrl,
  isMobileDecodeEnvironment,
  isMutableControlledImageUrl,
  isNoStoreCacheControl,
  isServerImageThumbnailResponse,
  normalizeImageMediaType,
  normalizePositiveBytes,
  normalizePositiveDimension,
  observeControlledImageViewport,
  quantizeTargetWidthSpec,
  resetControlledImageViewportObservers,
  resolveControlledImageUrl,
  sharedControlledImageThumbnailCache,
  sharedImageDecodeQueue,
  sharedPersistentThumbnailStore,
  shouldAttemptImageDownsample,
  stripImagePreviewParams,
  supportsBrowserImageDownsample,
  useControlledImagePreview,
} from "./image-downsample/index.ts";
export { evictUnleasedControlledImageThumbnails } from "./image-downsample/thumbnail-cache.ts";
export type {
  AcquireControlledImageOptions,
  AcquireControlledOriginalImageOptions,
  AnimatedImageHeaderStatus,
  BoundedImageDecodeQueueOptions,
  ControlledImageCacheOptions,
  ControlledImageCacheStats,
  ControlledImageLease,
  ControlledImagePreviewState,
  ControlledOriginalImageLease,
  DecodeQueueStats,
  ImageDownsampleOptions,
  PersistentThumbnailRecord,
  PersistentThumbnailStoreOptions,
  PersistentThumbnailStoreStats,
  PersistentThumbnailWriteInput,
  PreparedImageBlob,
  RawByteBudgetLease,
  UseControlledImagePreviewOptions,
} from "./image-downsample/index.ts";
export { ImageAnnotatorOverlay } from "./ImageAnnotatorOverlay.tsx";
export type { ImageAnnotatorOverlayProps } from "./ImageAnnotatorOverlay.tsx";
export type { ImageAnnotatorProps } from "./ImageAnnotator.tsx";
export {
  enterOptionalChunkPreload,
  isOptionalChunkPreloadActive,
  withOptionalChunkPreload,
} from "./optional-chunk-preload.ts";
export {
  COMPOSER_ANNOTATOR_MAX_LONG_EDGE,
  COMPOSER_ANNOTATOR_PIXEL_BUDGET,
  COMPOSER_PNG_SOFT_LIMIT_BYTES,
  MAX_ANNOTATOR_EXPORT_EDGE,
  MAX_ANNOTATOR_LONG_EXPORT_EDGE,
  isPreOptimizedImageFile,
  markPreOptimizedImageFile,
  resolveAnnotatorExportDimensions,
  resolveComposerAnnotatorDimensions,
} from "./image-annotator-export.ts";
export type { AnnotatorExportProfile } from "./image-annotator-export.ts";
export {
  ANNOTATED_IMAGE_INSERT_EVENT,
  ANNOTATION_COLORS,
  ANNOTATION_SIZE_PRESETS,
  DEFAULT_IMAGE_ANNOTATOR_LABELS,
  buildAnnotatedFilename,
  constrainDragPoint,
  interpolateMosaicPoints,
  nextAnnotationNumber,
  renderAnnotationItem,
  resolveImageAnnotatorLabels,
  routeAnnotatedFileToComposer,
  scaleAnnotationItem,
  scaleStrokeWidth,
} from "./image-annotator-core.ts";
export type {
  AnnotatedImageInsertDetail,
  AnnotationItem,
  AnnotationPoint,
  AnnotationSizeKey,
  AnnotationSizePreset,
  AnnotationTool,
  ImageAnnotatorLabels,
  ImageLightboxAnnotateProps,
} from "./image-annotator-core.ts";
export {
  PAN_EDGE_PADDING,
  SMALL_AUTO_MAX_ZOOM,
  TALL_IMAGE_MIN_RATIO,
  ZOOM_STEPS,
  clamp,
  clampPan,
  clientToImagePoint,
  computeActualTarget,
  computeDoubleClickTarget,
  computeFitTarget,
  computeFitWidthTarget,
  computeInitialViewport,
  computeStageBounds,
  computeWheelZoom,
  computeZoomLimits,
  detectZoomPreset,
  getImageVisualRect,
  isPointInRect,
  normalizeWheelDelta,
  stepZoom,
  zoomAtAnchor,
} from "./image-viewport-math.ts";
export type {
  InitialViewportMode,
  InitialViewportResult,
  StageBounds,
  ViewportState,
  VisualRect,
  ZoomLimits,
  ZoomPreset,
} from "./image-viewport-math.ts";
export { PortalContainerProvider, usePortalContainer } from "./PortalContainer.tsx";
export { PhoneSidebarProvider, usePhoneSidebar, usePhoneSidebarOpen } from "./PhoneSidebarView.tsx";
export {
  MOBILE_DOWNLOAD_CHUNK_BYTES,
  bytesToBase64,
  getMobileDownloadBridge,
  registerUnifiedBlobDownloadHandler,
  saveExportedBlob,
  streamBlobToMobileBridge,
} from "./mobile-download-bridge.ts";
export type {
  MobileDownloadBeginParams,
  MobileDownloadBridge,
  MobileDownloadFinishResult,
  MobileDownloadWriteChunkParams,
  SaveBlobDownloadRequest,
  StreamBlobToMobileBridgeOptions,
  UnifiedBlobDownloadHandler,
} from "./mobile-download-bridge.ts";

/* ==================== Data Display, Status & Conversation ==================== */

export { Tag } from "./Tag.tsx";
export type { TagTone } from "./Tag.tsx";
export { Pill } from "./Pill.tsx";
export { StateDot } from "./StateDot.tsx";
export type { StateDotState } from "./StateDot.tsx";
export { ConnectionIndicator } from "./ConnectionIndicator.tsx";
export type { ConnectionIndicatorState } from "./ConnectionIndicator.tsx";
export { PathLabel } from "./PathLabel.tsx";
export { DisclosureRow } from "./DisclosureRow.tsx";
export type { DisclosureRowProps } from "./DisclosureRow.tsx";
export { TextShimmer } from "./TextShimmer.tsx";
export type { TextShimmerProps } from "./TextShimmer.tsx";
export {
  LoadingSurfaceRegistry,
  LoadingSurfaceRegistryProvider,
  RowRunningFocusProvider,
  SUPPRESSED_ROW_RUNNING_FOCUS,
  useLoadingSurfaceIds,
  useRegisterLoadingSurface,
  useRowRunningFocus,
} from "./RowRunningFocus.tsx";
export type { RowRunningFocusValue } from "./RowRunningFocus.tsx";
export { Skeleton } from "./Skeleton.tsx";
export type { SkeletonProps } from "./Skeleton.tsx";
export { ShortcutKeys } from "./ShortcutKeys.tsx";
export { ApprovalCard, partitionApprovalCardActions } from "./ApprovalCard.tsx";
export type {
  ApprovalCardAction,
  ApprovalCardActionEffect,
  ApprovalCardFileDiff,
  ApprovalCardLabels,
  ApprovalCardProps,
} from "./ApprovalCard.tsx";
export {
  ResponseAnnotationCard,
  ResponseAnnotationChip,
  ResponseAnnotationLabel,
  ResponseAnnotationPopover,
  ResponseAnnotationTray,
} from "./ResponseAnnotation.tsx";
export type {
  ResponseAnnotationLabels,
  ResponseAnnotationTrayItem,
  ResponseAnnotationTrayLabels,
  ResponseAnnotationView,
} from "./ResponseAnnotation.tsx";
export {
  ResponseAnnotationMarks,
  highlightResponseRanges,
  lastSelectionRect,
} from "./ResponseAnnotationMarks.tsx";
export type {
  ResponseAnnotationMarkEntry,
  ResponseAnnotationMarksProps,
} from "./ResponseAnnotationMarks.tsx";
export { SelectionActions, selectionAnswerClassName } from "./SelectionActions.tsx";
export type {
  SelectionActionsLabels,
  SelectionAnnotationDraft,
  SelectionExtraAction,
} from "./SelectionActions.tsx";
export { COMMENT_CARD_HEIGHT, SelectionCommentCard } from "./SelectionCommentCard.tsx";
export type { SelectionCommentLabels } from "./SelectionCommentCard.tsx";
export {
  EXCLUDED_SELECTION,
  captureResponseAnnotationAnchor,
  clampMultiClickSelection,
  isInsideAnnotationMark,
  locateResponseAnnotation,
  restoreResponseAnnotationRange,
  selectedText,
} from "./response-selection.ts";
export type { ResponseAnnotationAnchor } from "./response-selection.ts";
export { projectUserText, type UserTextReferences } from "./user-text.tsx";

/* ==================== Settings Form & Layout ==================== */

export { default as preferenceRowStyles } from "./settings-form/PreferenceRow.module.css";
export { default as settingsControlStyles } from "./SettingsLayout.module.css";
export { SettingsGroup, SettingsPage, SettingsRow } from "./SettingsLayout.tsx";
export type { SettingsGroupProps, SettingsPageProps, SettingsRowProps } from "./SettingsLayout.tsx";
export { SettingsForm } from "./settings-form/SettingsForm.tsx";
export type { SettingsFormLabels, SettingsFormProps } from "./settings-form/SettingsForm.tsx";
export { SettingsSecretField, SettingsValueField } from "./settings-form/fields.tsx";
export type { SettingsFieldProps } from "./settings-form/fields.tsx";
export {
  SettingsFormModel,
  settingsNumberField,
  settingsTextField,
} from "./settings-form/form-model.ts";
export type {
  SettingsFieldSpec,
  SettingsFieldState,
  SettingsFieldWrite,
  SettingsFormActions,
  SettingsFormPathOp,
  SettingsFormScope,
  SettingsFormScopeSnapshot,
  SettingsFormShell,
  SettingsSecretSpec,
} from "./settings-form/form-model.ts";

/* ==================== Code, Diff, Terminal & Markdown ==================== */

export type { CodeToolbarLabels } from "./CodeToolbar.tsx";
export {
  CODE_HIGHLIGHT_EXTENSIONS,
  languageForPath,
  useCodeHighlighter,
} from "./code-highlighting.ts";
export type { CodeHighlighter, HighlightSpan } from "./code-highlighting.ts";
export { JsonTree } from "./JsonTree.tsx";
export type { JsonTreeProps, JsonTreeLabels } from "./JsonTree.tsx";
export { TerminalBlock, DEFAULT_TERMINAL_MAX_LINES } from "./TerminalBlock.tsx";
export type { TerminalBlockProps, TerminalBlockLabels } from "./TerminalBlock.tsx";
export { ReadBlock, DEFAULT_READ_MAX_LINES } from "./ReadBlock.tsx";
export type { ReadBlockProps, ReadBlockLine, ReadBlockLabels } from "./ReadBlock.tsx";
export { DiffBlock, DEFAULT_DIFF_MAX_LINES, diffTotals } from "./DiffBlock.tsx";
export type { DiffBlockProps, DiffHunk, DiffBlockLabels } from "./DiffBlock.tsx";
export { SearchBlock, DEFAULT_SEARCH_MAX_LINES } from "./SearchBlock.tsx";
export type {
  SearchBlockProps,
  SearchMatchesBlockProps,
  SearchPathsBlockProps,
  SearchFileGroup,
  SearchBlockLineMatch,
  SearchBlockLabels,
} from "./SearchBlock.tsx";
export { WebBlock } from "./WebBlock.tsx";
export type {
  WebBlockProps,
  WebSearchBlockProps,
  WebFetchBlockProps,
  WebSourceView,
  WebBlockLabels,
} from "./WebBlock.tsx";
export { CodeBlock } from "./markdown/CodeBlock.tsx";
export type { CodeBlockProps } from "./markdown/CodeBlock.tsx";
export { clearHighlightResultCaches } from "./markdown/highlight.ts";
export { clearSettledMarkdownAstCache } from "./markdown/parse.ts";
export { JsonBlock } from "./markdown/JsonBlock.tsx";
export { MarkdownDelegateProvider, useMarkdownDelegate } from "./markdown/MarkdownDelegate.tsx";
export type {
  MarkdownDelegate,
  MarkdownDelegateProviderProps,
  MarkdownExternalLinkHandler,
  MarkdownLinkResolver,
} from "./markdown/MarkdownDelegate.tsx";
export type { MarkdownLinkMenuTarget } from "./markdown/link-context-menu.ts";
export { MarkdownText } from "./markdown/MarkdownText.tsx";
export { MarkdownAnchor } from "./markdown/MarkdownAnchor.tsx";
export { useDiagramZoom } from "./markdown/DiagramViewer.tsx";
export { diagramPng } from "./markdown/diagram-png.ts";
export { renderMermaid } from "./markdown/mermaid.ts";
export type { MermaidImage } from "./markdown/mermaid.ts";
export type {
  MarkdownCodeLabels,
  MarkdownFileMentions,
  MarkdownLabels,
  MarkdownPathImages,
  MarkdownResponseAnnotations,
} from "./markdown/MarkdownText.tsx";
export { extractMarkdownPlainText } from "./markdown/plain-text.ts";
export type { MarkdownPlainTextMode, MarkdownPlainTextOptions } from "./markdown/plain-text.ts";

/* ==================== Brand, Avatars & Icons ==================== */

export { UiIcon, DEFAULT_UI_ICON_STROKE_WIDTH } from "./UiIcon.tsx";
export type { UiIconData, UiIconProps } from "./UiIcon.tsx";
export {
  BrowserWindowIcon,
  CornerLeftUpIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  PdfFileIcon,
} from "./icons/solar-extras.tsx";
export { FishLogo, FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from "./FishLogo.tsx";
export { BrandWordmark } from "./BrandWordmark.tsx";
export type { BrandWordmarkProps } from "./BrandWordmark.tsx";
export {
  RemotePluginIcon,
  hasPendingRemotePeerIconRecovery,
  syncRemotePeerIconAvailability,
} from "./RemotePluginIcon.tsx";
export {
  harnessIconSources,
  harnessIconSourcesVersion,
  notifyHarnessIconSourcesChanged,
  setHarnessIconSourceResolver,
  subscribeHarnessIconSources,
} from "./harness-icon-sources.ts";
export type { HarnessIconSources } from "./harness-icon-sources.ts";
export { RoleAvatar } from "./RoleAvatar.tsx";
export type { RoleAvatarProps } from "./RoleAvatar.tsx";
export { EmptyCalendarIllustration } from "./EmptyCalendarIllustration.tsx";
export type { EmptyCalendarIllustrationProps } from "./EmptyCalendarIllustration.tsx";
export {
  ROLE_ACCENT_SWATCHES,
  knownRoleAvatar,
  publishRoleAvatars,
  roleAvatarUrl,
  roleAvatarsVersion,
  sessionRoleAvatar,
  setRoleAvatarUrlResolver,
  subscribeRoleAvatars,
} from "./role-avatars.ts";
export type { RoleAvatarIdentity } from "./role-avatars.ts";
export { groupAvatarUrl, setGroupAvatarUrlResolver } from "./group-avatars.ts";
export { IconFileDiffOutlineRegular } from "./icons/file-diff.tsx";
export { IconBellOutlineRegular } from "./icons/bell.tsx";
export * from "./icons/index.tsx";
export {
  IconSettingsAboutOutline,
  IconSettingsAccountsOutline,
  IconSettingsAgentsOutline,
  IconSettingsAppearanceOutline,
  IconSettingsDelegationOutline,
  IconSettingsExtensionsOutline,
  IconSettingsRemoteOutline,
  IconSettingsResourcesOutline,
  IconSettingsUpdatesOutline,
  IconSettingsUsageOutline,
} from "./icons/settings-nav.tsx";
export {
  PermissionIconFullAccessMedium,
  PermissionIconFullAccessRegular,
  PermissionIconReadOnlyMedium,
  PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteMedium,
  PermissionIconWorkspaceWriteRegular,
} from "./PermissionIcon.tsx";
export { ReferenceIconMedium, ReferenceIconRegular, RoleBadgeGlyph } from "./ReferenceIcon.tsx";
export type { ReferenceIconKind, ReferenceIconProps } from "./ReferenceIcon.tsx";
export { LinkIconMedium, LinkIconRegular, classifyLinkPath } from "./LinkIcon.tsx";
export type { LinkIconKind, LinkIconProps } from "./LinkIcon.tsx";
export { OsPlatformIcon, normalizeOsPlatform } from "./OsPlatformIcon.tsx";
export type { OsPlatformIconProps, OsPlatformKind } from "./OsPlatformIcon.tsx";
export { FileTypeIcon, classifyFileType, fileExtension } from "./FileTypeIcon.tsx";
export type {
  CodeFileType,
  FileType,
  FileTypeIconProps,
  FileTypeKind,
  FileTypeProjectContext,
} from "./FileTypeIcon.tsx";
export { isKnownCodeFileName } from "./code-file-types.ts";
export {
  PluginArtworkTerminal,
  PluginArtworkLoop,
  PluginArtworkSubagent,
  PluginArtworkSearch,
  PluginArtworkDefault,
} from "./plugin-artwork.tsx";
export { GuideArtworkBrowser, GuideArtworkFiles } from "./guide-artwork.tsx";

/* ==================== Hooks & Utilities ==================== */

export { useCopyFeedback } from "./use-copy-feedback.ts";
export { useAnchoredMaxHeight } from "./useAnchoredMaxHeight.ts";
export { useAnchoredPosition } from "./useAnchoredPosition.ts";
export type { AnchoredPositionOptions } from "./useAnchoredPosition.ts";
export { useDismissOnOutsidePointer } from "./useDismissOnOutsidePointer.ts";
export { usePresenceExit } from "./usePresenceExit.ts";
export type { PresenceExitState } from "./usePresenceExit.ts";
export { observeCapsLockComposition, bindCapsLockTextarea } from "./caps-lock-composition.ts";
export { observeComposition } from "./keyboard-composition.ts";
export { focusWithoutRing, isMobileDevice, shouldAutoFocusTextInput } from "./focus.ts";
export {
  closeTopModal,
  dismissBackLayer,
  foregroundModals,
  isBehindModal,
  modalSelector,
  topModal,
  subscribeBackLayerOpen,
  useBackDismiss,
  useModalLayer,
} from "./useModalLayer.ts";
export { hasCoarsePrimaryPointer, pointerModality } from "./input-modality.ts";
export {
  triggerMobileHapticImpact,
  triggerMobileHapticNotification,
  triggerMobileHapticSelection,
} from "./mobile-haptics.ts";
export type {
  MobileHapticImpactStyle,
  MobileHapticNotificationType,
  MobileHapticsBridge,
} from "./mobile-haptics.ts";
export { useSustainedRecovery } from "./useSustainedRecovery.ts";
export { fileSizeText } from "./file-size.ts";
export { writeAsyncClipboard, writeClipboard } from "./clipboard.ts";
export type { AsyncClipboardResult } from "./clipboard.ts";
export { relativeTime } from "./relative-time.ts";
export type { RelativeTime, RelativeTimeUnit } from "./relative-time.ts";
export { rankByName } from "./rank-by-name.ts";
export { isDarwinDesktop } from "./darwin-desktop.ts";

/* ==================== Virtualized Transcript Scroll Primitives ==================== */

export {
  canWriteFollow,
  computeDistanceFromBottom,
  computePreSubmitDistanceFromBottom,
  computeShowReturnButton,
  createFollowPolicyState,
  didVirtualizerAnchorOffsetChange,
  hasUnseenScrollWrite,
  MAX_PROGRAMMATIC_MARKS,
  OWN_INPUT_FOLLOW_THRESHOLD_PX,
  PROGRAMMATIC_SCROLL_TOLERANCE_PX,
  ProgrammaticScrollMarks,
  REATTACH_DISTANCE_PX,
  recordPassiveClampReflow,
  reduceFollowPolicy,
  shouldAdjustForRowResize,
  shouldAdjustVirtualizerItemSizeChange,
  shouldSuppressVirtualizerAnchorWrite,
  SHOW_RETURN_BUTTON_DISTANCE_PX,
} from "./chat-scroll/follow-policy.ts";
export type {
  FollowMetrics,
  FollowMode,
  FollowPolicyAction,
  FollowPolicyState,
  ProgrammaticScrollMark,
  ScrollCause,
  ScrollDirection,
  VirtualizerResizeAdjustmentInput,
} from "./chat-scroll/follow-policy.ts";
export {
  applyMarkedReflowScroll,
  isReversedVerticalScroller,
  logicalToRawScrollTop,
  normalizedScrollMetrics,
  normalizeScrollPosition,
  registerReflowScrollWriter,
  scrollMetrics,
  writeLogicalScrollTop,
} from "./chat-scroll/scroll-metrics.ts";
export type { NormalizedScrollMetrics, ViewportMetrics } from "./chat-scroll/scroll-metrics.ts";
export {
  MAX_KEPT_ROW_SIZE_SESSIONS,
  SessionRowSizeCache,
  sessionRowSizeCache,
} from "./chat-scroll/session-row-sizes.ts";
export type { SessionRowSizeEntry } from "./chat-scroll/session-row-sizes.ts";
export {
  estimateMarkdownVisualLines,
  installTopOverscanMeasureSync,
  isEditableScrollTarget,
  isIOSWebKitBrowser,
  measureExactBlockHeight,
  measureRowWithTopOverscanSync,
  measureVirtualRowHeight,
  OLDER_HISTORY_PREFETCH_PX,
  readResizeObserverBoxSize,
  useRetainedKeySequence,
  VIRTUAL_WINDOW_OVERSCAN,
  type TopOverscanSyncVirtualizer,
} from "./chat-scroll/virtual-helpers.ts";
export type { VirtualRowMeasurerInstance } from "./chat-scroll/virtual-helpers.ts";
export {
  acquireMotionLease,
  createLayoutTask,
  createVerticalViewportObserver,
  layoutMotionFor,
  replaceMotionLease,
} from "./layout-motion-gate.ts";
