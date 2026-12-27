/** Data loading, manifest packing, and postMessage lifecycle hook for ArtifactWebView. */
import { useEffect, useRef, useState, type RefObject } from "react";
import type { ArtifactFileEntry } from "@codexhost/shared-contracts/artifacts";
import { getArtifactManifest, readArtifactFile } from "../artifacts-api.ts";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { subscribeIsDarkTheme } from "./diagram-utils.ts";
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

export function useArtifactWebSandbox({
  iframeRef,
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
  const [mountGeneration, setMountGeneration] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [manifestFiles, setManifestFiles] = useState<readonly ArtifactFileEntry[]>([]);
  const [selectedSourcePath, setSelectedSourcePath] = useState(entryPath);
  const [sourceCode, setSourceCode] = useState("");
  const [sourceLoading, setSourceLoading] = useState(false);

  useEffect(() => {
    if (mode === "compare" && (compareToVersion <= 1 || compareFromVersion === compareToVersion)) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const nextGen = mountGenRef.current + 1;
    mountGenRef.current = nextGen;
    setLoading(true);
    setLoadError(null);
    setRuntimeError(null);

    void (async () => {
      try {
        const manifest = await getArtifactManifest(artifactId, {
          version: activeVersion,
          hostId,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setManifestFiles(manifest.files);
        const resolvedEntry = manifest.entryPath || entryPath;
        setSelectedSourcePath(resolvedEntry);

        const entryFile = await readArtifactFile(artifactId, {
          version: activeVersion,
          path: resolvedEntry,
          hostId,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const entryBytes = decodeArtifactFileBytes(entryFile);

        const packed = await buildArtifactWebSrcDoc({
          entryHtmlBytes: entryBytes,
          entryPath: resolvedEntry,
          mountGeneration: nextGen,
          initialTheme: readArtifactHostTheme(),
          signal: controller.signal,
          readRelativeFile: async (relPath, sig) => {
            const fileRes = await readArtifactFile(artifactId, {
              version: activeVersion,
              path: relPath,
              hostId,
              signal: sig,
            });
            return decodeArtifactFileBytes(fileRes);
          },
        });
        if (controller.signal.aborted) return;
        setMountGeneration(nextGen);
        setSrcDoc(packed);
      } catch {
        if (!controller.signal.aborted) {
          setSrcDoc(null);
          setLoadError(t("web.loadFailed"));
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [activeVersion, artifactId, compareFromVersion, compareToVersion, entryPath, hostId, mode, t]);

  useEffect(() => {
    if (displayTab !== "source" || !selectedSourcePath) return;
    const controller = new AbortController();
    setSourceLoading(true);
    void readArtifactFile(artifactId, {
      version: activeVersion,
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
  }, [activeVersion, artifactId, displayTab, hostId, selectedSourcePath, t]);

  useEffect(() => {
    const pushTheme = (): void => {
      iframeRef.current?.contentWindow?.postMessage(
        {
          channel: ARTIFACT_WEB_HOST_CHANNEL,
          mountGeneration,
          type: "theme",
          theme: readArtifactHostTheme(),
        },
        "*",
      );
    };
    return subscribeIsDarkTheme(pushTheme);
  }, [iframeRef, mountGeneration]);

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
      const parsed = parseArtifactWebFrameMessage(
        event,
        iframeRef.current?.contentWindow ?? null,
        mountGeneration,
      );
      if (parsed === null) return;
      if (parsed.type === "ready") {
        iframeRef.current?.contentWindow?.postMessage(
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
  }, [iframeRef, isDeleted, mode, mountGeneration, pickMode]);

  return {
    srcDoc,
    mountGeneration,
    loading,
    loadError,
    runtimeError,
    manifestFiles,
    selectedSourcePath,
    setSelectedSourcePath,
    sourceCode,
    sourceLoading,
  };
}
