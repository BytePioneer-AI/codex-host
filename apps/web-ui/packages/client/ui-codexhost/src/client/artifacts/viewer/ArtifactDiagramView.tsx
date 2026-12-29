/** Diagram artifact viewer: Mermaid/SVG passive rendering, ZoomViewport, annotate pins, and dual-version visual compare. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { ChatRoundPlusIcon, CodeIcon, EyeIcon } from "@solar-icons/react/linear";
import type {
  ArtifactCommentAnchor,
  ArtifactCommentRecord,
} from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  CodeBlock,
  Skeleton,
  SlidingTabs,
  UiIcon,
  renderMermaid,
  type MermaidImage,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  FIT_WIDTH,
  ZoomViewport,
  type ZoomPreference,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/zoom";
import { readArtifactFile } from "../artifacts-api.ts";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import {
  ArtifactAnnotationPins,
  type PendingPinComposer,
} from "../annotations/ArtifactAnnotationPins.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactAskAgentPill } from "./ArtifactAskAgentPill.tsx";
import {
  ArtifactVisualCompareStage,
  type VisualCompareLayout,
} from "./ArtifactVisualCompareStage.tsx";
import {
  buildDiagramZoomLabels,
  buildPassiveSvgImage,
  isSvgDiagramPath,
  readIsDarkTheme,
  subscribeIsDarkTheme,
} from "./diagram-utils.ts";
import css from "./ArtifactDiagramView.module.css";

export interface ArtifactDiagramViewProps {
  readonly artifactId: string;
  readonly title?: string | undefined;
  readonly version: number;
  readonly entryPath: string;
  readonly mediaType?: string | undefined;
  readonly content: string;
  readonly mode: ArtifactViewerMode;
  readonly compareFromVersion: number;
  readonly compareToVersion: number;
  readonly hostId?: string | undefined;
  readonly isDeleted: boolean;
  readonly comments: readonly ArtifactCommentRecord[];
  readonly selectedCommentId?: string | null | undefined;
  readonly onSelectComment?: ((commentId: string) => void) | undefined;
  readonly onCreateComment?:
    ((anchor: ArtifactCommentAnchor, body: string) => Promise<void>) | undefined;
  readonly onCreateAndSendComment?:
    ((anchor: ArtifactCommentAnchor, body: string) => Promise<void>) | undefined;
  readonly onRenderedImageChange?: ((image: MermaidImage | null) => void) | undefined;
  readonly onNotify?: ((text: string, tone?: "success") => void) | undefined;
  readonly t: ArtifactsTranslate;
}

type DiagramDisplayTab = "preview" | "source";

async function renderDiagramImage(
  source: string,
  isSvg: boolean,
  dark: boolean,
): Promise<MermaidImage | null> {
  if (source.trim().length === 0) return null;
  if (isSvg) return buildPassiveSvgImage(source);
  return renderMermaid(source, dark);
}

export function ArtifactDiagramView({
  artifactId,
  title,
  version,
  entryPath,
  mediaType,
  content,
  mode,
  compareFromVersion,
  compareToVersion,
  hostId,
  isDeleted,
  comments,
  selectedCommentId,
  onSelectComment,
  onCreateComment,
  onCreateAndSendComment,
  onRenderedImageChange,
  onNotify,
  t,
}: ArtifactDiagramViewProps): ReactNode {
  const [dark, setDark] = useState(readIsDarkTheme);
  const [displayTab, setDisplayTab] = useState<DiagramDisplayTab>("preview");
  const [annotateMode, setAnnotateMode] = useState(false);
  const [compareFromContent, setCompareFromContent] = useState<string | null>(null);
  const [compareToContent, setCompareToContent] = useState<string | null>(null);
  const [compareFromImage, setCompareFromImage] = useState<MermaidImage | null>(null);
  const [compareToImage, setCompareToImage] = useState<MermaidImage | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState(false);
  const [compareStageSize, setCompareStageSize] = useState<{
    readonly width: number;
    readonly height: number;
    readonly layout: VisualCompareLayout;
  }>({ width: 720, height: 520, layout: "side" });
  const [image, setImage] = useState<MermaidImage | null>(null);
  const [renderError, setRenderError] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [zoomPreference, setZoomPreference] = useState<ZoomPreference>(FIT_WIDTH);
  const [renderZoom, setRenderZoom] = useState(1);
  const [pendingPin, setPendingPin] = useState<PendingPinComposer | null>(null);
  const [submittingPin, setSubmittingPin] = useState(false);

  const renderGenRef = useRef(0);
  const compareRenderGenRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  if (abortControllerRef.current === null) {
    abortControllerRef.current = new AbortController();
  }
  useEffect(
    () => () => {
      abortControllerRef.current?.abort();
    },
    [],
  );

  useEffect(() => subscribeIsDarkTheme(setDark), []);

  useEffect(() => {
    setPendingPin(null);
    setZoomPreference(FIT_WIDTH);
    setImage(null);
    setCompareFromImage(null);
    setCompareToImage(null);
  }, [artifactId, version, compareFromVersion, compareToVersion]);

  const isCompareValid =
    mode === "compare" &&
    compareFromVersion >= 1 &&
    compareToVersion >= 1 &&
    compareFromVersion !== compareToVersion;

  const isSvg = isSvgDiagramPath(entryPath, mediaType);

  useEffect(() => {
    if (!isCompareValid) {
      setCompareFromContent(null);
      setCompareToContent(null);
      setCompareFromImage(null);
      setCompareToImage(null);
      setCompareError(false);
      setCompareLoading(false);
      return;
    }
    const controller = new AbortController();
    setCompareLoading(true);
    setCompareError(false);
    void Promise.all([
      readArtifactFile(artifactId, {
        version: compareFromVersion,
        path: entryPath,
        hostId,
        signal: controller.signal,
      }),
      readArtifactFile(artifactId, {
        version: compareToVersion,
        path: entryPath,
        hostId,
        signal: controller.signal,
      }),
    ])
      .then(([fromRes, toRes]) => {
        if (controller.signal.aborted) return;
        setCompareFromContent(fromRes.content);
        setCompareToContent(toRes.content);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCompareFromContent(null);
          setCompareToContent(null);
          setCompareError(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setCompareLoading(false);
      });
    return () => controller.abort();
  }, [artifactId, compareFromVersion, compareToVersion, entryPath, hostId, isCompareValid]);

  useEffect(() => {
    if (!isCompareValid) return;
    if (compareFromContent === null || compareToContent === null) return;
    let alive = true;
    const gen = compareRenderGenRef.current + 1;
    compareRenderGenRef.current = gen;
    setCompareFromImage(null);
    setCompareToImage(null);
    setRendering(true);
    setCompareError(false);
    void Promise.all([
      renderDiagramImage(compareFromContent, isSvg, dark),
      renderDiagramImage(compareToContent, isSvg, dark),
    ])
      .then(([fromImg, toImg]) => {
        if (!alive || compareRenderGenRef.current !== gen) return;
        setCompareFromImage(fromImg);
        setCompareToImage(toImg);
        setCompareError(fromImg === null || toImg === null);
        onRenderedImageChange?.(toImg);
      })
      .catch(() => {
        if (!alive || compareRenderGenRef.current !== gen) return;
        setCompareFromImage(null);
        setCompareToImage(null);
        setCompareError(true);
      })
      .finally(() => {
        if (alive && compareRenderGenRef.current === gen) setRendering(false);
      });
    return () => {
      alive = false;
    };
  }, [compareFromContent, compareToContent, dark, isCompareValid, isSvg, onRenderedImageChange]);

  useEffect(() => {
    if (mode === "compare") return;
    let alive = true;
    const gen = renderGenRef.current + 1;
    renderGenRef.current = gen;
    if (content.trim().length === 0) {
      setImage(null);
      setRenderError(false);
      setRendering(false);
      onRenderedImageChange?.(null);
      return;
    }
    setImage(null);
    setRendering(true);
    setRenderError(false);
    void renderDiagramImage(content, isSvg, dark)
      .then((rendered) => {
        if (!alive || renderGenRef.current !== gen) return;
        setImage(rendered);
        setRenderError(rendered === null);
        onRenderedImageChange?.(rendered);
      })
      .catch(() => {
        if (!alive || renderGenRef.current !== gen) return;
        setImage(null);
        setRenderError(true);
        onRenderedImageChange?.(null);
      })
      .finally(() => {
        if (alive && renderGenRef.current === gen) setRendering(false);
      });
    return () => {
      alive = false;
    };
  }, [content, dark, isSvg, mode, onRenderedImageChange]);

  const zoomLabels = useMemo(() => buildDiagramZoomLabels(t), [t]);
  const noopScrollportRef = useCallback(() => {}, []);

  const tabOptions = useMemo<readonly SlidingTabOption<DiagramDisplayTab>[]>(
    () => [
      { value: "preview", label: t("diagram.preview"), icon: <UiIcon icon={EyeIcon} size={13} /> },
      { value: "source", label: t("diagram.source"), icon: <UiIcon icon={CodeIcon} size={13} /> },
    ],
    [t],
  );

  const handleOverlayClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!annotateMode || isDeleted) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const x = Math.max(0.01, Math.min(0.99, (event.clientX - bounds.left) / bounds.width));
      const y = Math.max(0.01, Math.min(0.99, (event.clientY - bounds.top) / bounds.height));
      setPendingPin({
        x,
        y,
        contextLabel: t("annotations.diagramPoint", {
          x: Math.round(x * 100),
          y: Math.round(y * 100),
        }),
      });
    },
    [annotateMode, isDeleted, t],
  );

  const handleSubmitPin = useCallback(
    async (body: string) => {
      if (pendingPin === null || onCreateComment === undefined) return;
      setSubmittingPin(true);
      try {
        await onCreateComment(
          {
            kind: "diagram_region",
            filePath: entryPath,
            pointRatio: { x: pendingPin.x, y: pendingPin.y },
          },
          body,
        );
        setPendingPin(null);
      } finally {
        setSubmittingPin(false);
      }
    },
    [entryPath, onCreateComment, pendingPin],
  );

  const handleSubmitAndSendPin = useCallback(
    async (body: string) => {
      if (pendingPin === null || onCreateAndSendComment === undefined) return;
      setSubmittingPin(true);
      try {
        await onCreateAndSendComment(
          {
            kind: "diagram_region",
            filePath: entryPath,
            pointRatio: { x: pendingPin.x, y: pendingPin.y },
          },
          body,
        );
        setPendingPin(null);
      } finally {
        setSubmittingPin(false);
      }
    },
    [entryPath, onCreateAndSendComment, pendingPin],
  );

  if (mode === "compare") {
    if (!isCompareValid) {
      return (
        <div className={css.stage} data-artifact-diagram-view="">
          <div className={css.stateBox}>{t("diff.noPrevious")}</div>
        </div>
      );
    }

    if (compareLoading || (rendering && (compareFromImage === null || compareToImage === null))) {
      return (
        <div className={css.stage} data-artifact-diagram-view="">
          <div className={css.stateBox}>
            <Skeleton height={220} width="70%" />
          </div>
        </div>
      );
    }

    if (compareError || compareFromImage === null || compareToImage === null) {
      return (
        <div className={css.stage} data-artifact-diagram-view="">
          <div className={css.stateBox}>{t("markdown.mermaid.failed")}</div>
        </div>
      );
    }

    const fromLabel = t("version.label", { version: compareFromVersion });
    const toLabel = t("version.label", { version: compareToVersion });

    // Shared fit scale keeps both versions identically scaled and centered in swipe & side modes.
    const maxW = Math.max(compareFromImage.width, compareToImage.width, 1);
    const maxH = Math.max(compareFromImage.height, compareToImage.height, 1);
    const paneW =
      compareStageSize.layout === "side" ? compareStageSize.width / 2 : compareStageSize.width;
    const availW = Math.max(160, paneW - 56);
    const availH = Math.max(150, compareStageSize.height - 128);
    const sharedScale = Math.min(availW / maxW, availH / maxH, 1.15);

    const renderCompareDiagramPane = (img: MermaidImage, sideLabel: string) => (
      <div className={css.compareDiagramWrap}>
        <img
          src={img.src}
          alt={`${entryPath} (${sideLabel})`}
          draggable={false}
          className={css.compareDiagramImage}
          style={{
            width: Math.max(1, Math.round(img.width * sharedScale)),
            height: Math.max(1, Math.round(img.height * sharedScale)),
          }}
        />
      </div>
    );

    return (
      <div className={css.stage} data-artifact-diagram-view="">
        <ArtifactVisualCompareStage
          surfaceVariant="diagram"
          fromLabel={fromLabel}
          toLabel={toLabel}
          fromContent={renderCompareDiagramPane(compareFromImage, fromLabel)}
          toContent={renderCompareDiagramPane(compareToImage, toLabel)}
          onStageSizeChange={setCompareStageSize}
          t={t}
        />
      </div>
    );
  }

  return (
    <div className={css.stage} data-artifact-diagram-view="">
      {displayTab === "source" ? (
        <div className={css.sourcePane}>
          <div className={css.sourceInner}>
            <CodeBlock
              code={content}
              lang={isSvg ? "xml" : "mermaid"}
              lineNumbers
              copyLabel={t("markdown.code.copy")}
              copiedLabel={t("markdown.code.copied")}
            />
          </div>
        </div>
      ) : rendering && image === null ? (
        <div className={css.stateBox}>
          <Skeleton height={220} width="70%" />
        </div>
      ) : renderError || image === null ? (
        <div className={css.stateBox}>
          <span>{t("markdown.mermaid.failed")}</span>
          <Button variant="outline" size="sm" onClick={() => setDisplayTab("source")}>
            {t("diagram.source")}
          </Button>
        </div>
      ) : (
        <div className={css.canvasHost}>
          <ZoomViewport
            preference={zoomPreference}
            intrinsicWidth={image.width}
            horizontalInset={48}
            touchZoom
            labels={zoomLabels}
            signal={abortControllerRef.current.signal}
            scrollportRef={noopScrollportRef}
            onPreference={setZoomPreference}
            onRenderZoom={setRenderZoom}
          >
            <div className={css.surfaceWrap}>
              <div
                className={css.imageBox}
                data-document-zoom-surface=""
                style={{
                  width: Math.max(1, Math.round(image.width * renderZoom)),
                  height: Math.max(1, Math.round(image.height * renderZoom)),
                }}
              >
                <img
                  src={image.src}
                  alt={entryPath}
                  draggable={false}
                  className={css.diagramImage}
                  width={Math.max(1, Math.round(image.width * renderZoom))}
                  height={Math.max(1, Math.round(image.height * renderZoom))}
                />

                {annotateMode && !isDeleted && (
                  <div
                    className={css.annotateOverlay}
                    role="button"
                    tabIndex={0}
                    aria-label={t("annotations.clickDiagramHint")}
                    data-artifact-diagram-annotate-overlay=""
                    onClick={handleOverlayClick}
                  />
                )}

                <ArtifactAnnotationPins
                  comments={comments}
                  selectedCommentId={selectedCommentId}
                  pending={pendingPin}
                  submitting={submittingPin}
                  onSelectComment={onSelectComment}
                  onSubmitPending={handleSubmitPin}
                  onSubmitAndSendPending={
                    onCreateAndSendComment !== undefined ? handleSubmitAndSendPin : undefined
                  }
                  onCancelPending={() => setPendingPin(null)}
                  t={t}
                />
              </div>
            </div>
          </ZoomViewport>
        </div>
      )}

      <div className={css.dock} data-artifact-diagram-dock="">
        <SlidingTabs
          variant="tray"
          size="sm"
          aria-label={t("diagram.displayMode")}
          value={displayTab}
          options={tabOptions}
          onChange={(next) => {
            setDisplayTab(next);
            if (next === "source") {
              setAnnotateMode(false);
              setPendingPin(null);
            }
          }}
        />
        {displayTab === "preview" && (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <Button variant="ghost" size="sm" onClick={() => setZoomPreference(FIT_WIDTH)}>
              {t("markdown.mermaid.fit")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setZoomPreference({ kind: "fixed", scale: 1 })}
            >
              100%
            </Button>
          </>
        )}
        {displayTab === "preview" && !isDeleted && onCreateComment !== undefined && (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <Button
              variant={annotateMode ? "tinted" : "ghost"}
              size="sm"
              aria-pressed={annotateMode}
              icon={<UiIcon icon={ChatRoundPlusIcon} size={14} />}
              onClick={() => {
                setAnnotateMode((prev) => {
                  const next = !prev;
                  if (!next) setPendingPin(null);
                  return next;
                });
              }}
            >
              {t("annotations.mode")}
            </Button>
          </>
        )}
        {!isDeleted && onNotify !== undefined && (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <ArtifactAskAgentPill
              artifactId={artifactId}
              title={title ?? artifactId}
              version={version}
              variant="dock"
              onNotify={onNotify}
              t={t}
            />
          </>
        )}
      </div>
    </div>
  );
}
