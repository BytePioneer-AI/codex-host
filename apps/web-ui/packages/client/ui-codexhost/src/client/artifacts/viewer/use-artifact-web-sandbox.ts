/** Data loading, single & dual-version manifest packing, and postMessage lifecycle for ArtifactWebView. */
import { useEffect, useRef, useState, type RefObject } from "react";
import type { ArtifactFileEntry } from "@codexhost/shared-contracts/artifacts";
import { getArtifactManifest, readArtifactFile } from "../artifacts-api.ts";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { subscribeIsDarkTheme } from "./diagram-utils.ts";
import { formatArtifactLoadError } from "./viewer-error.ts";
import {
  ARTIFACT_WEB_HOST_CHANNEL,
  buildArtifactWebSrcDoc,
  decodeArtifactFileBytes,
  parseArtifactWebFrameMessage,
  readArtifactHostTheme,
  type ArtifactWebPickPayload,
} from "./web-sandbox.ts";

export interface UseArtifactWebSandboxOptions {
  readonly iframeRef: RefObject<HTMLIFrameElement | null>;
  readonly compareFromIframeRef: RefObject<HTMLIFrameElement | null>;
  readonly compareToIframeRef: RefObject<HTMLIFrameElement | null>;
  readonly artifactId: string;
  readonly activeVersion: number;
  readonly entryPath: string;
  readonly mode: ArtifactViewerMode;
  readonly compareFromVersion: number;
  readonly compareToVersion: number;
  readonly hostId?: string | undefined;
  readonly isDeleted: boolean;
  readonly pickMode: boolean;
  readonly displayTab: "preview" | "source";
  readonly onPick: (pick: ArtifactWebPickPayload) => void;
  readonly t: ArtifactsTranslate;
}

interface PackedWebVersion {
  readonly srcDoc: string;
  readonly files: readonly ArtifactFileEntry[];
  readonly resolvedEntry: string;
}

async function packArtifactWebVersion(options: {
  readonly artifactId: string;
  readonly version: number;
  readonly entryPath: string;
  readonly mountGeneration: number;
  readonly hostId?: string | undefined;
  readonly signal: AbortSignal;
}): Promise<PackedWebVersion> {
  const { artifactId, version, entryPath, mountGeneration, hostId, signal } = options;
  const manifest = await getArtifactManifest(artifactId, { version, hostId, signal });
  const resolvedEntry = manifest.entryPath || entryPath;
  const entryFile = await readArtifactFile(artifactId, {
    version,
    path: resolvedEntry,
    hostId,
    signal,
  });
  const entryBytes = decodeArtifactFileBytes(entryFile);
  const srcDoc = await buildArtifactWebSrcDoc({
    entryHtmlBytes: entryBytes,
    entryPath: resolvedEntry,
    mountGeneration,
    initialTheme: readArtifactHostTheme(),
    signal,
    readRelativeFile: async (relPath, sig) => {
      const fileRes = await readArtifactFile(artifactId, {
        version,
        path: relPath,
        hostId,
        signal: sig,
      });
      return decodeArtifactFileBytes(fileRes);
    },
  });
  return { srcDoc, files: manifest.files, resolvedEntry };
}

export function useArtifactWebSandbox({
  iframeRef,
  compareFromIframeRef,
  compareToIframeRef,
  artifactId,
  activeVersion,
  entryPath,
  mode,
  compareFromVersion,
  compareToVersion,
  hostId,
  isDeleted,
  pickMode,
  displayTab,
  onPick,
  t,
}: UseArtifactWebSandboxOptions) {
  const mountGenRef = useRef(1);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;

  const [srcDoc, setSrcDoc] = useState<string | null>(null);
  const [compareFromSrcDoc, setCompareFromSrcDoc] = useState<string | null>(null);
  const [compareToSrcDoc, setCompareToSrcDoc] = useState<string | null>(null);
  const [mountGeneration, setMountGeneration] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorDetail, setLoadErrorDetail] = useState<string | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [manifestFiles, setManifestFiles] = useState<readonly ArtifactFileEntry[]>([]);
  const [selectedSourcePath, setSelectedSourcePath] = useState(entryPath);
  const [sourceCode, setSourceCode] = useState("");
  const [sourceLoading, setSourceLoading] = useState(false);

  const isCompareValid =
    mode === "compare" &&
    compareFromVersion >= 1 &&
    compareToVersion >= 1 &&
    compareFromVersion !== compareToVersion;

  useEffect(() => {
    if (mode === "compare" && !isCompareValid) {
      setCompareFromSrcDoc(null);
      setCompareToSrcDoc(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    const nextGen = mountGenRef.current + 1;
    mountGenRef.current = nextGen;
    setLoading(true);
    setLoadError(null);
    setLoadErrorDetail(null);
    setRuntimeError(null);
    setSrcDoc(null);
    setCompareFromSrcDoc(null);
    setCompareToSrcDoc(null);

    void (async () => {
      try {
        if (isCompareValid) {
          const [fromPacked, toPacked] = await Promise.all([
            packArtifactWebVersion({
              artifactId,
              version: compareFromVersion,
              entryPath,
              mountGeneration: nextGen,
              hostId,
              signal: controller.signal,
            }),
            packArtifactWebVersion({
              artifactId,
              version: compareToVersion,
              entryPath,
              mountGeneration: nextGen,
              hostId,
              signal: controller.signal,
            }),
          ]);
          if (controller.signal.aborted) return;
          setManifestFiles(toPacked.files);
          setSelectedSourcePath(toPacked.resolvedEntry);
          setMountGeneration(nextGen);
          setCompareFromSrcDoc(fromPacked.srcDoc);
          setCompareToSrcDoc(toPacked.srcDoc);
          setSrcDoc(toPacked.srcDoc);
        } else {
          const packed = await packArtifactWebVersion({
            artifactId,
            version: activeVersion,
            entryPath,
            mountGeneration: nextGen,
            hostId,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          setManifestFiles(packed.files);
          setSelectedSourcePath(packed.resolvedEntry);
          setMountGeneration(nextGen);
          setSrcDoc(packed.srcDoc);
          setCompareFromSrcDoc(null);
          setCompareToSrcDoc(null);
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          setSrcDoc(null);
          setCompareFromSrcDoc(null);
          setCompareToSrcDoc(null);
          const formatted = formatArtifactLoadError(error, t, "web.loadFailed");
          setLoadError(formatted.title);
          setLoadErrorDetail(formatted.detail ?? null);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [
    activeVersion,
    artifactId,
    compareFromVersion,
    compareToVersion,
    entryPath,
    hostId,
    isCompareValid,
    mode,
    t,
  ]);

  useEffect(() => {
    if (displayTab !== "source" || !selectedSourcePath) return;
    const targetVersion = mode === "compare" ? compareToVersion : activeVersion;
    const controller = new AbortController();
    setSourceLoading(true);
    void readArtifactFile(artifactId, {
      version: targetVersion,
      path: selectedSourcePath,
      hostId,
      signal: controller.signal,
    })
      .then((res) => {
        if (!controller.signal.aborted) {
          setSourceCode(res.encoding === "base64" ? t("web.binaryFile") : res.content);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setSourceCode("");
      })
      .finally(() => {
        if (!controller.signal.aborted) setSourceLoading(false);
      });
    return () => controller.abort();
  }, [
    activeVersion,
    artifactId,
    compareToVersion,
    displayTab,
    hostId,
    mode,
    selectedSourcePath,
    t,
  ]);

  useEffect(() => {
    const pushTheme = (): void => {
      const payload = {
        channel: ARTIFACT_WEB_HOST_CHANNEL,
        mountGeneration,
        type: "theme",
        theme: readArtifactHostTheme(),
      };
      iframeRef.current?.contentWindow?.postMessage(payload, "*");
      compareFromIframeRef.current?.contentWindow?.postMessage(payload, "*");
      compareToIframeRef.current?.contentWindow?.postMessage(payload, "*");
    };
    return subscribeIsDarkTheme(pushTheme);
  }, [compareFromIframeRef, compareToIframeRef, iframeRef, mountGeneration]);

  useEffect(() => {
    iframeRef.current?.contentWindow?.postMessage(
      {
        channel: ARTIFACT_WEB_HOST_CHANNEL,
        mountGeneration,
        type: "pickMode",
        enabled: mode === "read" && pickMode && !isDeleted,
      },
      "*",
    );
  }, [iframeRef, isDeleted, mode, mountGeneration, pickMode]);

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const singleWin = iframeRef.current?.contentWindow ?? null;
      const fromWin = compareFromIframeRef.current?.contentWindow ?? null;
      const toWin = compareToIframeRef.current?.contentWindow ?? null;

      if (mode === "compare") {
        const matchedWin =
          event.source === fromWin ? fromWin : event.source === toWin ? toWin : null;
        if (matchedWin === null) return;
        const parsed = parseArtifactWebFrameMessage(event, matchedWin, mountGeneration);
        if (parsed?.type === "ready") {
          matchedWin.postMessage(
            {
              channel: ARTIFACT_WEB_HOST_CHANNEL,
              mountGeneration,
              type: "theme",
              theme: readArtifactHostTheme(),
            },
            "*",
          );
        }
        return;
      }

      const parsed = parseArtifactWebFrameMessage(event, singleWin, mountGeneration);
      if (parsed === null) return;
      if (parsed.type === "ready") {
        singleWin?.postMessage(
          {
            channel: ARTIFACT_WEB_HOST_CHANNEL,
            mountGeneration,
            type: "pickMode",
            enabled: mode === "read" && pickMode && !isDeleted,
          },
          "*",
        );
      } else if (parsed.type === "error") {
        const lineSuffix = parsed.line !== undefined ? ` (line ${parsed.line})` : "";
        setRuntimeError(`${parsed.message}${lineSuffix}`);
      } else if (parsed.type === "pick" && mode === "read" && !isDeleted) {
        onPickRef.current(parsed.pick);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    compareFromIframeRef,
    compareToIframeRef,
    iframeRef,
    isDeleted,
    mode,
    mountGeneration,
    pickMode,
  ]);

  return {
    srcDoc,
    compareFromSrcDoc,
    compareToSrcDoc,
    mountGeneration,
    loading,
    loadError,
    loadErrorDetail,
    runtimeError,
    manifestFiles,
    selectedSourcePath,
    setSelectedSourcePath,
    sourceCode,
    sourceLoading,
  };
}
