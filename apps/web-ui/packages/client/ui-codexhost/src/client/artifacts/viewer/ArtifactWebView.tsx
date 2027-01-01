/** Sandboxed offline Web Artifact viewer with responsive width presets, visual compare, and source inspection. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ChatRoundPlusIcon,
  CodeIcon,
  DangerTriangleIcon,
  EyeIcon,
  Plane3Icon,
} from "@solar-icons/react/linear";
import type {
  ArtifactCommentAnchor,
  ArtifactCommentRecord,
} from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  CodeBlock,
  SelectField,
  Skeleton,
  SlidingTabs,
  UiIcon,
  languageForPath,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import {
  ArtifactAnnotationPins,
  type PendingPinComposer,
} from "../annotations/ArtifactAnnotationPins.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactAskAgentPill } from "./ArtifactAskAgentPill.tsx";
import { ArtifactVisualCompareStage } from "./ArtifactVisualCompareStage.tsx";
import { useArtifactWebSandbox } from "./use-artifact-web-sandbox.ts";
import type { ArtifactWebPickPayload } from "./web-sandbox.ts";
import css from "./ArtifactWebView.module.css";

export interface ArtifactWebViewProps {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly entryPath: string;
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
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

type ViewportPreset = "responsive" | "1280" | "768" | "390";
type WebDisplayTab = "preview" | "source";

interface PendingWebPick extends PendingPinComposer {
  readonly pick: ArtifactWebPickPayload;
}

export function ArtifactWebView({
  artifactId,
  title,
  version,
  entryPath,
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
  onNotify,
  t,
}: ArtifactWebViewProps): ReactNode {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const compareFromIframeRef = useRef<HTMLIFrameElement | null>(null);
  const compareToIframeRef = useRef<HTMLIFrameElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [displayTab, setDisplayTab] = useState<WebDisplayTab>("preview");
  const [viewportPreset, setViewportPreset] = useState<ViewportPreset>("responsive");
  const [pickMode, setPickMode] = useState(false);
  const [pendingPick, setPendingPick] = useState<PendingWebPick | null>(null);
  const [submittingPin, setSubmittingPin] = useState(false);
  const [viewportSize, setViewportSize] = useState({ width: 720, height: 540 });

  useEffect(() => {
    setPendingPick(null);
  }, [artifactId, version]);

  useEffect(() => {
    const el = viewportRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setViewportSize({ width: el.clientWidth, height: el.clientHeight });
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [mode, displayTab]);

  const handlePick = useCallback((pick: ArtifactWebPickPayload) => {
    setPendingPick({
      x: pick.rectRatio.x + pick.rectRatio.w * 0.5,
      y: pick.rectRatio.y + pick.rectRatio.h * 0.5,
      contextLabel: pick.textExcerpt
        ? `<${pick.tagName}> "${pick.textExcerpt}"`
        : pick.selector || `<${pick.tagName}>`,
      pick,
    });
  }, []);

  const sandbox = useArtifactWebSandbox({
    iframeRef,
    compareFromIframeRef,
    compareToIframeRef,
    artifactId,
    activeVersion: version,
    entryPath,
    mode,
    compareFromVersion,
    compareToVersion,
    hostId,
    isDeleted,
    pickMode,
    displayTab,
    onPick: handlePick,
    t,
  });

  const buildWebElementAnchor = useCallback(
    (pick: ArtifactWebPickPayload): ArtifactCommentAnchor => ({
      kind: "web_element",
      filePath: entryPath,
      selector: pick.selector,
      tagName: pick.tagName,
      ...(pick.textExcerpt ? { textExcerpt: pick.textExcerpt } : {}),
      rectRatio: pick.rectRatio,
    }),
    [entryPath],
  );

  const handleSubmitPickPin = useCallback(
    async (body: string) => {
      if (pendingPick === null || onCreateComment === undefined) return;
      setSubmittingPin(true);
      try {
        await onCreateComment(buildWebElementAnchor(pendingPick.pick), body);
        setPendingPick(null);
      } finally {
        setSubmittingPin(false);
      }
    },
    [buildWebElementAnchor, onCreateComment, pendingPick],
  );

  const handleSubmitAndSendPickPin = useCallback(
    async (body: string) => {
      if (pendingPick === null || onCreateAndSendComment === undefined) return;
      setSubmittingPin(true);
      try {
        await onCreateAndSendComment(buildWebElementAnchor(pendingPick.pick), body);
        setPendingPick(null);
      } finally {
        setSubmittingPin(false);
      }
    },
    [buildWebElementAnchor, onCreateAndSendComment, pendingPick],
  );

  const handleSendErrorToComposer = useCallback(() => {
    if (sandbox.runtimeError === null) return;
    const prompt = t("web.fixErrorPrompt", {
      title,
      version,
      error: sandbox.runtimeError,
    });
    const inserted = artifactsStore.insertTextIntoActiveComposer(prompt);
    onNotify(
      inserted ? t("web.errorInserted") : t("web.errorInsertUnavailable"),
      inserted ? "success" : undefined,
    );
  }, [onNotify, sandbox.runtimeError, t, title, version]);

  const presetOptions = useMemo<readonly SlidingTabOption<ViewportPreset>[]>(
    () => [
      { value: "responsive", label: t("web.viewportResponsive") },
      { value: "1280", label: "1280" },
      { value: "768", label: "768" },
      { value: "390", label: "390" },
    ],
    [t],
  );

  const tabOptions = useMemo<readonly SlidingTabOption<WebDisplayTab>[]>(
    () => [
      { value: "preview", label: t("diagram.preview"), icon: <UiIcon icon={EyeIcon} size={13} /> },
      { value: "source", label: t("diagram.source"), icon: <UiIcon icon={CodeIcon} size={13} /> },
    ],
    [t],
  );

  const fileOptions = useMemo(
    () => sandbox.manifestFiles.map((file) => ({ value: file.path, label: file.path })),
    [sandbox.manifestFiles],
  );

  if (mode === "compare") {
    if (compareFromVersion === compareToVersion || compareFromVersion < 1 || compareToVersion < 1) {
      return (
        <div className={css.stage} data-artifact-web-view="">
          <div className={css.stateBox}>{t("diff.noPrevious")}</div>
        </div>
      );
    }

    if (sandbox.loading) {
      return (
        <div className={css.stage} data-artifact-web-view="">
          <div className={css.stateBox}>
            <Skeleton height={260} width="80%" />
          </div>
        </div>
      );
    }

    if (
      sandbox.loadError !== null ||
      sandbox.compareFromSrcDoc === null ||
      sandbox.compareToSrcDoc === null
    ) {
      return (
        <div className={css.stage} data-artifact-web-view="">
          <div className={css.stateBox} role="alert" data-artifact-load-error="">
            <span>{sandbox.loadError ?? t("web.loadFailed")}</span>
            {sandbox.loadErrorDetail !== null && (
              <span data-artifact-load-error-detail="">{sandbox.loadErrorDetail}</span>
            )}
          </div>
        </div>
      );
    }

    const fromLabel = t("version.label", { version: compareFromVersion });
    const toLabel = t("version.label", { version: compareToVersion });

    return (
      <div className={css.stage} data-artifact-web-view="">
        <ArtifactVisualCompareStage
          surfaceVariant="web"
          fromLabel={fromLabel}
          toLabel={toLabel}
          fromContent={
            <iframe
              key={`${artifactId}:from:${compareFromVersion}:${sandbox.mountGeneration}`}
              ref={compareFromIframeRef}
              className={css.compareIframe}
              title={`${title} (${fromLabel})`}
              srcDoc={sandbox.compareFromSrcDoc}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              data-artifact-web-compare-iframe="from"
            />
          }
          toContent={
            <iframe
              key={`${artifactId}:to:${compareToVersion}:${sandbox.mountGeneration}`}
              ref={compareToIframeRef}
              className={css.compareIframe}
              title={`${title} (${toLabel})`}
              srcDoc={sandbox.compareToSrcDoc}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              data-artifact-web-compare-iframe="to"
            />
          }
          t={t}
        />
      </div>
    );
  }

  const targetWidth = viewportPreset === "responsive" ? null : Number.parseInt(viewportPreset, 10);
  const availWidth = Math.max(240, viewportSize.width - 24);
  const availHeight = Math.max(240, viewportSize.height - 80);
  const scale = targetWidth !== null && targetWidth > availWidth ? availWidth / targetWidth : 1;
  const shellWidth = targetWidth === null ? "100%" : `${Math.round(targetWidth * scale)}px`;
  const iframeWidth = targetWidth === null ? "100%" : `${targetWidth}px`;
  const iframeHeight = targetWidth === null ? "100%" : `${Math.round(availHeight / scale)}px`;

  return (
    <div className={css.stage} data-artifact-web-view="">
      {sandbox.runtimeError !== null && displayTab === "preview" && (
        <div className={css.errorBanner} role="alert" data-artifact-web-runtime-error="">
          <div className={css.errorLead}>
            <UiIcon icon={DangerTriangleIcon} size={14} />
            <span className={css.errorText} title={sandbox.runtimeError}>
              {sandbox.runtimeError}
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            icon={<UiIcon icon={Plane3Icon} size={13} />}
            onClick={handleSendErrorToComposer}
          >
            {t("web.sendErrorToFix")}
          </Button>
        </div>
      )}

      {displayTab === "source" ? (
        <div className={css.sourcePane}>
          {fileOptions.length > 1 && (
            <div className={css.sourceHeader}>
              <SelectField
                className={css.fileSelect}
                value={sandbox.selectedSourcePath}
                options={fileOptions}
                aria-label={t("web.selectFile")}
                onChange={sandbox.setSelectedSourcePath}
              />
            </div>
          )}
          <div className={css.sourceScroll}>
            {sandbox.sourceLoading ? (
              <Skeleton height={180} />
            ) : (
              <CodeBlock
                code={sandbox.sourceCode}
                lang={languageForPath(sandbox.selectedSourcePath)}
                lineNumbers
                copyLabel={t("markdown.code.copy")}
                copiedLabel={t("markdown.code.copied")}
              />
            )}
          </div>
        </div>
      ) : sandbox.loading ? (
        <div className={css.stateBox}>
          <Skeleton height={260} width="80%" />
        </div>
      ) : sandbox.loadError !== null || sandbox.srcDoc === null ? (
        <div className={css.stateBox} role="alert" data-artifact-load-error="">
          <span>{sandbox.loadError ?? t("web.loadFailed")}</span>
          {sandbox.loadErrorDetail !== null && (
            <span data-artifact-load-error-detail="">{sandbox.loadErrorDetail}</span>
          )}
        </div>
      ) : (
        <div
          ref={viewportRef}
          className={clsx(
            css.viewportArea,
            viewportPreset === "responsive" && css.viewportAreaFull,
          )}
        >
          <div
            className={clsx(
              css.frameShell,
              viewportPreset !== "responsive" && css.frameShellFramed,
            )}
            style={{
              width: shellWidth,
              height: viewportPreset === "responsive" ? "100%" : `${availHeight}px`,
            }}
          >
            <iframe
              key={`${artifactId}:${version}:${sandbox.mountGeneration}`}
              ref={iframeRef}
              className={css.iframe}
              title={title}
              srcDoc={sandbox.srcDoc}
              sandbox="allow-scripts"
              allow="fullscreen"
              allowFullScreen
              referrerPolicy="no-referrer"
              style={{
                width: iframeWidth,
                height: iframeHeight,
                transform: scale < 1 ? `scale(${scale.toFixed(4)})` : undefined,
              }}
              data-artifact-web-iframe=""
            />

            <ArtifactAnnotationPins
              comments={comments}
              selectedCommentId={selectedCommentId}
              pending={pendingPick}
              submitting={submittingPin}
              onSelectComment={onSelectComment}
              onSubmitPending={handleSubmitPickPin}
              onSubmitAndSendPending={
                onCreateAndSendComment !== undefined ? handleSubmitAndSendPickPin : undefined
              }
              onCancelPending={() => setPendingPick(null)}
              t={t}
            />
          </div>
        </div>
      )}

      <div className={css.dock} data-artifact-web-dock="">
        <SlidingTabs
          variant="tray"
          size="sm"
          aria-label={t("diagram.displayMode")}
          value={displayTab}
          options={tabOptions}
          onChange={(next) => {
            setDisplayTab(next);
            if (next === "source") {
              setPickMode(false);
              setPendingPick(null);
            }
          }}
        />
        {displayTab === "preview" && (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <SlidingTabs
              variant="tray"
              size="sm"
              aria-label={t("web.viewportAria")}
              value={viewportPreset}
              options={presetOptions}
              onChange={setViewportPreset}
            />
          </>
        )}
        {displayTab === "preview" && !isDeleted && onCreateComment !== undefined && (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <Button
              variant={pickMode ? "tinted" : "ghost"}
              size="sm"
              aria-pressed={pickMode}
              icon={<UiIcon icon={ChatRoundPlusIcon} size={14} />}
              onClick={() => {
                setPickMode((prev) => {
                  const next = !prev;
                  if (!next) setPendingPick(null);
                  return next;
                });
              }}
            >
              {t("annotations.pickMode")}
            </Button>
          </>
        )}
        {!isDeleted && (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <ArtifactAskAgentPill
              artifactId={artifactId}
              title={title}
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
