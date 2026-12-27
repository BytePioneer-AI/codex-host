/** Diagram artifact viewer: Mermaid/SVG passive rendering, ZoomViewport, annotate pins, and vN-1|vN flip. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { CodeIcon, CommentAdd01Icon, EyeIcon } from "@hugeicons/core-free-icons";
import type {
  ArtifactCommentAnchor,
  ArtifactCommentRecord,
} from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  CodeBlock,
  SegmentedControl,
  Skeleton,
  UiIcon,
  renderMermaid,
  type MermaidImage,
  type SegmentedControlOption,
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
import {
  buildDiagramZoomLabels,
  buildPassiveSvgImage,
  isSvgDiagramPath,
  readIsDarkTheme,
  subscribeIsDarkTheme,
} from "./diagram-utils.ts";
import { useVisualCompareFlip } from "./use-visual-compare-flip.ts";
import css from "./ArtifactDiagramView.module.css";

export interface ArtifactDiagramViewProps {
  readonly artifactId: string;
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
  readonly onRenderedImageChange?: ((image: MermaidImage | null) => void) | undefined;
  readonly t: ArtifactsTranslate;
}

type DiagramDisplayTab = "preview" | "source";

export function ArtifactDiagramView({
  artifactId,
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
  onRenderedImageChange,
  t,
}: ArtifactDiagramViewProps): ReactNode {
  const [dark, setDark] = useState(readIsDarkTheme);
  const [displayTab, setDisplayTab] = useState<DiagramDisplayTab>("preview");
  const [annotateMode, setAnnotateMode] = useState(false);
  const { compareSide, setCompareSide } = useVisualCompareFlip(
    mode,
    `${artifactId}:${version}:${compareFromVersion}:${compareToVersion}`,
  );
  const [compareFromContent, setCompareFromContent] = useState<string | null>(null);
  const [compareToContent, setCompareToContent] = useState<string | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [image, setImage] = useState<MermaidImage | null>(null);
  const [renderError, setRenderError] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [zoomPreference, setZoomPreference] = useState<ZoomPreference>(FIT_WIDTH);
  const [renderZoom, setRenderZoom] = useState(1);
  const [pendingPin, setPendingPin] = useState<PendingPinComposer | null>(null);
  const [submittingPin, setSubmittingPin] = useState(false);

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
  }, [artifactId, version, compareFromVersion, compareToVersion]);

  useEffect(() => {
    if (mode !== "compare" || compareToVersion <= 1 || compareFromVersion === compareToVersion) {
      setCompareFromContent(null);
      setCompareToContent(null);
      return;
    }
    const controller = new AbortController();
    setCompareLoading(true);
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
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setCompareLoading(false);
      });
    return () => controller.abort();
  }, [artifactId, compareFromVersion, compareToVersion, entryPath, hostId, mode]);

  const activeSource =
    mode === "compare"
      ? compareSide === "from"
        ? (compareFromContent ?? "")
        : (compareToContent ?? content)
      : content;

  const isSvg = isSvgDiagramPath(entryPath, mediaType);

  useEffect(() => {
    let alive = true;
    if (activeSource.trim().length === 0) {
      setImage(null);
      setRenderError(false);
      setRendering(false);
      onRenderedImageChange?.(null);
      return;
    }
    if (isSvg) {
      const passive = buildPassiveSvgImage(activeSource);
      setImage(passive);
      setRenderError(passive === null);
      setRendering(false);
      onRenderedImageChange?.(passive);
      return;
    }
    setRendering(true);
    setRenderError(false);
    void renderMermaid(activeSource, dark)
      .then((rendered) => {
        if (!alive) return;
        setImage(rendered);
        setRenderError(false);
        onRenderedImageChange?.(rendered);
      })
      .catch(() => {
        if (!alive) return;
        setImage(null);
        setRenderError(true);
        onRenderedImageChange?.(null);
      })
      .finally(() => {
        if (alive) setRendering(false);
      });
    return () => {
      alive = false;
    };
  }, [activeSource, dark, isSvg, onRenderedImageChange]);

  const zoomLabels = useMemo(() => buildDiagramZoomLabels(t), [t]);
  const noopScrollportRef = useCallback(() => {}, []);

  const compareOptions = useMemo<readonly SegmentedControlOption<"from" | "to">[]>(
    () => [
      { value: "from", label: t("version.label", { version: compareFromVersion }) },
      { value: "to", label: t("version.label", { version: compareToVersion }) },
    ],
    [compareFromVersion, compareToVersion, t],
  );

  const tabOptions = useMemo<readonly SegmentedControlOption<DiagramDisplayTab>[]>(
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

  if (mode === "compare" && (compareToVersion <= 1 || compareFromVersion === compareToVersion)) {
    return (
      <div className={css.stage}>
        <div className={css.stateBox}>{t("diff.noPrevious")}</div>
      </div>
    );
  }

  return (
    <div className={css.stage} data-artifact-diagram-view="">
      {mode === "compare" && (
        <div className={css.compareHeader} data-artifact-visual-compare="">
          <SegmentedControl
            id="artifact-diagram-compare"
            label={t("diff.compareLabel", { from: compareFromVersion, to: compareToVersion })}
            value={compareSide}
            options={compareOptions}
            onChange={setCompareSide}
          />
          <span className={css.compareHint}>{t("compare.flipShortcutHint")}</span>
        </div>
      )}

      {displayTab === "source" ? (
        <div className={css.sourcePane}>
          <div className={css.sourceInner}>
            <CodeBlock
              code={activeSource}
              lang={isSvg ? "xml" : "mermaid"}
              lineNumbers
              copyLabel={t("markdown.code.copy")}
              copiedLabel={t("markdown.code.copied")}
            />
          </div>
        </div>
      ) : compareLoading || (rendering && image === null) ? (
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

                {mode === "read" && annotateMode && !isDeleted && (
                  <div
                    className={css.annotateOverlay}
                    role="button"
                    tabIndex={0}
                    aria-label={t("annotations.clickDiagramHint")}
                    data-artifact-diagram-annotate-overlay=""
                    onClick={handleOverlayClick}
                  />
                )}

                {mode === "read" && (
                  <ArtifactAnnotationPins
                    comments={comments}
                    selectedCommentId={selectedCommentId}
                    pending={pendingPin}
                    submitting={submittingPin}
                    onSelectComment={onSelectComment}
                    onSubmitPending={handleSubmitPin}
                    onCancelPending={() => setPendingPin(null)}
                    t={t}
                  />
                )}
              </div>
            </div>
          </ZoomViewport>
        </div>
      )}

      <div className={css.dock} data-artifact-diagram-dock="">
        <SegmentedControl
          id="artifact-diagram-display"
          label={t("diagram.displayMode")}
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
        {mode === "read" &&
          displayTab === "preview" &&
          !isDeleted &&
          onCreateComment !== undefined && (
            <>
              <span className={css.dockDivider} aria-hidden="true" />
              <Button
                variant={annotateMode ? "tinted" : "ghost"}
                size="sm"
                aria-pressed={annotateMode}
                icon={<UiIcon icon={CommentAdd01Icon} size={14} />}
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
      </div>
    </div>
  );
}
